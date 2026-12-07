# Deploying AssetMap to Google Cloud

```
                         ┌──────────── HTTPS load balancer (one IP, managed certificate) ────────────┐
 browser ── APP_DOMAIN ──┤ → Cloud Run  assetmap-web   (nginx + built React app, scales to zero)      │
         ── API_DOMAIN ──┤ → Cloud Run  assetmap-api   (Fastify, SERVICE=all, background jobs on)     │
                         └───────────────────────────────────────────────────────────────────────────┘
 assetmap-api, assetmap-agent (Cloud Run worker pool, 1 instance)
     ├─ Cloud SQL Postgres 15  (unix socket via the Cloud SQL connector, no open network access)
     ├─ Memorystore Redis 7.2  (private IP over Direct VPC egress, AUTH on, noeviction)
     ├─ Secret Manager         (all secrets, stored in REGION only)
     └─ Cloud Storage bucket   (encrypted document vault, backend only)
 GitHub Actions ── keyless (Workload Identity Federation) ──> Artifact Registry, Cloud Run, migrations
```

The diagram shows the default `all` topology; `split` is described under "Choosing a topology".
Everything lives in one region (default `asia-south1`, Mumbai). The B2B gateway is not deployed.

**Rough cost at low traffic:** Cloud Run API with one always-on instance ~$45, Cloud SQL
`db-g1-small` ~$30, Memorystore 1 GB basic ~$35, load balancer ~$20, the rest a few dollars:
**about $130/month**, before any free credit.

## Choosing a topology (`TOPOLOGY` in config.env, `DEPLOY_TOPOLOGY` in GitHub)

| | `all` (default) | `split` |
|---|---|---|
| Backend | one `assetmap-api` service, `SERVICE=all`, background jobs inside | `assetmap-api` becomes the **edge router** (`SERVICE=edge`, no database); six API services `assetmap-svc-<name>` (identity, accounts, spend, legacy, family, commerce); six job-group worker pools `assetmap-jobs-<group>` |
| Images | `backend` | `backend-<service>` and `backend-edge` from `Dockerfile.services`; `backend` is still built (rollback) |
| Database login | the owner login (`DATABASE_URL`) | one restricted login per service (`DATABASE_URL_<SERVICE>` secrets, roles `svc_<service>_login`); the agent worker uses the accounts login |
| Failure isolation | one process: a crash takes everything down | a down service fails only its own routes (the edge answers 503 for them) |
| Always-on instances | 2 (API, agent worker) | about 14 (edge, 6 services at `SPLIT_MIN_INSTANCES=1`, 6 job pools, agent worker) |
| Postgres connections | up to `API_MAX_INSTANCES` x `PG_POOL_MAX` 10 | 51 per full set (34 services + 17 job groups, see `service-architecture.md`), times `SPLIT_MAX_INSTANCES` for the services, plus the agent worker |

Cost: the all-in-one backend is one instance with CPU always on; split multiplies the always-on instance
count by about seven, each smaller (512 MiB instead of 1 GiB), and adds Cloud NAT (an hourly gateway
charge plus data processing) and probably a bigger Cloud SQL tier, because the shared-core
`db-g1-small` allows few connections. This file gives no price for split on purpose: price it on Google's
pages (Cloud Run, Cloud NAT, Cloud SQL) with these instance counts before switching.
`SPLIT_MIN_INSTANCES=0` lets the API services scale to zero, which saves their idle cost but makes the
first request after a quiet period wait for a cold start (a Node boot plus a database connection,
seconds, added to the request); the job pools and the agent worker are always on regardless, and the
identity service (sign-in) is the worst one to cold-start. Keep 1 until traffic justifies otherwise.

Common to both: **`/internal/*` is never routed from the internet** (below), and the agent worker
reaches the backend's internal API.

### How `/internal/*` is blocked

The load balancer's URL map (rewritten by `setup.sh` on every run, in both topologies) sends only
`/api` and `/api/*` on `API_DOMAIN` to the backend; every other path on that host, including
`/internal/*`, is redirected (302) to `https://APP_DOMAIN/`. Everything public on the API host is under
`/api`: the Setu consent callback (`/api/consent/callback`), the Razorpay webhook
(`/api/plans/webhook/razorpay`), the DigiLocker callback (`/api/digilocker/callback`) and health
(`/api/health`). Cloud Run's startup probes do not go through the load balancer. `assetmap-api` is
`internal-and-cloud-load-balancing` in both modes, and in split mode the API services are
`--ingress=internal` (reachable only from the VPC). The workflow checks the redirect after every deploy.

### Service-to-service and the agent worker

- The split services, the edge and the agent worker use Direct VPC egress with
  `--vpc-egress=all-traffic`, so calls to another service's `run.app` URL count as internal traffic for
  `--ingress=internal`. Because all traffic then leaves through the subnet, `setup.sh` creates a Cloud
  Router and Cloud NAT (`assetmap-router`, `assetmap-nat`): without it, calls to Setu, Surepass,
  Anthropic, Resend and so on would have no route out. The all-in-one API keeps `private-ranges-only`.
  Sources: <https://docs.cloud.google.com/run/docs/securing/private-networking> ("must use the VPC
  network to be considered internal"; route all traffic through the VPC; Private Google Access on the
  subnet, which `setup.sh` already enables) and <https://docs.cloud.google.com/run/docs/securing/ingress>.
  **Assumption to verify:** those pages do not state this exact combination (Direct VPC egress,
  all-traffic, run.app URL, same project) in one sentence, nor that Cloud SQL's built-in connector is
  unaffected by all-traffic egress. The checks below test it.
- The services authenticate each other with the HS256 service token (`INTERNAL_SERVICE_SECRET`) and users
  with their session cookie, so Cloud Run's IAM check is off (`--no-invoker-iam-check`).
- Agent worker, `all`: `BACKEND_INTERNAL_URL` = the `assetmap-api` run.app URL (the all-in-one serves
  `/internal/*`). `split`: `SERVICE_URL_LEGACY` and `SERVICE_URL_IDENTITY` = those services' URLs, and
  the accounts database login. Both: `INTERNAL_SERVICE_SECRET` is bound to its service account.
- Job groups are worker pools rather than services: they need no incoming traffic, a pool has no public
  address at all, and the agent worker already runs that way. Their small health server is not probed;
  the workflow waits for the group's "running" log line.
- Every service and pool gets the same secret set as the all-in-one API (the per-service need is not
  clear-cut: integration keys are read by several services and all verify the JWT) except `DATABASE_URL`,
  which is its own restricted login. All reuse the `assetmap-api` service account; per-service accounts
  would be a later tightening.

### Verify the deployment

```bash
curl -i https://API_DOMAIN/internal/identity/health   # expect 302 to the app (or 404), never 200/401/403
curl -i https://API_DOMAIN/api/health                 # expect 200
curl -i https://<run.app URL of assetmap-api or a service>/api/health/live   # from outside GCP: expect 404 or 403 (internal ingress)
```

From a Cloud Shell VM or a one-off Cloud Run job in the VPC (all-traffic egress), the same run.app URL
should answer 200: that proves service-to-service calls arrive as internal. If they are refused (403/404),
check that the subnet has Private Google Access, that the revision shows `vpc-egress: all-traffic`, and
that Cloud NAT exists. The agent worker's log shows a failed unclaimed-assets source (run `partial`) if it
cannot reach the backend.

### Switching topology

1. Set `TOPOLOGY` in `config.env` (and `SPLIT_*`), run `bash setup.sh`. It converges the load balancer,
   secrets and the **target** mode's services and never deletes anything. Resources of the other mode are
   left as they are: going `all` to `split` leaves the old all-in-one image on `assetmap-api` until the
   next deploy replaces it with the edge image; going `split` to `all` leaves the six services and six
   pools running.
2. `gh variable set DEPLOY_TOPOLOGY -b split` (or `all`), then run the workflow (**Run workflow** on
   `main`). It builds the right images, migrates, creates the service logins (split) and rolls everything.
   Run the verification commands.
3. Going back to `all`: once the all-in-one image is live, remove the split leftovers so their jobs stop:
   `gcloud run worker-pools delete assetmap-jobs-<group>` for the six groups and
   `gcloud run services delete assetmap-svc-<name>` for the six services (they hold no data). Until then
   the pools and the all-in-one both run the background jobs, which is safe (crons use `cronExclusive()`,
   queues use `SKIP LOCKED` and BullMQ) but wasteful.
4. The `svc_*_login` roles and their secrets stay; they are only credentials.
5. Check the Postgres connection budget before going split: about 51 per instance set plus the agent
   worker, under roughly 80% of `max_connections` (use `DB_TIER=db-custom-1-3840` or larger).

### Dropping the compatibility views (after the release with migration 056 is fully live)

Migration 056 moved the tables into per-service schemas and left `public.<table>` views so the previous
revision keeps working during the deploy. Once no old revision serves anything (a deploy of the release
containing 056 has finished successfully on every service and pool), run the workflow by hand with
**`drop_compat_views` = true**. The extra job drops the views with
`npm run db:drop-compat-views -- --apply` through the Auth Proxy (after a `--dry-run`). It is a no-op the
second time and reversible (`-- --restore`). Do not tick it in the run that first ships 056.

## 1. One-time setup (about 30 minutes, mostly waiting)

You need: a Google Cloud project with billing on, Owner rights on it, and a domain you control.

1. Open [Cloud Shell](https://shell.cloud.google.com) (it has `gcloud` and `openssl`). Upload this
   `deploy/gcp` folder, or `git clone` the repository there.
   *(Or on your own machine: install the Google Cloud CLI, run `gcloud auth login`, and use Git Bash.)*
2. `cp config.example.env config.env` and fill in `PROJECT_ID`, `APP_DOMAIN`, `API_DOMAIN`
   (same parent domain, e.g. `assetmap.in` and `api.assetmap.in`) and `GITHUB_REPO`.
3. `bash setup.sh`. It enables the APIs and creates the network, Cloud SQL, Redis, bucket,
   secrets (random `ENCRYPTION_KEY`, `AADHAAR_SALT`, `COOKIE_SECRET`, `INTERNAL_SERVICE_SECRET`,
   JWT key pair), service accounts, GitHub login, Cloud Run services (per `TOPOLOGY`), Cloud NAT and
   the load balancer.
   Re-running it is safe.
4. Do what it prints at the end:
   - **DNS:** two `A` records (`APP_DOMAIN`, `API_DOMAIN`) to the load balancer IP. The HTTPS
     certificate is issued 15–60 minutes after both resolve.
   - **GitHub variables:** set the listed repository variables (or run the printed `gh` commands),
     including `DEPLOY_TOPOLOGY` (`all` or `split`, the same as `TOPOLOGY` in `config.env`).
5. Integration keys: copy the production values you need from `backend/.env.example` (Setu,
   Surepass/Zoop, DigiLocker, Resend, Twilio, SMTP, Razorpay, `ANTHROPIC_API_KEY`, `SUPPORT_INBOX_EMAIL`,
   ...) into a file named `backend.secrets.env`, then run `bash push-secrets.sh backend.secrets.env`
   and delete the file.
6. Push to `main` (or run **Actions → Deploy to Google Cloud → Run workflow**). The first run
   creates the database schema, then deploys the three images.
7. Point the Setu consent webhook at `https://API_DOMAIN/api/consent/callback`, and update any other
   provider callback URLs (DigiLocker `DIGILOCKER_REDIRECT_URI`, Razorpay webhook).

## 2. Moving existing users from Azure (skip for a fresh start)

Data encrypted on Azure can only be read with Azure's keys. Do this **before** step 6, while
nobody uses the Google Cloud site:

1. Put Azure's `ENCRYPTION_KEY`, `AADHAAR_SALT`, `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`,
   `COOKIE_SECRET` (and `INTERNAL_SERVICE_SECRET` if set) in `backend.secrets.env` and run
   `push-secrets.sh`. This replaces the random values setup.sh generated.
2. Copy the database. From a machine with `pg_dump`/`psql` 15 and the
   [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy):
   ```bash
   pg_dump "$AZURE_DATABASE_URL" --no-owner --no-acl -Fc -f assetmap.dump
   cloud-sql-proxy --port 5433 PROJECT:REGION:assetmap-pg &
   pg_restore -d "postgresql://assetmap:PASSWORD@127.0.0.1:5433/assetmap" --no-owner --no-acl assetmap.dump
   rm assetmap.dump   # personal data: never keep or commit dumps
   ```
   The password is in the `DATABASE_URL` secret (`gcloud secrets versions access latest --secret=DATABASE_URL`).
   The `_migrations_tracker` table comes along, so CI then applies only newer migrations.
3. Copy the document vault: download the Azure Blob container (e.g. `azcopy copy ... --recursive`)
   and upload it with `gcloud storage cp -r ./container/* gs://PROJECT_ID-assetmap-documents/`.
   Keep the object names identical: they are bound into each file's encryption.
4. Switch DNS to Google Cloud last, then retire the Azure resources once all traffic has moved.

## Day-to-day

| Task | How |
|---|---|
| Deploy | push to `main` |
| Logs | Cloud Console → Cloud Run → service → Logs, or `gcloud run services logs read assetmap-api --region REGION` |
| Change a secret / add a key | `bash push-secrets.sh some.secrets.env` (rolls a new revision) |
| Roll back the backend | Cloud Run → assetmap-api (split: and the `assetmap-svc-*` services) → Revisions → send 100% traffic to an older one, or re-run the workflow for an older commit |
| Database console | Cloud SQL → assetmap-pg → Cloud SQL Studio |
| Backups | daily at 02:30 IST, 14 kept, point-in-time recovery on |

Notes:
- `TRUST_PROXY_HOPS=2` (Cloud Run front end + load balancer) lets rate limits see client IPs.
  After the first deploy, check that a request's logged IP is your own, not a Google address.
- The backend runs every background job (`RUN_BACKGROUND_JOBS=true`) with CPU always allocated
  and at least one instance. Extra instances are safe: crons use `cronExclusive()`.
- Cloud Logging keeps logs in the `global` location by default. To keep logs in India too, set the
  `_Default` log bucket's location to `asia-south1` (Logging → Log storage) before going live.
- Split topology: `push-secrets.sh` rolls the six services and six pools (not the edge); a pushed
  `DATABASE_URL` is stored but not attached (each service uses `DATABASE_URL_<SERVICE>`).
- Optional hardening: attach a Cloud Armor policy to `bs-api`; use `DB_AVAILABILITY=REGIONAL`
  and `REDIS_TIER=STANDARD_HA` for production traffic.
