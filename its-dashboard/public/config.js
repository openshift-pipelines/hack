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
  // Called directly from the browser only in local mode (page served from
  // localhost): the cluster's CORS policy only allows localhost origins.
  konfluxAPI: 'https://api.kflux-prd-rh02.0fk9.p1.openshiftapps.com:6443',

  // Auto-refresh interval (seconds). Unauthenticated GitHub API = 60 req/h,
  // so the interval is longer without a token.
  refreshSeconds: { withToken: 60, anonymous: 180 },
  // A test still "in progress" after this many hours is flagged as stuck.
  staleHours: 4,
  // Scenario types (suffix after the application name) left off the dashboard.
  hiddenTestTypes: ['enterprise-contract'],
};
