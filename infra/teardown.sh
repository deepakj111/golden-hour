#!/usr/bin/env bash
# Teardown script for Golden Hour Cloud Run resources after async judging concludes.
# Does NOT delete Firestore data or modify project billing.

set -euo pipefail

PROJECT_ID="${GOOGLE_CLOUD_PROJECT:-project-cc45e82a-de82-446a-831}"
REGION="${CLOUD_RUN_REGION:-asia-south1}"
SERVICE_NAME="golden-hour"

echo "==> Deleting Cloud Run service ${SERVICE_NAME} in ${REGION} (project: ${PROJECT_ID})"
gcloud run services delete "${SERVICE_NAME}" \
  --region="${REGION}" \
  --project="${PROJECT_ID}" \
  --quiet || true

echo "==> Removing log-based metric golden_hour_server_errors (if present)"
gcloud logging metrics delete golden_hour_server_errors \
  --project="${PROJECT_ID}" \
  --quiet || true

echo "==> Teardown finished (Firestore collections preserved intentionally)."
