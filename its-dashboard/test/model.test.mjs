// Run: node --test test/
// Fixtures are real check runs captured from openshift-pipelines/operator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildMatrix, classifyRun, parseBuildRun, parseTestRun,
  streamFromBranch, releaseBranchesFromRefs, columnMeta, konfluxRunUrl, failedTasksFromText, summarizeFailedTasks,
  parseOperatorVersions, testProfile, runProfilesFromTaskRuns, mergeProfiles, resolveProfile, pipelineRunName,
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
  assert.equal(t.column, 'acceptance');
  assert.equal(t.type, 'acceptance-tests-amd64');
  assert.equal(t.suffix, '1-23');
  assert.equal(columnMeta(t.column).label, 'Acceptance');
  assert.equal(parseTestRun('Red Hat Konflux / openshift-pipelines-index-4-21-1-25-upgrade-tests-amd64 / operator-1-25-index-4-21').column, 'upgrade');
  // Scenarios outside the two columns: parsed, but no column
  const n = parseTestRun('Red Hat Konflux / openshift-pipelines-index-5-0-nightly-enterprise-contract / operator-nightly-index-5-0');
  assert.equal(n.ocp, '5.0');
  assert.equal(n.column, null);
  for (const extra of ['openshift-pipelines-index-4-22-1-24-acceptance-tests-ginkgo', 'openshift-pipelines-index-4-22-nightly-ginkgo-tests-amd64', 'akshay-index-4-22-1-22-acceptance-tests-amd64']) {
    assert.equal(parseTestRun(`Red Hat Konflux / ${extra} / operator-x-index-4-22`).column, null, extra);
  }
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
  assert.deepEqual(columns.map((c) => c.key), ['acceptance', 'upgrade']);
  const r420 = rows.find((r) => r.ocp === '4.20');
  assert.equal(r420.build.status, 'pass');
  assert.equal(r420.build.component, 'operator-1-23-index-4-20');
  const upg = r420.tests.upgrade;
  assert.equal(upg.attempts.length, 2, 'rerun creates a second check run');
  assert.equal(upg.latest.id, 157408815015, 'newest attempt is the rerun');
  assert.equal(upg.status, 'fail');
  assert.equal(upg.attempts[1].status, 'fail');
  assert.equal(upg.application, 'openshift-pipelines-index-4-20-1-23');
  assert.equal(rows.find((r) => r.ocp === '4.21').tests['enterprise-contract'], undefined, 'EC not shown');
  const cfg = { konfluxUI: 'https://ui', namespace: 'ns' };
  assert.equal(konfluxRunUrl(upg.url, upg.application, cfg),
    'https://ui/ns/ns/applications/openshift-pipelines-index-4-20-1-23/pipelineruns/' + upg.url.split('/').pop());
  assert.match(konfluxRunUrl(r420.build.url, r420.application, cfg),
    /^https:\/\/ui\/ns\/ns\/applications\/openshift-pipelines-index-4-20-1-23\/pipelineruns\/operator-1-23-index-4\.20-on-push-/);
});

test('countCells counts reruns per commit', () => {
  // Fixture: the 4.20 and 4.22 upgrade tests were each rerun once on this commit.
  const runs = fixture('release-1-23');
  const { counts } = buildMatrix(runs, { suffix: '1-23', now: Date.parse('2026-12-22T07:30:00Z') });
  assert.equal(counts.reruns, 2);
  assert.equal(counts.rerunTests, 2);
  assert.equal(counts.buildReruns, 0);
  assert.deepEqual(counts.mostAttempts, { ocp: '4.20', column: 'upgrade', attempts: 2 });
  // A third attempt on one scenario: 3 reruns over 2 tests, and it becomes the "most".
  const extra = { ...runs.find((r) => r.name.includes('4-22-1-23-upgrade')), id: 1, started_at: '2026-12-22T07:00:00Z' };
  const more = buildMatrix([...runs, extra], { suffix: '1-23' }).counts;
  assert.equal(more.reruns, 3);
  assert.equal(more.rerunTests, 2);
  assert.deepEqual(more.mostAttempts, { ocp: '4.22', column: 'upgrade', attempts: 3 });
  // Build reruns are counted separately.
  const build = { ...runs.find((r) => r.name.endsWith('operator-1-23-index-4.14-on-push')), id: 2 };
  assert.equal(buildMatrix([...runs, build], { suffix: '1-23' }).counts.buildReruns, 1);
});

test('failedTasksFromText: integration-test table (markdown)', () => {
  const L = 'https://ui/ns/t/pipelinerun/upg-qghhp/logs';
  const text = [
    '<ul><li><b>Pipelinerun</b>: <a href="https://ui/ns/t/pipelinerun/upg-qghhp">upg-qghhp</a></li></ul>',
    '| Task | Duration | Test Suite | Status | Details | Note |',
    '| --- | --- | --- | --- | --- | --- |',
    `| <a href="${L}/provision-ephemeral-cluster">provision-ephemeral-cluster</a> | 17m13s |  | :heavy_check_mark: Reason: Succeeded | :heavy_check_mark: Reason: Succeeded |  |`,
    `| <a href="${L}/release-tests-pre-upgrade">release-tests-pre-upgrade</a> | 10m20s |  | :question: Reason: StepFailed | :question: Reason: StepFailed |  |`,
    `| <a href="${L}/verify-e2e-tests-status">verify-e2e-tests-status</a> | 5s |  | :question: Reason: StepFailed | :question: Reason: StepFailed |  |`,
    `| <a href="${L}/collect-logs">collect-logs</a> | 9s |  | :heavy_check_mark: Reason: Succeeded | :heavy_check_mark: Reason: Succeeded |  |`,
  ].join('\n');
  assert.deepEqual(failedTasksFromText(text), [
    { name: 'release-tests-pre-upgrade', url: `${L}/release-tests-pre-upgrade`, reason: 'StepFailed', duration: '10m20s' },
    { name: 'verify-e2e-tests-status', url: `${L}/verify-e2e-tests-status`, reason: 'StepFailed', duration: '5s' },
  ]);
});

test('failedTasksFromText: build table (Pipelines as Code HTML)', () => {
  const L = 'https://ui/ns/t/pipelinerun/idx-hsnc5/logs';
  const text = `<h4>Task Statuses:</h4>
<table>
  <tr><th>Status</th><th>Duration</th><th>Name</th></tr>
<tr>
<td>🟢 Succeeded</td>
<td>5 seconds</td><td>
[init](${L}/init)
</td></tr>
<tr>
<td>🔴 Failed</td>
<td>8 minutes</td><td>
[fbc-target-index-pruning-check](${L}/fbc-target-index-pruning-check)
</td></tr>
</table>`;
  assert.deepEqual(failedTasksFromText(text), [
    { name: 'fbc-target-index-pruning-check', url: `${L}/fbc-target-index-pruning-check`, reason: 'Failed', duration: '8 minutes' },
  ]);
  assert.deepEqual(failedTasksFromText(''), []);
  assert.deepEqual(failedTasksFromText(null), []);
});

test('summarizeFailedTasks: cause first, short label, grouped repeats', () => {
  const t = (name) => ({ name, url: `https://ui/${name}`, reason: 'StepFailed', duration: '1m' });
  const S = { summaryTasks: ['verify-e2e-tests-status'] };
  const one = summarizeFailedTasks(['install-pipelines-operator', 'verify-e2e-tests-status'].map(t), S);
  assert.equal(one.label, 'install-pipelines-operator', 'summary task dropped');
  assert.equal(one.causes.length, 1);
  const suites = summarizeFailedTasks(['release-tests-tls', 'release-tests-pac', 'release-tests-metrics', 'release-tests-ecosystem', 'verify-e2e-tests-status'].map(t), S);
  assert.equal(suites.label, 'release-tests: tls · pac · metrics');
  assert.equal(suites.more, 1);
  assert.equal(suites.causes.length, 4);
  const rep = summarizeFailedTasks(['build-images', 'build-images', 'build-images'].map(t), S);
  assert.equal(rep.label, 'build-images ×3');
  const onlySummary = summarizeFailedTasks([t('verify-e2e-tests-status')], S);
  assert.equal(onlySummary.label, 'verify-e2e-tests-status', 'shown when nothing else failed');
  const noPrefix = summarizeFailedTasks(['derive-channels', 'install-pre-upgrade-operator'].map(t), S);
  assert.equal(noPrefix.label, 'derive-channels · install-pre-upgrade-operator');
  assert.deepEqual(summarizeFailedTasks([], S), { causes: [], label: '', more: 0 });
});

test('cells expose the failed tasks of their latest attempt', () => {
  const runs = [{
    id: 1, name: 'Red Hat Konflux / openshift-pipelines-index-4-22-1-23-upgrade-tests-amd64 / operator-1-23-index-4-22',
    status: 'completed', conclusion: 'neutral', started_at: '2026-12-22T05:00:00Z', completed_at: '2026-12-22T06:00:00Z',
    details_url: 'https://ui/ns/t/pipelinerun/x', output: { title: 'Failed', summary: '' },
    failed_tasks: [{ name: 'release-tests-pre-upgrade', url: 'https://ui/l', reason: 'StepFailed', duration: '10m' }],
  }];
  const { rows } = buildMatrix(runs, { suffix: '1-23' });
  assert.equal(rows[0].tests.upgrade.failedTasks[0].name, 'release-tests-pre-upgrade');
});

test('only the Acceptance and Upgrade columns, other scenarios left off', () => {
  const runs = fixture('release-1-23');
  const now = Date.parse('2026-12-22T06:40:00Z');
  assert.ok(runs.some((r) => r.name.includes('-enterprise-contract')), 'EC runs exist in the fixture');
  const run = (scenario) => ({
    id: 1, name: `Red Hat Konflux / ${scenario} / operator-1-23-index-4-22`, status: 'completed', conclusion: 'failure',
    started_at: '2026-12-22T06:00:00Z', completed_at: '2026-12-22T06:30:00Z', details_url: 'https://ui/x', output: { title: 'Failed', summary: '' },
  });
  const extras = [run('openshift-pipelines-index-4-22-1-23-acceptance-tests-ginkgo'), run('akshay-index-4-22-1-23-upgrade-tests-amd64')];
  const base = buildMatrix(runs, { now, suffix: '1-23' });
  const m = buildMatrix([...runs, ...extras], { now, suffix: '1-23' });
  assert.deepEqual(m.columns.map((c) => c.label), ['Acceptance', 'Upgrade']);
  for (const r of m.rows) assert.deepEqual(Object.keys(r.tests).sort(), ['acceptance', 'upgrade']);
  assert.equal(m.counts.warn, 0, 'EC warnings not counted');
  assert.deepEqual(m.counts, base.counts, 'extra scenarios change nothing');
  assert.equal(m.counts.total, m.rows.length * 2);
});

test('nightly matrix: failed builds block tests', () => {
  const runs = fixture('nightly');
  const { rows } = buildMatrix(runs, { now: Date.parse('2026-12-08T12:00:00Z'), suffix: 'nightly', commitTime: '2026-12-08T08:00:59Z' });
  const r414 = rows.find((r) => r.ocp === '4.14');
  assert.equal(r414.build.status, 'fail');
  assert.equal(r414.tests.acceptance.kind, 'placeholder');
  assert.equal(r414.tests.acceptance.status, 'blocked');
  const r50 = rows.find((r) => r.ocp === '5.0');
  assert.equal(r50.build.status, 'pass');
  assert.equal(r50.tests.acceptance.status, 'fail');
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
  assert.equal(rows.find((r) => r.ocp === '4.20').tests.upgrade.status, 'fail');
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

test('parseOperatorVersions reads versions from project.yaml', () => {
  const py = 'versions:\n  current: 1.24.5\n  previous: 1.24.4\n  previous_range: 1.23.0\n  channel: pipelines-1.24\n  openshift:\n    latest: 4.22 # x\nimages:\n  - name: A\n';
  assert.deepEqual(parseOperatorVersions(py), { current: '1.24.5', previous: '1.24.4', channel: 'pipelines-1.24' });
  assert.equal(parseOperatorVersions('images: []\n'), null);
});

test('testProfile mirrors the pipeline rules', () => {
  const v124 = { current: '1.24.5', previous: '1.24.4', channel: 'pipelines-1.24' };
  const v125 = { current: '1.25.0', previous: '1.24.4', channel: 'pipelines-1.25' };
  const rel = (versions) => ({ versions, release: true });
  // arch by OCP minor parity, FIPS for <= 4.20
  assert.deepEqual(testProfile('4.21', 'acceptance', rel(v124)), { arch: 'arm64', fips: false });
  assert.deepEqual(testProfile('4.20', 'acceptance', rel(v124)), { arch: 'amd64', fips: true });
  // upgrades: odd + released channel -> z-stream; even -> minor; unreleased -> minor
  assert.deepEqual(testProfile('4.21', 'upgrade', rel(v124)).upgrade, { kind: 'z-stream', from: '1.24.4', to: '1.24.5' });
  assert.deepEqual(testProfile('4.22', 'upgrade', rel(v124)).upgrade, { kind: 'minor', from: '1.23', to: '1.24.5' });
  assert.deepEqual(testProfile('4.21', 'upgrade', rel(v125)).upgrade, { kind: 'minor', from: '1.24', to: '1.25.0' });
  // next/nightly: no derivable source
  assert.deepEqual(testProfile('4.21', 'upgrade', { versions: { current: '5.0.5-933' }, release: false }).upgrade, { kind: 'none' });
  assert.equal(testProfile('5.0', 'acceptance', rel(v124)).fips, true, 'the pipelines only compare the minor (0 <= 20)');
  assert.equal(testProfile('4.22', 'acceptance', rel(v124)).upgrade, undefined);
});

test('runProfilesFromTaskRuns reads extract-ocp-version and derive-channels results', () => {
  const tr = (plr, task, results) => ({ metadata: { labels: { 'tekton.dev/pipelineRun': plr, 'tekton.dev/pipelineTask': task } }, status: { results: Object.entries(results).map(([name, value]) => ({ name, value })) } });
  const profiles = runProfilesFromTaskRuns([
    tr('acc-4-21-x', 'extract-ocp-version', { clusterArch: 'arm64', fips: 'false', computeNodeType: 'm6g.2xlarge', releases: '{"latest":{"release":{"channel":"stable","version":"4.21"}}}' }),
    tr('upg-4-23-y', 'extract-ocp-version', { clusterArch: 'arm64', fips: 'false', releases: '{"latest":{"release":{"channel":"nightly"}}}' }),
    tr('upg-4-23-y', 'derive-channels', { previousChannel: 'pipelines-1.24', releaseTestsBranch: 'release-v1.24' }),
    tr('still-running', 'extract-ocp-version', {}),
  ]);
  assert.deepEqual(profiles['acc-4-21-x'], { arch: 'arm64', fips: false, nodeType: 'm6g.2xlarge', ocpStream: 'stable' });
  assert.deepEqual(profiles['upg-4-23-y'], { arch: 'arm64', fips: false, ocpStream: 'nightly', previousChannel: 'pipelines-1.24' });
  assert.equal(profiles['still-running'], undefined, 'no results yet');
  assert.equal(pipelineRunName('https://ui/ns/t/pipelinerun/acc-4-21-x'), 'acc-4-21-x');
});

test('mergeProfiles keeps earlier captures for runs still referenced', () => {
  const merged = mergeProfiles({ old: { arch: 'amd64' }, gone: { arch: 'arm64' } }, { old: { previousChannel: 'pipelines-1.23' }, now: { arch: 'arm64' } }, ['old', 'now']);
  assert.deepEqual(merged, { old: { arch: 'amd64', previousChannel: 'pipelines-1.23' }, now: { arch: 'arm64' } });
});

test('resolveProfile prefers what the run used', () => {
  const v = { current: '1.24.5', previous: '1.24.4', channel: 'pipelines-1.24' };
  const rule = testProfile('4.21', 'upgrade', { versions: v, release: true });
  assert.equal(resolveProfile(rule, null, v).source, 'rules');
  assert.equal(resolveProfile(rule, null, v).upgrade.source, 'rules');
  // the run fell back to a minor upgrade (channel not released on redhat-operators yet)
  const run = resolveProfile(rule, { arch: 'arm64', fips: false, previousChannel: 'pipelines-1.23' }, v);
  assert.equal(run.source, 'run');
  assert.deepEqual(run.upgrade, { kind: 'minor', from: '1.23', to: '1.24.5', source: 'run' });
  assert.deepEqual(resolveProfile(rule, { previousChannel: 'pipelines-1.24' }, v).upgrade, { kind: 'z-stream', from: '1.24', to: '1.24.5', source: 'run' });
  // a pipeline change shows up as soon as a run is captured (here: FIPS turned on)
  assert.equal(resolveProfile(testProfile('4.22', 'acceptance', {}), { arch: 'amd64', fips: true }, v).fips, true);
});

test('streams', () => {
  assert.equal(streamFromBranch('release-v1.23.x').suffix, '1-23');
  assert.equal(streamFromBranch('next').suffix, 'next');
  const refs = ['release-v1.23.x', 'release-v1.25.x', 'release-v1.24.x', 'release-v1.9.x-foo']
    .map((b) => ({ ref: `refs/heads/${b}` }));
  assert.deepEqual(releaseBranchesFromRefs(refs, 2), ['release-v1.25.x', 'release-v1.24.x']);
});
