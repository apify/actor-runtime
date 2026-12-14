# Test layers

- Beside the mandatory CLI-only end-to-end test below, the implementation also carries unit tests (pure logic; no Docker, no storage on disk) and integration tests (a real HTTP server backed by real on-disk storage, driven by a real `apify-client`, covering storages CRUD, request-queue conformance, Actors/builds/runs/logs, and the console pages). They do not replace the mandatory e2e test; they run without Docker so the suite works in environments where the Docker-dependent e2e test cannot.

# Continuous integration

- CI (GitHub Actions) runs on every pull request and on pushes to the main branches: build, lint, format check, and all test layers, with the mandatory CLI-only e2e suite below executing against a real Docker daemon. A missing daemon fails the CI job: the e2e suite never silently skips.
- CI runs each e2e file as its own job, in parallel; locally the files run one after another (each starts a runtime container on the fixed ports).
- The e2e suite gives the sample Actors' runs more memory than the samples' own defaults, so the runs are not CPU-starved; only the tests that check a run's memory keep the sample's default.
- CI runs the e2e suite against the `apify-cli` the runtime is developed together with (the CLI's unreleased `master` branch), not the published one, so the two stay compatible. Locally the suite uses the published CLI unless pointed at another build (`ACTOR_RUNTIME_E2E_APIFY_CLI`).
- Beside the hosted Linux runners (Docker and Podman, x86_64 and arm64), CI runs the e2e tests of the features that behave differently on a developer's Mac (where the engine lives in a VM, host folders are shared into it, and amd64-only images run under emulation) on a self-hosted Apple Silicon runner: the advanced run modes (debug, live dev folder, browser view), the live view of a run's web server, and Standby; against Docker, and against Podman both rootless and rootful. Each job starts from a fresh engine and leaves the machine as it found it. It never runs for pull requests from forks.

# Mandatory end-to-end tests

- All end-to-end tests can use only Apify CLI commands to emulate user workflow.
- **One narrow, explicit exception**: the debug-mode e2e test (`actor-driver.md`'s "Debug mode" section)
  may connect directly to the published debug port to emulate an IDE attaching a debugger, since no
  `apify` command can express that. Every other assertion in that test (the pause, the attach log line,
  the abort) still goes through `apify` commands only, same as every other e2e case.
- **A second narrow exception of the same kind**: the browser-view e2e test may open the console's viewer
  page and its WebSocket directly, to emulate a developer's browser opening the view. Everything else in it
  goes through `apify` commands.
- **A third narrow exception**: the Standby e2e test calls standby URLs directly (HTTP, WebSocket).
- For asserting the test results, the tests must inspect the return values of the Apify CLI commands.
- The e2e suite requires a reachable Docker daemon (it builds and runs real Actor containers) and
  detects its absence, failing in such a case.
- The same suite must pass unchanged against Podman, rootful or rootless, selected through
  `CONTAINER_CLI` and `DOCKER_HOST`. The suite starts the runtime container with the command
  `apify runtime start` uses on that engine, so CI covers the CLI's own start commands. CI runs every e2e file, browser view included, against Docker and
  against both the oldest and the newest supported Podman.
- The sample Actors crawl a live site (`https://crawlee.dev/` by default), so the e2e suite also requires outbound network access from Actor containers. This is separate from the runtime's own offline capability (see the offline notes in `system.md` and `cli.md`).
- CI must pre-pull the sample Actors' base images (`apify/actor-node:24`, `apify/actor-python:3.13`, and `python:3.11-slim` for `samples/actor_crawler`) before running the e2e suite, so push/call assertion timing is not dominated by first-time image pulls. The browser-view e2e test pre-pulls the two Playwright samples' base images itself.
- Pre-pulling carries the same fallback the runtime's builds do (`actor-driver.md`); every other pull
  failure still fails the suite.

## Actor full dev loop

The test case must verify the full Actor development flow:

- Use sample Actors (one TypeScript Actor and one Python Actor)
- Push and build the Actor in the local Actor runtime with `apify push`
- Run each sample Actor in the local Actor runtime with `apify call --input '{"maxPages":N}'` for at least two different values of `N`, waiting for each run to finish
- Assert via `apify datasets info <default dataset id>` that the default dataset's `itemCount` tracks `N`: the assertion is input-dependent, not just "some items exist"
- Cover the input schema through the CLI too (`actor-driver.md`): `apify call` with no `--input` must run on the schema's defaults, asserted from the run's own `INPUT`, and `apify call` with an input the schema rejects must fail, naming the offending field

## Browser view

- For each Playwright sample Actor (`samples/actor_playwright`, `samples/actor_playwright_py`): push, turn browser view on, start a run
- Assert the run log names the viewer URL, the view is reachable while the run is going, the run finishes `SUCCEEDED` with an input-dependent `itemCount`, and the view is gone once the run has ended
- With the toggle cleared, a plain `apify call` of the same Actor runs with no browser-view line in its log

## Actor Standby

- Each standby sample, pushed: its requests share one `STANDBY` run, which ends `SUCCEEDED` once idle, and
  the next request starts a new one; `samples/actor_standby_web` is also reachable from another Actor's run.

## Web server (live view)

- `samples/actor_ts`, pushed and run: its progress page is served at the run's `containerUrl`, in both
  forms, while the run goes, and the console's run page links the URL; once the run has ended the URL
  says so.

## Monorepo Actors

- Both Actors of `samples/actor_monorepo` push, build, and run with the shared Dockerfile, input schema, and
  package.
- A build fails or succeeds as the platform's Git build of the same repository would.
- Runs only with an `apify-cli` that supports monorepo Actors (`ACTOR_RUNTIME_E2E_APIFY_CLI` points the
  suite at one until that support is published); CI always has one. `ACTOR_RUNTIME_E2E_IMAGE` tests an
  already built runtime image.
