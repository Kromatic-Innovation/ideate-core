# Contributing to ideate-core

Thanks for your interest! `ideate-core` is a small, zero-dependency ESM library
with a deliberately narrow scope: a provider-agnostic ideation primitive
(independent multi-agent generation → blind→pool build-on rounds → convergence →
optional evaluate→regenerate). Please read
[`docs/ideation-method.md`](docs/ideation-method.md) before proposing changes to
the method — the design is evidence-based and each default is cited.

## Ground rules

- **Zero runtime dependencies.** The library must stay dependency-free. Model
  clients, embedders, and evaluators are *injected*, never imported.
- **Offline tests only.** Every test injects mock clients — no network, no
  secrets, no live model calls. Run them with `npm test` (`node --test`).
- **Robustness over strictness.** The engine must never throw on messy model
  output; it drops malformed candidates instead.
- **Keep scope tight.** Domain-specific prompt copy and fields belong in the
  caller's adapter, not in the core.
- **Formatting is enforced.** Run `npm run format` before pushing; CI runs
  `npm run format:check` (Prettier, default rules + `printWidth: 100`). This is a
  formatter only — no opinionated lint rules — so it just gives contributors a
  mechanical style target.

## Development

```bash
git clone https://github.com/Kromatic-Innovation/ideate-core.git
cd ideate-core
npm install         # dev-only: prettier (the library ships zero runtime deps)
npm test            # node --test lib/*.test.mjs
npm run format      # prettier --write "**/*.mjs" (run before pushing)
```

Requires Node.js >= 20.

## Pull requests

**Branch model:** `develop` is the default branch and the integration target for
all contributions; `main` is the release/deploy ref that `develop` is promoted to
(see [`promote-main.yml`](.github/workflows/promote-main.yml)). The CI and npm
badges point at `main` because that is what ships — but you branch from and open
PRs against `develop`.

1. Branch from `develop`.
2. Add or update offline tests for any behavior change.
3. Keep the public API and the documented candidate shape stable (this is a
   pre-1.0 library; breaking changes need a clear rationale and a semver bump).
4. Ensure `npm test` is green, `npm run format:check` passes, and `npm pack --dry-run` is clean.
5. Open the PR against `develop`; describe the change and link any issue.

## Releasing (maintainers)

`ideate-core` follows [Semantic Versioning](https://semver.org/) and is **pre-1.0
(0.x)** — while the major version is `0`, a **minor** bump may include breaking
changes and a **patch** bump is backward-compatible fixes only. See
[`CHANGELOG.md`](CHANGELOG.md).

To cut a release:

1. Move the `[Unreleased]` entries in `CHANGELOG.md` under a new `vX.Y.Z` heading.
2. Bump `version` in `package.json` to match.
3. Sync the lockfile: `npm install --package-lock-only` (updates
   `package-lock.json`'s `version` to match — CI asserts the two agree, so a
   forgotten sync fails the build rather than shipping a stale provenance record).
4. Tag it: `git tag vX.Y.Z && git push origin vX.Y.Z`.
5. The [release workflow](.github/workflows/release.yml) verifies the tag matches
   `package.json`, asserts the tagged commit is merged (an ancestor of `main`),
   runs the tests, and publishes to **public npm** with `--access public` and npm
   provenance attestations (`--provenance`, via OIDC trusted publishing).

Validate the packaging any time without publishing by running
`npm publish --dry-run` locally. (The release workflow runs only on a `v*` tag
push — there is no manual `workflow_dispatch` / `dry_run` trigger.)

**GitHub Releases for older tags.** The release workflow creates the GitHub
Release for each new tag. Tags cut before that job existed can be backfilled with
`scripts/backfill-github-releases.sh`: it creates a Release for every `v*` tag
that lacks one (oldest first, body from that version's `CHANGELOG.md` section,
only the highest tag marked Latest) and skips tags already released, so a rerun
is a no-op. Preview with `--dry-run` first. The script is maintainer tooling and
is not shipped in the npm package.

**Rolling back a bad release.** npm forbids re-publishing a version once
unpublished, and unpublish is only allowed within 72 hours of publish. So
**prefer deprecation** over unpublish: `npm deprecate ideate-core@<version> "<reason — e.g. superseded by <next-version>>"`
warns installers without breaking existing pins, then cut a fixed `<next-version>`.
Reserve `npm unpublish ideate-core@<version>` for a genuinely broken/leaked
publish inside the 72-hour window.

## Reporting bugs / requesting features

Use the issue templates. For anything security-sensitive, follow
[`SECURITY.md`](SECURITY.md) instead of opening a public issue.

By contributing you agree that your contributions are licensed under the
project's [Apache-2.0](LICENSE) license.
