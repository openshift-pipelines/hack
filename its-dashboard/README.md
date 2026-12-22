# ITS Monitor

Live dashboard of Konflux **index builds** and **integration tests (ITS)** for the
OpenShift Pipelines operator, per OCP version, for every stream: `nightly`, `next`
and the newest `release-vX.Y.x` branches.

Published at **https://openshift-pipelines.github.io/hack/**. The existing
[Component Monitor](../component-monitor/) is the second tab
(`/hack/component-monitor/`, or `#t=components`).

For each stream it shows the newest commit that touches `.konflux/olm-catalog/index`
("Update catalog", placeholder bumps, retrigger commits). That's the commit that
rebuilds the index images and then runs the acceptance, upgrade and Enterprise
Contract scenarios on each OCP version.

- Index build status per OCP, visible as soon as Konflux reports it (usually within a minute of the push)
- Every test scenario per OCP: acceptance, upgrade, plus any extra scenarios (e.g. ginkgo), discovered automatically. Enterprise Contract is hidden (`hiddenTestTypes` in `config.js`).
- A link to the Konflux pipeline run for every cell, passed or failed
- Attempt history: a rerun shows up as another attempt on the same cell
- A commit picker to look at older index commits; links can be shared (`#s=release-v1.23.x&c=<sha>`)
- **Rerun** for a single scenario (see below)

## How it works

The page is static and has no backend. It reads the **GitHub check runs** that
Konflux posts on each operator commit, using the public GitHub API from the browser.
Reading needs no Konflux credentials.

| Check run name | Meaning |
|---|---|
| `Konflux kflux-prd-rh02 / operator-1-23-index-4.22-on-push` | index build for OCP 4.22 |
| `Red Hat Konflux / openshift-pipelines-index-4-22-1-23-acceptance-tests-amd64 / operator-1-23-index-4-22` | one integration test scenario |

Optional scenarios always end with the conclusion `neutral`. The real result is in
the check run title (`Failed`, `Warning`, ...), and the dashboard reads it from there.

## Rerunning one test

A rerun adds the label `test.appstudio.openshift.io/run=<scenario>` to the test's
Snapshot. This is exactly what the Konflux UI **Rerun** action does. Only that one
scenario reruns, on the same snapshot. The rerun dialog offers three ways to do it:

| Option | Where it works | Credentials |
|---|---|---|
| **Rerun from Konflux**: opens the pipeline run; click *Actions → Rerun* | anywhere | your Konflux SSO login |
| **Rerun with oc**: copies `oc label snapshot … test.appstudio.openshift.io/run=<scenario>` | anywhere | your `oc login` |
| **Rerun now**: one click, calls the Konflux API directly | **local mode only** | your `oc whoami -t` token |

"Rerun now" only works when the page is served from `localhost`. The Konflux API
server's CORS policy accepts browser calls from `localhost` origins only; calls from
`*.github.io` are rejected with 403. The patch includes the snapshot's
`resourceVersion`, so it never overwrites another rerun that's still pending on the
same snapshot.

For index builds, the rebuild option annotates the Component with
`build.appstudio.openshift.io/request=trigger-pac-build`. That builds the
**current HEAD** of the branch for that OCP index.

## Local mode / testing before you push

```sh
make -C its-dashboard serve     # http://localhost:8080
```

This builds **the same site the workflows deploy** (ITS Monitor plus the Component
Monitor tab, with Component Monitor's live `data.json`) into `its-dashboard/_site`
and serves it.

To enable **Rerun now**, open **Settings** and paste the output of `oc whoami -t`,
logged in to `kflux-prd-rh02`. Click **Check access** to confirm you can patch
snapshots in `tekton-ecosystem-tenant`. The token is kept in `sessionStorage`
(this tab only).

## GitHub API limits

Without a token the GitHub API allows 60 requests/hour per IP. The page caches with
ETags (unchanged responses don't count) and refreshes every 3 minutes. To refresh
every minute, add a GitHub token in **Settings**. Use a token with **no scopes**: the
data is public. The token is stored in this browser's `localStorage`, which other
pages on the same `*.github.io` origin can read.

## Hosting

The hack repo has a single GitHub Pages site, and every deploy replaces all of it.
Both workflows that deploy build the full site with
[`assemble-site.sh`](assemble-site.sh):

| Path | Content | Deployed by |
|---|---|---|
| `/` | ITS Monitor (`its-dashboard/public`) | both |
| `/component-monitor/` | Component Monitor, with its generated `data.json` | both |

- [`its-dashboard.yaml`](../.github/workflows/its-dashboard.yaml): on PRs, runs tests and an assembly smoke test. On pushes to `main` (or a manual dispatch), also deploys. It copies Component Monitor's `data.json` over from the live site. No secrets.
- [`component-monitor.yaml`](../.github/workflows/component-monitor.yaml): regenerates `data.json` (needs `KONFLUX_TOKEN`) and deploys the same layout.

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
| `public/app.js` | Fetching, rendering, rerun actions, app tabs |
| `public/config.js` | Settings |
| `assemble-site.sh` | Builds the combined Pages site (used by both workflows) |
| `test/` | `node --test` tests with fixtures captured from `openshift-pipelines/operator` |
