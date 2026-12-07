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

Everything lives in one region (default `asia-south1`, Mumbai). The B2B gateway is not deployed.

**Rough cost at low traffic:** Cloud Run API with one always-on instance ~$45, Cloud SQL
`db-g1-small` ~$30, Memorystore 1 GB basic ~$35, load balancer ~$20, the rest a few dollars:
**about $130/month**, before any free credit.

## 1. One-time setup (about 30 minutes, mostly waiting)

You need: a Google Cloud project with billing on, Owner rights on it, and a domain you control.

1. Open [Cloud Shell](https://shell.cloud.google.com) (it has `gcloud` and `openssl`). Upload this
   `deploy/gcp` folder, or `git clone` the repository there.
   *(Or on your own machine: install the Google Cloud CLI, run `gcloud auth login`, and use Git Bash.)*
2. `cp config.example.env config.env` and fill in `PROJECT_ID`, `APP_DOMAIN`, `API_DOMAIN`
   (same parent domain, e.g. `assetmap.in` and `api.assetmap.in`) and `GITHUB_REPO`.
3. `bash setup.sh`. It enables the APIs and creates the network, Cloud SQL, Redis, bucket,
   secrets (random `ENCRYPTION_KEY`, `AADHAAR_SALT`, `COOKIE_SECRET`, `INTERNAL_SERVICE_SECRET`,
   JWT key pair), service accounts, GitHub login, Cloud Run services and the load balancer.
   Re-running it is safe.
4. Do what it prints at the end:
   - **DNS:** two `A` records (`APP_DOMAIN`, `API_DOMAIN`) to the load balancer IP. The HTTPS
     certificate is issued 15–60 minutes after both resolve.
   - **GitHub variables:** set the listed repository variables (or run the printed `gh` commands).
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
| Roll back the backend | Cloud Run → assetmap-api → Revisions → send 100% traffic to an older one |
| Database console | Cloud SQL → assetmap-pg → Cloud SQL Studio |
| Backups | daily at 02:30 IST, 14 kept, point-in-time recovery on |

Notes:
- `TRUST_PROXY_HOPS=2` (Cloud Run front end + load balancer) lets rate limits see client IPs.
  After the first deploy, check that a request's logged IP is your own, not a Google address.
- The backend runs every background job (`RUN_BACKGROUND_JOBS=true`) with CPU always allocated
  and at least one instance. Extra instances are safe: crons use `cronExclusive()`.
- Cloud Logging keeps logs in the `global` location by default. To keep logs in India too, set the
  `_Default` log bucket's location to `asia-south1` (Logging → Log storage) before going live.
- Optional hardening: attach a Cloud Armor policy to `bs-api`; use `DB_AVAILABILITY=REGIONAL`
  and `REDIS_TIER=STANDARD_HA` for production traffic.
