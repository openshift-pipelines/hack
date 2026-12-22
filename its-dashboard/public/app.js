import { CONFIG } from './config.js';
import * as M from './model.js';
import { listStreams, listIndexCommits, getCommit, listCheckRuns, getOperatorVersions } from './github.js';
import { esc, safeUrl, short, ICONS, ICON_FOR, icon, toast } from './ui.js';
import { initComponents, showComponents, currentRelease } from './components.js';

// ---------------------------------------------------------------------------
// Environment & storage
// ---------------------------------------------------------------------------
const $ = (sel, el = document) => el.querySelector(sel);

const store = {
  get ghToken() { return localStorage.getItem('its.ghToken') || ''; },
  set ghToken(v) { v ? localStorage.setItem('its.ghToken', v) : localStorage.removeItem('its.ghToken'); },
};

const state = {
  tab: 'its', // 'its' | 'components'
  // 'snapshot': read its-data.json (published every 5 min by the workflow)
  // 'live': query the GitHub API directly with the viewer's own token
  mode: localStorage.getItem('its.mode') === 'live' && localStorage.getItem('its.ghToken') ? 'live' : 'snapshot',
  snapshotAt: null,
  snapshotRunsPerStream: CONFIG.snapshotCommitsWithRuns,
  streams: [],
  runs: new Map(), // sha -> check runs
  profiles: {}, // pipelineRun name -> values captured from its TaskRuns (from the snapshot)
  view: 'all',
  pinnedSha: {}, // streamId -> sha chosen in the picker
  failuresOnly: localStorage.getItem('its.failuresOnly') === '1',
  discoveredAt: 0,
  lastUpdated: 0,
  loading: false,
  rate: null,
  rateLimitedUntil: 0,
  error: null,
};
const cellIndex = new Map(); // cellKey -> { cell, stream, row, column, sha, commit }

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
const firstLine = (s) => (s || '').split('\n')[0].replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// GitHub API (public, CORS-enabled). ETag caching: 304s are free.
// ---------------------------------------------------------------------------
const etagCache = new Map();
class ApiError extends Error {
  constructor(msg, status, extra = {}) { super(msg); this.status = status; Object.assign(this, extra); }
}

async function gh(path) {
  if (Date.now() < state.rateLimitedUntil) {
    throw new ApiError('GitHub API rate limit reached', 403, { rateLimited: true });
  }
  const url = `https://api.github.com${path}`;
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const token = store.ghToken;
  if (token) headers.Authorization = `Bearer ${token}`;
  const cached = etagCache.get(url);
  if (cached) headers['If-None-Match'] = cached.etag;

  const res = await fetch(url, { headers, cache: 'no-store' });
  const remaining = res.headers.get('x-ratelimit-remaining');
  if (remaining !== null) {
    state.rate = {
      remaining: Number(remaining),
      limit: Number(res.headers.get('x-ratelimit-limit')),
      reset: Number(res.headers.get('x-ratelimit-reset')) * 1000,
    };
  }
  if (res.status === 304 && cached) return cached.data;
  if ((res.status === 403 || res.status === 429) && state.rate?.remaining === 0) {
    state.rateLimitedUntil = state.rate.reset;
    throw new ApiError('GitHub API rate limit reached', res.status, { rateLimited: true });
  }
  if (res.status === 401) throw new ApiError('GitHub token rejected (expired or revoked). Update it in Settings.', 401);
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* ignore */ }
    throw new ApiError(`GitHub API ${res.status}: ${msg}`, res.status);
  }
  const data = await res.json();
  const etag = res.headers.get('etag');
  if (etag) etagCache.set(url, { etag, data });
  return data;
}

const fetchCheckRuns = (sha) => listCheckRuns(gh, CONFIG, sha);

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function discoverStreams() {
  const fresh = await listStreams(gh, CONFIG);
  state.streams = fresh.map((s) => state.streams.find((x) => x.id === s.id) || { ...s, commits: null, error: null });
  state.discoveredAt = Date.now();
}

function selectedSha(stream) {
  return state.pinnedSha[stream.id] || stream.commits?.[0]?.sha || null;
}

/** Live mode: one stream straight from the GitHub API. */
async function loadStream(stream) {
  try {
    stream.commits = await listIndexCommits(gh, CONFIG, stream.branch);
    stream.versions = await getOperatorVersions(gh, CONFIG, stream.branch).catch(() => stream.versions || null);
    const pinned = state.pinnedSha[stream.id];
    if (pinned && !stream.commits.some((c) => c.sha.startsWith(pinned))) {
      // A commit from the URL that is not in the recent list.
      try { stream.commits = [await getCommit(gh, CONFIG, pinned), ...stream.commits]; } catch { delete state.pinnedSha[stream.id]; }
    } else if (pinned) {
      state.pinnedSha[stream.id] = stream.commits.find((c) => c.sha.startsWith(pinned)).sha;
    }
    const sha = selectedSha(stream);
    if (sha) state.runs.set(sha, await fetchCheckRuns(sha));
    stream.error = null;
  } catch (e) {
    stream.error = e;
    if (e.rateLimited) throw e;
  }
}

/** Snapshot mode: everything from its-data.json (no GitHub API calls). */
async function loadSnapshot() {
  let res;
  try {
    res = await fetch(`${CONFIG.dataFile}?t=${Date.now()}`, { cache: 'no-store' });
  } catch (e) {
    throw new ApiError(`Could not load ${CONFIG.dataFile}: ${e.message}`, 0);
  }
  if (res.status === 404) {
    throw new ApiError('No data snapshot published yet. Use “Refresh now” to run the workflow, or switch to Live mode.', 404, { noSnapshot: true });
  }
  if (!res.ok) throw new ApiError(`Could not load ${CONFIG.dataFile}: HTTP ${res.status}`, res.status);
  const snap = await res.json();
  state.snapshotAt = snap.generatedAt;
  state.snapshotRunsPerStream = snap.runsPerStream ?? CONFIG.snapshotCommitsWithRuns;
  state.runs = new Map(Object.entries(snap.runs || {}));
  state.profiles = snap.profiles || {};
  state.streams = (snap.streams || []).map((s) => ({
    ...M.streamFromBranch(s.branch),
    commits: s.commits,
    versions: s.versions || null,
    error: s.error ? new Error(s.error) : null,
  }));
  for (const s of state.streams) {
    const pinned = state.pinnedSha[s.id];
    const hit = pinned && s.commits.find((c) => c.sha.startsWith(pinned));
    if (hit) state.pinnedSha[s.id] = hit.sha;
  }
}

async function refresh() {
  if (state.loading) return;
  state.loading = true;
  $('#refresh-btn').classList.add('spinning');
  try {
    if (state.mode === 'live') {
      if (!state.streams.length || Date.now() - state.discoveredAt > 30 * 60e3) await discoverStreams();
      const results = await Promise.allSettled(state.streams.map(loadStream));
      // Captured run profiles only exist in the snapshot (the browser can't reach Konflux).
      try { state.profiles = (await (await fetch(`${CONFIG.dataFile}?t=${Date.now()}`, { cache: 'no-store' })).json()).profiles || {}; } catch { /* keep */ }
      const rl = results.find((r) => r.status === 'rejected' && r.reason?.rateLimited);
      state.error = rl ? rl.reason : null;
    } else {
      await loadSnapshot();
      state.error = null;
    }
    state.lastUpdated = Date.now();
  } catch (e) {
    state.error = e;
  } finally {
    state.loading = false;
    $('#refresh-btn').classList.remove('spinning');
    render();
  }
}

// ---------------------------------------------------------------------------
// Auto refresh
// ---------------------------------------------------------------------------
let timer = null;
let fastUntil = 0;
function intervalMs() {
  if (state.mode === 'live' && Date.now() < fastUntil) return 20e3;
  return CONFIG.refreshSeconds[state.mode] * 1000;
}

function setMode(mode) {
  if (mode === 'live' && !store.ghToken) {
    $('#live-mode').checked = false;
    toast('Live mode needs your GitHub token. Add one in <a href="#" data-open="settings">Settings</a>.');
    return;
  }
  state.mode = mode;
  localStorage.setItem('its.mode', mode);
  $('#live-mode').checked = mode === 'live';
  // Each mode owns its data; start clean so nothing stale is mixed in.
  state.streams = [];
  state.runs = new Map();
  state.discoveredAt = 0;
  state.error = null;
  state.rateLimitedUntil = 0;
  render();
  refresh().then(schedule);
}
function schedule() {
  clearTimeout(timer);
  if (!$('#auto-refresh').checked) return;
  const wait = Math.max(intervalMs(), state.rateLimitedUntil - Date.now() + 2000);
  timer = setTimeout(async () => {
    if (!document.hidden && state.tab === 'its') await refresh();
    schedule();
  }, wait);
}
function refreshIfStale() {
  if (state.tab === 'its' && !document.hidden && $('#auto-refresh').checked && Date.now() - state.lastUpdated > intervalMs()) {
    refresh().then(schedule);
  }
}
document.addEventListener('visibilitychange', refreshIfStale);

// ---------------------------------------------------------------------------
// App tabs: ITS Monitor | Component Monitor (components.js)
// ---------------------------------------------------------------------------
function applyTab() {
  const its = state.tab === 'its';
  for (const a of document.querySelectorAll('.app-tab')) {
    if (a.dataset.tab === state.tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('#its-view').hidden = !its;
  $('#its-actions').hidden = !its;
  $('#settings-btn').hidden = !its;
  $('#components-view').hidden = its;
  $('#cm-actions').hidden = its;
  document.title = its ? 'ITS Monitor · OpenShift Pipelines' : 'Component Monitor · OpenShift Pipelines';
  showComponents(!its, state.cmRelease);
  if (its) refreshIfStale();
}

function setTab(tab) {
  state.tab = tab === 'components' ? 'components' : 'its';
  writeHash();
  applyTab();
}

// ---------------------------------------------------------------------------
// URL state: #s=<stream>&c=<sha>  |  #t=components&r=<release>
// ---------------------------------------------------------------------------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  state.tab = p.get('t') === 'components' ? 'components' : 'its';
  state.cmRelease = p.get('r') || null;
  state.view = p.get('s') || 'all';
  const c = p.get('c');
  if (c && /^[0-9a-f]{7,40}$/.test(c) && state.view !== 'all') state.pinnedSha[state.view] = c;
}
function writeHash() {
  const p = new URLSearchParams();
  if (state.tab === 'components') {
    p.set('t', 'components');
    if (currentRelease()) p.set('r', currentRelease());
  } else if (state.view !== 'all') {
    p.set('s', state.view);
    if (state.pinnedSha[state.view]) p.set('c', state.pinnedSha[state.view]);
  }
  const h = p.toString();
  history.replaceState(null, '', h ? `#${h}` : location.pathname + location.search);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function matrixFor(stream) {
  const sha = selectedSha(stream);
  const runs = sha ? state.runs.get(sha) : null;
  if (!runs) return null;
  const commit = stream.commits?.find((c) => c.sha === sha);
  return M.buildMatrix(runs, {
    suffix: stream.suffix,
    staleHours: CONFIG.staleHours,
    hiddenTypes: CONFIG.hiddenTestTypes,
    commitTime: commit?.date,
  });
}

function render() {
  cellIndex.clear();
  const now = Date.now();
  const matrices = new Map(state.streams.map((s) => [s.id, matrixFor(s)]));
  renderBanner();
  renderTabs(matrices, now);
  renderStreams(matrices, now);
  renderMeta(now);
}

function snapshotAgeMin(now = Date.now()) {
  return state.snapshotAt ? (now - Date.parse(state.snapshotAt)) / 60e3 : null;
}

function renderBanner() {
  const el = $('#banner');
  const age = snapshotAgeMin();
  if (state.mode === 'snapshot' && !state.error && age !== null && age > CONFIG.staleSnapshotMinutes) {
    el.innerHTML = `<b>Data is ${Math.round(age)} minutes old.</b> Scheduled runs can lag. <a href="${esc(workflowUrl())}" target="_blank" rel="noopener">Refresh now ↗</a> runs the update, or switch to Live mode.`;
    el.className = 'banner info';
    el.hidden = false;
    return;
  }
  if (state.error?.noSnapshot) {
    el.innerHTML = `${esc(state.error.message)} <a href="${esc(workflowUrl())}" target="_blank" rel="noopener">Refresh now ↗</a>`;
    el.className = 'banner info';
    el.hidden = false;
    return;
  }
  if (state.error?.rateLimited) {
    const reset = state.rate?.reset ? new Date(state.rate.reset).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'soon';
    el.innerHTML = `<b>GitHub API rate limit reached.</b> Data resumes at ${esc(reset)}. ${store.ghToken ? '' : 'Add a GitHub token in <a href="#" data-open="settings">Settings</a> for 5,000 requests/hour.'}`;
    el.className = 'banner';
    el.hidden = false;
  } else if (state.error) {
    el.textContent = state.error.message;
    el.className = 'banner';
    el.hidden = false;
  } else {
    el.hidden = true;
  }
}

function countsHTML(c) {
  if (!c) return '';
  const parts = [];
  if (c.fail) parts.push(`<span title="Failed">${icon('fail')}${c.fail}</span>`);
  if (c.active || c.buildsDone < c.builds) parts.push(`<span title="Running">${icon('running')}${c.active + (c.builds - c.buildsDone)}</span>`);
  if (c.warn) parts.push(`<span title="Warning">${icon('warn')}${c.warn}</span>`);
  if (c.pass) parts.push(`<span title="Passed">${icon('pass')}${c.pass}</span>`);
  if (c.reruns) parts.push(`<span class="reruns" title="${c.reruns} rerun${c.reruns === 1 ? '' : 's'} on ${c.rerunTests} test${c.rerunTests === 1 ? '' : 's'}">${ICONS.rerun}${c.reruns}</span>`);
  return parts.join('') || '<span class="muted">no runs</span>';
}

function sumCounts(list) {
  const out = Object.fromEntries(M.COUNT_KEYS.map((k) => [k, 0]));
  for (const m of list) if (m) for (const k of M.COUNT_KEYS) out[k] += m.counts[k];
  return out;
}

function renderTabs(matrices, now) {
  const tabs = [`<button class="tab" role="tab" data-view="all" aria-selected="${state.view === 'all'}">
      <span class="tab-title">All streams</span>
      <span class="tab-sub">${state.streams.length} streams</span>
      <span class="tab-counts">${countsHTML(sumCounts([...matrices.values()]))}</span>
    </button>`];
  for (const s of state.streams) {
    const m = matrices.get(s.id);
    const sha = selectedSha(s);
    const commit = s.commits?.find((c) => c.sha === sha);
    const sub = s.error ? 'error loading' : commit ? `${short(sha)} · ${M.timeAgo(commit.date, now)}` : s.commits ? 'no index commits' : 'loading…';
    tabs.push(`<button class="tab" role="tab" data-view="${esc(s.id)}" aria-selected="${state.view === s.id}">
      <span class="tab-title"><span class="tab-dot t-${M.streamTone(m?.counts)}"></span>${esc(s.label)}</span>
      <span class="tab-sub">${esc(sub)}</span>
      <span class="tab-counts">${countsHTML(m?.counts)}</span>
    </button>`);
  }
  $('#stream-tabs').innerHTML = tabs.join('');
}

function renderStreams(matrices, now) {
  const list = state.view === 'all' ? state.streams : state.streams.filter((s) => s.id === state.view);
  if (!list.length) {
    $('#streams').innerHTML = state.streams.length
      ? `<div class="card empty">Unknown stream “${esc(state.view)}”. <a href="#" data-view="all">Show all</a></div>`
      : '<div class="card empty">Loading…</div>';
    return;
  }
  $('#streams').innerHTML = list.map((s) => cardHTML(s, matrices.get(s.id), now)).join('');
}

function cardHTML(stream, matrix, now) {
  const sha = selectedSha(stream);
  const commit = stream.commits?.find((c) => c.sha === sha);
  const commitUrl = `https://github.com/${CONFIG.operatorRepo}/commit/${sha}`;
  const snapshot = state.mode === 'snapshot';
  const options = (stream.commits || []).map((c) => {
    const liveOnly = snapshot && !state.runs.has(c.sha) ? ' · live mode only' : '';
    const label = `${short(c.sha)} · ${firstLine(c.message).slice(0, 48)} · ${M.timeAgo(c.date, now)}${liveOnly}`;
    return `<option value="${esc(c.sha)}"${c.sha === sha ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');

  const head = `<div class="card-head">
      <div style="min-width:0">
        <div class="card-title"><h2>${esc(stream.label)}</h2><span class="branch">${esc(stream.branch)}</span></div>
        ${commit ? `<div class="commit-line">
          <a class="sha" href="${esc(commitUrl)}" target="_blank" rel="noopener">${esc(short(sha))}</a>
          <span class="msg" title="${esc(commit.message)}">${esc(commit.message)}</span>
          <span class="meta">pushed ${esc(M.timeAgo(commit.date, now))}${commit.author ? ` by ${esc(commit.author)}` : ''}</span>
          ${stream.versions?.current ? `<span class="badge" title="Operator version in project.yaml (${esc(stream.versions.channel || '')})">operator ${esc(stream.versions.current)}</span>` : ''}
        </div>` : ''}
      </div>
      <div class="card-tools">
        ${matrix ? progressHTML(matrix.counts) : ''}
        ${options ? `<select class="commit-select" data-stream="${esc(stream.id)}" aria-label="Index commit for ${esc(stream.label)}">${options}</select>` : ''}
      </div>
    </div>`;

  if (stream.error && !matrix) return `<section class="card">${head}<div class="card-error">${esc(stream.error.message)}</div></section>`;
  if (!stream.commits) return `<section class="card">${head}<div class="empty">Loading…</div></section>`;
  if (!stream.commits.length) return `<section class="card">${head}<div class="empty">No commits touching <code>${esc(CONFIG.indexPath)}</code> on ${esc(stream.branch)}.</div></section>`;
  if (!matrix && snapshot) {
    return `<section class="card">${head}<div class="empty">The 5-minute snapshot only includes the latest ${state.snapshotRunsPerStream} index commits of each stream. Switch to <b>Live</b> mode (needs your GitHub token) to see older commits.</div></section>`;
  }
  if (!matrix) return `<section class="card">${head}<div class="empty">Loading check runs…</div></section>`;
  if (!matrix.rows.length) return `<section class="card">${head}<div class="empty">Konflux has not reported any build for this commit yet. Builds usually appear within a minute or two of the push.</div></section>`;

  const rows = matrix.rows.filter((r) => !state.failuresOnly || rowHasProblem(r));
  const thead = `<tr><th scope="col">OCP</th><th scope="col" class="build-col">Index build</th>${matrix.columns.map((c) => `<th scope="col">${esc(c.label)}</th>`).join('')}</tr>`;
  const body = rows.length
    ? rows.map((r) => rowHTML(stream, sha, commit, r, matrix.columns, now)).join('')
    : `<tr><td colspan="${matrix.columns.length + 2}" class="empty">No problems on this commit.</td></tr>`;
  return `<section class="card">${head}<div class="table-wrap"><table class="matrix"><thead>${thead}</thead><tbody>${body}</tbody></table></div></section>`;
}

function progressHTML(c) {
  const parts = [`Builds <b>${c.buildsDone}/${c.builds}</b>`];
  if (c.total) parts.push(`Tests <b>${c.total - c.active}/${c.total}</b> done`);
  if (c.reruns || c.buildReruns) {
    const most = c.mostAttempts ? ` Most: ${M.columnMeta(c.mostAttempts.column).label} on OCP ${c.mostAttempts.ocp} (${c.mostAttempts.attempts} attempts).` : '';
    const title = `Extra attempts on this commit: ${c.reruns} test rerun${c.reruns === 1 ? '' : 's'} across ${c.rerunTests} test${c.rerunTests === 1 ? '' : 's'}${c.buildReruns ? `, ${c.buildReruns} index build rerun${c.buildReruns === 1 ? '' : 's'}` : ''}.${most}`;
    parts.push(`<span title="${esc(title)}">Reruns <b>${c.reruns}</b>${c.rerunTests ? ` on ${c.rerunTests} test${c.rerunTests === 1 ? '' : 's'}` : ''}${c.buildReruns ? ` · builds <b>${c.buildReruns}</b>` : ''}</span>`);
  } else if (c.total) {
    parts.push('<span>No reruns</span>');
  }
  return `<div class="progress">${parts.map((p) => (p.startsWith('<span') ? p : `<span>${p}</span>`)).join('')}</div>`;
}

function rowHasProblem(r) {
  if (r.build && (r.build.status === 'fail' || r.build.status === 'cancelled')) return true;
  return Object.values(r.tests).some((c) => M.isProblem(c.status));
}

function rowHTML(stream, sha, commit, r, columns, now) {
  const appUrl = r.application ? `${CONFIG.konfluxUI}/ns/${CONFIG.namespace}/applications/${r.application}` : null;
  const rowRun = Object.values(r.tests).map((c) => runProfileOf(c)).find((x) => x?.arch);
  const p = M.resolveProfile(M.testProfile(r.ocp, 'acceptance-tests-amd64', profileCtx(stream)), rowRun, stream.versions);
  const shape = `<span class="tags">${tagHTML(p.arch, p.source, `Hosted cluster compute architecture${p.nodeType ? ` (${p.nodeType})` : ''}`)}${p.fips ? tagHTML('FIPS', p.source, 'Cluster provisioned in FIPS mode') : ''}${p.ocpStream === 'nightly' ? tagHTML('OCP nightly', 'run', 'Pre-GA OCP: the cluster runs a nightly payload') : ''}</span>`;
  const th = `<th scope="row"><span class="ocp">${esc(r.ocp)}</span>${shape}${appUrl ? `<a class="ocp-sub" href="${esc(appUrl)}" target="_blank" rel="noopener" title="${esc(r.application)}">app ↗</a>` : ''}</th>`;
  const build = r.build
    ? cellHTML(stream, sha, commit, r, { key: 'build', label: 'Index build' }, r.build, now, 'build-col')
    : `<td class="build-col"><div class="cell"><span class="chip ph">${icon('pending')}No build</span></div></td>`;
  const tests = columns.map((c) => cellHTML(stream, sha, commit, r, c, r.tests[c.key], now)).join('');
  return `<tr>${th}${build}${tests}</tr>`;
}

const profileCtx = (stream) => ({ versions: stream.versions, release: /^\d+-\d+$/.test(stream.suffix) });

/** Values captured from the latest attempt's TaskRuns, if any. */
const runProfileOf = (cell) => (cell?.latest ? state.profiles[M.pipelineRunName(cell.latest.details_url)] : null);

/**
 * A profile tag. Values captured from the run are solid; values only derived
 * from the pipeline rules (run not captured) are dashed and say "expected".
 */
function tagHTML(text, source, title, extra = '') {
  const expected = source !== 'run';
  const note = expected ? 'Expected, from the pipeline rules (this run was not captured)' : 'From this run';
  return `<span class="tag${extra ? ` ${extra}` : ''}${expected ? ' expected' : ''}" title="${esc(`${title}\n${note}`)}">${esc(text)}</span>`;
}

/** Tags under a test cell: upgrade path, and the cluster shape when it differs from the row's. */
function profileTagsHTML(stream, row, column, cell) {
  if (column.key === 'build') return '';
  const ctx = profileCtx(stream);
  const p = M.resolveProfile(M.testProfile(row.ocp, column.key, ctx), runProfileOf(cell), stream.versions);
  const rowRule = M.testProfile(row.ocp, 'acceptance-tests-amd64', ctx);
  const tags = [];
  if (p.arch !== rowRule.arch || p.fips !== rowRule.fips) {
    tags.push(tagHTML(`${p.arch}${p.fips ? ' · FIPS' : ' · no FIPS'}`, p.source, 'Cluster shape of this scenario'));
  }
  const u = p.upgrade;
  if (u?.kind === 'z-stream') tags.push(tagHTML(`z-stream ${u.from} → ${u.to}`, u.source, `Upgrade within the channel pipelines-${u.to.split('.').slice(0, 2).join('.')}`, 'up'));
  else if (u?.kind === 'minor') tags.push(tagHTML(`minor ${u.from} → ${u.to}`, u.source, `Minor upgrade from the channel pipelines-${u.from}`, 'up'));
  else if (u?.kind === 'none') tags.push('<span class="tag warn" title="next/nightly have no released predecessor: the upgrade pipeline fails in derive-channels unless the scenario sets PRE_UPGRADE_CHANNEL">no upgrade source</span>');
  return tags.length ? `<span class="tags">${tags.join('')}</span>` : '';
}

function cellHTML(stream, sha, commit, row, column, cell, now, extraClass = '') {
  const st = M.STATUS[cell.status] || M.STATUS.neutral;
  const cls = `c-${cell.status} ${extraClass}`.trim();
  if (cell.kind === 'placeholder') {
    const label = cell.status === 'blocked' ? 'Not run (build failed)' : st.label;
    return `<td class="${cls}"><div class="cell"><span class="chip ph">${icon(cell.status)}${esc(label)}</span></div></td>`;
  }
  const key = `${stream.id}|${sha}|${row.ocp}|${column.key}`;
  const application = cell.application || row.application;
  cellIndex.set(key, { cell, stream, row, column, sha, commit, application });

  const run = cell.latest;
  const active = M.isActive(cell.status) || cell.status === 'stale';
  const dur = M.formatDuration(M.runDuration(run, now));
  const meta = active
    ? `${dur ? `${dur} so far` : 'starting'}`
    : [dur, M.timeAgo(run.completed_at, now)].filter(Boolean).join(' · ');
  // Konflux pipeline run page: the link for every cell, and where Rerun happens
  // (Actions -> Rerun, with the viewer's own Konflux login).
  const url = safeUrl(M.konfluxRunUrl(cell.url, application, CONFIG));
  const chipInner = `${icon(cell.status)}<span class="chip-label">${esc(st.label)}</span>${url ? '<span class="ext">↗</span>' : ''}`;
  const chip = url
    ? `<a class="chip" href="${esc(url)}" target="_blank" rel="noopener" title="Open pipeline run in Konflux">${chipInner}</a>`
    : `<span class="chip">${chipInner}</span>`;

  const attempts = cell.attempts.length > 1
    ? `<button class="pill" type="button" data-act="attempts" data-key="${esc(key)}" title="${cell.attempts.length} attempts on this commit">×${cell.attempts.length}</button>`
    : '';
  const canRerun = url && (cell.kind === 'test'
    ? !M.isActive(cell.status)
    : cell.status !== 'pass' && !M.isActive(cell.status));
  const rerunBtn = canRerun
    ? `<a class="rerun" href="${esc(url)}" target="_blank" rel="noopener" title="Opens this run in Konflux: use Actions → Rerun there" aria-label="Rerun ${esc(column.label)} on OCP ${esc(row.ocp)} in Konflux">${ICONS.rerun}Rerun ↗</a>`
    : '';

  const failedStep = cell.status === 'fail' ? failedStepHTML(cell.failedTasks, key, 0) : '';
  return `<td class="${cls}"><div class="cell">
      <div class="cell-main">${chip}<span class="cell-meta">${esc(meta)}</span>${failedStep}${profileTagsHTML(stream, row, column, cell)}</div>
      <div class="cell-actions">${attempts}${rerunBtn}</div>
    </div></td>`;
}

/**
 * One short line naming the failed task(s) of a failed cell. A single cause
 * links straight to its logs; several open the full list (each with its logs).
 */
function failedStepHTML(tasks, key, attempt = 0) {
  const s = M.summarizeFailedTasks(tasks, { summaryTasks: CONFIG.summaryTasks });
  if (!s.causes.length) return '';
  const all = tasks.map((x) => `${x.name} (${x.reason}${x.duration ? `, ${x.duration}` : ''})`).join('\n');
  const inner = `${ICONS.fail}<span>${esc(s.label)}</span>${s.more ? `<span class="more">+${s.more}</span>` : ''}`;
  const single = s.causes.length === 1 ? safeUrl(s.causes[0].url) : null;
  if (single) {
    return `<a class="failed-step" href="${esc(single)}" target="_blank" rel="noopener" title="${esc(`Failed:\n${all}\n\nOpens its logs in Konflux`)}">${inner}</a>`;
  }
  return `<button type="button" class="failed-step" data-act="tasks" data-key="${esc(key)}" data-attempt="${attempt}" title="${esc(`Failed:\n${all}\n\nClick for links to each task's logs`)}">${inner}</button>`;
}

function openTasks(key, attempt) {
  const ctx = cellIndex.get(key);
  const a = ctx?.cell.attempts[attempt];
  if (!a) return;
  const tasks = a.run.failed_tasks || M.failedTasksFromText(a.run.output?.text);
  const summary = new Set(CONFIG.summaryTasks);
  $('#tasks-title').textContent = `${ctx.column.label} · OCP ${ctx.row.ocp}: ${tasks.length} failed task${tasks.length === 1 ? '' : 's'}`;
  $('#tasks-list').innerHTML = tasks.map((x) => {
    const url = safeUrl(x.url);
    return `<li${summary.has(x.name) ? ' class="summary-task"' : ''}>
      <span class="chip">${icon('fail')}<span class="task-name">${esc(x.name)}</span>${summary.has(x.name) ? ' <span class="muted">(summary)</span>' : ''}</span>
      <span class="when">${esc([x.reason, x.duration].filter(Boolean).join(' · '))}</span>
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Logs ↗</a>` : ''}
    </li>`;
  }).join('');
  $('#tasks-dialog').showModal();
}

function workflowUrl() {
  return `https://github.com/${CONFIG.dataWorkflow.repo}/actions/workflows/${CONFIG.dataWorkflow.file}`;
}

function renderMeta(now) {
  const live = state.mode === 'live';
  const updated = $('#updated');
  if (live) {
    updated.textContent = state.lastUpdated ? `Live · updated ${M.timeAgo(new Date(state.lastUpdated).toISOString(), now)}` : 'Live';
    updated.title = 'Read directly from the GitHub API with your token';
  } else if (state.snapshotAt) {
    const at = new Date(state.snapshotAt);
    updated.textContent = `Data as of ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (${M.timeAgo(state.snapshotAt, now)})`;
    updated.title = `Snapshot published by the ITS Dashboard workflow every 5 minutes (${at.toLocaleString()})`;
  } else {
    updated.textContent = '';
  }
  $('#refresh-now').hidden = live;
  $('#refresh-now').href = workflowUrl();
  $('#live-mode').checked = live;
  const r = state.rate;
  $('#data-source').textContent = live
    ? 'Live from the GitHub API (your token): check runs posted by Konflux on'
    : 'Snapshot every 5 minutes by the ITS Dashboard workflow, from check runs posted by Konflux on';
  $('#rate').textContent = live && r ? `GitHub API ${r.remaining}/${r.limit} left` : '';
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------
function openAttempts(key) {
  const ctx = cellIndex.get(key);
  if (!ctx) return;
  const { cell, column, row, application } = ctx;
  const now = Date.now();
  $('#attempts-title').textContent = `${column.label} · OCP ${row.ocp}: ${cell.attempts.length} attempts`;
  $('#attempts-list').innerHTML = cell.attempts.map((a, i) => {
    const url = safeUrl(M.konfluxRunUrl(a.run.details_url || a.run.html_url, application, CONFIG));
    const st = M.STATUS[a.status];
    return `<li>
      <span class="chip">${icon(a.status)}${esc(st.label)}${i === 0 ? ' <span class="muted">(latest)</span>' : ''}</span>
      <span class="when">started ${esc(M.timeAgo(a.run.started_at, now))} · ${esc(M.formatDuration(M.runDuration(a.run, now)))}${a.status === 'fail' ? failedStepHTML(a.run.failed_tasks || M.failedTasksFromText(a.run.output?.text), key, i) : ''}</span>
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Konflux ↗</a>` : ''}
    </li>`;
  }).join('');
  $('#attempts-dialog').showModal();
}

function openSettings() {
  $('#gh-token').value = store.ghToken;
  $('#settings-dialog').showModal();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function setView(view) {
  state.view = view;
  writeHash();
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function hydrateLegend() {
  for (const el of document.querySelectorAll('[data-icon]')) {
    const s = el.dataset.icon;
    el.innerHTML = ICONS[ICON_FOR[s] || s] || '';
    if (s === 'running') el.classList.add('spin');
  }
}

function init() {
  readHash();
  hydrateLegend();
  initComponents();
  window.addEventListener('cm:release', () => { state.cmRelease = currentRelease(); writeHash(); });
  $('#repo-link').href = `https://github.com/${CONFIG.operatorRepo}`;
  $('#repo-link').textContent = CONFIG.operatorRepo;
  $('#path-label').textContent = CONFIG.indexPath;
  $('#failures-only').checked = state.failuresOnly;

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab],[data-view],[data-act],[data-open]');
    if (!t) return;
    if (t.dataset.tab) { e.preventDefault(); setTab(t.dataset.tab); }
    else if (t.dataset.view) { e.preventDefault(); setView(t.dataset.view); }
    else if (t.dataset.act === 'attempts') openAttempts(t.dataset.key);
    else if (t.dataset.act === 'tasks') openTasks(t.dataset.key, Number(t.dataset.attempt || 0));
    else if (t.dataset.open === 'settings') {
      e.preventDefault();
      for (const d of document.querySelectorAll('dialog[open]')) d.close();
      openSettings();
    }
  });

  $('#streams').addEventListener('change', async (e) => {
    const sel = e.target.closest('.commit-select');
    if (!sel) return;
    const stream = state.streams.find((s) => s.id === sel.dataset.stream);
    if (sel.value === stream.commits?.[0]?.sha) delete state.pinnedSha[stream.id];
    else state.pinnedSha[stream.id] = sel.value;
    if (state.view === stream.id) writeHash();
    render();
    // Snapshot mode has no API access; older commits say "live mode only".
    if (state.mode === 'live' && !state.runs.has(sel.value)) {
      try { state.runs.set(sel.value, await fetchCheckRuns(sel.value)); } catch (err) { stream.error = err; }
      render();
    }
  });

  $('#failures-only').addEventListener('change', (e) => {
    state.failuresOnly = e.target.checked;
    localStorage.setItem('its.failuresOnly', state.failuresOnly ? '1' : '0');
    render();
  });
  $('#refresh-btn').addEventListener('click', () => refresh().then(schedule));
  $('#auto-refresh').addEventListener('change', schedule);
  $('#live-mode').addEventListener('change', (e) => setMode(e.target.checked ? 'live' : 'snapshot'));
  $('#theme-btn').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches;
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('its.theme', next);
  });
  $('#settings-btn').addEventListener('click', openSettings);

  $('#settings-form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'save') return;
    const gt = $('#gh-token').value.trim();
    const changedGh = gt !== store.ghToken;
    store.ghToken = gt;
    if (changedGh) {
      etagCache.clear();
      state.rateLimitedUntil = 0;
      if (!gt && state.mode === 'live') { setMode('snapshot'); return; }
      if (state.mode === 'live') refresh().then(schedule);
    }
    render();
  });
  $('#settings-clear').addEventListener('click', () => {
    store.ghToken = '';
    $('#gh-token').value = '';
    etagCache.clear();
    if (state.mode === 'live') setMode('snapshot');
    else render();
  });

  window.addEventListener('hashchange', () => { readHash(); applyTab(); render(); });
  // Keep durations / "ago" fresh, but don't yank an open commit picker.
  setInterval(() => { if (state.tab === 'its' && !document.activeElement?.matches('.commit-select')) render(); }, 30e3);

  applyTab();
  render();
  if (state.tab === 'its') refresh().then(schedule);
  else schedule();
}

init();
