#!/usr/bin/env bash
# One-time provisioning of AssetMap on Google Cloud. Safe to re-run: every step skips what already
# exists, and re-running re-applies the Cloud Run settings below without touching the deployed image.
# Run it from Cloud Shell (gcloud and openssl preinstalled) or any bash with gcloud logged in.
# See README.md in this folder for the whole procedure.
set -euo pipefail
cd "$(dirname "$0")"
[ -f config.env ] || { echo "Copy config.example.env to config.env and fill it in first."; exit 1; }
# shellcheck disable=SC1091
source config.env
: "${PROJECT_ID:?set PROJECT_ID in config.env}" "${REGION:?}" "${APP_DOMAIN:?set APP_DOMAIN}" \
  "${API_DOMAIN:?set API_DOMAIN}" "${GITHUB_REPO:?set GITHUB_REPO (owner/name)}"
DB_TIER=${DB_TIER:-db-g1-small}; DB_AVAILABILITY=${DB_AVAILABILITY:-ZONAL}; REDIS_TIER=${REDIS_TIER:-BASIC}
API_MAX_INSTANCES=${API_MAX_INSTANCES:-3}; WEB_MIN_INSTANCES=${WEB_MIN_INSTANCES:-0}

source ./names.sh

step() { printf '\n==> %s\n' "$*"; }
exists() { "$@" >/dev/null 2>&1; }
secret_exists() { exists gcloud secrets describe "$1"; }
# Secrets stay in $REGION (user-managed replication) so no copy leaves India
put_secret() {
  local name=$1 value=$2
  if ! secret_exists "$name"; then
    gcloud secrets create "$name" --replication-policy=user-managed --locations="$REGION" --quiet
  fi
  printf '%s' "$value" | gcloud secrets versions add "$name" --data-file=- --quiet >/dev/null
  echo "  secret $name: new version stored"
}
gen_secret_if_missing() {  # name, generator command...
  local name=$1; shift
  if secret_exists "$name"; then echo "  secret $name exists, kept"; else put_secret "$name" "$("$@")"; fi
}

gcloud config set project "$PROJECT_ID" --quiet
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')

step "Enabling APIs (takes a minute the first time)"
gcloud services enable run.googleapis.com sqladmin.googleapis.com redis.googleapis.com \
  secretmanager.googleapis.com artifactregistry.googleapis.com compute.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com storage.googleapis.com \
  logging.googleapis.com

step "VPC network for Cloud Run -> Redis (Direct VPC egress)"
exists gcloud compute networks describe "$NETWORK" ||
  gcloud compute networks create "$NETWORK" --subnet-mode=custom
exists gcloud compute networks subnets describe "$SUBNET" --region "$REGION" ||
  gcloud compute networks subnets create "$SUBNET" --network "$NETWORK" --region "$REGION" \
    --range 10.10.0.0/24 --enable-private-ip-google-access

step "Artifact Registry repository for images"
exists gcloud artifacts repositories describe "$AR_REPO" --location "$REGION" ||
  gcloud artifacts repositories create "$AR_REPO" --repository-format=docker --location "$REGION" \
    --description="AssetMap images"

step "Cloud SQL for PostgreSQL 15 (creation takes 5-10 minutes)"
# Public IP but no authorized networks, and only Cloud SQL connectors/Auth Proxy may connect
# (TRUSTED_CLIENT_CERTIFICATE_REQUIRED): access is gated by IAM roles/cloudsql.client.
if ! exists gcloud sql instances describe "$SQL_INSTANCE"; then
  gcloud sql instances create "$SQL_INSTANCE" --database-version=POSTGRES_15 --edition=ENTERPRISE \
    --tier="$DB_TIER" --availability-type="$DB_AVAILABILITY" --region="$REGION" \
    --storage-type=SSD --storage-size=20 --storage-auto-increase \
    --backup-start-time=21:00 --backup-location="$REGION" --retained-backups-count=14 \
    --enable-point-in-time-recovery --ssl-mode=TRUSTED_CLIENT_CERTIFICATE_REQUIRED \
    --deletion-protection
fi
SQL_CONN=$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(connectionName)')
exists gcloud sql databases describe "$DB_NAME" --instance "$SQL_INSTANCE" ||
  gcloud sql databases create "$DB_NAME" --instance "$SQL_INSTANCE"
if secret_exists DATABASE_URL; then
  echo "  secret DATABASE_URL exists, kept (database user $DB_USER unchanged)"
else
  DB_PASS=$(openssl rand -hex 24)
  if exists gcloud sql users describe "$DB_USER" --instance "$SQL_INSTANCE"; then
    gcloud sql users set-password "$DB_USER" --instance "$SQL_INSTANCE" --password "$DB_PASS"
  else
    gcloud sql users create "$DB_USER" --instance "$SQL_INSTANCE" --password "$DB_PASS"
  fi
  # Unix socket that Cloud Run mounts for --add-cloudsql-instances; the app skips TLS on it
  put_secret DATABASE_URL "postgresql://${DB_USER}:${DB_PASS}@localhost/${DB_NAME}?host=/cloudsql/${SQL_CONN}"
fi

step "Memorystore for Redis 7.2 (creation takes 5-10 minutes)"
# noeviction: BullMQ loses jobs under any other eviction policy
if ! exists gcloud redis instances describe "$REDIS_INSTANCE" --region "$REGION"; then
  gcloud redis instances create "$REDIS_INSTANCE" --region "$REGION" --tier="$REDIS_TIER" --size=1 \
    --redis-version=redis_7_2 --network="projects/$PROJECT_ID/global/networks/$NETWORK" \
    --enable-auth --redis-config=maxmemory-policy=noeviction
fi
if secret_exists REDIS_URL; then
  echo "  secret REDIS_URL exists, kept"
else
  R_HOST=$(gcloud redis instances describe "$REDIS_INSTANCE" --region "$REGION" --format='value(host)')
  R_PORT=$(gcloud redis instances describe "$REDIS_INSTANCE" --region "$REGION" --format='value(port)')
  R_AUTH=$(gcloud redis instances get-auth-string "$REDIS_INSTANCE" --region "$REGION" --format='value(authString)')
  put_secret REDIS_URL "redis://:${R_AUTH}@${R_HOST}:${R_PORT}"
fi

step "Cloud Storage bucket for the document vault"
exists gcloud storage buckets describe "gs://$DOCS_BUCKET" ||
  gcloud storage buckets create "gs://$DOCS_BUCKET" --location="$REGION" \
    --uniform-bucket-level-access --public-access-prevention

step "Application secrets (generated only if missing)"
# IMPORTANT: if you are moving existing users from Azure, ENCRYPTION_KEY, AADHAAR_SALT and the JWT
# keys must be Azure's values or existing data cannot be decrypted. Overwrite them with
# push-secrets.sh BEFORE the first real user signs in here. See README.md.
gen_secret_if_missing ENCRYPTION_KEY openssl rand -hex 32
gen_secret_if_missing AADHAAR_SALT openssl rand -hex 32
gen_secret_if_missing COOKIE_SECRET openssl rand -hex 32
gen_secret_if_missing INTERNAL_SERVICE_SECRET openssl rand -hex 32
if ! secret_exists JWT_PRIVATE_KEY; then
  TMP=$(mktemp -d)
  openssl genrsa -out "$TMP/jwt.key" 2048 2>/dev/null
  openssl rsa -in "$TMP/jwt.key" -pubout -out "$TMP/jwt.pub" 2>/dev/null
  put_secret JWT_PRIVATE_KEY "$(cat "$TMP/jwt.key")"
  put_secret JWT_PUBLIC_KEY "$(cat "$TMP/jwt.pub")"
  rm -rf "$TMP"
else
  echo "  secret JWT_PRIVATE_KEY exists, kept"
fi

step "Service accounts and permissions"
for sa in "$SA_API" "$SA_AGENT" "$SA_WEB" "$SA_DEPLOYER"; do
  exists gcloud iam service-accounts describe "$sa@$PROJECT_ID.iam.gserviceaccount.com" ||
    gcloud iam service-accounts create "$sa" --display-name="AssetMap $sa"
done
sa_email() { echo "$1@$PROJECT_ID.iam.gserviceaccount.com"; }
bind_project() {  # sa, role
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$(sa_email "$1")" \
    --role="$2" --condition=None --quiet >/dev/null
  echo "  $1: $2"
}
bind_secret() {  # sa, secret
  gcloud secrets add-iam-policy-binding "$2" --member="serviceAccount:$(sa_email "$1")" \
    --role=roles/secretmanager.secretAccessor --quiet >/dev/null
  echo "  $1: read secret $2"
}
# Backend: database, every secret (integration keys are added later by push-secrets.sh), documents
bind_project "$SA_API" roles/cloudsql.client
bind_project "$SA_API" roles/secretmanager.secretAccessor
gcloud storage buckets add-iam-policy-binding "gs://$DOCS_BUCKET" \
  --member="serviceAccount:$(sa_email "$SA_API")" --role=roles/storage.objectUser --quiet >/dev/null
echo "  $SA_API: objects in gs://$DOCS_BUCKET"
# Agent worker: database, Redis and the encryption key only (push-secrets.sh adds ANTHROPIC_API_KEY)
bind_project "$SA_AGENT" roles/cloudsql.client
for s in DATABASE_URL REDIS_URL ENCRYPTION_KEY; do bind_secret "$SA_AGENT" "$s"; done
# Frontend (nginx): no permissions at all
# Deployer (GitHub Actions): push images, roll Cloud Run, run migrations through the Auth Proxy
bind_project "$SA_DEPLOYER" roles/run.developer
bind_project "$SA_DEPLOYER" roles/cloudsql.client
bind_project "$SA_DEPLOYER" roles/logging.viewer
gcloud artifacts repositories add-iam-policy-binding "$AR_REPO" --location "$REGION" \
  --member="serviceAccount:$(sa_email "$SA_DEPLOYER")" --role=roles/artifactregistry.writer --quiet >/dev/null
echo "  $SA_DEPLOYER: push to $AR_REPO"
bind_secret "$SA_DEPLOYER" DATABASE_URL
for sa in "$SA_API" "$SA_AGENT" "$SA_WEB"; do
  gcloud iam service-accounts add-iam-policy-binding "$(sa_email "$sa")" \
    --member="serviceAccount:$(sa_email "$SA_DEPLOYER")" --role=roles/iam.serviceAccountUser --quiet >/dev/null
  echo "  $SA_DEPLOYER: act as $sa"
done

step "GitHub Actions keyless login (Workload Identity Federation)"
exists gcloud iam workload-identity-pools describe github --location=global ||
  gcloud iam workload-identity-pools create github --location=global --display-name="GitHub Actions"
exists gcloud iam workload-identity-pools providers describe github --location=global --workload-identity-pool=github ||
  gcloud iam workload-identity-pools providers create-oidc github --location=global \
    --workload-identity-pool=github --issuer-uri="https://token.actions.githubusercontent.com" \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition="assertion.repository=='${GITHUB_REPO}' && assertion.ref=='refs/heads/main'"
gcloud iam service-accounts add-iam-policy-binding "$(sa_email "$SA_DEPLOYER")" \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.repository/${GITHUB_REPO}" \
  --quiet >/dev/null
WIF_PROVIDER="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/providers/github"

step "Cloud Run services (placeholder image until the first GitHub deploy)"
PLACEHOLDER=us-docker.pkg.dev/cloudrun/container/hello
VPC_FLAGS=(--network="$NETWORK" --subnet="$SUBNET" --vpc-egress=private-ranges-only)
API_SECRETS="DATABASE_URL=DATABASE_URL:latest,REDIS_URL=REDIS_URL:latest,ENCRYPTION_KEY=ENCRYPTION_KEY:latest,AADHAAR_SALT=AADHAAR_SALT:latest,COOKIE_SECRET=COOKIE_SECRET:latest,INTERNAL_SERVICE_SECRET=INTERNAL_SERVICE_SECRET:latest,JWT_PRIVATE_KEY=JWT_PRIVATE_KEY:latest,JWT_PUBLIC_KEY=JWT_PUBLIC_KEY:latest"
# TRUST_PROXY_HOPS=2: Cloud Run's front end + the load balancer, so rate limits see the client IP
API_ENV="NODE_ENV=production,SERVICE=all,RUN_BACKGROUND_JOBS=true,FRONTEND_URL=https://${APP_DOMAIN},TRUST_PROXY_HOPS=2,GCS_BUCKET_DOCUMENTS=${DOCS_BUCKET},PG_POOL_MAX=10"
# Background jobs (crons, BullMQ workers) live in this service, so CPU stays allocated and one
# instance is always up. Only the load balancer may reach it (no public run.app access).
API_FLAGS=(--region="$REGION" --service-account="$(sa_email "$SA_API")" --port=8080 --cpu=1 --memory=1Gi
  --min-instances=1 --max-instances="$API_MAX_INSTANCES" --no-cpu-throttling --cpu-boost --concurrency=80
  --timeout=300 --ingress=internal-and-cloud-load-balancing --no-invoker-iam-check
  --add-cloudsql-instances="$SQL_CONN" "${VPC_FLAGS[@]}" --quiet)
if exists gcloud run services describe "$RUN_API" --region "$REGION"; then
  gcloud run services update "$RUN_API" "${API_FLAGS[@]}" --update-env-vars="$API_ENV" --update-secrets="$API_SECRETS"
else
  gcloud run deploy "$RUN_API" --image="$PLACEHOLDER" "${API_FLAGS[@]}" --set-env-vars="$API_ENV" --set-secrets="$API_SECRETS"
fi

WEB_FLAGS=(--region="$REGION" --service-account="$(sa_email "$SA_WEB")" --port=8080 --cpu=1 --memory=256Mi
  --min-instances="$WEB_MIN_INSTANCES" --max-instances=5 --concurrency=250
  --ingress=internal-and-cloud-load-balancing --no-invoker-iam-check --quiet)
if exists gcloud run services describe "$RUN_WEB" --region "$REGION"; then
  gcloud run services update "$RUN_WEB" "${WEB_FLAGS[@]}"
else
  gcloud run deploy "$RUN_WEB" --image="$PLACEHOLDER" "${WEB_FLAGS[@]}"
fi

step "Cloud Run worker pool for the agent worker (no HTTP, one instance always on)"
AGENT_SECRETS="DATABASE_URL=DATABASE_URL:latest,REDIS_URL=REDIS_URL:latest,ENCRYPTION_KEY=ENCRYPTION_KEY:latest"
AGENT_FLAGS=(--region="$REGION" --service-account="$(sa_email "$SA_AGENT")" --instances=1 --cpu=1 --memory=512Mi
  --add-cloudsql-instances="$SQL_CONN" "${VPC_FLAGS[@]}" --quiet)
if exists gcloud run worker-pools describe "$RUN_AGENT" --region "$REGION"; then
  gcloud run worker-pools update "$RUN_AGENT" "${AGENT_FLAGS[@]}" --update-env-vars=NODE_ENV=production --update-secrets="$AGENT_SECRETS"
else
  gcloud run worker-pools deploy "$RUN_AGENT" --image="$PLACEHOLDER" "${AGENT_FLAGS[@]}" \
    --set-env-vars=NODE_ENV=production --set-secrets="$AGENT_SECRETS"
fi

step "HTTPS load balancer: ${APP_DOMAIN} -> frontend, ${API_DOMAIN} -> backend"
exists gcloud compute addresses describe "$LB_IP" --global ||
  gcloud compute addresses create "$LB_IP" --global --ip-version=IPV4
for pair in "$RUN_API:neg-api:bs-api" "$RUN_WEB:neg-web:bs-web"; do
  IFS=: read -r svc neg bs <<<"$pair"
  exists gcloud compute network-endpoint-groups describe "$neg" --region "$REGION" ||
    gcloud compute network-endpoint-groups create "$neg" --region="$REGION" \
      --network-endpoint-type=serverless --cloud-run-service="$svc"
  if ! exists gcloud compute backend-services describe "$bs" --global; then
    gcloud compute backend-services create "$bs" --global --load-balancing-scheme=EXTERNAL_MANAGED
    gcloud compute backend-services add-backend "$bs" --global \
      --network-endpoint-group="$neg" --network-endpoint-group-region="$REGION"
  fi
done
if ! exists gcloud compute url-maps describe "$LB_NAME" --global; then
  gcloud compute url-maps create "$LB_NAME" --global --default-service=bs-web
  gcloud compute url-maps add-path-matcher "$LB_NAME" --global --path-matcher-name=api \
    --default-service=bs-api --new-hosts="$API_DOMAIN"
fi
exists gcloud compute ssl-certificates describe "$LB_CERT" --global ||
  gcloud compute ssl-certificates create "$LB_CERT" --global --domains="${APP_DOMAIN},${API_DOMAIN}"
exists gcloud compute target-https-proxies describe "$LB_NAME-https" --global ||
  gcloud compute target-https-proxies create "$LB_NAME-https" --global --url-map="$LB_NAME" \
    --ssl-certificates="$LB_CERT"
exists gcloud compute forwarding-rules describe "$LB_NAME-https" --global ||
  gcloud compute forwarding-rules create "$LB_NAME-https" --global --load-balancing-scheme=EXTERNAL_MANAGED \
    --address="$LB_IP" --target-https-proxy="$LB_NAME-https" --ports=443
# Port 80 only redirects to HTTPS
if ! exists gcloud compute url-maps describe "$LB_NAME-redirect" --global; then
  REDIRECT_YAML=$(mktemp)
  cat > "$REDIRECT_YAML" <<EOF
name: $LB_NAME-redirect
defaultUrlRedirect:
  redirectResponseCode: MOVED_PERMANENTLY_DEFAULT
  httpsRedirect: true
EOF
  # Windows gcloud (Git Bash) needs a Windows path; elsewhere cygpath is absent and the path is used as is
  gcloud compute url-maps import "$LB_NAME-redirect" --global --quiet \
    --source="$(cygpath -w "$REDIRECT_YAML" 2>/dev/null || echo "$REDIRECT_YAML")"
  rm -f "$REDIRECT_YAML"
fi
exists gcloud compute target-http-proxies describe "$LB_NAME-http" --global ||
  gcloud compute target-http-proxies create "$LB_NAME-http" --global --url-map="$LB_NAME-redirect"
exists gcloud compute forwarding-rules describe "$LB_NAME-http" --global ||
  gcloud compute forwarding-rules create "$LB_NAME-http" --global --load-balancing-scheme=EXTERNAL_MANAGED \
    --address="$LB_IP" --target-http-proxy="$LB_NAME-http" --ports=80
IP=$(gcloud compute addresses describe "$LB_IP" --global --format='value(address)')

cat <<EOF

================================================================================
Done. Remaining manual steps (details in README.md):

1. DNS: at your domain registrar, create two A records pointing to ${IP}
     ${APP_DOMAIN}   A   ${IP}
     ${API_DOMAIN}   A   ${IP}
   Google issues the HTTPS certificate once both resolve (15-60 minutes). Check with:
     gcloud compute ssl-certificates describe ${LB_CERT} --global --format='value(managed.status,managed.domainStatus)'

2. GitHub repository variables (Settings > Secrets and variables > Actions > Variables),
   or run these with the GitHub CLI:
     gh variable set GCP_PROJECT_ID   -R ${GITHUB_REPO} -b "${PROJECT_ID}"
     gh variable set GCP_REGION       -R ${GITHUB_REPO} -b "${REGION}"
     gh variable set GCP_WIF_PROVIDER -R ${GITHUB_REPO} -b "${WIF_PROVIDER}"
     gh variable set GCP_DEPLOYER_SA  -R ${GITHUB_REPO} -b "$(sa_email "$SA_DEPLOYER")"
     gh variable set GCP_SQL_INSTANCE -R ${GITHUB_REPO} -b "${SQL_CONN}"
     gh variable set APP_DOMAIN       -R ${GITHUB_REPO} -b "${APP_DOMAIN}"
     gh variable set API_DOMAIN       -R ${GITHUB_REPO} -b "${API_DOMAIN}"
   Optional frontend build values: VITE_RAZORPAY_KEY_ID, VITE_MAP_TILE_URL,
   VITE_MAP_TILE_ATTRIBUTION, VITE_SUPPORT_EMAIL.

3. Integration keys (Setu, Surepass, Resend, Twilio, Razorpay, Anthropic...):
     ./push-secrets.sh backend.secrets.env

4. Push to main (or run the "Deploy to Google Cloud" workflow by hand) to deploy the real code.
================================================================================
EOF
