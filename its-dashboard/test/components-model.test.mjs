// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  releaseOrder, buildState, ecState, operatorState, syncState,
  summarizeRepo, summarizeRelease, matchesSearch, shortDigest,
} from '../public/components-model.js';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const img = (o = {}) => ({
  component: 'controller', image_name: 'pipelines-controller-rhel9', component_label: 'tektoncd-pipeline-1-24-controller',
  conclusion: 'success', build_started_at: '2026-12-22T10:00:00Z', ec_status: 'warning',
  konflux_image_digest: 'sha256:aaa', project_yaml_digest: 'sha256:aaa', update_pr: null, ...o,
});
const repo = (o = {}) => ({
  name: 'tektoncd-pipeline', upstream_repo: 'tektoncd/pipeline', upstream_branch: 'release-v1.3.x',
  upstream_sha: 'u1', head_sha: 'u1', in_sync: true, branch_exists: true, comp_yaml_match: true,
  downstream_repo: 'openshift-pipelines/tektoncd-pipeline', downstream_branch: 'release-v1.24.x',
  component_builds: [img()], ...o,
});

test('releaseOrder: nightly, next, then newest release first', () => {
  assert.deepEqual(releaseOrder(['1.23', 'next', '1.25', 'nightly', '1.24', '1.9']), ['nightly', 'next', '1.25', '1.24', '1.23', '1.9']);
});

test('buildState flags builds stuck in progress', () => {
  assert.equal(buildState(img(), NOW), 'pass');
  assert.equal(buildState(img({ conclusion: 'failure' }), NOW), 'fail');
  assert.equal(buildState(img({ conclusion: 'running', build_started_at: '2026-12-22T11:30:00Z' }), NOW), 'running');
  assert.equal(buildState(img({ conclusion: 'running', build_started_at: '2026-12-21T08:20:51Z' }), NOW), 'stale');
  assert.equal(buildState(img({ conclusion: '' }), NOW), 'none');
});

test('ecState', () => {
  assert.equal(ecState(img()), 'warn');
  assert.equal(ecState(img({ ec_status: 'failure' })), 'fail');
  assert.equal(ecState(img({ ec_status: '' })), 'none');
});

test('operatorState: what goes into the operator', () => {
  assert.equal(operatorState(img()), 'current');
  assert.equal(operatorState(img({ konflux_image_digest: 'sha256:bbb' })), 'behind');
  assert.equal(operatorState(img({ project_yaml_digest: '' })), 'missing');
  assert.equal(operatorState(img({ konflux_image_digest: '' })), 'unknown');
});

test('syncState', () => {
  assert.equal(syncState(repo()), 'in-sync');
  assert.equal(syncState(repo({ in_sync: false, head_sha: 'u0' })), 'out-of-sync');
  assert.equal(syncState(repo({ upstream_repo: '' })), 'downstream-only');
  assert.equal(syncState(repo({ branch_exists: false })), 'no-branch');
  assert.equal(syncState(repo({ upstream_sha: '' })), 'unknown');
});

test('summarizeRepo: attention rules', () => {
  assert.equal(summarizeRepo(repo(), NOW).attention, false, 'healthy repo');
  assert.equal(summarizeRepo(repo({ in_sync: false, head_sha: 'u0' }), NOW).attention, true, 'out of sync');
  assert.equal(summarizeRepo(repo({ component_builds: [img({ conclusion: 'failure' })] }), NOW).attention, true, 'build failed');
  assert.equal(summarizeRepo(repo({ component_builds: [img({ ec_status: 'failure' })] }), NOW).attention, true, 'EC failed');
  const behindWithPr = summarizeRepo(repo({ component_builds: [img({ konflux_image_digest: 'sha256:new', update_pr: { number: 1, url: 'u', title: 't' } })] }), NOW);
  assert.equal(behindWithPr.attention, false, 'behind but an update PR is open');
  assert.equal(behindWithPr.operator.prs, 1);
  const behindNoPr = summarizeRepo(repo({ component_builds: [img({ konflux_image_digest: 'sha256:new' })] }), NOW);
  assert.equal(behindNoPr.attention, true, 'behind and nothing will update it');
  assert.equal(summarizeRepo(repo({ comp_yaml_match: false }), NOW).attention, true, 'upstream operator pins a wrong version');
  const inactive = summarizeRepo(repo({ branch_exists: false, in_sync: false }), NOW);
  assert.equal(inactive.active, false);
  assert.equal(inactive.attention, false, 'repos without a branch for this release are ignored');
});

test('summarizeRepo: worst state and counts', () => {
  const s = summarizeRepo(repo({ component_builds: [img(), img({ conclusion: 'failure' }), img({ conclusion: 'running', build_started_at: '2026-12-20T00:00:00Z' })] }), NOW);
  assert.equal(s.build.worst, 'fail');
  assert.deepEqual(s.build.counts, { pass: 1, fail: 1, stale: 1 });
});

test('summarizeRelease counts only repos with a branch', () => {
  const rel = {
    components: [
      repo(),
      repo({ name: 'b', in_sync: false, head_sha: 'x', component_builds: [img({ conclusion: 'failure', konflux_image_digest: 'sha256:new' })] }),
      repo({ name: 'c', branch_exists: false, component_builds: [img({ conclusion: 'failure' })] }),
    ],
  };
  const { counts, tone } = summarizeRelease(rel, NOW);
  assert.equal(counts.repos, 2);
  assert.equal(counts.images, 2);
  assert.equal(counts.outOfSync, 1);
  assert.equal(counts.buildFailed, 1);
  assert.equal(counts.behind, 1);
  assert.equal(counts.behindWithoutPr, 1);
  assert.equal(counts.attention, 1);
  assert.equal(tone, 'critical');
});

test('matchesSearch and shortDigest', () => {
  const s = summarizeRepo(repo(), NOW);
  assert.equal(matchesSearch(s, ''), true);
  assert.equal(matchesSearch(s, 'PIPELINE'), true);
  assert.equal(matchesSearch(s, 'controller-rhel9'), true);
  assert.equal(matchesSearch(s, 'chains'), false);
  assert.equal(shortDigest('sha256:c6bca955236a20b1e8'), 'c6bca955236a');
});
