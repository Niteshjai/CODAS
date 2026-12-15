# Free demo hosting (Vercel + Render + Neon)

```
browser ── www.codas.co.in ─> Vercel        frontend (assetmap/frontend, vercel.json;
                                             codas.co.in redirects to www)
        ── api.codas.co.in ─> Render        backend  (render.yaml: codas-api, Docker, free)
                                 ├─ Upstash           Redis (free, rediss://, shared with local dev)
                                 └─ Neon              Postgres (free)
GitHub push to main ─> "Migrate demo database" workflow ─> Render deploys once it passes
                   └─> Vercel builds and deploys the frontend
```

**Sample-user demo.** The backend runs with `NODE_ENV=development` and `MOCK_MODE=true`: there is no
sign-in, every visitor is the same sample user ("Arjun Mock User"), and Aadhaar, PAN, Setu,
DigiLocker and land records return mock data. No integration keys are set, so no SMS, email or paid
API call is made. Uploaded documents live on the container disk (lost on every deploy or restart).
`ENABLE_DEV_LOGIN=true` makes the login page's **Quick Login (Dev Mode)** button work: it signs in
as the database's oldest user with the pro plan, without an OTP (refused when `NODE_ENV=production`).
Everyone sees and can change the same account: never enter real data. Free-tier limits:

- The Render backend sleeps after 15 minutes without traffic; the next request takes about a minute.
  Background jobs (alerts, sweeps) pause while it sleeps.
- Redis is one free Upstash database (`REDIS_URL`) that local development uses too, so the demo
  and local runs share sessions and BullMQ queues (a local backend with background jobs on can run
  the demo's jobs). BullMQ polls Redis constantly, which counts against Upstash's free command quota.
- Neon free: 0.5 GB of storage.
- The agent worker is not deployed, so asset scans stay "queued".
- Vercel's free plan is for non-commercial use.

## Setup

1. **Neon** (database): sign up at https://neon.tech with GitHub, create a project named `codas`
   in the region closest to India, then **Connect** → turn **Connection pooling off** → copy the
   connection string (it ends in `?sslmode=require`). Paste it after `DATABASE_URL=` in
   `deploy/free/backend.secrets.env` (gitignored; generated with fresh random keys) and add it as
   the GitHub repository secret `DEMO_DATABASE_URL`
   (Settings → Secrets and variables → Actions → New repository secret).
   (Done on 2026-12-07 with `neon init` / `neon deploy`: project `twilight-feather-08455447`,
   branch `production`, Singapore. `neon.ts` is the project config; `.env.local` holds the URLs.)
   Use the **unpooled** URL: the backend sets `search_path` per connection.
2. **Create the tables**: run the **Migrate demo database** workflow (Actions tab → Run workflow).
   On an empty database it creates the schema and applies every migration. (Done for the Neon
   database above: schema plus migrations 000–061.)
3. **Render** (backend): sign up at https://render.com with GitHub → **New** → **Blueprint** →
   pick this repository (branch `main`). Render reads `render.yaml` and asks for the seven secret
   values: copy each from `backend.secrets.env` (`REDIS_URL` is the Upstash URL with `rediss://`).
   A Blueprint created before `REDIS_URL` was added does not ask again: add it under codas-api →
   **Environment**, then delete the old `codas-redis` Key Value, which nothing uses any more. Create it; the first build takes about 5 minutes.
   Check `https://codas-api.onrender.com/api/health` shows `success: true`.
4. **Vercel** (frontend): sign up at https://vercel.com with GitHub → **Add New** → **Project** →
   import this repository → **Root Directory** `assetmap/frontend` → add the environment variable
   `VITE_API_URL` = `https://api.codas.co.in` → **Deploy**. Then Project → Settings → **Domains**
   → add `codas.co.in`.
5. **DNS** at the registrar of `codas.co.in`: delete the old `@` A records (the parked page), then
   - `@` → the A record Vercel shows (usually `76.76.21.21`)
   - `api` → CNAME `codas-api.onrender.com`

   Leave MX/TXT (email) records alone. Vercel and Render issue HTTPS certificates by themselves once
   DNS resolves (minutes to an hour). Vercel serves the site on `www.codas.co.in` and redirects
   `codas.co.in` there; `FRONTEND_URL` in render.yaml must be that exact origin (CORS). If you make
   the bare domain the primary one in Vercel instead, change `FRONTEND_URL` to match.
   Login only works on `www.codas.co.in` + `api.codas.co.in`, not on
   the `vercel.app` / `onrender.com` addresses: the session cookies are `SameSite=Strict`.

After that, every push to `main` migrates the database, then Render and Vercel deploy on their own.
