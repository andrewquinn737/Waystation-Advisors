#!/bin/bash
# Deploys the five mailbox functions that carry Google sign-in. Usage: deploy_google_signin.sh live|test
# Uses your own Supabase login (run `npx supabase login` once). Keeps each function's current JWT setting.
set -euo pipefail
case "${1:-}" in live) REF=jabjrhkhnbabfihodqie;; test) REF=aglqusdpkwdidoiaavub;; *) echo "usage: $0 live|test"; exit 1;; esac
cd "$(dirname "$0")/../dealflow-app"
[ -f supabase/functions/_shared/googleOauth.ts ] || { echo "Switch to the google-mailbox-signin branch first."; exit 1; }
for f in email-send email-live email-account-manage; do npx --yes supabase functions deploy "$f" --project-ref "$REF" --use-api; done
for f in email-sync mailbox-admin; do npx --yes supabase functions deploy "$f" --project-ref "$REF" --use-api --no-verify-jwt; done
echo "Deployed all five to $1."
