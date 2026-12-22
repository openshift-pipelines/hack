#!/usr/bin/env node
// Write the ITS dashboard data snapshot (its-data.json).
// Run by the ITS Dashboard workflow every 5 minutes with the workflow's
// GITHUB_TOKEN; locally: GITHUB_TOKEN=$(gh auth token) node generate-data.mjs out.json
import { writeFile } from 'node:fs/promises';
import { CONFIG } from './public/config.js';
import { buildSnapshot } from './public/github.js';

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
