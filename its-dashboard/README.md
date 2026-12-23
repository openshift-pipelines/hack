# ITS Monitor

Live dashboard of Konflux **index builds** and **integration tests (ITS)** for the
OpenShift Pipelines operator, per OCP version, for every stream: `nightly`, `next`
and the newest `release-vX.Y.x` branches.

Published at **https://openshift-pipelines.github.io/hack/**. The second tab is
the **Component Monitor** (`#t=components`; the old `/hack/component-monitor/`
URL redirects there). See [Component Monitor tab](#component-monitor-tab).

For each stream it shows the newest commit that touches `.konflux/olm-catalog/index`
("Update catalog", placeholder bumps, retrigger commits). That's the commit that
rebuilds the index images and then runs the acceptance, upgrade and Enterprise
Contract scenarios on each OCP version.

- Index build status per OCP, from the 5-minute snapshot (or within about a minute of the push in Live mode)
- Two test columns per OCP: **Acceptance** and **Upgrade**, from each stream's
  `openshift-pipelines-index-<ocp>-<stream>-{acceptance,upgrade}-tests-<arch>`
  scenarios. hack's ITS templates point 1.23 at the operator's plain pipeline
  files and later releases at the `-ginkgo` ones; that is internal and not
  shown. Other scenarios (Enterprise Contract, extra or personal ones) are left off.
- A link to the Konflux pipeline run for every cell, passed or failed
- Attempt history: a rerun shows up as another attempt on the same cell; each
  stream's header and tile count the reruns on that commit (hover for the most
  re-run test)
- Failed cells (tests and index builds) name the failed pipeline task(s) in one
  line, e.g. `release-tests: tls · pac · metrics +2` or `build-images ×4`. The
  summary task that fails whenever a test failed (`summaryTasks` in
  `config.js`) is left out. One task links to its logs; several open a list
  with a log link per task
- Test profile tags, derived the same way as the operator's test pipelines
  (`.konflux/tekton/*-test-pipeline.yaml` for 1.23, `*-test-ginkgo-pipeline.yaml`
  for later releases; both use the same rules): each OCP row shows the
  cluster architecture (odd OCP minor → arm64, even → amd64) and FIPS (OCP ≤
  4.20); each upgrade cell shows the expected upgrade path, from the operator's
  `project.yaml` versions (odd minor and a released channel → `z-stream
  1.24.4 → 1.24.5`, otherwise `minor 1.23 → 1.24.5`; next/nightly → no
  upgrade source). When the ITS workflow catches a test run while it is on the
  cluster, it reads what the run actually used from its TaskRun results
  (`extract-ocp-version`: architecture, FIPS, OCP stable/nightly payload;
  `derive-channels`: upgrade source channel) and keeps it in the snapshot.
  Those tags are solid; tags derived only from the rules are dashed
  ("expected"), so pipeline changes show up as soon as a run is captured
- A commit picker to look at older index commits; links can be shared (`#s=release-v1.23.x&c=<sha>`)
- **Rerun ↗**: opens the run in Konflux to rerun that one scenario (see below)

## How it works

The page is static and has no backend. Its data is the **GitHub check runs** that
Konflux posts on each operator commit. Reading it needs no Konflux credentials.
There are two modes:

| Mode | Data source | Freshness | Viewer needs |
|---|---|---|---|
| **Snapshot** (default) | `its-data.json`, published every 5 minutes by the [ITS Dashboard workflow](../.github/workflows/its-dashboard.yaml) using its own `GITHUB_TOKEN` | about 5–7 min; **Refresh now ↗** opens the workflow so you can run it right away | nothing |
| **Live** (toggle in the top bar) | the GitHub API, straight from the browser | about 1 min | own GitHub token (Settings), no scopes needed |

In snapshot mode the browser makes no GitHub API calls, so there are no rate
limits for anyone. The snapshot has check runs for the latest 3 index commits of
each stream; older commits in the picker need Live mode.

| Check run name | Meaning |
|---|---|
| `Konflux kflux-prd-rh02 / operator-1-23-index-4.22-on-push` | index build for OCP 4.22 |
| `Red Hat Konflux / openshift-pipelines-index-4-22-1-23-acceptance-tests-amd64 / operator-1-23-index-4-22` | one integration test scenario |

Optional scenarios always end with the conclusion `neutral`. The real result is in
the check run title (`Failed`, `Warning`, ...), and the dashboard reads it from there.

## Rerunning one test

Every cell links to its Konflux pipeline run. **Rerun ↗** opens that run in
Konflux (`/ns/<ns>/applications/<app>/pipelineruns/<run>`), where *Actions →
Rerun* reruns only that scenario, on the same snapshot. It uses your own Konflux
login and permissions; the dashboard holds no Konflux credentials. This still
works after the pipeline run is pruned from the cluster, as long as the snapshot
exists (about a month).

For a failed index build, Rerun opens the build pipeline run. A Konflux rebuild
builds the **current HEAD** of the branch for that OCP index.

## Testing locally before you push

```sh
make -C its-dashboard serve     # http://localhost:8080
```

This builds **the same site the workflows deploy** into `its-dashboard/_site` and
serves it:
- ITS Monitor, with a fresh `its-data.json` generated through your `gh` login
- the Component Monitor tab, with the live `data.json` (to preview a locally
  generated one, run `component-monitor/generate_data.py` first, then
  `./assemble-site.sh _site` without `PREFER_LIVE_DATA`)

Re-run it to refresh the snapshot. `make -C its-dashboard data` writes just the
snapshot.

## Live mode token

Live mode needs a GitHub token: anonymous API access is 60 requests/hour per IP,
shared by everyone behind the same VPN egress. Create a classic token with **no
scopes** ([link](https://github.com/settings/tokens/new?description=ITS%20Monitor&scopes=)),
since the data is public, and paste it in **Settings**. It's stored in this
browser's `localStorage`, which other pages on the same `*.github.io` origin can read.

## Hosting

The hack repo has a single GitHub Pages site, and every deploy replaces all of it.
Both workflows that deploy build the full site with
[`assemble-site.sh`](assemble-site.sh):

| Path | Content | Deployed by |
|---|---|---|
| `/` | ITS Monitor (`its-dashboard/public`) and its `its-data.json` snapshot | both |
| `/component-monitor/` | Component Monitor `data.json` and a redirect to the tab | both |

- [`its-dashboard.yaml`](../.github/workflows/its-dashboard.yaml)
  - On PRs: runs the tests, generates a snapshot and assembles the site (smoke test).
  - Every 5 minutes, on pushes to `main` and on *Run workflow*: generates `its-data.json` with the workflow's `GITHUB_TOKEN` (about 21 API requests per run) and deploys. It carries Component Monitor's `data.json` over from the live site.
- [`component-monitor.yaml`](../.github/workflows/component-monitor.yaml): every 15 minutes, regenerates `data.json` (needs `KONFLUX_TOKEN`) and deploys the same layout, carrying `its-data.json` over from the live site.
- [`dashboard-ticker.yaml`](../.github/workflows/dashboard-ticker.yaml) starts those two on time. GitHub's cron is best effort and drops most runs at these intervals (the `*/5` schedule fired once in 10 hours), so the ticker runs [`ticker.sh`](ticker.sh) in a loop: ITS every 5 minutes, Component Monitor every 15, one at a time, waiting for each run to finish. Each loop lasts about 5.5 hours (the job limit is 6) and then starts the next one; an hourly schedule restarts it if that chain breaks. It keeps one runner busy (free for public repos). To pause refreshes, disable the *Dashboard Ticker* workflow. The two workflows keep their own schedules as a fallback.

## Component Monitor tab

For each release in `config/downstream/releases` (nightly, next, 1.25, …), one
row per downstream repo, expandable to one row per image:

| Column | Source | States |
|---|---|---|
| Source sync | upstream branch head vs the downstream `head` file | In sync / Out of sync / Downstream only / No branch |
| Built from | Konflux Component status `lastBuiltCommit` + `lastPromotedImage` | commit and digest |
| Build | check run Konflux posts on that commit (fallback: PipelineRun on the cluster or in Tekton Results via `opc`) | Passed / Failed / Running / Stuck? (running > 4 h) |
| Enterprise Contract | EC check run on that commit (same fallback) | Passed / Warnings / Failed |
| In operator | built digest vs the digest in the operator's `project.yaml`; open Konflux update PR | Current / Behind (+ PR link) / Not in operator |

"Only rows needing attention" keeps repos with a failed or stuck build, failed
EC, upstream drift, an image that is behind **without** an update PR, or an
upstream `components.yaml` version mismatch. Data comes from
[`component-monitor.yaml`](../.github/workflows/component-monitor.yaml), which
needs the read-only `KONFLUX_TOKEN` (see the workflow header).

## Configuration

Everything is set in [`public/config.js`](public/config.js): operator repo, index
path, streams, Konflux namespace/URLs, refresh interval, and the "stuck" threshold
(a test still in progress after 4 hours is flagged).

## Development

```sh
make -C its-dashboard test    # unit tests for the data model, run against real check-run fixtures
make -C its-dashboard check   # syntax check
make -C its-dashboard site    # assemble the Pages site into its-dashboard/_site
```

No build step and no dependencies: plain ES modules. `package.json` only marks
the files as ES modules for Node.

| File | Role |
|---|---|
| `public/model.js` | Pure logic: parses check runs, classifies status, builds the matrix |
| `public/github.js` | GitHub data loading, shared by Live mode and the snapshot generator |
| `public/app.js` | ITS tab: snapshot/Live loading, rendering; app tabs |
| `public/components.js`, `public/components-model.js` | Component Monitor tab: view and pure model |
| `public/ui.js` | Shared helpers: escaping, status icons, toasts |
| `generate-data.mjs` | Writes `its-data.json` (run by the workflow every 5 minutes) |
| `public/config.js` | Settings |
| `assemble-site.sh` | Builds the combined Pages site (used by both workflows) |
| `ticker.sh` | Starts the two dashboard workflows every 5 / 15 minutes (run by `dashboard-ticker.yaml`) |
| `test/` | `node --test` tests with fixtures captured from `openshift-pipelines/operator` |
