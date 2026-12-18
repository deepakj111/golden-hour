#!/usr/bin/env bash
# Idempotent GCP infrastructure setup script for Golden Hour.
# Configures required APIs, least-privilege runtime service account (gh-run),
# dedicated Cloud Build service account (gh-build), Cloud Logging error metric,
# and Cloud Monitoring v3 server-error alert policy.

set -euo pipefail

PROJECT_ID="${GOOGLE_CLOUD_PROJECT:?Set GOOGLE_CLOUD_PROJECT to your GCP project ID}"
REGION="${CLOUD_RUN_REGION:-asia-south1}"
RUNTIME_SA_NAME="gh-run"
BUILD_SA_NAME="gh-build"
RUNTIME_SA_EMAIL="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
BUILD_SA_EMAIL="${BUILD_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

echo "==> Configuring Golden Hour infrastructure on project: ${PROJECT_ID} (${REGION})"

gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  aiplatform.googleapis.com \
  firestore.googleapis.com \
  logging.googleapis.com \
  monitoring.googleapis.com \
  --project="${PROJECT_ID}" \
  --quiet

# 1. Runtime Service Account (least privilege: Vertex AI + Firestore + Logs)
if ! gcloud iam service-accounts describe "${RUNTIME_SA_EMAIL}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  gcloud iam service-accounts create "${RUNTIME_SA_NAME}" \
    --display-name="Golden Hour Cloud Run Runtime" \
    --project="${PROJECT_ID}" \
    --quiet
fi

for ROLE in roles/aiplatform.user roles/datastore.user roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${RUNTIME_SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None \
    --quiet >/dev/null
done

# 2. Dedicated Build Service Account (avoids using default Compute Engine SA)
if ! gcloud iam service-accounts describe "${BUILD_SA_EMAIL}" --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  gcloud iam service-accounts create "${BUILD_SA_NAME}" \
    --display-name="Golden Hour Cloud Build Account" \
    --project="${PROJECT_ID}" \
    --quiet
fi

for ROLE in roles/run.builder roles/logging.logWriter roles/artifactregistry.writer roles/storage.objectUser; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${BUILD_SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None \
    --quiet >/dev/null
done

# 3. Log-based error counter metric for operational alerting (idempotent)
if ! gcloud logging metrics describe golden_hour_server_errors --project="${PROJECT_ID}" --quiet >/dev/null 2>&1; then
  gcloud logging metrics create golden_hour_server_errors \
    --description="Count of ERROR log entries emitted by Golden Hour Cloud Run service" \
    --log-filter='resource.type="cloud_run_revision" AND resource.labels.service_name="golden-hour" AND severity>=ERROR' \
    --project="${PROJECT_ID}" \
    --quiet
fi

# 4. Cloud Monitoring v3 alert policy over log-based error metric (GA REST API, zero alpha components needed)
ACCESS_TOKEN="$(gcloud auth print-access-token --quiet)"
FILTER_ENCODED='display_name%3D%22Golden%20Hour%20Server%20Errors%22'
EXISTING_POLICIES="$(curl -fsS -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  "https://monitoring.googleapis.com/v3/projects/${PROJECT_ID}/alertPolicies?filter=${FILTER_ENCODED}" || echo '{}')"

if ! printf '%s' "${EXISTING_POLICIES}" | grep -q '"Golden Hour Server Errors"'; then
  curl -fsS -X POST \
    -H "Authorization: Bearer ${ACCESS_TOKEN}" \
    -H "Content-Type: application/json" \
    "https://monitoring.googleapis.com/v3/projects/${PROJECT_ID}/alertPolicies" \
    -d '{
      "displayName": "Golden Hour Server Errors",
      "combiner": "OR",
      "conditions": [
        {
          "displayName": "Golden Hour ERROR log spikes (> 5 in 5 min)",
          "conditionThreshold": {
            "filter": "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/golden_hour_server_errors\"",
            "aggregations": [
              {
                "alignmentPeriod": "300s",
                "perSeriesAligner": "ALIGN_RATE"
              }
            ],
            "comparison": "COMPARISON_GT",
            "thresholdValue": 0.016,
            "duration": "0s"
          }
        }
      ],
      "alertStrategy": {
        "autoClose": "1800s"
      }
    }' >/dev/null
  echo "    Created Cloud Monitoring alert policy: Golden Hour Server Errors"
else
  echo "    Cloud Monitoring alert policy already exists: Golden Hour Server Errors"
fi

echo "==> Infrastructure setup complete."
echo "    Runtime SA : ${RUNTIME_SA_EMAIL}"
echo "    Build SA   : ${BUILD_SA_EMAIL}"
