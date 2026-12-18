#!/usr/bin/env bash
# Idempotent GCP infrastructure setup script for Golden Hour.
# Configures required APIs, least-privilege runtime service account (gh-run),
# dedicated Cloud Build service account (gh-build), and Cloud Logging error alert metric.

set -euo pipefail

PROJECT_ID="${GOOGLE_CLOUD_PROJECT:-project-cc45e82a-de82-446a-831}"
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
if ! gcloud iam service-accounts describe "${RUNTIME_SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud iam service-accounts create "${RUNTIME_SA_NAME}" \
    --display-name="Golden Hour Cloud Run Runtime" \
    --project="${PROJECT_ID}"
fi

for ROLE in roles/aiplatform.user roles/datastore.user roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${RUNTIME_SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None \
    --quiet >/dev/null
done

# 2. Dedicated Build Service Account (avoids using default Compute Engine SA)
if ! gcloud iam service-accounts describe "${BUILD_SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud iam service-accounts create "${BUILD_SA_NAME}" \
    --display-name="Golden Hour Cloud Build Account" \
    --project="${PROJECT_ID}"
fi

for ROLE in roles/run.builder roles/logging.logWriter roles/artifactregistry.writer roles/storage.objectUser; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${BUILD_SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None \
    --quiet >/dev/null
done

# 3. Log-based error counter metric for operational alerting (idempotent)
if ! gcloud logging metrics describe golden_hour_server_errors --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud logging metrics create golden_hour_server_errors \
    --description="Count of ERROR log entries emitted by Golden Hour Cloud Run service" \
    --log-filter='resource.type="cloud_run_revision" AND resource.labels.service_name="golden-hour" AND severity>=ERROR' \
    --project="${PROJECT_ID}"
fi

echo "==> Infrastructure setup complete."
echo "    Runtime SA : ${RUNTIME_SA_EMAIL}"
echo "    Build SA   : ${BUILD_SA_EMAIL}"
