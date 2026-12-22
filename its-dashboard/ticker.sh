#!/usr/bin/env bash
# Run the dashboard workflows on a fixed cadence, one at a time:
#   its-dashboard.yaml       every ITS_EVERY_MINUTES (5)
#   component-monitor.yaml   every CM_EVERY_MINUTES (15)
# for DURATION_MINUTES, then exit. Each run is started with workflow_dispatch
# and waited for before the next one starts, so the two never queue behind
# each other on the shared "pages" lock.
#
# GitHub's own cron is unreliable at these intervals (the */5 schedule fired
# once in 10 hours), so the Dashboard Ticker workflow runs this loop.
#
# Needs: gh, GH_TOKEN (actions: write) and GH_REPO (owner/repo).
# Optional: REF (default main), DRY_RUN=1 (print instead of starting runs).
#   DURATION_MINUTES=6 DRY_RUN=1 GH_REPO=openshift-pipelines/hack its-dashboard/ticker.sh
set -uo pipefail

: "${GH_REPO:?set GH_REPO=owner/repo}"
ref=${REF:-main}
its_every=$(( ${ITS_EVERY_MINUTES:-5} * 60 ))
cm_every=$(( ${CM_EVERY_MINUTES:-15} * 60 ))
end=$(( $(date +%s) + ${DURATION_MINUTES:-330} * 60 ))

log() { echo "$(date -u +%H:%M:%S) $*"; }

# Start a workflow run and wait (up to 30 min) until it completes.
run_and_wait() {
  local wf=$1 since out id='' state=''
  if [ -n "${DRY_RUN:-}" ]; then log "would run $wf"; return; fi
  since=$(date -u -d '-30 seconds' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-30S +%Y-%m-%dT%H:%M:%SZ)
  if ! out=$(gh workflow run "$wf" --ref "$ref" 2>&1); then
    echo "::warning::could not start $wf: $out"
    return
  fi
  # Newer gh prints the run URL; otherwise find the run we just started.
  id=$(sed -n 's|.*/actions/runs/\([0-9][0-9]*\).*|\1|p' <<<"$out" | head -1)
  for _ in $(seq 1 24); do
    [ -n "$id" ] && break
    sleep 5
    id=$(gh run list --workflow "$wf" --event workflow_dispatch --created ">=$since" \
      --limit 1 --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null)
  done
  if [ -z "$id" ]; then echo "::warning::started $wf but could not find the run"; return; fi
  for _ in $(seq 1 90); do
    sleep 20
    state=$(gh run view "$id" --json status,conclusion --jq '.status + " " + .conclusion' 2>/dev/null)
    case $state in completed*) break ;; esac
  done
  log "$wf: ${state:-unknown} https://github.com/$GH_REPO/actions/runs/$id"
  case $state in "completed success") ;; *) echo "::warning::$wf run $id: ${state:-unknown}" ;; esac
}

next=$(date +%s)
last_cm=0
while :; do
  now=$(date +%s)
  [ "$now" -ge "$end" ] && break
  if [ "$now" -lt "$next" ]; then
    sleep $(( (next < end ? next : end) - now ))
    continue
  fi
  slot=$next
  run_and_wait its-dashboard.yaml
  if [ $(( slot - last_cm )) -ge "$cm_every" ]; then
    run_and_wait component-monitor.yaml
    last_cm=$slot
  fi
  # Next slot on the original grid; skip slots a long run overran.
  while [ "$next" -le "$(date +%s)" ]; do next=$(( next + its_every )); done
done
log "done"
