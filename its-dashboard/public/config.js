// Edit this file to point the dashboard at a different repo / tenant.
export const CONFIG = {
  // Repo whose index commits trigger the Konflux builds + integration tests.
  operatorRepo: 'openshift-pipelines/operator',
  // Commits touching this path rebuild the index images (catalog updates,
  // placeholder bumps, retrigger commits).
  indexPath: '.konflux/olm-catalog/index',
  // Always-on streams, shown before the release branches.
  fixedStreams: ['nightly', 'next'],
  // Newest N release-vX.Y.x branches to show.
  maxReleaseStreams: 4,
  // Index commits listed in each stream's commit picker.
  commitsPerStream: 10,

  namespace: 'tekton-ecosystem-tenant',
  konfluxUI: 'https://konflux-ui.apps.kflux-prd-rh02.0fk9.p1.openshiftapps.com',

  // Default mode: the page reads its-data.json, a snapshot published every
  // 5 minutes by this workflow (with the workflow's GITHUB_TOKEN). "Refresh
  // now" links to it so anyone can run it on demand.
  dataWorkflow: { repo: 'openshift-pipelines/hack', file: 'its-dashboard.yaml' },
  dataFile: 'its-data.json',
  // Commits per stream whose check runs are in the snapshot (the commit picker
  // lists more; older ones need live mode).
  snapshotCommitsWithRuns: 3,
  // How often the page re-reads the snapshot / polls GitHub in live mode (s).
  refreshSeconds: { snapshot: 60, live: 60 },
  // Warn when the snapshot is older than this (scheduled runs can lag).
  staleSnapshotMinutes: 20,
  // A test still "in progress" after this many hours is flagged as stuck.
  staleHours: 4,
  // Tasks that only report that other tasks failed (they always fail along
  // with them). Hidden from a failed cell's cause unless nothing else failed.
  summaryTasks: ['verify-e2e-tests-status'],
  // Scenario types (suffix after the application name) left off the dashboard.
  hiddenTestTypes: ['enterprise-contract'],
};
