import { CONFIG } from './config.js';
import * as M from './model.js';

// ---------------------------------------------------------------------------
// Environment & storage
// ---------------------------------------------------------------------------
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const $ = (sel, el = document) => el.querySelector(sel);

const store = {
  get ghToken() { return localStorage.getItem('its.ghToken') || ''; },
  set ghToken(v) { v ? localStorage.setItem('its.ghToken', v) : localStorage.removeItem('its.ghToken'); },
  // Konflux token: session only (oc tokens are short-lived anyway).
  get kxToken() { return LOCAL ? sessionStorage.getItem('its.kxToken') || '' : ''; },
  set kxToken(v) { v ? sessionStorage.setItem('its.kxToken', v) : sessionStorage.removeItem('its.kxToken'); },
};

const state = {
  tab: 'its', // 'its' | 'components'
  streams: [],
  runs: new Map(), // sha -> check runs
  view: 'all',
  pinnedSha: {}, // streamId -> sha chosen in the picker
  failuresOnly: localStorage.getItem('its.failuresOnly') === '1',
  requested: JSON.parse(sessionStorage.getItem('its.requested') || '{}'), // cellKey -> ms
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
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const safeUrl = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (sha) => (sha || '').slice(0, 7);
const firstLine = (s) => (s || '').split('\n')[0].replace(/\s+/g, ' ').trim();

const ICONS = {
  pass: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.8 8.2l2.1 2.1 4.3-4.4" stroke="#fff" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  fail: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/></svg>',
  warn: '<svg viewBox="0 0 16 16"><path d="M8 1.2l7 12.6H1z" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/><path d="M8 6v3.6" stroke="#0b0b0b" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.6" r=".95" fill="#0b0b0b"/></svg>',
  running: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-opacity=".25" stroke-width="2"/><path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  queued: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.8V8l2.2 1.4" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>',
  stale: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M8 4.2v4.6" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.4" r="1" fill="#fff"/></svg>',
  cancelled: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.8 12.2l8.4-8.4" stroke="currentColor" stroke-width="1.6"/></svg>',
  pending: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="2.4 2.2"/></svg>',
  blocked: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 8h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  rerun: '<svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
const ICON_FOR = {
  pass: 'pass', fail: 'fail', warn: 'warn', running: 'running', queued: 'queued', stale: 'stale',
  cancelled: 'cancelled', skipped: 'cancelled', neutral: 'pending',
  'wait-build': 'pending', pending: 'pending', missing: 'pending', blocked: 'blocked',
};
function icon(status) {
  const tone = M.STATUS[status]?.tone || 'none';
  const spin = status === 'running' ? ' spin' : '';
  return `<span class="ico t-${tone}${spin}" aria-hidden="true">${ICONS[ICON_FOR[status] || 'pending']}</span>`;
}

function toast(html, { error = false, ms = 6000 } = {}) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' error' : ''}`;
  el.innerHTML = html;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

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

async function fetchCheckRuns(sha) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const d = await gh(`/repos/${CONFIG.operatorRepo}/commits/${sha}/check-runs?per_page=100&filter=all&page=${page}`);
    all.push(...d.check_runs);
    if (all.length >= d.total_count || d.check_runs.length < 100) break;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Konflux (Kubernetes) API: local mode only. The cluster's CORS policy only
// allows browser calls from localhost origins.
// ---------------------------------------------------------------------------
async function k8s(path, { method = 'GET', body, contentType = 'application/merge-patch+json', token = store.kxToken } = {}) {
  if (!token) throw new Error('No Konflux token. Add one in Settings.');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (body) headers['Content-Type'] = contentType;
  let res;
  try {
    res = await fetch(CONFIG.konfluxAPI + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    throw new Error(`Cannot reach the Konflux API (${e.message}). Direct calls only work when this page is served from localhost.`);
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* ignore */ }
    const err = new Error(res.status === 401 ? 'Konflux token rejected (expired?). Paste a fresh `oc whoami -t` in Settings.' : `Konflux API ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const SNAPSHOTS = () => `/apis/appstudio.redhat.com/v1alpha1/namespaces/${encodeURIComponent(CONFIG.namespace)}/snapshots`;
const COMPONENTS = () => `/apis/appstudio.redhat.com/v1alpha1/namespaces/${encodeURIComponent(CONFIG.namespace)}/components`;

async function findSnapshot(application, sha) {
  const sel = encodeURIComponent(M.snapshotSelector(application, sha));
  const list = await k8s(`${SNAPSHOTS()}?labelSelector=${sel}`);
  const items = (list.items || []).sort((a, b) => b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp));
  if (!items.length) throw new Error(`No push snapshot of ${application} found for commit ${short(sha)}.`);
  return items[0].metadata.name;
}

/**
 * Rerun ONE scenario: add test.appstudio.openshift.io/run=<scenario> to the
 * Snapshot (what the Konflux UI does). resourceVersion makes the patch fail
 * with 409 if the snapshot changed in between, so we never overwrite another
 * pending rerun label.
 */
async function rerunTest(cell, sha, onWait) {
  const name = cell.snapshot || (await findSnapshot(cell.application, sha));
  const path = `${SNAPSHOTS()}/${encodeURIComponent(name)}`;
  for (let i = 0; i < 24; i++) {
    const snap = await k8s(path);
    const labels = snap.metadata.labels || {};
    const app = labels['appstudio.openshift.io/application'];
    if (app !== cell.application) throw new Error(`Snapshot ${name} belongs to ${app}, not ${cell.application}.`);
    const pending = labels[M.RUN_LABEL];
    if (pending === cell.scenario) return { snapshot: name, already: true };
    if (pending) { onWait?.(pending); await sleep(5000); continue; }
    try {
      await k8s(path, {
        method: 'PATCH',
        body: { metadata: { resourceVersion: snap.metadata.resourceVersion, labels: { [M.RUN_LABEL]: cell.scenario } } },
      });
      return { snapshot: name };
    } catch (e) {
      if (e.status === 409) continue;
      throw e;
    }
  }
  throw new Error('Another rerun is still pending on this snapshot. Try again in a minute.');
}

async function waitForPickup(snapshot, scenario) {
  const path = `${SNAPSHOTS()}/${encodeURIComponent(snapshot)}`;
  for (let i = 0; i < 18; i++) {
    await sleep(5000);
    try {
      const snap = await k8s(path);
      if ((snap.metadata.labels || {})[M.RUN_LABEL] !== scenario) return true;
    } catch { /* keep polling */ }
  }
  return false;
}

async function rebuild(cell) {
  await k8s(`${COMPONENTS()}/${encodeURIComponent(cell.component)}`, {
    method: 'PATCH',
    body: { metadata: { annotations: { [M.BUILD_REQUEST_ANNOTATION]: 'trigger-pac-build' } } },
  });
}

async function checkKonfluxAccess(token) {
  const user = await k8s('/apis/user.openshift.io/v1/users/~', { token });
  const review = await k8s('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
    method: 'POST', contentType: 'application/json', token,
    body: {
      apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
      spec: { resourceAttributes: { namespace: CONFIG.namespace, verb: 'patch', group: 'appstudio.redhat.com', resource: 'snapshots' } },
    },
  });
  return { user: user.metadata?.name, canRerun: !!review.status?.allowed };
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function discoverStreams() {
  const refs = await gh(`/repos/${CONFIG.operatorRepo}/git/matching-refs/heads/release-v`);
  const branches = [...CONFIG.fixedStreams, ...M.releaseBranchesFromRefs(refs, CONFIG.maxReleaseStreams)];
  state.streams = branches.map((b) => state.streams.find((s) => s.id === b) || { ...M.streamFromBranch(b), commits: null, error: null });
  state.discoveredAt = Date.now();
}

function selectedSha(stream) {
  return state.pinnedSha[stream.id] || stream.commits?.[0]?.sha || null;
}

async function loadStream(stream) {
  try {
    const q = new URLSearchParams({ sha: stream.branch, path: CONFIG.indexPath, per_page: String(CONFIG.commitsPerStream) });
    stream.commits = await gh(`/repos/${CONFIG.operatorRepo}/commits?${q}`);
    const pinned = state.pinnedSha[stream.id];
    if (pinned && !stream.commits.some((c) => c.sha.startsWith(pinned))) {
      // A commit from the URL that is not in the recent list.
      try { stream.commits = [await gh(`/repos/${CONFIG.operatorRepo}/commits/${pinned}`), ...stream.commits]; } catch { delete state.pinnedSha[stream.id]; }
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

async function refresh() {
  if (state.loading) return;
  state.loading = true;
  $('#refresh-btn').classList.add('spinning');
  try {
    if (!state.streams.length || Date.now() - state.discoveredAt > 30 * 60e3) await discoverStreams();
    const results = await Promise.allSettled(state.streams.map(loadStream));
    const rl = results.find((r) => r.status === 'rejected' && r.reason?.rateLimited);
    state.error = rl ? rl.reason : null;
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
  if (Date.now() < fastUntil) return 20e3;
  return (store.ghToken ? CONFIG.refreshSeconds.withToken : CONFIG.refreshSeconds.anonymous) * 1000;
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
// App tabs: ITS Monitor | Component Monitor (existing page, embedded)
// ---------------------------------------------------------------------------
const CM_PATH = 'component-monitor/';

async function ensureComponentFrame() {
  const view = $('#components-view');
  if (view.dataset.loaded) return;
  view.dataset.loaded = '1';
  let ok = false;
  try { ok = (await fetch(`${CM_PATH}index.html`, { method: 'HEAD', cache: 'no-store' })).ok; } catch { /* offline */ }
  if (!ok) {
    view.innerHTML = '<div class="card empty">Component Monitor is not part of this preview. Run <code>make -C its-dashboard serve</code> to preview the full site.</div>';
    return;
  }
  const frame = document.createElement('iframe');
  frame.src = CM_PATH;
  frame.title = 'Component Monitor';
  view.append(frame);
}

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
  $('#cm-standalone').hidden = its;
  document.title = its ? 'ITS Monitor · OpenShift Pipelines' : 'Component Monitor · OpenShift Pipelines';
  document.documentElement.style.setProperty('--topbar-h', `${$('.topbar').offsetHeight}px`);
  if (its) refreshIfStale();
  else ensureComponentFrame();
}

function setTab(tab) {
  state.tab = tab === 'components' ? 'components' : 'its';
  writeHash();
  applyTab();
}

// ---------------------------------------------------------------------------
// URL state: #s=<stream>&c=<sha>  |  #t=components
// ---------------------------------------------------------------------------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  state.tab = p.get('t') === 'components' ? 'components' : 'its';
  state.view = p.get('s') || 'all';
  const c = p.get('c');
  if (c && /^[0-9a-f]{7,40}$/.test(c) && state.view !== 'all') state.pinnedSha[state.view] = c;
}
function writeHash() {
  const p = new URLSearchParams();
  if (state.tab === 'components') {
    p.set('t', 'components');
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
    commitTime: commit?.commit?.committer?.date,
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

function renderBanner() {
  const el = $('#banner');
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
  return parts.join('') || '<span class="muted">no runs</span>';
}

function sumCounts(list) {
  const out = { pass: 0, fail: 0, warn: 0, active: 0, other: 0, buildsDone: 0, builds: 0, total: 0 };
  for (const m of list) if (m) for (const k of Object.keys(out)) out[k] += m.counts[k];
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
    const sub = s.error ? 'error loading' : commit ? `${short(sha)} · ${M.timeAgo(commit.commit.committer.date, now)}` : s.commits ? 'no index commits' : 'loading…';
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
  const options = (stream.commits || []).map((c, i) => {
    const label = `${short(c.sha)} · ${firstLine(c.commit.message).slice(0, 48)} · ${M.timeAgo(c.commit.committer.date, now)}${i === 0 && !state.pinnedSha[stream.id] ? '' : ''}`;
    return `<option value="${esc(c.sha)}"${c.sha === sha ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');

  const head = `<div class="card-head">
      <div style="min-width:0">
        <div class="card-title"><h2>${esc(stream.label)}</h2><span class="branch">${esc(stream.branch)}</span></div>
        ${commit ? `<div class="commit-line">
          <a class="sha" href="${esc(commitUrl)}" target="_blank" rel="noopener">${esc(short(sha))}</a>
          <span class="msg" title="${esc(firstLine(commit.commit.message))}">${esc(firstLine(commit.commit.message))}</span>
          <span class="meta">pushed ${esc(M.timeAgo(commit.commit.committer.date, now))}${commit.author?.login ? ` by ${esc(commit.author.login)}` : ''}</span>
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
  return `<div class="progress">${parts.map((p) => `<span>${p}</span>`).join('')}</div>`;
}

function rowHasProblem(r) {
  if (r.build && (r.build.status === 'fail' || r.build.status === 'cancelled')) return true;
  return Object.values(r.tests).some((c) => M.isProblem(c.status));
}

function rowHTML(stream, sha, commit, r, columns, now) {
  const appUrl = r.application ? `${CONFIG.konfluxUI}/ns/${CONFIG.namespace}/applications/${r.application}` : null;
  const th = `<th scope="row"><span class="ocp">${esc(r.ocp)}</span>${appUrl ? `<a class="ocp-sub" href="${esc(appUrl)}" target="_blank" rel="noopener" title="${esc(r.application)}">app ↗</a>` : ''}</th>`;
  const build = r.build
    ? cellHTML(stream, sha, commit, r, { key: 'build', label: 'Index build' }, r.build, now, 'build-col')
    : `<td class="build-col"><div class="cell"><span class="chip ph">${icon('pending')}No build</span></div></td>`;
  const tests = columns.map((c) => cellHTML(stream, sha, commit, r, c, r.tests[c.key], now)).join('');
  return `<tr>${th}${build}${tests}</tr>`;
}

function cellHTML(stream, sha, commit, row, column, cell, now, extraClass = '') {
  const st = M.STATUS[cell.status] || M.STATUS.neutral;
  const cls = `c-${cell.status} ${extraClass}`.trim();
  if (cell.kind === 'placeholder') {
    const label = cell.status === 'blocked' ? 'Not run (build failed)' : st.label;
    return `<td class="${cls}"><div class="cell"><span class="chip ph">${icon(cell.status)}${esc(label)}</span></div></td>`;
  }
  const key = `${stream.id}|${sha}|${row.ocp}|${column.key}`;
  cellIndex.set(key, { cell, stream, row, column, sha, commit });

  const run = cell.latest;
  const active = M.isActive(cell.status) || cell.status === 'stale';
  const dur = M.formatDuration(M.runDuration(run, now));
  const meta = active
    ? `${dur ? `${dur} so far` : 'starting'}`
    : [dur, M.timeAgo(run.completed_at, now)].filter(Boolean).join(' · ');
  const url = safeUrl(cell.url);
  const chipInner = `${icon(cell.status)}<span class="chip-label">${esc(st.label)}</span>${url ? '<span class="ext">↗</span>' : ''}`;
  const chip = url
    ? `<a class="chip" href="${esc(url)}" target="_blank" rel="noopener" title="Open pipeline run in Konflux">${chipInner}</a>`
    : `<span class="chip">${chipInner}</span>`;

  const req = state.requested[key];
  const requested = req && (Date.parse(run.started_at) || 0) < req && now - req < 20 * 60e3;
  if (req && !requested) { delete state.requested[key]; persistRequested(); }

  const attempts = cell.attempts.length > 1
    ? `<button class="pill" type="button" data-act="attempts" data-key="${esc(key)}" title="${cell.attempts.length} attempts on this commit">×${cell.attempts.length}</button>`
    : '';
  const canRerun = cell.kind === 'test'
    ? !M.isActive(cell.status)
    : cell.status !== 'pass' && !M.isActive(cell.status);
  const rerunBtn = requested
    ? '<span class="requested">Rerun requested</span>'
    : canRerun
      ? `<button class="rerun" type="button" data-act="rerun" data-key="${esc(key)}" aria-label="Rerun ${esc(column.label)} on OCP ${esc(row.ocp)}">${ICONS.rerun}Rerun</button>`
      : '';

  return `<td class="${cls}"><div class="cell">
      <div class="cell-main">${chip}<span class="cell-meta">${esc(meta)}</span></div>
      <div class="cell-actions">${attempts}${rerunBtn}</div>
    </div></td>`;
}

function renderMeta(now) {
  $('#updated').textContent = state.lastUpdated ? `Updated ${M.timeAgo(new Date(state.lastUpdated).toISOString(), now)}` : '';
  const r = state.rate;
  $('#rate').textContent = r ? `GitHub API ${r.remaining}/${r.limit} left${store.ghToken ? '' : ' (anonymous)'}` : '';
  const badge = $('#mode-badge');
  badge.hidden = !LOCAL;
  badge.classList.toggle('on', !!store.kxToken);
  badge.textContent = store.kxToken ? 'Local · Konflux connected' : 'Local mode';
  badge.title = store.kxToken ? 'Rerun now calls the Konflux API with your token' : 'Add your Konflux token in Settings to rerun from here';
}

function persistRequested() {
  sessionStorage.setItem('its.requested', JSON.stringify(state.requested));
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------
let rerunCtx = null;

function openRerun(key) {
  const ctx = cellIndex.get(key);
  if (!ctx) return;
  rerunCtx = { ...ctx, key };
  const { cell, stream, row, column, sha, commit } = ctx;
  const isTest = cell.kind === 'test';
  $('#rerun-title').textContent = isTest
    ? `Rerun ${column.label} · OCP ${row.ocp} · ${stream.label}`
    : `Rebuild index · OCP ${row.ocp} · ${stream.label}`;

  const facts = isTest
    ? [['Scenario', cell.scenario], ['Snapshot', cell.snapshot || '(looked up by commit)'], ['Application', cell.application]]
    : [['Component', cell.component], ['Pipeline', cell.pipeline]];
  facts.push(['Commit', `${short(sha)} ${firstLine(commit?.commit?.message || '')}`]);
  facts.push(['Last result', `${M.STATUS[cell.status].label}${cell.attempts.length > 1 ? ` (attempt ${cell.attempts.length})` : ''}`]);
  $('#rerun-facts').innerHTML = facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');

  const url = safeUrl(cell.url);
  const kb = $('#konflux-btn');
  if (url) { kb.href = url; kb.removeAttribute('aria-disabled'); } else { kb.removeAttribute('href'); kb.setAttribute('aria-disabled', 'true'); }

  $('#rerun-cmd').textContent = M.rerunCommand(cell, CONFIG.namespace, sha) || 'Not available';

  const direct = $('#direct-btn');
  const help = $('#direct-help');
  const optDirect = $('#opt-direct');
  direct.textContent = isTest ? 'Rerun this test now' : 'Rebuild now';
  if (!LOCAL) {
    direct.disabled = true;
    optDirect.classList.add('disabled');
    help.innerHTML = 'Only in local mode. The Konflux API only accepts browser calls from <code>localhost</code>. Run <code>make serve</code> and open <code>http://localhost:8080</code>.';
  } else if (!store.kxToken) {
    direct.disabled = true;
    optDirect.classList.add('disabled');
    help.innerHTML = 'Add your Konflux token (<code>oc whoami -t</code>) in <a href="#" data-open="settings">Settings</a>.';
  } else {
    direct.disabled = false;
    optDirect.classList.remove('disabled');
    help.textContent = isTest
      ? 'Calls the Konflux API with your token and labels the snapshot. Only this scenario reruns.'
      : 'Annotates the component with build.appstudio.openshift.io/request=trigger-pac-build.';
  }
  $('#rerun-note').textContent = isTest
    ? 'Only this one scenario reruns, on the same snapshot. The new attempt shows up here once Konflux reports it (usually within a minute or two).'
    : 'A Konflux rebuild builds the current HEAD of the branch for this OCP index, which may be newer than the commit shown.';
  $('#rerun-dialog').showModal();
}

async function doDirectRerun() {
  if (!rerunCtx) return;
  const { cell, sha, key, column, row } = rerunCtx;
  const btn = $('#direct-btn');
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = 'Working…';
  try {
    if (cell.kind === 'test') {
      const res = await rerunTest(cell, sha, (pending) => { btn.textContent = `Waiting: ${pending} pending…`; });
      state.requested[key] = Date.now();
      persistRequested();
      $('#rerun-dialog').close();
      const snapUrl = `${CONFIG.konfluxUI}/ns/${CONFIG.namespace}/applications/${cell.application}/snapshots/${res.snapshot}`;
      toast(res.already
        ? `Rerun of ${esc(column.label)} on OCP ${esc(row.ocp)} was already requested.`
        : `Rerun requested for ${esc(column.label)} on OCP ${esc(row.ocp)}. <a href="${esc(snapUrl)}" target="_blank" rel="noopener">Snapshot ↗</a>`);
      fastUntil = Date.now() + 5 * 60e3;
      render();
      schedule();
      if (!res.already) {
        waitForPickup(res.snapshot, cell.scenario).then((ok) => {
          toast(ok
            ? `Konflux picked up the ${esc(column.label)} rerun for OCP ${esc(row.ocp)}.`
            : `The rerun label is still pending on ${esc(res.snapshot)} after 90s. Check the snapshot in Konflux.`, { error: !ok });
        });
      }
    } else {
      await rebuild(cell);
      state.requested[key] = Date.now();
      persistRequested();
      $('#rerun-dialog').close();
      toast(`Rebuild requested for ${esc(cell.component)}.`);
      fastUntil = Date.now() + 5 * 60e3;
      render();
      schedule();
    }
  } catch (e) {
    toast(esc(e.message), { error: true, ms: 10000 });
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

function openAttempts(key) {
  const ctx = cellIndex.get(key);
  if (!ctx) return;
  const { cell, column, row } = ctx;
  const now = Date.now();
  $('#attempts-title').textContent = `${column.label} · OCP ${row.ocp}: ${cell.attempts.length} attempts`;
  $('#attempts-list').innerHTML = cell.attempts.map((a, i) => {
    const url = safeUrl(a.run.details_url || a.run.html_url);
    const st = M.STATUS[a.status];
    return `<li>
      <span class="chip">${icon(a.status)}${esc(st.label)}${i === 0 ? ' <span class="muted">(latest)</span>' : ''}</span>
      <span class="when">started ${esc(M.timeAgo(a.run.started_at, now))} · ${esc(M.formatDuration(M.runDuration(a.run, now)))}</span>
      ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Konflux ↗</a>` : ''}
    </li>`;
  }).join('');
  $('#attempts-dialog').showModal();
}

function openSettings() {
  $('#gh-token').value = store.ghToken;
  const fs = $('#konflux-fieldset');
  $('#kx-token').value = store.kxToken;
  $('#kx-status').textContent = '';
  if (LOCAL) {
    fs.disabled = false;
    $('#kx-help').innerHTML = `Used for “Rerun now”. Kept for this browser tab session only. Needs <code>patch</code> on snapshots in <code>${esc(CONFIG.namespace)}</code>.`;
  } else {
    fs.disabled = true;
    $('#kx-help').innerHTML = 'Only used when this page runs on <code>localhost</code> (<code>make serve</code>). The Konflux API rejects browser calls from other sites.';
  }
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
  $('#repo-link').href = `https://github.com/${CONFIG.operatorRepo}`;
  $('#repo-link').textContent = CONFIG.operatorRepo;
  $('#path-label').textContent = CONFIG.indexPath;
  $('#failures-only').checked = state.failuresOnly;

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab],[data-view],[data-act],[data-open]');
    if (!t) return;
    if (t.dataset.tab) { e.preventDefault(); setTab(t.dataset.tab); }
    else if (t.dataset.view) { e.preventDefault(); setView(t.dataset.view); }
    else if (t.dataset.act === 'rerun') openRerun(t.dataset.key);
    else if (t.dataset.act === 'attempts') openAttempts(t.dataset.key);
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
    if (!state.runs.has(sel.value)) {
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
  $('#theme-btn').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches;
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('its.theme', next);
  });
  $('#settings-btn').addEventListener('click', openSettings);

  $('#direct-btn').addEventListener('click', doDirectRerun);
  $('#copy-btn').addEventListener('click', async () => {
    const text = $('#rerun-cmd').textContent;
    try {
      await navigator.clipboard.writeText(text);
      $('#copy-btn').textContent = 'Copied';
      setTimeout(() => { $('#copy-btn').textContent = 'Copy'; }, 1500);
    } catch {
      const range = document.createRange();
      range.selectNodeContents($('#rerun-cmd'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }
  });

  $('#settings-form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'save') return;
    const gt = $('#gh-token').value.trim();
    const changedGh = gt !== store.ghToken;
    store.ghToken = gt;
    if (LOCAL) store.kxToken = $('#kx-token').value.trim();
    if (changedGh) { etagCache.clear(); state.rateLimitedUntil = 0; refresh().then(schedule); }
    render();
  });
  $('#settings-clear').addEventListener('click', () => {
    store.ghToken = '';
    store.kxToken = '';
    $('#gh-token').value = '';
    $('#kx-token').value = '';
    etagCache.clear();
    render();
  });
  $('#kx-test').addEventListener('click', async () => {
    const out = $('#kx-status');
    out.textContent = 'Checking…';
    try {
      const { user, canRerun } = await checkKonfluxAccess($('#kx-token').value.trim());
      out.textContent = canRerun ? `✓ ${user}: can rerun` : `${user}: no patch access on snapshots`;
    } catch (e) {
      out.textContent = e.message;
    }
  });

  window.addEventListener('hashchange', () => { readHash(); applyTab(); render(); });
  window.addEventListener('resize', () => {
    document.documentElement.style.setProperty('--topbar-h', `${$('.topbar').offsetHeight}px`);
  });
  // Keep durations / "ago" fresh, but don't yank an open commit picker.
  setInterval(() => { if (state.tab === 'its' && !document.activeElement?.matches('.commit-select')) render(); }, 30e3);

  applyTab();
  render();
  if (state.tab === 'its') refresh().then(schedule);
  else schedule();
}

init();
