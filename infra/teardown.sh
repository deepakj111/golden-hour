#!/usr/bin/env bash
# Teardown script for Golden Hour Cloud Run resources after async judging concludes.
# Does NOT delete Firestore data or modify project billing.

set -euo pipefail

PROJECT_ID="${GOOGLE_CLOUD_PROJECT:?Set GOOGLE_CLOUD_PROJECT to your GCP project ID}"
REGION="${CLOUD_RUN_REGION:-asia-south1}"
SERVICE_NAME="golden-hour"

echo "==> Deleting Cloud Run service ${SERVICE_NAME} in ${REGION} (project: ${PROJECT_ID})"
gcloud run services delete "${SERVICE_NAME}" \
  --region="${REGION}" \
  --project="${PROJECT_ID}" \
  --quiet || true

echo "==> Removing Cloud Monitoring v3 alert policy (if present)"
ACCESS_TOKEN="$(gcloud auth print-access-token --quiet || true)"
if [ -n "${ACCESS_TOKEN}" ]; then
  FILTER_ENCODED='display_name%3D%22Golden%20Hour%20Server%20Errors%22'
  POLICY_NAMES="$(curl -fsS -H "Authorization: Bearer ${ACCESS_TOKEN}" \
    "https://monitoring.googleapis.com/v3/projects/${PROJECT_ID}/alertPolicies?filter=${FILTER_ENCODED}" \
    | grep -oE "projects/${PROJECT_ID}/alertPolicies/[0-9]+" || true)"
  for PNAME in ${POLICY_NAMES}; do
    curl -fsS -X DELETE -H "Authorization: Bearer ${ACCESS_TOKEN}" \
      "https://monitoring.googleapis.com/v3/${PNAME}" >/dev/null || true
  done
fi

echo "==> Removing log-based metric golden_hour_server_errors (if present)"
gcloud logging metrics delete golden_hour_server_errors \
  --project="${PROJECT_ID}" \
  --quiet || true

echo "==> Teardown finished (Firestore collections preserved intentionally)."
