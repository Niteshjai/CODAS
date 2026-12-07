#!/usr/bin/env bash
# Store backend settings in Secret Manager and attach them to the Cloud Run backend (topology all: assetmap-api;
# split: the six services and six job pools, never the edge) and, for the keys it uses, the agent
# worker pool. Use it for integration keys, and to replace generated
# secrets with existing ones (e.g. Azure's ENCRYPTION_KEY when moving existing users).
#
#   ./push-secrets.sh backend.secrets.env
#
# The file holds KEY=VALUE lines (same format as backend/.env; # comments and blank lines are
# skipped; surrounding quotes are removed; write multi-line PEM keys on one line with \n).
# Name it *.secrets.env so .gitignore keeps it out of git, and delete it when you are done.
# Each run adds a new secret version and rolls a new revision so the values take effect.
set -euo pipefail
cd "$(dirname "$0")"
FILE=${1:?usage: ./push-secrets.sh <file.secrets.env>}
[ -f "$FILE" ] || { echo "No such file: $FILE"; exit 1; }
# shellcheck disable=SC1091
source config.env
: "${PROJECT_ID:?}" "${REGION:?}"
source ./names.sh
TOPOLOGY=${TOPOLOGY:-all}
gcloud config set project "$PROJECT_ID" --quiet >/dev/null

# Keys the agent worker reads (it never makes integration calls itself)
AGENT_KEYS=" DATABASE_URL REDIS_URL ENCRYPTION_KEY INTERNAL_SERVICE_SECRET ANTHROPIC_API_KEY ANTHROPIC_MODEL ANTHROPIC_ENRICH_MODEL "
# Non-secret settings that must stay plain env vars set by setup.sh
REFUSE=" NODE_ENV SERVICE PORT RUN_BACKGROUND_JOBS FRONTEND_URL TRUST_PROXY_HOPS GCS_BUCKET_DOCUMENTS MOCK_MODE ENABLE_DEV_LOGIN "

api_map=(); agent_map=()
while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  [[ -z "${line// }" || "$line" =~ ^[[:space:]]*# ]] && continue
  key=${line%%=*}; key=${key// /}; value=${line#*=}
  [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "skip: bad key '$key'"; continue; }
  if [[ "$REFUSE" == *" $key "* ]]; then echo "skip: $key is managed by setup.sh"; continue; fi
  [ -z "$value" ] && { echo "skip: $key is empty"; continue; }
  if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi

  if ! gcloud secrets describe "$key" >/dev/null 2>&1; then
    gcloud secrets create "$key" --replication-policy=user-managed --locations="$REGION" --quiet >/dev/null
  fi
  printf '%s' "$value" | gcloud secrets versions add "$key" --data-file=- --quiet >/dev/null
  echo "stored: $key"
  # Split: every service and the agent worker use their own DATABASE_URL_<SERVICE> login (setup.sh),
  # so the owner login's DATABASE_URL is stored but never attached to them.
  if [ "$TOPOLOGY" = split ] && [ "$key" = DATABASE_URL ]; then echo "  (split: not attached to any service)"; continue; fi
  api_map+=("$key=$key:latest")
  if [[ "$AGENT_KEYS" == *" $key "* ]]; then
    gcloud secrets add-iam-policy-binding "$key" \
      --member="serviceAccount:$SA_AGENT@$PROJECT_ID.iam.gserviceaccount.com" \
      --role=roles/secretmanager.secretAccessor --quiet >/dev/null
    agent_map+=("$key=$key:latest")
  fi
done < "$FILE"

[ ${#api_map[@]} -eq 0 ] && { echo "Nothing to push."; exit 0; }
join() { local IFS=,; echo "$*"; }
if [ "$TOPOLOGY" = split ]; then
  # The edge holds no secrets; the six services and the six job pools take every value
  for entry in $SPLIT_SERVICES; do
    echo "Rolling $RUN_SVC_PREFIX-${entry%%:*}..."
    gcloud run services update "$RUN_SVC_PREFIX-${entry%%:*}" --region "$REGION" --update-secrets="$(join "${api_map[@]}")" --quiet
  done
  for entry in $SPLIT_JOB_GROUPS; do
    echo "Rolling $RUN_JOBS_PREFIX-${entry%%:*}..."
    gcloud run worker-pools update "$RUN_JOBS_PREFIX-${entry%%:*}" --region "$REGION" --update-secrets="$(join "${api_map[@]}")" --quiet
  done
else
  echo "Rolling $RUN_API with the new values..."
  gcloud run services update "$RUN_API" --region "$REGION" --update-secrets="$(join "${api_map[@]}")" --quiet
fi
if [ ${#agent_map[@]} -gt 0 ]; then
  echo "Rolling $RUN_AGENT..."
  gcloud run worker-pools update "$RUN_AGENT" --region "$REGION" --update-secrets="$(join "${agent_map[@]}")" --quiet
fi
echo "Done."
