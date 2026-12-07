# Resource names shared by setup.sh and push-secrets.sh. The GitHub workflow
# (.github/workflows/gcp-deploy.yml) hard-codes the same Cloud Run, Artifact Registry and database
# names: change them in both places or not at all.
NETWORK=assetmap-vpc
SUBNET=assetmap-run
AR_REPO=assetmap
SQL_INSTANCE=assetmap-pg
DB_NAME=assetmap
DB_USER=assetmap
REDIS_INSTANCE=assetmap-redis
DOCS_BUCKET="${PROJECT_ID}-assetmap-documents"
SA_API=assetmap-api
SA_AGENT=assetmap-agent
SA_WEB=assetmap-web
SA_DEPLOYER=assetmap-deployer
RUN_API=assetmap-api
RUN_WEB=assetmap-web
RUN_AGENT=assetmap-agent
LB_NAME=assetmap-lb
LB_IP=assetmap-ip
LB_CERT=assetmap-cert
ROUTER=assetmap-router
NAT=assetmap-nat

# Split topology (TOPOLOGY=split). Mirrors assetmap/backend/src/runtime/serviceMap.ts; the workflow
# "checks" job runs deploy/gcp/check-topology.ts, which fails if these lists drift from the map.
#   API services:  name:PG_POOL_MAX     -> Cloud Run service assetmap-svc-<name> (image backend-<name>)
#   Job groups:    group:service:PG_POOL_MAX -> Cloud Run worker pool assetmap-jobs-<group>
#                  (image backend-<service>, SERVICE=jobs:<group>)
# The edge is RUN_API (assetmap-api) with image backend-edge.
SPLIT_SERVICES="identity:6 accounts:8 spend:6 legacy:6 family:4 commerce:4"
SPLIT_JOB_GROUPS="identity-sweepers:identity:2 land-sync:accounts:3 accounts-jobs:accounts:3 spend-jobs:spend:3 legacy-jobs:legacy:3 family-jobs:family:3"
RUN_SVC_PREFIX=assetmap-svc
RUN_JOBS_PREFIX=assetmap-jobs

# On Windows (Git Bash) gcloud prints CRLF line endings; a stray \r would end up inside secrets
# such as DATABASE_URL. Strip it there; elsewhere (Cloud Shell, Linux, macOS) gcloud runs as is.
if command -v cygpath >/dev/null 2>&1; then
  gcloud() { command gcloud "$@" | tr -d '\r'; return "${PIPESTATUS[0]}"; }
fi
