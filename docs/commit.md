---
summary: 'Git Commit Conventions: Conventional Commits format, atomic commits, HEREDOC usage, and which CI/SOP checks run when'
read_when:
  - Preparing to commit code
  - Writing a commit message
  - Needing to understand commit conventions
  - Deciding whether a change needs the local e2e run or only CI
  - Preparing or tagging a release
---

# Git Commit Conventions

## Commit Message Format

```
<type>[optional scope]: <imperative summary>

[optional body]

[optional footer(s)]
```

- Use imperative mood in summary, max 72 characters
- Do not end with a period
- Use scope only when it adds clarity (e.g., `auth`, `api`, `ui`)
- Mark breaking changes with `!` (e.g., `feat!:`) or a `BREAKING CHANGE:` footer

## Available Types

| Type | Description |
|------|-------------|
| `feat` | New feature |
| `fix` | Bug fix |
| `docs` | Documentation update |
| `style` | Formatting (no logic changes) |
| `refactor` | Code restructuring (no behavior changes) |
| `perf` | Performance improvement |
| `test` | Testing related |
| `build` | Build system or dependency changes |
| `ci` | CI/CD changes |
| `chore` | Maintenance tasks |
| `revert` | Revert a commit |

## Atomic Commit Principles

1. One commit does one thing
2. The repository should remain buildable/runnable after each commit
3. Each commit should be independently revertible, affecting only that specific change
4. Include related tests in the same commit when behavior changes
5. Do not mix refactoring/formatting with behavior changes

## Commit Workflow

```bash
# 1. Review changes
git status --short
git diff --staged --stat

# 2. Stage selectively (avoid git add -A)
git add <specific-files>

# 3. Review what will be committed
git diff --staged

# 4. Commit (HEREDOC format)
git commit -m "$(cat <<'EOF'
<type>[scope]: <summary>

Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>
EOF
)"
```

## Which checks run when

The e2e SOP splits its checks between CI (mechanical, every time) and the local pre-release run (needs a browser, two isolated seats and a human release decision). Pushing to `main` is not a release; tagging is.

| You are… | Run | CI proves |
|---|---|---|
| committing to `main` | `pnpm typecheck && pnpm test` (and `pnpm sop:gates --base <previous tag>` when `package.json` or `CHANGELOG.md` changed) | lint + test matrix on 3 platforms × Node 22/24, `sop-gates`, `pack-verify` (`ci.yml`, 9 green checks) |
| changing a `src/providers/*fetch*`, `src/router.ts`, `src/network.ts`, `evals/run.mjs` | `node scripts/e2e-nightly.mjs` locally (zero cost, ~1 min) | nothing on push — the nightly run picks it up at 03:00 UTC; read its artifact, do not wait for it |
| preparing a release | the SOP's L-level local run: isolated dsh instances, the 18-card interaction checks, the adversarial pass, `node scripts/release-verify.mjs <version>` afterwards | nothing until the tag exists |
| tagging `vX.Y.Z` | `pnpm release patch` (local gates, then the tag) | `release.yml`: pack → verify → publish the verified tarball with provenance → release notes from `CHANGELOG.md`; a local `npm publish` is the fallback only when the workflow cannot publish, and then `release-verify.mjs` must still be run by hand |
| merging upstream | `node scripts/upstream-drift.mjs` after `git fetch upstream` | `upstream-drift.yml` opens one `drift` issue per week at most while behind; it never merges |

A workflow that reports `unverified` did not prove anything: the item is not a pass, it is "could not be checked from here" (no network, no label, no run). Fix the cause or check it by the local route before treating the commit as covered.

## Notes

- Do not commit sensitive files such as `.env` or credentials
- After a pre-commit hook failure, fix the issue and create a **new commit** (do not use `--amend`)
- Do not push automatically; wait for user instructions
