// Component Monitor data model: turns component-monitor/data.json (written by
// component-monitor/generate_data.py) into per-image / per-repo / per-release
// states. Pure functions, no DOM, tested in test/components-model.test.mjs.

/** nightly, next, then releases newest first (same order as ITS streams). */
export function releaseOrder(keys) {
  const rank = (k) => (k === 'nightly' ? [0, 0, 0] : k === 'next' ? [1, 0, 0] : [2, ...k.split('.').map((n) => -Number(n))]);
  return [...keys].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
  });
}

/** Build state of one image -> pass | fail | warn | running | stale | cancelled | none */
export function buildState(img, now = Date.now(), staleHours = 4) {
  switch (img.conclusion) {
    case 'success': return 'pass';
    case 'failure': return 'fail';
    case 'warning': return 'warn';
    case 'cancelled': return 'cancelled';
    case 'running': {
      const started = Date.parse(img.build_started_at);
      return started && now - started > staleHours * 3600e3 ? 'stale' : 'running';
    }
    default: return 'none';
  }
}

/** Enterprise Contract state of one image -> pass | fail | warn | running | cancelled | none */
export function ecState(img) {
  return { success: 'pass', failure: 'fail', warning: 'warn', running: 'running', cancelled: 'cancelled' }[img.ec_status] || 'none';
}

/**
 * What goes into the operator, for one image:
 *   current  operator's project.yaml has the digest Konflux last built
 *   behind   a newer build exists than the one in project.yaml
 *   missing  image not referenced in project.yaml
 *   unknown  in project.yaml, but no built digest to compare with
 */
export function operatorState(img) {
  if (!img.project_yaml_digest) return 'missing';
  if (!img.konflux_image_digest) return 'unknown';
  return img.project_yaml_digest === img.konflux_image_digest ? 'current' : 'behind';
}

/** Source sync of a repo -> in-sync | out-of-sync | downstream-only | no-branch | unknown */
export function syncState(repo) {
  if (repo.branch_exists === false) return 'no-branch';
  if (!repo.upstream_repo) return 'downstream-only';
  if (!repo.upstream_sha || !repo.head_sha) return 'unknown';
  return repo.in_sync ? 'in-sync' : 'out-of-sync';
}

const SEVERITY = { fail: 5, stale: 4, cancelled: 3, warn: 2, running: 1, pass: 0, none: -1 };
const worst = (states) => states.reduce((w, s) => ((SEVERITY[s] ?? -1) > (SEVERITY[w] ?? -1) ? s : w), 'none');

function tally(states) {
  const t = {};
  for (const s of states) t[s] = (t[s] || 0) + 1;
  return t;
}

/** Everything the view needs about one repo. */
export function summarizeRepo(repo, now = Date.now(), staleHours = 4) {
  const images = (repo.component_builds || []).map((img) => ({
    ...img,
    build: buildState(img, now, staleHours),
    ec: ecState(img),
    operator: operatorState(img),
  }));
  const sync = syncState(repo);
  const build = tally(images.map((i) => i.build));
  const ec = tally(images.map((i) => i.ec));
  const operator = tally(images.map((i) => i.operator));
  const behindWithoutPr = images.filter((i) => i.operator === 'behind' && !i.update_pr).length;
  const versionWarning = repo.comp_yaml_match === false;
  const active = sync !== 'no-branch';
  return {
    repo,
    images,
    sync,
    active,
    versionWarning,
    build: { worst: worst(images.map((i) => i.build)), counts: build },
    ec: { worst: worst(images.map((i) => i.ec)), counts: ec },
    operator: { counts: operator, behindWithoutPr, prs: images.filter((i) => i.update_pr).length },
    // Needs attention: something failed, is stuck, drifted from upstream, or a
    // newer build isn't on its way into the operator (behind and no update PR).
    attention: active && (
      sync === 'out-of-sync'
      || (build.fail || 0) + (build.stale || 0) > 0
      || (ec.fail || 0) > 0
      || behindWithoutPr > 0
      || versionWarning
    ),
  };
}

/** Counts for a release tile / header. */
export function summarizeRelease(release, now = Date.now(), staleHours = 4) {
  const repos = (release.components || []).map((r) => summarizeRepo(r, now, staleHours));
  const active = repos.filter((r) => r.active);
  const sum = (f) => active.reduce((n, r) => n + f(r), 0);
  const counts = {
    repos: active.length,
    images: sum((r) => r.images.length),
    outOfSync: active.filter((r) => r.sync === 'out-of-sync').length,
    buildFailed: sum((r) => r.build.counts.fail || 0),
    buildStuck: sum((r) => r.build.counts.stale || 0),
    building: sum((r) => r.build.counts.running || 0),
    ecFailed: sum((r) => r.ec.counts.fail || 0),
    behind: sum((r) => r.operator.counts.behind || 0),
    behindWithoutPr: sum((r) => r.operator.behindWithoutPr),
    current: sum((r) => r.operator.counts.current || 0),
    attention: active.filter((r) => r.attention).length,
  };
  return { repos, counts, tone: releaseTone(counts) };
}

export function releaseTone(c) {
  if (c.buildFailed || c.buildStuck || c.ecFailed) return 'critical';
  if (c.outOfSync || c.behindWithoutPr) return 'warning';
  if (c.building) return 'info';
  return c.repos ? 'good' : 'none';
}

export const OPERATOR_STATUS = {
  current: { label: 'Current', tone: 'good', icon: 'pass' },
  behind: { label: 'Behind', tone: 'warning', icon: 'warn' },
  missing: { label: 'Not in operator', tone: 'muted', icon: 'blocked' },
  unknown: { label: 'No build info', tone: 'none', icon: 'pending' },
};

export const SYNC_STATUS = {
  'in-sync': { label: 'In sync', tone: 'good', icon: 'pass' },
  'out-of-sync': { label: 'Out of sync', tone: 'warning', icon: 'warn' },
  'downstream-only': { label: 'Downstream only', tone: 'muted', icon: 'blocked' },
  'no-branch': { label: 'No branch', tone: 'none', icon: 'blocked' },
  unknown: { label: 'Unknown', tone: 'none', icon: 'pending' },
};

export const shortDigest = (d) => (d ? d.replace(/^sha256:/, '').slice(0, 12) : '');

/** Case-insensitive match on repo name, upstream/downstream repo or image name. */
export function matchesSearch(summary, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const r = summary.repo;
  return [r.name, r.upstream_repo, r.downstream_repo, ...summary.images.map((i) => `${i.component} ${i.image_name}`)]
    .some((s) => (s || '').toLowerCase().includes(needle));
}
