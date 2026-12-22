// Pure data model: turns GitHub check runs posted by Konflux into a
// per-OCP matrix of build + integration-test cells. No DOM, no fetch, so it
// can be unit-tested with Node (see test/model.test.mjs).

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

const OK_TASK = /^(succeeded|completed|skipped|running|pending|started)$/i;

/**
 * Failed pipeline tasks from a Konflux check run's output text, in table order
 * (the first one is usually the cause). Two formats:
 *   integration tests: | <a href=".../logs/<task>"><task></a> | 10m20s | suite | :x: Reason: StepFailed | ...
 *   builds (PaC):      <td>🔴 Failed</td><td>8 minutes</td><td>[<task>](.../logs/<task>)</td>
 * Returns [{ name, url, reason, duration }].
 */
export function failedTasksFromText(text) {
  if (!text) return [];
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^\|\s*<a href="([^"]+)">([^<]+)<\/a>\s*\|\s*([^|]*)\|[^|]*\|\s*([^|]*)\|/.exec(line);
    if (!m) continue;
    const reason = (/Reason:\s*([A-Za-z]+)/.exec(m[4]) || [])[1] || '';
    if (reason && !OK_TASK.test(reason)) out.push({ name: m[2].trim(), url: m[1], reason, duration: m[3].trim() });
  }
  const html = /<td>([^<]*)<\/td>\s*<td>([^<]*)<\/td>\s*<td>\s*\[([^\]]+)\]\(([^)\s]+)\)/g;
  let h;
  while ((h = html.exec(text))) {
    const status = h[1].replace(/[^A-Za-z ]/g, '').trim();
    if (status && !OK_TASK.test(status)) out.push({ name: h[3].trim(), url: h[4], reason: status, duration: h[2].trim() });
  }
  return out;
}

/**
 * What to show for a failed cell's tasks:
 *   causes  failed tasks without the summary tasks (unless only those failed),
 *           repeats grouped: [{ name, url, reason, duration, count }]
 *   label   one short line, e.g. "release-tests: tls · pac · metrics" or "build-images ×4"
 *   more    causes not named in the label
 */
export function summarizeFailedTasks(tasks, { summaryTasks = [], maxShown = 3 } = {}) {
  if (!tasks?.length) return { causes: [], label: '', more: 0 };
  const summary = new Set(summaryTasks);
  const real = tasks.filter((t) => !summary.has(t.name));
  const grouped = [];
  for (const t of real.length ? real : tasks) {
    const g = grouped.find((x) => x.name === t.name);
    if (g) g.count++;
    else grouped.push({ ...t, count: 1 });
  }
  const shown = grouped.slice(0, maxShown);
  const names = shown.map((t) => t.name);
  let prefix = '';
  if (names.length > 1) {
    let p = names[0];
    for (const n of names.slice(1)) while (!n.startsWith(p)) p = p.slice(0, -1);
    prefix = p.slice(0, p.lastIndexOf('-') + 1);
    if (prefix.length < 4 || names.some((n) => n.length === prefix.length)) prefix = '';
  }
  const part = (t) => `${t.name.slice(prefix.length)}${t.count > 1 ? ` ×${t.count}` : ''}`;
  const label = (prefix ? `${prefix.slice(0, -1)}: ` : '') + shown.map(part).join(' · ');
  return { causes: grouped, label, more: grouped.length - shown.length };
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
    failedTasks: latest.failed_tasks || failedTasksFromText(latest.output?.text),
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
    });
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

/** Count keys, shared by countCells and the "All streams" totals. */
export const COUNT_KEYS = ['pass', 'fail', 'warn', 'active', 'other', 'buildsDone', 'builds', 'total', 'reruns', 'rerunTests', 'buildReruns'];

/**
 * Status counts for one commit. Reruns: every attempt after the first on the
 * same commit (Konflux posts a new check run per rerun or re-triggered build).
 *   reruns      extra test attempts, summed over all scenarios
 *   rerunTests  scenarios that needed more than one attempt
 *   buildReruns extra index-build attempts
 */
export function countCells(rows) {
  const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0]));
  counts.mostAttempts = null; // { ocp, column, attempts } of the most re-run scenario
  for (const r of rows) {
    if (r.build) {
      counts.builds++;
      if (!isActive(r.build.status)) counts.buildsDone++;
      if (r.build.status === 'fail' || r.build.status === 'cancelled') counts.fail++;
      counts.buildReruns += r.build.attempts.length - 1;
    }
    for (const [column, cell] of Object.entries(r.tests)) {
      if (cell.kind === 'placeholder') continue;
      counts.total++;
      if (cell.attempts.length > 1) {
        counts.reruns += cell.attempts.length - 1;
        counts.rerunTests++;
        if (!counts.mostAttempts || cell.attempts.length > counts.mostAttempts.attempts) {
          counts.mostAttempts = { ocp: r.ocp, column, attempts: cell.attempts.length };
        }
      }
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
 * Konflux UI page of a pipeline run, in the application-scoped form
 * (/ns/<ns>/applications/<app>/pipelineruns/<run>). That page has
 * Actions -> Rerun, which reruns only this scenario on the same snapshot.
 * Falls back to the given URL when it doesn't name a pipeline run.
 */
export function konfluxRunUrl(url, application, { konfluxUI, namespace }) {
  const name = /\/pipelineruns?\/([^/?#]+)/.exec(url || '')?.[1];
  if (!name || !application) return url || null;
  return `${konfluxUI}/ns/${namespace}/applications/${application}/pipelineruns/${name}`;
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

// ---------------------------------------------------------------------------
// Test profile: what each scenario runs against. Mirrors the rules in the
// operator's .konflux/tekton/{acceptance,upgrade}-test[-ginkgo]-pipeline.yaml
// (task extract-ocp-version and, for upgrades, derive-channels).
// ---------------------------------------------------------------------------

/** versions.current / previous / channel from the operator's project.yaml text. */
export function parseOperatorVersions(text) {
  const block = /^versions:[ \t]*\r?\n((?:[ \t]+.*\r?\n?)+)/m.exec(text || '');
  if (!block) return null;
  const get = (k) => (new RegExp(`^[ \\t]+${k}:[ \\t]*["']?([^\\s"'#]+)`, 'm').exec(block[1]) || [])[1] || null;
  const current = get('current');
  return current ? { current, previous: get('previous'), channel: get('channel') } : null;
}

const minorOf = (v) => (/^(\d+)\.(\d+)/.exec(v || '') || []).slice(1, 3).join('.');

/**
 * Cluster shape and upgrade path of one scenario on one OCP version.
 *   arch     odd OCP minor -> arm64, even -> amd64; the OCP 5.x *-arm64
 *            scenario forces arm64 (CLUSTER_ARCH_OVERRIDE)
 *   fips     on for OCP minors <= 20 (the pipelines only look at the minor);
 *            off for that forced arm64 shape (FIPS_OVERRIDE=false)
 *   upgrade  (upgrade scenarios) even OCP minor: minor upgrade from the
 *            previous channel; odd: z-stream within the channel when it has a
 *            released head (project.yaml previous is the same minor), else
 *            minor. Only release-vX.Y.x streams have a derivable source;
 *            next/nightly need PRE_UPGRADE_CHANNEL set on the scenario.
 */
export function testProfile(ocp, column, { versions = null, release = false } = {}) {
  const [maj, min] = ocp.split('.').map(Number);
  const forced = maj >= 5 && /-arm64$/.test(column);
  const arch = forced || min % 2 === 1 ? 'arm64' : 'amd64';
  const profile = { arch, archForced: forced, fips: !forced && min <= 20 };
  if (!/^upgrade-tests/.test(column)) return profile;
  const cur = versions?.current;
  const curMinor = minorOf(cur);
  if (!release) {
    profile.upgrade = { kind: 'none' };
    return profile;
  }
  if (!cur || !curMinor) {
    profile.upgrade = { kind: 'unknown' };
    return profile;
  }
  const released = minorOf(versions.previous) === curMinor;
  const [cm, cn] = curMinor.split('.').map(Number);
  profile.upgrade = min % 2 === 1 && released
    ? { kind: 'z-stream', from: versions.previous, to: cur }
    : { kind: 'minor', from: `${cm}.${cn - 1}`, to: cur };
  return profile;
}

// ---------------------------------------------------------------------------
// Run profiles: the values a test run actually used, read from its TaskRun
// results while the run is on the cluster (extract-ocp-version: clusterArch,
// fips, computeNodeType, releases; derive-channels: previousChannel) and kept
// in the snapshot after Konflux prunes the run.
// ---------------------------------------------------------------------------

export function pipelineRunName(url) {
  return (/\/pipelineruns?\/([^/?#]+)/.exec(url || '') || [])[1] || null;
}

/** TaskRun list (tekton.dev/v1) -> { <pipelineRun>: { arch, fips, nodeType, ocpStream, previousChannel } } */
export function runProfilesFromTaskRuns(items) {
  const out = {};
  for (const tr of items || []) {
    const labels = tr.metadata?.labels || {};
    const plr = labels['tekton.dev/pipelineRun'];
    if (!plr) continue;
    const r = Object.fromEntries((tr.status?.results || []).map((x) => [x.name, x.value]));
    const p = out[plr] || (out[plr] = {});
    if (labels['tekton.dev/pipelineTask'] === 'extract-ocp-version') {
      if (r.clusterArch) p.arch = r.clusterArch;
      if (r.fips) p.fips = r.fips === 'true';
      if (r.computeNodeType) p.nodeType = r.computeNodeType;
      try {
        const ch = JSON.parse(r.releases || '{}')?.latest?.release?.channel;
        if (ch) p.ocpStream = ch;
      } catch { /* not JSON */ }
    } else if (labels['tekton.dev/pipelineTask'] === 'derive-channels' && r.previousChannel) {
      p.previousChannel = r.previousChannel;
    }
    if (!Object.keys(p).length) delete out[plr];
  }
  return out;
}

/** Keep earlier captures, add fresh ones, drop runs no check run refers to any more. */
export function mergeProfiles(previous, fresh, keepNames) {
  const keep = new Set(keepNames);
  const out = {};
  for (const [name, p] of Object.entries({ ...(previous || {}) })) if (keep.has(name)) out[name] = p;
  for (const [name, p] of Object.entries(fresh || {})) if (keep.has(name)) out[name] = { ...(out[name] || {}), ...p };
  return out;
}

/**
 * Profile to show for one cell: the run's captured values where present
 * (source "run"), the pipeline rules (testProfile) otherwise ("rules").
 */
export function resolveProfile(rule, run, versions) {
  if (!run) return { ...rule, source: 'rules', ...(rule.upgrade ? { upgrade: { ...rule.upgrade, source: 'rules' } } : {}) };
  const p = {
    ...rule,
    arch: run.arch || rule.arch,
    fips: run.fips ?? rule.fips,
    nodeType: run.nodeType,
    ocpStream: run.ocpStream,
    source: run.arch || run.fips !== undefined ? 'run' : 'rules',
  };
  if (rule.upgrade && run.previousChannel) {
    const from = run.previousChannel.replace(/^pipelines-/, '');
    const same = versions?.channel && run.previousChannel === versions.channel;
    p.upgrade = { kind: same ? 'z-stream' : 'minor', from, to: versions?.current || rule.upgrade.to, source: 'run' };
  } else if (rule.upgrade) {
    p.upgrade = { ...rule.upgrade, source: 'rules' };
  }
  return p;
}
