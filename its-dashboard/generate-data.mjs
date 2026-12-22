#!/usr/bin/env node
// Write the ITS dashboard data snapshot (its-data.json).
// Run by the ITS Dashboard workflow every 5 minutes with the workflow's
// GITHUB_TOKEN; locally: GITHUB_TOKEN=$(gh auth token) node generate-data.mjs out.json
//
// Optional, for what test runs actually used (architecture, FIPS, OCP payload,
// upgrade source): KONFLUX_TOKEN + KONFLUX_API_URL read the TaskRun results of
// active test runs; earlier captures are carried over from PREVIOUS_SNAPSHOT_URL
// (default: the published its-data.json), since Konflux prunes finished runs.
import { writeFile } from 'node:fs/promises';
import { CONFIG } from './public/config.js';
import { buildSnapshot } from './public/github.js';
import { runProfilesFromTaskRuns, mergeProfiles, pipelineRunName } from './public/model.js';

const out = process.argv[2] || 'its-data.json';
const token = process.env.GITHUB_TOKEN || '';
let requests = 0;
let remaining = '?';

async function gh(path) {
  requests++;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'openshift-pipelines-its-dashboard',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${path}`, { headers });
  remaining = res.headers.get('x-ratelimit-remaining') ?? remaining;
  if (!res.ok) throw new Error(`GitHub API ${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const snap = await buildSnapshot(gh, CONFIG, { runsPerStream: CONFIG.snapshotCommitsWithRuns });

// ---- run profiles -------------------------------------------------------
const previousUrl = process.env.PREVIOUS_SNAPSHOT_URL ?? 'https://openshift-pipelines.github.io/hack/its-data.json';
let previous = {};
if (previousUrl) {
  try {
    const res = await fetch(previousUrl, { cache: 'no-store' });
    if (res.ok) previous = (await res.json()).profiles || {};
  } catch (e) { console.log(`previous snapshot: ${e.message}`); }
}
let fresh = {};
const kxToken = process.env.KONFLUX_TOKEN;
const kxApi = (process.env.KONFLUX_API_URL || '').replace(/\/$/, '');
if (kxToken && kxApi) {
  const sel = encodeURIComponent('tekton.dev/pipelineTask in (extract-ocp-version,derive-channels)');
  try {
    const res = await fetch(`${kxApi}/apis/tekton.dev/v1/namespaces/${CONFIG.namespace}/taskruns?labelSelector=${sel}`, {
      headers: { Authorization: `Bearer ${kxToken}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fresh = runProfilesFromTaskRuns((await res.json()).items);
  } catch (e) { console.log(`Konflux TaskRuns: ${e.message} (keeping earlier captures only)`); }
} else {
  console.log('Konflux TaskRuns: no KONFLUX_TOKEN/KONFLUX_API_URL, keeping earlier captures only');
}
const referenced = Object.values(snap.runs).flat().map((r) => pipelineRunName(r.details_url)).filter(Boolean);
snap.profiles = mergeProfiles(previous, fresh, referenced);
console.log(`run profiles: ${Object.keys(fresh).length} captured now, ${Object.keys(previous).length} carried over, ${Object.keys(snap.profiles).length} kept`);

await writeFile(out, JSON.stringify(snap));

for (const s of snap.streams) {
  const latest = s.commits[0];
  const n = latest ? (snap.runs[latest.sha] || []).length : 0;
  console.log(`${s.branch.padEnd(18)} ${s.error ? `ERROR ${s.error}` : `${s.commits.length} commits, latest ${latest?.sha.slice(0, 7) ?? '-'} (${n} check runs)`}`);
}
console.log(`wrote ${out}: ${requests} API requests, rate limit remaining ${remaining}`);

// Don't publish an empty snapshot over a good one.
if (snap.streams.length && snap.streams.every((s) => s.error)) {
  console.error('every stream failed; not publishing');
  process.exit(1);
}
