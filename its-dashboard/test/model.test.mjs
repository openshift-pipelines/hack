// Run: node --test test/
// Fixtures are real check runs captured from openshift-pipelines/operator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildMatrix, classifyRun, parseBuildRun, parseTestRun,
  streamFromBranch, releaseBranchesFromRefs, columnMeta, konfluxRunUrl,
} from '../public/model.js';
import { buildSnapshot } from '../public/github.js';

const fixture = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url)));

test('parseBuildRun', () => {
  assert.deepEqual(parseBuildRun('Konflux kflux-prd-rh02 / operator-1-23-index-4.22-on-push'), {
    ocp: '4.22', pipeline: 'operator-1-23-index-4.22-on-push', component: 'operator-1-23-index-4-22',
  });
  assert.equal(parseBuildRun('Konflux kflux-prd-rh02 / operator-nightly-index-5.0-on-push').component, 'operator-nightly-index-5-0');
  assert.equal(parseBuildRun('Red Hat Konflux / foo / bar'), null);
});

test('parseTestRun', () => {
  const t = parseTestRun('Red Hat Konflux / openshift-pipelines-index-4-22-1-23-acceptance-tests-amd64 / operator-1-23-index-4-22');
  assert.equal(t.ocp, '4.22');
  assert.equal(t.scenario, 'openshift-pipelines-index-4-22-1-23-acceptance-tests-amd64');
  assert.equal(t.application, 'openshift-pipelines-index-4-22-1-23');
  assert.equal(t.column, 'acceptance-tests-amd64');
  assert.equal(t.suffix, '1-23');
  const n = parseTestRun('Red Hat Konflux / openshift-pipelines-index-5-0-nightly-enterprise-contract / operator-nightly-index-5-0');
  assert.equal(n.ocp, '5.0');
  assert.equal(n.column, 'enterprise-contract');
  const custom = parseTestRun('Red Hat Konflux / akshay-index-4-22-1-22-acceptance-tests-amd64 / operator-1-22-index-4-22');
  assert.equal(custom.column, 'akshay:acceptance-tests-amd64');
  assert.equal(columnMeta(custom.column).label, 'Acceptance (akshay)');
});

test('classifyRun maps neutral optional scenarios by title', () => {
  const now = Date.parse('2026-12-22T07:00:00Z');
  assert.equal(classifyRun({ status: 'completed', conclusion: 'neutral', output: { title: 'Failed' } }, now), 'fail');
  assert.equal(classifyRun({ status: 'completed', conclusion: 'neutral', output: { title: 'Warning' } }, now), 'warn');
  assert.equal(classifyRun({ status: 'completed', conclusion: 'neutral', output: { title: 'Passed' } }, now), 'pass');
  assert.equal(classifyRun({ status: 'completed', conclusion: 'success', output: { title: 'Success' } }, now), 'pass');
  assert.equal(classifyRun({ status: 'completed', conclusion: 'cancelled' }, now), 'cancelled');
  assert.equal(classifyRun({ status: 'in_progress', started_at: '2026-12-22T06:30:00Z' }, now), 'running');
  assert.equal(classifyRun({ status: 'in_progress', started_at: '2026-12-22T01:00:00Z' }, now), 'stale');
  assert.equal(classifyRun({ status: 'queued' }, now), 'queued');
});

test('release 1.23 matrix: latest attempt wins, reruns counted', () => {
  const runs = fixture('release-1-23');
  const now = Date.parse('2026-12-22T06:40:00Z');
  const { rows, columns } = buildMatrix(runs, { now, suffix: '1-23', commitTime: '2026-12-22T05:35:49Z' });
  assert.deepEqual(rows.map((r) => r.ocp), ['4.14', '4.16', '4.18', '4.19', '4.20', '4.21', '4.22']);
  assert.deepEqual(columns.map((c) => c.key), ['acceptance-tests-amd64', 'upgrade-tests-amd64', 'enterprise-contract']);
  const r420 = rows.find((r) => r.ocp === '4.20');
  assert.equal(r420.build.status, 'pass');
  assert.equal(r420.build.component, 'operator-1-23-index-4-20');
  const upg = r420.tests['upgrade-tests-amd64'];
  assert.equal(upg.attempts.length, 2, 'rerun creates a second check run');
  assert.equal(upg.latest.id, 157408815015, 'newest attempt is the rerun');
  assert.equal(upg.status, 'fail');
  assert.equal(upg.attempts[1].status, 'fail');
  assert.equal(upg.application, 'openshift-pipelines-index-4-20-1-23');
  assert.equal(rows.find((r) => r.ocp === '4.21').tests['enterprise-contract'].status, 'warn');
  const cfg = { konfluxUI: 'https://ui', namespace: 'ns' };
  assert.equal(konfluxRunUrl(upg.url, upg.application, cfg),
    'https://ui/ns/ns/applications/openshift-pipelines-index-4-20-1-23/pipelineruns/' + upg.url.split('/').pop());
  assert.match(konfluxRunUrl(r420.build.url, r420.application, cfg),
    /^https:\/\/ui\/ns\/ns\/applications\/openshift-pipelines-index-4-20-1-23\/pipelineruns\/operator-1-23-index-4\.20-on-push-/);
});

test('hiddenTypes drops Enterprise Contract from columns and counts', () => {
  const runs = fixture('release-1-23');
  const now = Date.parse('2026-12-22T06:40:00Z');
  const all = buildMatrix(runs, { now, suffix: '1-23' });
  const noEc = buildMatrix(runs, { now, suffix: '1-23', hiddenTypes: ['enterprise-contract'] });
  assert.deepEqual(noEc.columns.map((c) => c.key), ['acceptance-tests-amd64', 'upgrade-tests-amd64']);
  for (const r of noEc.rows) assert.equal(r.tests['enterprise-contract'], undefined);
  assert.equal(all.counts.warn > 0, true, 'EC warnings exist in the fixture');
  assert.equal(noEc.counts.warn, 0);
  assert.equal(noEc.counts.total, all.counts.total - noEc.rows.length);
});

test('nightly matrix: failed builds block tests', () => {
  const runs = fixture('nightly');
  const { rows } = buildMatrix(runs, { now: Date.parse('2026-12-08T12:00:00Z'), suffix: 'nightly', commitTime: '2026-12-08T08:00:59Z' });
  const r414 = rows.find((r) => r.ocp === '4.14');
  assert.equal(r414.build.status, 'fail');
  assert.equal(r414.tests['acceptance-tests-amd64'].kind, 'placeholder');
  assert.equal(r414.tests['acceptance-tests-amd64'].status, 'blocked');
  const r50 = rows.find((r) => r.ocp === '5.0');
  assert.equal(r50.build.status, 'pass');
  assert.equal(r50.tests['acceptance-tests-amd64'].status, 'fail');
});

test('next matrix parses', () => {
  const { rows } = buildMatrix(fixture('next'), { suffix: 'next' });
  assert.ok(rows.length > 0);
  for (const r of rows) assert.match(r.application, /^openshift-pipelines-index-\d+-\d+-next$/);
});

test('buildSnapshot: streams, commits, runs for the newest N commits', async () => {
  const cfg = { operatorRepo: 'o/r', indexPath: 'p', fixedStreams: ['nightly'], maxReleaseStreams: 1, commitsPerStream: 4 };
  const runs = fixture('release-1-23');
  const calls = [];
  const commit = (sha) => ({ sha, commit: { message: `msg ${sha}\nbody`, committer: { date: '2026-12-22T05:00:00Z' } }, author: { login: 'bot' } });
  const gh = async (path) => {
    calls.push(path);
    if (path.includes('/git/matching-refs/')) return [{ ref: 'refs/heads/release-v1.23.x' }, { ref: 'refs/heads/release-v1.22.x' }];
    if (path.includes('/commits?')) return ['a1', 'a2', 'a3', 'a4'].map(commit);
    if (path.includes('/check-runs')) return { total_count: runs.length, check_runs: runs.map((r) => ({ ...r, app: { big: 'x' } })) };
    throw new Error(`unexpected ${path}`);
  };
  const snap = await buildSnapshot(gh, cfg, { runsPerStream: 2, now: () => new Date('2026-12-22T06:00:00Z') });
  assert.deepEqual(snap.streams.map((s) => s.branch), ['nightly', 'release-v1.23.x']);
  assert.deepEqual(snap.streams[0].commits[0], { sha: 'a1', message: 'msg a1', date: '2026-12-22T05:00:00Z', author: 'bot' });
  assert.deepEqual(Object.keys(snap.runs).sort(), ['a1', 'a2'], 'runs only for the newest 2 commits');
  assert.equal(snap.runs.a1[0].app, undefined, 'runs are trimmed');
  assert.equal(snap.generatedAt, '2026-12-22T06:00:00.000Z');
  // trimmed runs still classify and parse the same
  const { rows } = buildMatrix(snap.runs.a1, { suffix: '1-23', now: Date.parse('2026-12-22T06:40:00Z') });
  assert.equal(rows.find((r) => r.ocp === '4.20').tests['upgrade-tests-amd64'].status, 'fail');
  assert.equal(calls.filter((p) => p.includes('/check-runs')).length, 2 * 2, '2 streams x 2 commits');
});

test('buildSnapshot keeps going when one stream fails', async () => {
  const cfg = { operatorRepo: 'o/r', indexPath: 'p', fixedStreams: ['nightly', 'next'], maxReleaseStreams: 0, commitsPerStream: 1 };
  const gh = async (path) => {
    if (path.includes('/git/matching-refs/')) return [];
    if (path.includes('sha=next')) throw new Error('boom');
    if (path.includes('/commits?')) return [{ sha: 'n1', commit: { message: 'm', committer: { date: 'd' } } }];
    return { total_count: 0, check_runs: [] };
  };
  const snap = await buildSnapshot(gh, cfg);
  assert.equal(snap.streams[0].error, null);
  assert.equal(snap.streams[1].error, 'boom');
  assert.deepEqual(snap.streams[1].commits, []);
});

test('konfluxRunUrl', () => {
  const cfg = { konfluxUI: 'https://ui', namespace: 'tenant' };
  assert.equal(konfluxRunUrl('https://ui/ns/tenant/pipelinerun/run-abc', 'app-1', cfg), 'https://ui/ns/tenant/applications/app-1/pipelineruns/run-abc');
  assert.equal(konfluxRunUrl('https://ui/ns/tenant/applications/x/pipelineruns/run-abc?tab=logs', 'app-1', cfg), 'https://ui/ns/tenant/applications/app-1/pipelineruns/run-abc');
  assert.equal(konfluxRunUrl('https://github.com/o/r/runs/1', 'app-1', cfg), 'https://github.com/o/r/runs/1', 'non-Konflux URL kept');
  assert.equal(konfluxRunUrl('https://ui/ns/tenant/pipelinerun/run-abc', null, cfg), 'https://ui/ns/tenant/pipelinerun/run-abc', 'no app: keep original');
  assert.equal(konfluxRunUrl(null, 'app', cfg), null);
});

test('streams', () => {
  assert.equal(streamFromBranch('release-v1.23.x').suffix, '1-23');
  assert.equal(streamFromBranch('next').suffix, 'next');
  const refs = ['release-v1.23.x', 'release-v1.25.x', 'release-v1.24.x', 'release-v1.9.x-foo']
    .map((b) => ({ ref: `refs/heads/${b}` }));
  assert.deepEqual(releaseBranchesFromRefs(refs, 2), ['release-v1.25.x', 'release-v1.24.x']);
});
