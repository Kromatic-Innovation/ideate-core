# Changelog

All notable changes to `ideate-core` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Versioning convention

`ideate-core` is **pre-1.0 (0.x)**. Per semver, while the major version is `0`
the API is not yet stable: a **minor** bump (`0.x.0`) may carry breaking changes,
and a **patch** bump (`0.x.y`) is reserved for backward-compatible fixes. Breaking
changes are called out under a `### Changed` / `### Removed` heading. The public
API surface is the documented `ideateCore` return shape and the `./converge` /
`./feedback` exports.

Each release is cut by tagging `vX.Y.Z` (matching `package.json`), which triggers
the [release workflow](.github/workflows/release.yml) to publish to public npm.

## [Unreleased]

### Changed

- **Tightened a text-parsing pattern in `extractCandidates` (ideate-core#242).**
  The fence pattern is simpler; parsing results are unchanged.
- **CI: `CI Required` now also runs on merge-queue batches
  (ideate-core#230).** `.github/workflows/ci.yml` triggers on
  `merge_group: types: [checks_requested]`, so `develop` can require a merge
  queue without queued PRs waiting on a check that never reports. No step reads
  PR-only context and the workflow has no concurrency group, so nothing needed a
  merge-group guard. `scripts/ci-merge-group-trigger.test.mjs` pins the trigger,
  the guard rule and the concurrency rule.
- **CI: `ci.yml` now sets explicit `GITHUB_TOKEN` permissions
  (ideate-core#241).** A workflow-level `permissions: contents: read` applies to
  every job in the file.

## [0.6.0] - 2026-09-11

### Removed

- **`candidate.temperature` is gone; it was a duplicate of `candidate.persona`,
  not a distinct field (ideate-core#166).** The field name overloaded a single
  word across two object types: on an **agent**, `temperature` is the numeric
  sampling parameter (`DEFAULT_PERSONAS` sets 0.4–1.0); on an emitted
  **candidate**, it was a *string* — the persona/brief label. All three
  `buildCandidate` call sites (round 1, round 2, `foldHumanIdeas`) always set
  `temperature` and `persona` to the exact same value, and `buildCandidate`
  reapplies both core fields from `ctx` last, so `normalizeExtra` could never
  make them diverge — the field carried no information `persona` didn't
  already carry. That overload is the surviving cause of the ideate-core#87
  duplicate-candidate-ID defect (fixed there by keying ids on `agentId`
  instead of the label) and is the reason `lib/feedback.mjs`'s S4 regeneration
  path has carried a standing warning comment since: a guard that has to be
  remembered at every call site is a landmine with a sign next to it, not a
  guard.

  **For downstream consumers:**
  - `candidate.temperature` is GONE; read `candidate.persona`, which always
    carried the identical value.
  - The `normalizeExtra(raw, ctx)` and `makeId(ctx)` hook contexts no longer
    carry `ctx.temperature`; use `ctx.persona`.
  - `foldHumanIdeas`'s `deps.temperature` option is renamed `deps.persona`;
    the old name still works as a deprecated alias (`deps.persona ||
    deps.temperature || "human"`), so no existing caller silently loses their
    bucket label.
  - Within the candidate record, `temperature` now means ONLY the numeric
    sampling parameter on an agent (`resolveAgents`'s returned agent shape) —
    never a label. One caller-facing surface is deliberately **unchanged**:
    `round1PromptArgs` still passes `temperature` (the persona label) alongside
    `temperatureValue` (the number) to `deps.buildRound1Prompt` /
    `deps.buildRound2Prompt`, retained for back-compat with pre-S1 prompt
    builders that branched on the stance label. Prompt builders are unaffected
    by this release.
  - **Known downstream consumer:** `ideate-core-evals` pins
    `"ideate-core": "0.5.0"`. That pin is deliberately NOT being moved by this
    change — 431+ paid-for eval cells are scored against the 0.5.0 shape and
    would stale if the pin moved without a deliberate, separate migration.

## [0.5.0] - 2026-09-07

### Added

- **A throwing `deps.onAgentError` can no longer reject `ideateCore` (ideate-core#157).**
  `onAgentError` is a diagnostic hook — it exists so a caller can observe a
  per-agent failure, and should never be able to cause one. Previously a
  callback that itself threw escaped the surrounding `Promise.all` and
  rejected the whole run, converting a survivable partial failure into a hard
  failure because of a bug in the caller's _logging_, not the engine. The
  throw is now contained at its single call site and recorded as its own
  `meta.agentErrors` entry, `{kind: "callback", agentId, agentRound, message}`,
  distinct from the `{kind: "agent", agentId, round, message}` entry already
  recorded (ideate-core#154) for the underlying agent failure that triggered
  the callback — both facts about one agent (it failed, and the caller's
  handler then threw) are kept separable so a consumer counting agent
  failures via `kind: "agent"` never over-counts a broken callback as one.
  Existing `kind: "agent"` entries are unchanged except for the added `kind`
  field. The callback's round is deliberately keyed `agentRound`, not
  `round`, so the ideate-core#155 invariant
  (`agentErrors.filter(e => e.round === 1).length === agentsFailed`) keeps
  holding even when a round-1 callback throws. Ordering is unchanged and
  still pinned: the agent's own failure is always recorded before the
  caller's callback runs, so a throwing callback can never suppress the
  record it was reacting to. A caller supplying no `onAgentError` sees no
  behavior change. The contract is now stated in the `onAgentError` JSDoc.

  An **async** `onAgentError` that rejects (the most natural way to write
  this hook — `async (e) => { await logToService(e); }`) is also contained:
  a rejection handler is attached so it can never crash the process via an
  unhandled rejection. Unlike a synchronous throw, a rejection is **not**
  recorded in `meta.agentErrors` — it settles after this call returns,
  possibly after `ideateCore` has already returned `meta` to the caller, and
  there is no way to fold it in without either blocking the run on the
  caller's callback or mutating an array the caller already holds. Both are
  worse than the gap. `README.md` documents this asymmetry rather than
  overstating the guarantee.

- **Total-failure reason recorded by default (ideate-core#154).** `meta`
  already reported `agentsAttempted` / `agentsFailed` (ideate-core#90), so a
  caller could already COUNT total failure without a preflight — but only
  learn WHY by opting in to `deps.onAgentError`. `ideateCore` now records the
  reason unconditionally: every per-agent failure (throw, bad reply, or no
  resolvable client) is pushed onto a new `meta.agentErrors` array
  (`{agentId, round, message}`), whether or not the caller supplies
  `deps.onAgentError`. A caller-supplied `onAgentError` still fires exactly
  once per failure, unshadowed and undoubled — the default recording wraps it
  rather than replacing it. Control flow, the no-throw robustness contract,
  and partial-failure behavior (one bad agent still dropped, not fatal) are
  unchanged. Purely additive; no existing field's shape or meaning changes.

  `agentErrors` covers **every round** (round 1 and any build-on round),
  while `agentsFailed` (ideate-core#90) is round-1 only. The invariant: the
  count of `agentErrors` entries with `round === 1` always equals
  `agentsFailed`. Both `lib/ideate-core.mjs`'s meta comment and the JSDoc
  now state that scope difference explicitly. Round-2 has the same two
  failure paths round 1 always had: a thrown/bad-reply `complete()` call, and
  no client resolvable for that round's agent (e.g. a caller's
  `deps.resolveClient` going stateful between rounds) — both are now recorded
  and reported for round 2 exactly as they already were for round 1, closing
  a silent-drop path a caller-supplied `resolveClient` could otherwise hit
  invisibly. A non-Error throw (a plain string, a plain object, `null`, …
  from a caller's `complete` or an SDK underneath it) no longer collapses to
  an empty or absent `message` — it's rendered via `.message` when present,
  else `JSON.stringify` for a plain object, else `String()`. Documented as
  the total-failure signal in `README.md` (`meta.agentsAttempted` /
  `agentsFailed` / `agentErrors` / `deps.onAgentError`).

- **Per-agent `effort` pass-through (ideate-core#146).** An agent spec passed to
  `deps.agents` may now set `effort`; `resolveAgents` forwards it (optional, no
  default — absent stays distinguishable from an explicit value) and it is
  included in the `complete` request on both round 1 and round 2, alongside the
  existing `persona` / `strategy` pass-throughs. The library does not interpret,
  map, or validate the value — that stays the injected `complete` client's job,
  same division of responsibility `strategy` already follows.

- **`headless-cli` adapter forwards `model`/`effort` for routing parity
  (ideate-core#151).** `createHeadlessCliComplete`'s `complete()` now forwards
  a request's `model` as `--model <value>` and `effort` as `--effort <value>`
  when present — absent stays absent, no default is synthesized and no bare
  flag is ever emitted. The CLI's effort ladder (`low, medium, high, xhigh,
max`) is identical to the API's `output_config.effort`, so it passes through
  verbatim. `temperature` and `maxTokens` remain unforwarded — the CLI has no
  flag for either, and `--max-budget-usd` is a dollar spend cap, not a token
  cap, so it is deliberately not repurposed for `maxTokens`. When a caller's
  own `options.args` already contains `--model`/`--effort` (as `--flag value`
  or the single-token `--flag=value` form), the per-agent request field wins:
  it replaces the caller's entry rather than being appended alongside it, so
  the outcome never depends on argument-array order. A forwarded value must be
  a plain string that doesn't itself look like a flag — anything else throws
  loudly rather than being coerced or silently forwarded. Documented in
  `skills/adapter-authoring/SKILL.md`'s request-field table alongside the
  `subagent-dispatch` adapter's fuller forwarding.
- **`headless-cli` adapter guarantees `-p`/`--output-format` survive a
  caller-supplied `options.args` (ideate-core#151 review, finding 1).**
  `options.args` used to replace `DEFAULT_ARGS` wholesale with nothing
  asserting the required flags survived; an `args` array missing
  `--output-format json` made the real CLI emit prose, which
  `defaultExtractText`'s non-JSON fallback then returned as
  `{ok:true, text:"<prose>"}` with no throw — the silent-junk-pool hazard this
  adapter's header exists to prevent, undetected because no existing test's
  `args` omitted the flags. `-p` and `--output-format` (defaulting to `json`)
  are now always present in the final argv, added only when a caller's array
  omits them entirely and never overriding a value already set — so a caller
  wiring its own `extractText` for `--output-format text` keeps that choice.

### Fixed

- **headless-CLI argv construction now refuses unsafe caller `args` shapes
  instead of emitting a silently-wrong argv (ideate-core#158).** Three
  residual cases, all reachable only through caller-supplied `options.args`,
  survived ideate-core#151/ideate-core#152/ideate-core#153: (a) a `--` (end-of-options marker)
  anywhere in `args` made every injected flag a no-op positional; (b) a
  trailing flag-shaped token this adapter doesn't know the arity of (e.g.
  `["-p", "--append-system-prompt"]`) let the injected `-p`/`--output-format`
  be silently swallowed as that flag's value; (c) a flag-shaped token
  immediately after this adapter's own `--model`/`--effort` (e.g.
  `["--effort", "--model"]`) made `stripFlagPair` mistake it for a real flag
  occurrence, leaving a stray positional that could be read as the prompt.
  All three led to the same silent-junk-pool terminus this adapter's header
  exists to prevent. Rather than build a flag-arity table for the `claude`
  CLI — a maintenance commitment that goes stale silently in the direction of
  a wrong argv — `createHeadlessCliComplete` now throws `HeadlessCliError` at
  **construction**, over the caller's static `options.args`, for all three
  shapes: every check is a shape test on the caller's own `args`, needing no
  knowledge of the CLI's flag surface beyond the two flags
  (`--model`/`--effort`) this adapter already forwards itself. Throwing at
  construction (rather than per-call) means a bad `options.args` fails
  immediately and loudly instead of surfacing as a dropped agent inside the
  engine's per-call `complete()` swallow. A trailing bare `--model`/`--effort`
  with no value IS refused too, even though it can "self-heal" via the
  existing per-agent `req.model`/`req.effort` forwarding on a call that
  happens to supply the matching field: that safety is a per-call runtime
  fact a construction-time check cannot observe, and a call that omits the
  field hits the real CLI's behavior (`--model` shifts the next token as its
  value; `--effort` only warns and proceeds with no print flag) — the exact
  silent-junk-pool terminus this issue exists to close. A caller who always
  supplies the matching `req` field drops the bare flag from `options.args`
  and lets the per-agent forwarding add it instead.

- **headless-CLI `hasFlag` was positional- and alias-blind (ideate-core#153).**
  `ensureRequiredFlags`'s print-flag check (`hasFlag`/`ensureRequiredFlags` in
  `integrations/headless-cli/index.mjs`) scanned `options.args` without
  knowing which tokens were _values_, so a caller `args` array containing the
  literal string `-p` as some other flag's value (e.g.
  `["--append-system-prompt", "-p"]`) satisfied the check and skipped
  injecting a real print flag — the CLI then ran non-headless and emitted
  prose that `defaultExtractText`'s fallback silently returned as
  `{ok:true, text:"<prose>"}`. The same check also didn't know `--print` is
  `-p`'s long form, so an `args` array using `--print` got a duplicate `-p`
  appended (verified empirically to be harmless to the real CLI —
  `claude --print --print --version` parses cleanly — but fixed anyway since
  correct alias detection is what avoids it). A new `hasPrintFlag` counts a
  `-p`/`--print` token as a real flag occurrence only when it isn't sitting
  in a preceding flag's value position, biased toward the safe failure mode
  (a harmless duplicate) rather than the unsafe one (silently skipped
  injection). `stripFlagPair` has a lower-severity instance of the same
  positional-blindness class (documented at its definition, not fixed here —
  see the PR discussion for why the two weren't unified into one helper).

- **`subagent-dispatch` adapter dropped `effort` (ideate-core#149).** The
  bundled `subagent-dispatch` integration's `defaultMapRequest` is an allowlist
  of forwarded request fields, so it silently dropped `effort` (ideate-core#146) — making
  the per-agent reasoning-effort feature a no-op for any caller on the
  adapter's documented default path. `defaultMapRequest` now forwards `effort`
  too, and a new test pins the default's forwarding contract against the
  engine's actual `complete` request shape (not a second hand-copied field
  list), so a future pass-through field the engine adds will fail CI here
  instead of silently going untransmitted.

## [0.4.0] - 2026-08-02

### Removed

- **Removed `panelistToFeedback` back-compat alias (ideate-core#120).** Deprecated
  since `0.2.0`, this alias for `exampleAdapterFromPanelist` is now gone — import
  `exampleAdapterFromPanelist` from `ideate-core/feedback` instead.

### Chore

- **Added the missing `./integrations/sampling-params` export subpath (Zenodotus 0.4.0 gate finding, non-blocking).**
  `integrations/sampling-params.mjs` exports `withSamplingParamStrip` and
  `modelAcceptsSamplingParams` — real, tested functions consumed by both bundled
  example adapters — but unlike `./integrations/headless-cli` and
  `./integrations/subagent-dispatch` it had no `package.json` `exports` entry, so
  an external adapter author had no supported import path for it. Added
  `"./integrations/sampling-params": "./integrations/sampling-params.mjs"` to
  `exports`.
- **Synced `package-lock.json` to `0.3.1` and added a CI version-match assertion (ideate-core#93).**
  The lockfile was left at `0.3.0` when `0.3.1` bumped `package.json`. `npm ci`
  tolerates a root-version mismatch so the release path was not blocked, but the
  lockfile is a provenance artifact and a stale one hides any future desync. CI
  now fails if `package.json` and `package-lock.json` versions diverge, and the
  `CONTRIBUTING.md` release procedure gains the `npm install --package-lock-only`
  step.

### Added

- **Test coverage for the shipped example prompt builders (ideate-core#99).** The two
  `adapter.example.mjs` `buildRound1Prompt` builders are the only prompt strings
  the package ships, and neither was imported by any test — yet the `{"text": ...}`
  reply contract they instruct is the one the README calls out as silently dropped
  if violated. Added `integrations/example-builders.test.mjs` asserting each
  builder emits the `{"text"}` instruction and interpolates the brief (a change
  dropping the instruction now fails). Both builders also now default
  `ideasPerAgent` to the core's `DEFAULT_IDEAS_PER_AGENT` instead of a hardcoded
  `6`, so they can't drift from the default.
- **Regeneration runs concurrently; convergence complexity documented (ideate-core#98).**
  `regenerateOne`'s caller awaited one model call per flagged idea (sequential),
  while every other multi-call path is concurrent — a 15-flagged-idea round was
  ~15 serial round-trips per feedback round. It now mirrors round 1's `Promise.all`
  with stable output ordering and the same never-lose-a-flagged-idea semantics;
  concurrency is unbounded by default (like round 1), with an optional
  `deps.regenConcurrency` cap for rate-limited providers (no default cap — that
  would be an unmeasured guess). Separately, `convergePool`'s JSDoc now documents
  each path's complexity (`semanticDedupe`/`scoreAxes`/`poolDiversity` O(n²);
  `clusterByEmbedding` O(n·k) for `k:"auto"` vs O(n³) for a fixed numeric `k`) so
  callers can choose `k:"auto"` for large pools.
- **Formatter check in CI (ideate-core#97).** Per the maintainer decision, added a
  format-check-only step (Prettier, default rules + `printWidth: 100` to match the
  existing style — no opinionated lint rules). `npm run format` / `npm run
format:check` scripts, a `prettier` **dev**-dependency (the library still ships
  zero runtime deps), and CI runs `format:check` alongside `node --test`. This
  commit establishes the formatting baseline (formatting-only, no behavioural
  change) so an outside contributor has a mechanical style target.
- **Agent failure counters — the silent-empty-pool is now observable (ideate-core#90).**
  Every per-agent client failure (network, auth, rate limit, malformed reply,
  missing binary) becomes `null` then zero candidates for that agent, and an
  all-failed run resolved successfully with `candidates: []` — no error, no
  counter. `meta` now reports `agentsAttempted` and `agentsFailed` (round-1
  panel), and `ideateCore` accepts an optional `deps.onAgentError(err, {agentId,
round})` callback. `runFeedbackLoop` gains `feedback.evaluatorFailures` and a
  `deps.onEvaluatorError` callback so a **thrown** evaluator is distinguishable
  from a satisfied one (the `safeEvaluate` gap). The per-agent no-throw
  robustness contract is unchanged — these only surface what was already being
  swallowed.
- **Adapter-side strip-and-warn for rejected sampling params (ideate-core#89).** Current
  Anthropic frontier models (Opus 5, Sonnet 5, Opus 4.8/4.7, Fable 5) reject
  `temperature` / `top_p` / `top_k` with HTTP 400; Haiku 4.5 still accepts them.
  Because the engine swallows per-agent throws, a default-panel run against a
  rejecting model previously produced `candidates: []` with no error — the
  silent-empty-pool bug. New `integrations/sampling-params.mjs`
  (`withSamplingParamStrip`, `modelAcceptsSamplingParams`) strips a rejected
  sampling param before the call and warns **once per (model, param)**; both
  example adapters now wire it in. The **core is unchanged** — it keeps sending
  `temperature`, so no model allowlist enters `lib/` and the injectable-client
  design is preserved. `docs/ideation-method.md` and the README no longer present
  temperature as universally available.

### Fixed

- **Agent id de-collision could still collide with an explicit name (ideate-core#95).**
  The de-collision loop registered only the **base** id in `seen`, so a panel
  like `[{persona:"a"},{persona:"a"},{id:"a-2"}]` generated `a-2` for the second
  agent AND accepted an explicitly-named `a-2` for the third — reproduced as
  `["a","a-2","a-2"]`, the same silent-candidate-loss consequence as the primary
  ID bug (ideate-core#87). Every assigned id is now registered and the suffix loop increments
  until it finds a genuinely free id, yielding `["a","a-2","a-2-2"]`.
- **Regeneration bypassed `deps.maxTokens` and the agent's temperature (ideate-core#92).**
  `regenerateOne` hardcoded `temperature: 0.7` / `maxTokens: 2048`, ignoring the
  `deps.maxTokens` honored on every other model path and flattening every
  persona's tuned temperature — so a caller who lowered `maxTokens` for cost
  control silently got 4× the budget on every (unbounded) regeneration, and the
  per-agent temperature diversity lever was erased exactly when rescuing a
  flagged idea. Regen now threads `deps.maxTokens` and recovers the originating
  agent's **numeric** temperature by resolving it from `resolveAgents(deps)` via
  `original.agentId` (sound now that ids are unambiguous, ideate-core#87), keeping `0.7` /
  `2048` only as fallbacks. The candidate's own `temperature` field (the persona
  **label**, a string) is never forwarded as a sampling temperature.
- **`meta` reported configured rounds and a misleading `ideasPerAgent` scalar (ideate-core#91).**
  `meta.maxRounds` / `meta.sharing` reflected the _configured_ round count, so a
  run with no `buildRound2Prompt` (only round 1 executes) still reported
  `sharing: ["blind","pool"]` — recording a brainwriting round that never ran, in
  the very field that asserts real brainwriting occurred. `meta` now adds
  `roundsRun` (executed) and `sharing` reflects it (`["blind"]` for a one-round
  run); `maxRounds` still reports the configured value. Separately,
  `meta.ideasPerAgent` reported only `agents[0]`'s value as though it were the
  panel's; it is now the scalar only when uniform (else `null`), with the true
  per-agent distribution in `meta.ideasPerAgentByAgent`.
- **CLI crashed at module load on any path containing a space (ideate-core#88).**
  `bin/ideate.mjs` derived the package.json path from `new URL(import.meta.url).pathname`,
  which is percent-encoded — a space became `%20`, which `readFileSync` cannot
  open — so `npx ideate` (the README's advertised zero-setup smoke test) died at
  module load on any path with a space, including `--help` and `--version`.
  `.pathname` also mangles Windows drive letters, UNC paths, and non-ASCII paths.
  Now uses `fileURLToPath(import.meta.url)`. Adds `bin/ideate.test.mjs` (the CLI
  had no test) which runs the binary from a directory whose name contains a space.
- **Candidate ID collision when two agents share a persona (ideate-core#87).** `defaultMakeId`
  keyed candidate ids on the agent's **persona label** (`ctx.temperature`) instead
  of its **agent id**. `resolveAgents` already de-collides a shared persona into
  distinct ids (`pragmatist` / `pragmatist-2`), but the id generator discarded
  that, so any panel that repeated a persona — `agentCount > 5` (the default panel
  wraps) or an explicit `deps.agents` array repeating a persona — produced
  colliding candidate ids. The downstream `byId` maps in `feedback`/`converge`
  then **silently dropped** the collided candidates (a 7-agent run could enter the
  feedback loop with 7 ideas and leave with 5). Ids now key on `agentId`. This
  changes the id **format** for the previously-colliding case (the human path,
  `agentId: "human"`, is unchanged).

## [0.3.1] - 2026-07-24

Release-pipeline verification patch. **No source, API, or behavioural changes** —
the published tarball is byte-identical to `0.3.0`. The only commit since that
tag touches `.github/workflows/scorecard.yml`, which does not ship.

This release exists to prove the automated npm **trusted-publishing** path
works, which it never has. This package's npm Trusted Publisher declared an
`Environment name` of `main` while `release.yml` declares no `environment:`, so
the OIDC token carried no environment claim; the mismatch made npm reject the
publish and surfaced as an opaque `404 PUT` rather than an auth error. `0.3.0`
was published manually as a result. With the Trusted Publisher corrected to a
blank environment, a version bump is the only way to verify — npm refuses to
re-publish an existing version.

### Fixed

- **Changelog accuracy.** Two defects corrected in this release:
  - `0.2.0` was headed `- Unreleased` despite having been tagged `v0.2.0` and
    published to npm on 2026-07-21. Now dated.
  - **`0.3.0` had no entry at all** — it was tagged and published on 2026-07-23
    with its public API additions undocumented here. Reconstructed below from
    the commit range `v0.2.0..v0.3.0`.

### Chore

- CI only, nothing shipped: trigger Scorecard on `develop` (the default branch)
  rather than `main`.

### Note

The proposal to replace this repo's inline `release.yml` with a shared
cross-repo reusable workflow was **withdrawn** (ideate-core#66): a public repo cannot call
a reusable workflow hosted in a private one, so it could never execute. The
shared-template goal moves to a sync-and-drift-check model
(code-workspace-config#1559), leaving this repo's working inline workflow in
place.

## [0.3.0] - 2026-07-23

> **Reconstructed retroactively in `0.3.1`.** This release was tagged and
> published to npm without a changelog entry; the content below is derived from
> the `v0.2.0..v0.3.0` commit range.

Minor bump: adds two new public `integrations/*` subpath exports and ships an
adapter-authoring skill inside the package.

### Added

- **`./integrations/headless-cli`** — headless-CLI invoker adapter, using
  session auth rather than a metered API key.
- **`./integrations/subagent-dispatch`** — subagent-dispatch invoker adapter
  (per-persona round-1 generation).
- **Adapter-authoring skill** bundled in `skills/`, shipped with the package, so
  consumers can write their own invoker adapters.

### Chore

- Adopted the canonical Internal Platform `promote-main.yml`.
- Committed `package-lock.json` for reproducible `npm ci` in CI.
- Gitignored the generated `.agents/`, `.codex/`, and `.zenodotus/` directories
  (cwc#369, ideate-core#65).
- Pinned the release workflow to the `npm@11` line for OIDC trusted publishing,
  mirroring tickle-stick (ideate-core#64). Supersedes two earlier incorrect attempts: an
  `NPM_TOKEN` fallback (ideate-core#63) and a Node 24 bump (ideate-core#62), both aimed at the same
  `404` that was in fact the Trusted Publisher environment mismatch described
  under `0.3.1`.

## [0.2.0] - 2026-07-21

> **This was a _minor_ bump (0.2.0), not a patch.** Per the versioning
> convention above, a `0.x.0` minor may carry breaking changes — and this cycle
> did: ideate-core#46 removed the `deps.temperatures` back-compat path and its exported
> constants, which is breaking against the published `0.1.0` artifact.
>
> The docs-only changes previously staged under a dated `[0.1.1] - 2026-07-20`
> heading are folded in below: **no `v0.1.1` tag was ever cut and only `0.1.0`
> is on the registry**, so that entry claimed a release that never shipped.
> Those changes ship with `0.2.0`.

### Chore

- **Packaging** (ideate-core#47) — exclude `docs/assets/hero.png` (~1.5 MB) from the
  published npm tarball via `package.json` `files`. The hero image renders on the
  GitHub README from the git-hosted path and has no runtime purpose for an npm
  consumer; dropping it shrinks the tarball from ~1.3 MB to ~31 kB (the package
  markets itself as zero-dependency). No effect on the README image on GitHub.

### Removed

- **Legacy temperature-stance panel** (ideate-core#46) — dropped the pre-S1
  `deps.temperatures` back-compat path and its exported constants
  (`DEFAULT_TEMPERATURES`, `DEFAULT_TEMPERATURE_STANCE`) plus the internal
  temperature-derived agent panel in `resolveAgents`. There is no pre-1.0 public
  release for it to be compatible with, so it was dead scaffolding; use the
  supported `deps.agents` panel (or the default persona panel) instead. Breaking
  only for a caller that passed `deps.temperatures`, which no first-release
  consumer can have.

### Changed

- **`./feedback` export renamed** (ideate-core#48) — the worked-example adapter exported as
  `panelistToFeedback` in `0.1.0` is now `exampleAdapterFromPanelist`, to signal
  it is an illustrative example rather than a required API. A **deprecated
  back-compat alias** (`export const panelistToFeedback = exampleAdapterFromPanelist`)
  is kept for one release so a `0.1.0` consumer's import keeps working; it will
  be removed in a future minor. Import `exampleAdapterFromPanelist` going forward.
- **Security docs** (ideate-core#45, docs only) — `SECURITY.md` now calls out the CLI
  `--adapter` flag as a local code-execution surface (it `import()`s and executes
  the module path you give it), and the README states explicitly that
  `input.context` shape-validation is the calling adapter's responsibility, not the
  engine's.
- **Docs hygiene** (ideate-core#44, docs only) — split the `[0.1.0]` changelog so engine
  features (`### Added`) and packaging/CI (`### Infra`/`### Chore`) read
  separately; added a release rollback/yank pointer to
  [`CONTRIBUTING.md`](CONTRIBUTING.md) (`npm deprecate`, with the 72-hour
  unpublish caveat); and deduped the why/evidence narrative so the README's
  "How it works" is a short pointer and [`docs/ideation-method.md`](docs/ideation-method.md)
  is the single source of truth.
- **README** — polished per the zenodotus gate re-run (ideate-core#38, docs only): tightened
  the top-of-file preamble (folded the redundant "Why" paragraph into the
  differentiator), added a bibliography pointer to
  [`docs/ideation-method.md`](docs/ideation-method.md#references) where the research
  claims first appear, and reframed the "Status" section as **feature-complete but
  pre-1.0 (0.x)** with the API-stability caveat surfaced inline.
- **README** — added the hero illustration and the use-case / differentiator /
  WHY framing, and corrected the stale "private for now" status line to reflect
  the public Apache-2.0 / public-npm release. (docs only.)

### Fixed

- **NOTICE** copyright year corrected to 2026 to match `LICENSE` and the repo's
  publish year. (ideate-core#38)
- **README Quick Start** now documents the two contractual shapes a first
  integration silently trips on: `complete(req)` must resolve to
  `{ ok: true, text: string }`, and each model-returned candidate must be
  `{ text: "..." }` (not `{ title, body }`). Getting either wrong is dropped
  silently (`candidates: []`, no error), so the shapes are now shown inline in
  the snippet with a prerequisite callout. (ideate-core#30)

## [0.1.0] - 2026-07-20

### Added

- **Independent multi-agent round 1** (S1) — N independent generator agents
  (default 5) with per-agent persona / model-provider / temperature / prompt
  strategy; a cross-provider client resolver; `ideasPerAgent`.
- **Configurable sharing policy** (S2) — `rounds[].sharing` (blind→pool),
  mandatory dedupe-before-share, `buildOnDirective`, `incubation`, `maxRounds`.
- **Convergence** (S3, `./converge`) — embedding-cosine dedup, clustering
  (k auto), split novelty/feasibility selection, cross-cluster shortlist,
  human-rerank hook, diversity metric.
- **Evaluate→regenerate feedback loop** (S4, `./feedback`) — Delphi-style
  controlled feedback with a per-idea feedback-in contract and a panelist adapter.
- **Research-backed method doc** (S5) — `docs/ideation-method.md` with cited
  rationale + a defaults→evidence table.

### Infra

Packaging & release infrastructure (no engine behavior):

- **OSS-readiness** — community health files, security workflows (TruffleHog,
  Scorecard, Dependabot, dependency-review; pinned SHAs), complete packaging.
- **Release workflow** — public npm publish on a `v*` tag with provenance.

### Chore

- Routine GitHub Actions dependency bumps via Dependabot (`8e45570`, `5176681`,
  `1ec8072`, `d92fd94`, `fe05196`, `391ae3a`).

[0.6.0]: https://github.com/Kromatic-Innovation/ideate-core/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Kromatic-Innovation/ideate-core/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Kromatic-Innovation/ideate-core/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/Kromatic-Innovation/ideate-core/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Kromatic-Innovation/ideate-core/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Kromatic-Innovation/ideate-core/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Kromatic-Innovation/ideate-core/releases/tag/v0.1.0
