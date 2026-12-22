// Pure data model: turns GitHub check runs posted by Konflux into a
// per-OCP matrix of build + integration-test cells. No DOM, no fetch, so it
// can be unit-tested with Node (see test/model.test.mjs).

export const RUN_LABEL = 'test.appstudio.openshift.io/run';
export const BUILD_REQUEST_ANNOTATION = 'build.appstudio.openshift.io/request';

// Columns that are always shown, even before any test has reported.
export const DEFAULT_COLUMNS = ['acceptance-tests-amd64', 'upgrade-tests-amd64'];

const KNOWN_COLUMNS = {
  'acceptance-tests-amd64': { label: 'Acceptance', order: 10 },
  'upgrade-tests-amd64': { label: 'Upgrade', order: 20 },
  'acceptance-tests-arm64': { label: 'Acceptance arm64', order: 30 },
  'upgrade-tests-arm64': { label: 'Upgrade arm64', order: 35 },
  'acceptance-tests-ginkgo': { label: 'Acceptance ginkgo', order: 40 },
  'enterprise-contract': { label: 'Enterprise Contract', order: 90 },
};

/** Stream descriptor for an operator branch: nightly, next, release-vX.Y.x */
export function streamFromBranch(branch) {
  const m = /^release-v(\d+)\.(\d+)\.x$/.exec(branch);
  if (m) {
    return { id: branch, branch, label: `${m[1]}.${m[2]}`, suffix: `${m[1]}-${m[2]}`, order: 1000 - Number(m[1]) * 100 - Number(m[2]) };
  }
  return { id: branch, branch, label: branch, suffix: branch, order: branch === 'nightly' ? 0 : 1 };
}

/** Pick stream branches out of `git/matching-refs/heads/release-v` refs. */
export function releaseBranchesFromRefs(refs, max) {
  return refs
    .map((r) => r.ref.replace(/^refs\/heads\//, ''))
    .filter((b) => /^release-v\d+\.\d+\.x$/.test(b))
    .sort((a, b) => streamFromBranch(a).order - streamFromBranch(b).order)
    .slice(0, max);
}

/**
 * Konflux build check run, e.g.
 *   "Konflux kflux-prd-rh02 / operator-1-23-index-4.22-on-push"
 */
export function parseBuildRun(name) {
  const m = /(?:^|\/\s*)((\S+)-index-(\d+)\.(\d+)-on-push)\s*$/.exec(name || '');
  if (!m) return null;
  return {
    ocp: `${m[3]}.${m[4]}`,
    pipeline: m[1],
    component: `${m[2]}-index-${m[3]}-${m[4]}`,
  };
}

/**
 * Konflux integration-test check run, e.g.
 *   "Red Hat Konflux / openshift-pipelines-index-4-22-1-23-acceptance-tests-amd64 / operator-1-23-index-4-22"
 */
export function parseTestRun(name) {
  const parts = (name || '').split(' / ').map((s) => s.trim());
  if (parts.length < 3) return null;
  const scenario = parts[parts.length - 2];
  const component = parts[parts.length - 1];
  const m = /^(.+?)-index-(\d+)-(\d+)-(\d+-\d+|next|nightly)-(.+)$/.exec(scenario);
  if (!m) return null;
  const [, prefix, maj, min, suffix, type] = m;
  return {
    ocp: `${maj}.${min}`,
    scenario,
    component,
    suffix,
    type,
    column: prefix === 'openshift-pipelines' ? type : `${prefix}:${type}`,
    application: `openshift-pipelines-index-${maj}-${min}-${suffix}`,
  };
}

export function columnMeta(key) {
  if (KNOWN_COLUMNS[key]) return { key, ...KNOWN_COLUMNS[key] };
  const [owner, type] = key.includes(':') ? key.split(':') : [null, key];
  const base = KNOWN_COLUMNS[type]?.label
    || type.replace(/-tests?/g, '').split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return { key, label: owner ? `${base} (${owner})` : base, order: owner ? 200 : 100 };
}

/** Snapshot name, from the integration-service summary text. */
export function snapshotFromRun(run) {
  const m = /\bsnapshot\s+([a-z0-9][a-z0-9.-]*[a-z0-9])\b/.exec(run?.output?.summary || '');
  return m ? m[1] : null;
}

/**
 * Status of one check run.
 * Optional Konflux scenarios always conclude "neutral"; the real result is
 * in output.title ("Failed", "Warning", "Success", ...).
 */
export function classifyRun(run, now = Date.now(), staleHours = 4) {
  if (run.status === 'queued' || run.status === 'pending' || run.status === 'waiting' || run.status === 'requested') return 'queued';
  if (run.status !== 'completed') {
    const started = Date.parse(run.started_at);
    if (started && now - started > staleHours * 3600e3) return 'stale';
    return 'running';
  }
  switch (run.conclusion) {
    case 'success': return 'pass';
    case 'failure':
    case 'timed_out':
    case 'startup_failure': return 'fail';
    case 'cancelled': return 'cancelled';
    case 'skipped': return 'skipped';
    case 'action_required': return 'warn';
    default: {
      const title = run.output?.title || '';
      const summary = run.output?.summary || '';
      for (const text of [title, summary]) {
        if (/fail|error/i.test(text)) return 'fail';
        if (/warn/i.test(text)) return 'warn';
        if (/cancel/i.test(text)) return 'cancelled';
        if (/succe|pass/i.test(text)) return 'pass';
      }
      return 'neutral';
    }
  }
}

export const STATUS = {
  pass: { label: 'Passed', tone: 'good' },
  fail: { label: 'Failed', tone: 'critical' },
  warn: { label: 'Warning', tone: 'warning' },
  running: { label: 'Running', tone: 'info' },
  queued: { label: 'Queued', tone: 'info' },
  stale: { label: 'Stuck?', tone: 'serious' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
  skipped: { label: 'Skipped', tone: 'muted' },
  neutral: { label: 'Neutral', tone: 'muted' },
  // Synthetic states for cells with no check run yet
  'wait-build': { label: 'Waiting for build', tone: 'none' },
  'blocked': { label: 'Not run', tone: 'none' },
  'pending': { label: 'Pending', tone: 'none' },
  'missing': { label: 'Not reported', tone: 'none' },
};

const ACTIVE = new Set(['running', 'queued']);
export const isActive = (s) => ACTIVE.has(s);
export const isProblem = (s) => s === 'fail' || s === 'stale' || s === 'cancelled';

function newestFirst(a, b) {
  const ta = Date.parse(a.started_at) || 0;
  const tb = Date.parse(b.started_at) || 0;
  return tb - ta || b.id - a.id;
}

function makeCell(attempts, now, staleHours, extra) {
  attempts.sort(newestFirst);
  const latest = attempts[0];
  return {
    ...extra,
    attempts: attempts.map((run) => ({ run, status: classifyRun(run, now, staleHours) })),
    latest,
    status: classifyRun(latest, now, staleHours),
    url: latest.details_url || latest.html_url,
  };
}

/**
 * Build the matrix for one commit.
 * @returns {{rows: Array, columns: Array, counts: object}}
 */
export function buildMatrix(runs, { now = Date.now(), staleHours = 4, commitTime = null, suffix = null, hiddenTypes = [] } = {}) {
  const hidden = new Set(hiddenTypes);
  const rows = new Map();
  const row = (ocp) => {
    if (!rows.has(ocp)) rows.set(ocp, { ocp, build: null, tests: {}, application: null, component: null });
    return rows.get(ocp);
  };
  const buildAttempts = new Map();
  const testAttempts = new Map();
  const columns = new Set(DEFAULT_COLUMNS);

  for (const run of runs) {
    const b = parseBuildRun(run.name);
    if (b) {
      const r = row(b.ocp);
      r.component = r.component || b.component;
      if (!buildAttempts.has(b.ocp)) buildAttempts.set(b.ocp, { meta: b, runs: [] });
      buildAttempts.get(b.ocp).runs.push(run);
      continue;
    }
    const t = parseTestRun(run.name);
    if (t && (!suffix || t.suffix === suffix) && !hidden.has(t.type)) {
      const r = row(t.ocp);
      r.application = t.application;
      r.component = r.component || t.component;
      columns.add(t.column);
      const key = `${t.ocp}|${t.column}`;
      if (!testAttempts.has(key)) testAttempts.set(key, { meta: t, runs: [] });
      testAttempts.get(key).runs.push(run);
    }
  }

  for (const [ocp, { meta, runs: list }] of buildAttempts) {
    row(ocp).build = makeCell(list, now, staleHours, { kind: 'build', component: meta.component, pipeline: meta.pipeline });
  }
  for (const [key, { meta, runs: list }] of testAttempts) {
    const [ocp, column] = key.split('|');
    row(ocp).tests[column] = makeCell(list, now, staleHours, {
      kind: 'test',
      scenario: meta.scenario,
      application: meta.application,
      component: meta.component,
      snapshot: null,
    });
    const cell = row(ocp).tests[column];
    // Snapshot of the newest attempt that names one (reruns reuse it).
    cell.snapshot = cell.attempts.map((a) => snapshotFromRun(a.run)).find(Boolean) || null;
  }

  const cols = [...columns].map(columnMeta).sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));

  // Fill placeholders for tests that have not reported yet.
  const ageH = commitTime ? (now - Date.parse(commitTime)) / 3600e3 : 0;
  for (const r of rows.values()) {
    if (!r.application && suffix) r.application = `openshift-pipelines-index-${r.ocp.replace('.', '-')}-${suffix}`;
    for (const c of cols) {
      if (r.tests[c.key]) continue;
      let status = 'pending';
      if (!r.build || isActive(r.build.status)) status = 'wait-build';
      else if (r.build.status !== 'pass') status = 'blocked';
      else if (ageH > 6) status = 'missing';
      r.tests[c.key] = { kind: 'placeholder', status, attempts: [] };
    }
  }

  const sorted = [...rows.values()].sort((a, b) => {
    const [am, an] = a.ocp.split('.').map(Number);
    const [bm, bn] = b.ocp.split('.').map(Number);
    return am - bm || an - bn;
  });

  return { rows: sorted, columns: cols, counts: countCells(sorted) };
}

export function countCells(rows) {
  const counts = { pass: 0, fail: 0, warn: 0, active: 0, other: 0, buildsDone: 0, builds: 0, total: 0 };
  for (const r of rows) {
    if (r.build) {
      counts.builds++;
      if (!isActive(r.build.status)) counts.buildsDone++;
      if (r.build.status === 'fail' || r.build.status === 'cancelled') counts.fail++;
    }
    for (const cell of Object.values(r.tests)) {
      if (cell.kind === 'placeholder') continue;
      counts.total++;
      if (cell.status === 'pass') counts.pass++;
      else if (cell.status === 'fail' || cell.status === 'stale') counts.fail++;
      else if (cell.status === 'warn') counts.warn++;
      else if (isActive(cell.status)) counts.active++;
      else counts.other++;
    }
  }
  return counts;
}

/** Overall tone of a stream for its tab dot. */
export function streamTone(counts) {
  if (!counts) return 'none';
  if (counts.fail) return 'critical';
  if (counts.active || counts.buildsDone < counts.builds) return 'info';
  if (counts.warn) return 'warning';
  if (counts.pass) return 'good';
  return 'none';
}

/**
 * `oc` command that reruns one cell. A test rerun labels the Snapshot with the
 * scenario name, exactly like the Konflux UI "Rerun" action; only that one
 * scenario reruns. No --overwrite: it must not clobber another pending rerun.
 */
export function rerunCommand(cell, namespace, sha = null) {
  if (cell.kind === 'build') {
    return `oc annotate component ${cell.component} -n ${namespace} ${BUILD_REQUEST_ANNOTATION}=trigger-pac-build --overwrite`;
  }
  if (cell.kind !== 'test') return null;
  if (cell.snapshot) {
    return `oc label snapshot ${cell.snapshot} -n ${namespace} ${RUN_LABEL}=${cell.scenario}`;
  }
  if (sha) {
    const sel = `appstudio.openshift.io/application=${cell.application},pac.test.appstudio.openshift.io/sha=${sha}`;
    return `oc label -n ${namespace} $(oc get snapshot -n ${namespace} -l ${sel} --sort-by=.metadata.creationTimestamp -o name | tail -1) ${RUN_LABEL}=${cell.scenario}`;
  }
  return null;
}

/** Label selector to find the push Snapshot of an application for a commit. */
export function snapshotSelector(application, sha) {
  return [
    `appstudio.openshift.io/application=${application}`,
    `pac.test.appstudio.openshift.io/sha=${sha}`,
    'pac.test.appstudio.openshift.io/event-type=push',
  ].join(',');
}

export function formatDuration(ms) {
  if (!(ms >= 0)) return '';
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

export function runDuration(run, now = Date.now()) {
  const s = Date.parse(run.started_at);
  if (!s) return null;
  const e = run.completed_at ? Date.parse(run.completed_at) : now;
  return e - s;
}

export function timeAgo(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!t) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
