---
summary: 'Testing Guide: Vitest usage, co-located layout, conventions, and the CI gates (sop-gates, pack verification, nightly e2e, upstream drift)'
read_when:
  - Running tests
  - Writing tests
  - Troubleshooting test failures
  - Understanding why a CI workflow is red
  - Adding or changing a GitHub workflow
---

# Testing Guide

## Layout

Tests are co-located with sources: every module gets an adjacent `*.test.ts` (for example `src/search.ts` and `src/search.test.ts`, `src/providers/tavily.ts` and `src/providers/tavily.test.ts`). There is no separate `test/` directory. Vite's lib build only follows the import graph from `src/main.ts`, so test files never enter `dist/`.

## Commands

```bash
pnpm test                                   # run everything
pnpm exec vitest run src/xSource.test.ts    # run a single file
pnpm typecheck                              # tsc --noEmit, run before tests
pnpm build && pnpm eval                     # end-to-end against real engines (see evals/README.md)
pnpm eval --cases ssrf-localhost --require-ran 1   # one key-less case; ran=0 is a failure
pnpm sop:gates --base <sha>                 # the SOP gates CI runs (see CI gates)
node scripts/e2e-nightly.mjs                # the zero-cost CLI half of the e2e SOP
```

## CI gates

Four workflows under `.github/workflows/` turn the e2e SOP's mechanical checks into CI, so "did we actually run it" is read off a run, not off a report:

- **`ci.yml`** (every push to `main`, every PR): lint, the test matrix, then two gates. `gates` runs `scripts/sop-gates.mjs` against `${{ github.event.pull_request.base.sha || github.event.before }}` — the CHANGELOG has a section for `package.json`'s version, every file in the diff appears in that section's `<!-- sop-files: … -->` note, `.cmd` files are CRLF, `*.ts` are LF, nothing carries a BOM, `dist/` is not tracked, no stray log/screenshot lands in the repo. `pack-verify` builds, runs `scripts/pack-manifest-check.mjs` (the tarball contains the nine files the plugin needs and none of `src/*.test.ts`, `.credentials*`, `config.json`, `*.log`, `*.png`), then `scripts/verify-packed-install.mjs` (installs the tarball into a scratch directory with no lockfile and no scripts, runs `dist/main.js doctor --json`, asserts the package version and `node.ok`). Both emit the same `{ checked, items: [{ id, verdict: pass|fail|unverified, evidence }] }` JSON; `checked === 0` exits 2, a `fail` exits 1, `unverified` exits 0 unless `--strict`.
- **`release.yml`** (push of a `v*` tag): a `pack` job builds the tarball and runs the same two checks, a `publish` job in the `npm-publish` environment publishes **the tarball the pack job produced** (`npm publish ./<file>.tgz --provenance --access public`), not a fresh build, and writes the GitHub release body from `scripts/changelog.mjs`. Publishing the artifact is what makes the provenance attestation describe the bytes users install. Publication is skipped when the version is already live, so a re-run is safe.
- **`e2e-nightly.yml`** (03:00 UTC daily, both `ubuntu-latest` and `windows-latest`): `scripts/e2e-nightly.mjs` runs the CLI checks that need no key and no dsh instance — the no-key parallel envelope (`results[0].status === "unavailable"`, exit 1), `MODSEARCH_HOME` honoured by config path and `state.json`, the two probe branches for a social-only engine, a 404 page read as a failed fetch, an X request honestly labelled `degraded`, a private-network URL refused as `Blocked hostname`, plus `pnpm eval --cases ssrf-localhost --require-ran 1`. Every child process gets an isolated `MODSEARCH_HOME`/`HOME`/`USERPROFILE` and has every engine key variable removed, so a runner that carries a key cannot turn a "no key" case into a paid call. Cases the runner cannot reach report `unverified`, never a silent pass.
- **`upstream-drift.yml`** (03:00 UTC every Monday): `scripts/upstream-drift.mjs` proves its classifier on `scripts/fixtures/drift/*.json` first, then counts commits behind/ahead `liustack/modsearch`, reads the upstream npm latest, and opens one `drift`-labelled issue on this fork when behind — one at a time, and only if the label exists. It reports; it never merges.

The SOP's local half (isolated dsh instances, the settings-card interaction checks, the adversarial pass) stays local: it needs a browser, two seats and a human release decision. `docs/commit.md` says when to run which.

## Conventions

- No network in unit tests. The HTTP engines (Tavily, Exa, Firecrawl, Keenable, You.com) are exercised by stubbing the global `fetch`, a page fetch runs against the loopback server from `startLocalPage`, and the `agy`/`grok` subprocess engines are replaced with fake CLIs that echo canned envelopes.
- To fake the home directory or PATH (grok availability checks), use `withTempHome` / `envWithBinaries` from `src/testing/helpers.ts`. They restore what they change. `withTempHome` redirects both `HOME` and `USERPROFILE`, because `os.homedir()` follows `HOME` on POSIX and `USERPROFILE` on Windows.
- Engines with subprocess transports test `buildInvocation` / `parseOutput` as pure functions, which run on every platform. The end-to-end route-and-fallback tests spawn a fake CLI through `runSearch`, and a fake CLI is a POSIX shell script, so those suites are gated on `SPAWNS_FAKE_CLI` and skipped on Windows.

## Platform coverage

`macos-latest`, `ubuntu-latest`, and `windows-latest` all run `pnpm typecheck && pnpm test && pnpm build` on Node 22 and 24. A few Unix-only suites are guarded so the Windows job stays honest rather than red:

- **Spawned fake CLIs** (`SPAWNS_FAKE_CLI`). modsearch runs engines with `spawn(bin, args)` and no shell, a deliberate security choice. On Windows only a real `.exe` is a runnable image by path: Node refuses to spawn a `.cmd`/`.bat` without `shell: true` (CVE-2024-27980), and a POSIX shell script is not executable there. A cross-platform fake would need a real `.exe` the tests cannot produce, so the suites that spawn `agy`/`grok` fakes run on Unix only. The in-process HTTP engines and all pure routing, config, and parsing logic still run on Windows.
- **SIGTERM/SIGKILL escalation** (`src/subprocess.test.ts`). Unix signal semantics: on Windows `child.kill` always calls `TerminateProcess`, so there is no ignorable SIGTERM to escalate from.
- **POSIX permission bits** (`expectPosixMode`). Windows models file access through ACLs, not rwx bits, so `stat.mode` never reflects a `chmod`. The assertion is a no-op there.
- **Hidden child consoles** (`src/spawnContract.test.ts`). The core and separately shipped dsh plugin each start children through one wrapper that writes `windowsHide: true` after caller options. The contract test also scans shipped source and fails if any other file reaches `child_process`, so a future provider cannot quietly bring the black console flash back to GUI hosts.

- Real `agy` / `grok` calls are end-to-end verification, not unit tests. They consume real quota, so keep them out of `pnpm test`.
