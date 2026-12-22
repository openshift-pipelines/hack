// GitHub data loading, shared by the browser (live mode) and
// generate-data.mjs (the snapshot published every 5 minutes by the
// ITS Dashboard workflow). `gh(path)` is an authenticated GET returning JSON.
import { releaseBranchesFromRefs, streamFromBranch, failedTasksFromText, parseOperatorVersions } from './model.js';

/** Keep only the check-run fields the dashboard uses (the long task table in
 * output.text is reduced to its failed tasks). */
export function trimRun(r) {
  const failed = failedTasksFromText(r.output?.text);
  return {
    ...(failed.length ? { failed_tasks: failed } : {}),
    id: r.id,
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
    started_at: r.started_at,
    completed_at: r.completed_at,
    details_url: r.details_url,
    html_url: r.html_url,
    output: { title: r.output?.title ?? null, summary: r.output?.summary ?? null },
  };
}

/** Commit from the REST API -> { sha, message (first line), date, author }. */
export function trimCommit(c) {
  return {
    sha: c.sha,
    message: (c.commit?.message || '').split('\n')[0].trim(),
    date: c.commit?.committer?.date || c.commit?.author?.date || null,
    author: c.author?.login || c.commit?.author?.name || '',
  };
}

export async function listStreams(gh, cfg) {
  const refs = await gh(`/repos/${cfg.operatorRepo}/git/matching-refs/heads/release-v`);
  return [...cfg.fixedStreams, ...releaseBranchesFromRefs(refs, cfg.maxReleaseStreams)].map(streamFromBranch);
}

export async function listIndexCommits(gh, cfg, branch) {
  const q = new URLSearchParams({ sha: branch, path: cfg.indexPath, per_page: String(cfg.commitsPerStream) });
  return (await gh(`/repos/${cfg.operatorRepo}/commits?${q}`)).map(trimCommit);
}

/** versions.current / previous / channel from the operator's project.yaml on a branch. */
export async function getOperatorVersions(gh, cfg, branch) {
  const d = await gh(`/repos/${cfg.operatorRepo}/contents/project.yaml?ref=${encodeURIComponent(branch)}`);
  const bytes = Uint8Array.from(atob((d.content || '').replace(/\s/g, '')), (c) => c.charCodeAt(0));
  return parseOperatorVersions(new TextDecoder().decode(bytes));
}

export async function getCommit(gh, cfg, sha) {
  return trimCommit(await gh(`/repos/${cfg.operatorRepo}/commits/${sha}`));
}

export async function listCheckRuns(gh, cfg, sha) {
  const all = [];
  for (let page = 1; page <= 5; page++) {
    const d = await gh(`/repos/${cfg.operatorRepo}/commits/${sha}/check-runs?per_page=100&filter=all&page=${page}`);
    all.push(...d.check_runs.map(trimRun));
    if (all.length >= d.total_count || d.check_runs.length < 100) break;
  }
  return all;
}

/**
 * Snapshot of every stream: its recent index commits, and check runs for the
 * newest `runsPerStream` of them.
 */
export async function buildSnapshot(gh, cfg, { runsPerStream = 3, now = () => new Date() } = {}) {
  const streams = await listStreams(gh, cfg);
  const runs = {};
  const out = await Promise.all(streams.map(async (s) => {
    try {
      const commits = await listIndexCommits(gh, cfg, s.branch);
      for (const c of commits.slice(0, runsPerStream)) runs[c.sha] = await listCheckRuns(gh, cfg, c.sha);
      const versions = await getOperatorVersions(gh, cfg, s.branch).catch(() => null);
      return { branch: s.branch, commits, versions, error: null };
    } catch (e) {
      return { branch: s.branch, commits: [], error: e.message };
    }
  }));
  return {
    version: 1,
    generatedAt: now().toISOString(),
    operatorRepo: cfg.operatorRepo,
    indexPath: cfg.indexPath,
    runsPerStream,
    streams: out,
    runs,
  };
}
