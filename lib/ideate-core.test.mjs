// Tests for ideate-core.mjs. Fully offline — the model client is
// injected and returns scripted JSON. No network, no model calls.
// Run: node --test lib/ideate-core.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ideateCore,
  foldHumanIdeas,
  extractCandidates,
  resolveAgents,
  makeResolveComplete,
  resolveMaxRounds,
  roundConfig,
  DEFAULT_PERSONAS,
  DEFAULT_AGENT_COUNT,
  DEFAULT_IDEAS_PER_AGENT,
  DEFAULT_MAX_ROUNDS,
} from "./ideate-core.mjs";

// A small, explicit 3-agent panel used by the resilient-parser / folding tests
// below. The persona labels double as the branch keys the scripted client keys
// on (round1PromptArgs passes the persona label through as `temperature`).
const PANEL_LABELS = ["conservative", "normal", "wacky"];
const panelAgents = () => PANEL_LABELS.map((persona) => ({ persona }));

// Minimal prompt builders that mark the temperature + round so a scripted
// client can branch on them.
function buildRound1Prompt({ context, temperature, stance }) {
  return `ROUND1 slug=${context.slug} TEMP=${temperature.toUpperCase()} ${stance}`;
}
function buildRound2Prompt({ temperature, seeds }) {
  return `EXPAND TEMP=${temperature.toUpperCase()} seeds=${seeds.map((s) => s.text).join("|")}`;
}

// Scripted completion keyed on round + temperature, returning messy output to
// exercise the resilient parser.
function scriptedComplete() {
  const calls = [];
  const fn = async (req) => {
    calls.push(req);
    const isRound2 = /^EXPAND/.test(req.prompt);
    const temp = PANEL_LABELS.find((t) => req.prompt.includes("TEMP=" + t.toUpperCase()));

    if (isRound2) {
      return {
        ok: true,
        text:
          "Here you go:\n```json\n" +
          JSON.stringify([{ text: `R2 ${temp} idea`, tag: "expanded" }]) +
          "\n```\nDone.",
      };
    }
    if (temp === "conservative") {
      // bare array
      return { ok: true, text: JSON.stringify([{ text: "Conservative idea one.", tag: "c1" }]) };
    }
    if (temp === "normal") {
      // fenced + a malformed (no text) entry that must be dropped
      return {
        ok: true,
        text:
          "```json\n" +
          JSON.stringify([{ text: "Normal idea one.", tag: "n1" }, { tag: "no-text-dropped" }]) +
          "\n```",
      };
    }
    if (temp === "wacky") {
      // object wrapper + surrounding prose
      return {
        ok: true,
        text: 'Sure! {"ideas":[{"text":"Wacky idea one.","tag":"w1"}]} hope that helps',
      };
    }
    return { ok: true, text: "[]" };
  };
  fn.calls = calls;
  return fn;
}

// The resilient-parser / folding tests below run against an explicit 3-agent
// panel (panelAgents) whose persona labels the scripted client branches on.
function baseDeps(extra = {}) {
  return {
    buildRound1Prompt,
    buildRound2Prompt,
    agents: panelAgents(),
    ...extra,
  };
}

test("every panel agent is represented across round-1", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  const r1 = candidates.filter((c) => c.round === 1);
  const labels = new Set(r1.map((c) => c.persona));
  for (const t of PANEL_LABELS) assert.ok(labels.has(t), `missing panel agent ${t}`);
});

test("every candidate carries required core fields + stable slug-prefixed id", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  assert.ok(candidates.length > 0);
  const ids = new Set();
  for (const c of candidates) {
    assert.equal(typeof c.id, "string");
    assert.ok(c.id.startsWith("demo-"), `id should be slug-prefixed: ${c.id}`);
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
    ids.add(c.id);
    assert.equal(typeof c.text, "string");
    assert.ok(c.text.length > 0);
    assert.ok(typeof c.persona === "string");
    assert.ok(c.round === 1 || c.round === 2);
    assert.equal(c.origin, "generated");
  }
});

test("caller-supplied extra fields pass through via normalizeExtra", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({
      complete,
      normalizeExtra: (raw) => ({ tag: raw.tag || "untagged", domainFlag: true }),
    }),
  );
  const c1 = candidates.find((c) => c.text === "Conservative idea one.");
  assert.ok(c1);
  assert.equal(c1.tag, "c1");
  assert.equal(c1.domainFlag, true);
});

test("normalizeExtra returning null drops the candidate", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({
      complete,
      // veto every wacky candidate
      normalizeExtra: (raw, ctx) => (ctx.persona === "wacky" ? null : { tag: raw.tag }),
    }),
  );
  assert.ok(!candidates.some((c) => c.persona === "wacky"));
  assert.ok(candidates.some((c) => c.persona === "conservative"));
});

test("round-2 expansion produces round:2 candidates from round-1 seeds", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  const r2 = candidates.filter((c) => c.round === 2);
  assert.ok(r2.length > 0, "expected round-2 candidates");
  for (const c of r2) assert.ok(/^R2 /.test(c.text));
  // round-2 prompt actually carried round-1 seed text
  const r2prompts = complete.calls.filter((r) => /^EXPAND/.test(r.prompt));
  assert.ok(r2prompts.some((r) => /Conservative idea one/.test(r.prompt)));
});

test("effort is an optional per-agent pass-through, absent stays distinguishable from an explicit value, carried on both rounds (ideate-core#146)", async () => {
  const complete = scriptedComplete();
  const agents = [
    { persona: "conservative", effort: "low" },
    { persona: "normal" },
    { persona: "wacky" },
  ];
  await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt, buildRound2Prompt, agents, complete },
  );

  const r1Calls = complete.calls.filter((r) => !/^EXPAND/.test(r.prompt));
  const r2Calls = complete.calls.filter((r) => /^EXPAND/.test(r.prompt));
  assert.equal(r1Calls.length, 3);
  assert.ok(r2Calls.length > 0, "expected round-2 calls");

  const r1WithEffort = r1Calls.find((r) => r.prompt.includes("TEMP=CONSERVATIVE"));
  const r1NoEffort1 = r1Calls.find((r) => r.prompt.includes("TEMP=NORMAL"));
  const r1NoEffort2 = r1Calls.find((r) => r.prompt.includes("TEMP=WACKY"));
  assert.equal(r1WithEffort.effort, "low");
  assert.equal(r1NoEffort1.effort, undefined);
  assert.equal(r1NoEffort2.effort, undefined);

  const r2WithEffort = r2Calls.find((r) => r.prompt.includes("TEMP=CONSERVATIVE"));
  const r2NoEffort1 = r2Calls.find((r) => r.prompt.includes("TEMP=NORMAL"));
  const r2NoEffort2 = r2Calls.find((r) => r.prompt.includes("TEMP=WACKY"));
  assert.ok(r2WithEffort, "expected a round-2 call for the effort-bearing agent");
  assert.ok(r2NoEffort1, "expected a round-2 call for the normal agent");
  assert.ok(r2NoEffort2, "expected a round-2 call for the wacky agent");
  assert.equal(r2WithEffort.effort, "low");
  assert.equal(r2NoEffort1.effort, undefined);
  assert.equal(r2NoEffort2.effort, undefined);
});

test("resolveAgents leaves effort undefined when unset, and passes through an explicit value (ideate-core#146)", () => {
  const agents = resolveAgents({
    agents: [{ persona: "pragmatist" }, { persona: "visionary", effort: "high" }],
  });
  assert.equal(agents[0].effort, undefined);
  assert.equal(agents[1].effort, "high");
  // DEFAULT_PERSONAS must never grow an `effort` default that would mask "absent".
  assert.ok(DEFAULT_PERSONAS.every((p) => !("effort" in p)));
});

test("omitting buildRound2Prompt skips round 2 entirely", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt, complete, agents: panelAgents() }, // no buildRound2Prompt
  );
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((c) => c.round === 1));
});

test("malformed model output is dropped gracefully (no throw)", async () => {
  const complete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: false, reason: "http-error" };
    return { ok: true, text: "not json at all <<>>" };
  };
  const { candidates } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  assert.deepEqual(candidates, []);
});

test("all agents failing is observable in meta (agentsFailed) — no throw (ideate-core#90)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const errors = [];
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: throwing, onAgentError: (err, ctx) => errors.push({ err, ctx }) }),
  );
  // Robustness contract intact: empty pool, nothing thrown.
  assert.deepEqual(candidates, []);
  // ...but the failure is now visible instead of silent.
  assert.equal(meta.agentsAttempted, 3);
  assert.equal(meta.agentsFailed, 3);
  assert.equal(errors.length, 3, "onAgentError fires once per failed agent");
  assert.ok(
    errors.every((e) => Number.isInteger(e.ctx.round) && typeof e.ctx.agentId === "string"),
  );
});

test("total failure is recorded by default, with no caller onError (ideate-core#154)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: throwing }), // no onAgentError supplied
  );
  assert.deepEqual(candidates, []);
  assert.equal(meta.agentsAttempted, 3);
  assert.equal(meta.agentsFailed, 3);
  // The reason must be recorded by default -- not just a count -- so a caller
  // can tell total model failure apart from a legitimately empty pool without
  // opting in to onAgentError or writing a preflight.
  assert.ok(Array.isArray(meta.agentErrors), "meta.agentErrors must exist by default");
  assert.equal(meta.agentErrors.length, 3);
  assert.ok(
    meta.agentErrors.every(
      (e) =>
        typeof e.agentId === "string" &&
        Number.isInteger(e.round) &&
        /network down/.test(e.message),
    ),
  );
});

test("caller-supplied onAgentError still fires exactly once per failure, alongside default recording (ideate-core#154)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const calls = [];
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: throwing, onAgentError: (err, ctx) => calls.push({ err, ctx }) }),
  );
  assert.equal(calls.length, 3, "caller's onAgentError must not be shadowed or double-invoked");
  assert.equal(
    meta.agentErrors.length,
    3,
    "default recording still happens alongside caller's callback",
  );
});

test("round-2 failures are recorded with round:2, not misattributed to round 1 (ideate-core#154 review)", async () => {
  // Round 1 succeeds for every agent (non-empty pool, so round 2 actually
  // runs); round 2 throws for every agent. Both existing total-failure tests
  // leave an empty pool after round 1, so round 2 never runs in them -- this
  // is the case those tests couldn't exercise.
  const complete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) throw new Error("round2 boom");
    return { ok: true, text: JSON.stringify([{ text: `idea for ${req.prompt}` }]) };
  };
  const { meta } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  assert.equal(meta.agentsFailed, 0, "round 1 succeeded for every agent");
  const round1Errors = meta.agentErrors.filter((e) => e.round === 1);
  const round2Errors = meta.agentErrors.filter((e) => e.round === 2);
  assert.equal(round1Errors.length, 0);
  assert.equal(round2Errors.length, 3, "all three agents' round-2 call failed");
  assert.ok(round2Errors.every((e) => /round2 boom/.test(e.message)));
  // The invariant the fixed meta comment documents: agentsFailed counts ONLY
  // round-1 nulls; agentErrors accumulates every round.
  assert.equal(round1Errors.length, meta.agentsFailed);
});

test("non-Error throws still produce a usable, non-empty message (ideate-core#154 review)", async () => {
  const complete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: true, text: "[]" };
    if (/TEMP=CONSERVATIVE/.test(req.prompt)) throw "string boom";
    if (/TEMP=NORMAL/.test(req.prompt)) throw { code: 500 };
    throw null; // wacky
  };
  const { meta } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  assert.equal(meta.agentErrors.length, 3);
  const messages = meta.agentErrors.map((e) => e.message);
  assert.ok(
    messages.every((m) => typeof m === "string" && m.length > 0),
    "every message must be a non-empty string -- the whole point of this field is to learn WHY, " +
      "which degrades to nothing for exactly what a sloppy third-party SDK throws",
  );
  assert.ok(
    messages.some((m) => m === "string boom"),
    "a string throw's own text is preserved verbatim",
  );
  assert.ok(
    messages.some((m) => m.includes("500")),
    'a plain-object throw\'s fields stay visible, not collapsed to "[object Object]"',
  );
  assert.ok(
    messages.some((m) => m === "null"),
    "a null throw still renders to a non-empty string",
  );
});

test("round-2 no-client is recorded like round-1's no-client path, not silently dropped (ideate-core#154 review)", async () => {
  let calls = 0;
  const workingComplete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: true, text: "[]" };
    return { ok: true, text: JSON.stringify([{ text: "idea" }]) };
  };
  // Simulates a caller-supplied deps.resolveClient that goes stateful BETWEEN
  // rounds -- e.g. a circuit breaker that opens after round 1 -- resolving a
  // client for the first 3 (round-1) calls, then none thereafter. Without the
  // round-2 no-client fix, this drops all 3 round-2 agents with no
  // agentErrors entry AND no agentsFailed increment: a silent failure.
  const resolveClient = () => {
    calls++;
    return calls <= 3 ? workingComplete : null;
  };
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt, buildRound2Prompt, agents: panelAgents(), resolveClient },
  );
  const round2Errors = meta.agentErrors.filter((e) => e.round === 2);
  assert.equal(
    round2Errors.length,
    3,
    "each round-2 agent whose client disappeared must be recorded, not silently dropped",
  );
  assert.ok(round2Errors.every((e) => /no client resolvable/.test(e.message)));
});

test("partial agent failure is counted, not hidden (ideate-core#90)", async () => {
  // conservative succeeds; normal + wacky fail.
  const partial = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: true, text: "[]" };
    if (/TEMP=CONSERVATIVE/.test(req.prompt)) {
      return { ok: true, text: JSON.stringify([{ text: "kept idea" }]) };
    }
    return { ok: false, reason: "http-500" };
  };
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: partial }),
  );
  assert.equal(meta.agentsAttempted, 3);
  assert.equal(meta.agentsFailed, 2);
  assert.ok(candidates.some((c) => c.text === "kept idea"));
  assert.equal(
    meta.agentErrors.length,
    2,
    "only the failed agents are recorded, not the one that succeeded",
  );
});

// ── ideate-core#157: a throwing caller onAgentError must not reject the run ──

test("a throwing onAgentError is contained at the round-1 safeComplete call site, and the underlying agent failure is still recorded (ideate-core#157)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const onAgentError = () => {
    throw new Error("caller's callback is buggy");
  };
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: throwing, onAgentError }),
  );
  // Robustness contract intact: the run completed and returned normally.
  assert.deepEqual(candidates, []);
  assert.equal(meta.agentsFailed, 3);
  const agentEntries = meta.agentErrors.filter((e) => e.kind === "agent");
  const callbackEntries = meta.agentErrors.filter((e) => e.kind === "callback");
  assert.equal(agentEntries.length, 3, "the underlying agent failure is still recorded");
  assert.equal(callbackEntries.length, 3, "each callback throw is recorded too");
  assert.ok(agentEntries.every((e) => /network down/.test(e.message)));
  assert.ok(callbackEntries.every((e) => /caller's callback is buggy/.test(e.message)));
  // The round-1 invariant pinned in ideate-core#155 must still hold, even
  // though 3 callback entries share round 1 -- because they are NOT keyed
  // `round`.
  assert.equal(meta.agentErrors.filter((e) => e.round === 1).length, meta.agentsFailed);
});

test("a throwing onAgentError is contained at the round-1 no-client call site (ideate-core#157)", async () => {
  const onAgentError = () => {
    throw new Error("caller's callback is buggy");
  };
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    {
      buildRound1Prompt,
      buildRound2Prompt,
      agents: panelAgents(),
      resolveClient: () => null,
      onAgentError,
    },
  );
  assert.deepEqual(candidates, []);
  assert.equal(meta.agentsFailed, 3);
  const agentEntries = meta.agentErrors.filter((e) => e.kind === "agent");
  const callbackEntries = meta.agentErrors.filter((e) => e.kind === "callback");
  assert.equal(agentEntries.length, 3);
  assert.equal(callbackEntries.length, 3);
  assert.ok(agentEntries.every((e) => /no client resolvable/.test(e.message)));
});

test("a throwing onAgentError is contained at the round-2 call site, discriminated from round-1 entries (ideate-core#157)", async () => {
  const complete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) throw new Error("round2 boom");
    return { ok: true, text: JSON.stringify([{ text: "idea" }]) };
  };
  const onAgentError = (err, ctx) => {
    throw new Error(`callback boom for round ${ctx.round}`);
  };
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete, onAgentError }),
  );
  assert.equal(meta.agentsFailed, 0, "round 1 succeeded for every agent");
  const round1AgentEntries = meta.agentErrors.filter((e) => e.kind === "agent" && e.round === 1);
  const round2AgentEntries = meta.agentErrors.filter((e) => e.kind === "agent" && e.round === 2);
  const callbackEntries = meta.agentErrors.filter((e) => e.kind === "callback");
  assert.equal(round1AgentEntries.length, 0);
  assert.equal(round2AgentEntries.length, 3, "all three agents' round-2 call failed");
  assert.equal(callbackEntries.length, 3, "each round-2 failure's callback also threw");
  assert.ok(callbackEntries.every((e) => e.agentRound === 2));
  assert.ok(callbackEntries.every((e) => /callback boom for round 2/.test(e.message)));
  // The ideate-core#155 invariant still holds: only round-1 AGENT entries
  // count, and there are none here.
  assert.equal(meta.agentErrors.filter((e) => e.round === 1).length, meta.agentsFailed);
});

test("a throwing onAgentError is recorded even when it throws a non-Error value (ideate-core#157)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const thrownValues = ["boom", { code: 500 }, null];
  let i = 0;
  const onAgentError = () => {
    throw thrownValues[i++ % thrownValues.length];
  };
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: throwing, onAgentError }),
  );
  const callbackEntries = meta.agentErrors.filter((e) => e.kind === "callback");
  assert.equal(callbackEntries.length, 3);
  assert.ok(
    callbackEntries.every((e) => typeof e.message === "string" && e.message.length > 0),
    "errorMessage() renders every thrown value (string, plain object, null) to a non-empty string",
  );
  assert.ok(callbackEntries.some((e) => e.message === "boom"));
  assert.ok(callbackEntries.some((e) => e.message === JSON.stringify({ code: 500 })));
  assert.ok(callbackEntries.some((e) => e.message === "null"));
});

test("no caller onAgentError supplied: behavior is unchanged, no callback entries appear (ideate-core#157)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: throwing }), // no onAgentError
  );
  assert.deepEqual(candidates, []);
  assert.equal(meta.agentErrors.length, 3);
  assert.ok(meta.agentErrors.every((e) => e.kind === "agent"));
});

test("an async onAgentError that rejects cannot crash the process, and the run still completes normally (ideate-core#157 follow-up)", async () => {
  const throwing = async () => {
    throw new Error("network down");
  };
  let sawUnhandledRejection = false;
  const onUnhandledRejection = () => {
    sawUnhandledRejection = true;
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    const onAgentError = async () => {
      throw new Error("async callback boom");
    };
    const { candidates, meta } = await ideateCore(
      { context: { slug: "demo" } },
      baseDeps({ complete: throwing, onAgentError }),
    );
    assert.deepEqual(candidates, []);
    assert.equal(meta.agentsFailed, 3, "the run completed normally, unaffected by the rejection");
    // Give the caller's rejected promise every reasonable chance to surface
    // as an unhandled rejection before we assert it didn't.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.removeListener("unhandledRejection", onUnhandledRejection);
  }
  assert.equal(
    sawUnhandledRejection,
    false,
    "an async onAgentError's rejection must never become an unhandled rejection " +
      "(process-fatal under Node's default --unhandled-rejections=throw)",
  );
});

test("ordering: the agent's own failure is recorded before the caller's callback runs, for real array position (ideate-core#155, re-pinned ideate-core#157)", async () => {
  const throwing = async () => {
    throw new Error("boom");
  };
  const onAgentError = () => {
    throw new Error("callback boom");
  };
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt, agents: [{ persona: "solo" }], complete: throwing, onAgentError },
  );
  assert.equal(meta.agentErrors.length, 2);
  assert.equal(meta.agentErrors[0].kind, "agent", "the agent's own failure is recorded first");
  assert.equal(
    meta.agentErrors[1].kind,
    "callback",
    "the callback's failure is recorded second, never ahead of the record it reacted to",
  );
});

test("round-1 agentRound is correctly recorded on partial failure, and a callback entry never carries a `round` key (ideate-core#157 follow-up)", async () => {
  const partial = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: true, text: "[]" };
    if (/TEMP=WACKY/.test(req.prompt)) return { ok: false, reason: "http-500" };
    return { ok: true, text: JSON.stringify([{ text: "kept idea" }]) };
  };
  const onAgentError = () => {
    throw new Error("callback boom");
  };
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: partial, onAgentError }),
  );
  assert.equal(meta.agentsFailed, 1, "only the wacky agent failed");
  assert.ok(candidates.length > 0, "the other two agents' ideas still made it through");
  const callbackEntries = meta.agentErrors.filter((e) => e.kind === "callback");
  assert.equal(callbackEntries.length, 1);
  assert.equal(callbackEntries[0].agentRound, 1);
  assert.equal(
    "round" in callbackEntries[0],
    false,
    "a callback entry must not carry a `round` key -- that is the actual " +
      "mechanism keeping it out of the ideate-core#155 round===1 filter, not " +
      "just its value",
  );
});

test("the no-text candidate is dropped", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore({ context: { slug: "demo" } }, baseDeps({ complete }));
  assert.ok(!candidates.some((c) => c.text === undefined));
  // normal round-1 had 2 raw entries; the textless one must not appear
  const normalsR1 = candidates.filter((c) => c.persona === "normal" && c.round === 1);
  assert.equal(normalsR1.length, 1);
});

test("near-identical texts are de-duped globally", async () => {
  const dupComplete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: true, text: "[]" };
    return {
      ok: true,
      text: JSON.stringify([{ text: "Same idea, said once." }, { text: "Same idea, said once!!" }]),
    };
  };
  const { candidates } = await ideateCore(
    { context: { slug: "demo" } },
    baseDeps({ complete: dupComplete }),
  );
  const matching = candidates.filter((c) => /same idea/i.test(c.text));
  assert.equal(matching.length, 1);
});

test("missing required deps throw clearly", async () => {
  await assert.rejects(
    () => ideateCore({ context: {} }, { complete: async () => ({ ok: true, text: "[]" }) }),
    /buildRound1Prompt/,
  );
});

test("no injected client throws the inject-a-client error", async () => {
  await assert.rejects(
    () => ideateCore({ context: { slug: "demo" } }, { buildRound1Prompt }),
    /inject/i,
  );
});

// ── Human-idea folding ──────────────────────────────────────────────────────

test("human ideas (strings) are folded in tagged origin:human", async () => {
  const complete = scriptedComplete();
  const { candidates } = await ideateCore(
    { context: { slug: "demo" }, humanIdeas: ["A human-written idea.", "Another human idea."] },
    baseDeps({ complete }),
  );
  const human = candidates.filter((c) => c.origin === "human");
  assert.equal(human.length, 2);
  for (const c of human) {
    assert.equal(typeof c.id, "string");
    assert.ok(c.text.length > 0);
    assert.equal(c.origin, "human");
  }
  // generated candidates are still present and tagged generated
  assert.ok(candidates.some((c) => c.origin === "generated"));
});

test("human idea objects pass extra fields through normalizeExtra", async () => {
  const complete = async () => ({ ok: true, text: "[]" });
  const { candidates } = await ideateCore(
    {
      context: { slug: "demo" },
      humanIdeas: [{ text: "Tagged human idea.", tag: "vip", priority: 9 }],
    },
    baseDeps({ complete, normalizeExtra: (raw) => ({ tag: raw.tag, priority: raw.priority }) }),
  );
  const c = candidates.find((x) => x.origin === "human");
  assert.ok(c);
  assert.equal(c.tag, "vip");
  assert.equal(c.priority, 9);
});

test("foldHumanIdeas honors an explicit stable id and dedups id collisions", () => {
  const out = foldHumanIdeas(
    [
      { id: "fixed-1", text: "First." },
      { id: "fixed-1", text: "Collision — same id, dropped." },
      { text: "Auto id." },
    ],
    { context: { slug: "demo" } },
  );
  assert.equal(out.length, 2);
  assert.equal(out[0].id, "fixed-1");
  assert.equal(out[0].text, "First.");
  // the second fixed-1 is dropped as an id collision
  assert.ok(!out.some((c) => c.text.startsWith("Collision")));
  // auto id is slug-prefixed and origin:human
  const auto = out.find((c) => c.text === "Auto id.");
  assert.ok(auto.id.startsWith("demo-human-"));
  assert.equal(auto.origin, "human");
});

test("a near-identical human idea WINS over its generated twin (human shadows generated)", async () => {
  const complete = async (req) => {
    if (/^EXPAND/.test(req.prompt)) return { ok: true, text: "[]" };
    const temp = PANEL_LABELS.find((t) => req.prompt.includes("TEMP=" + t.toUpperCase()));
    if (temp === "conservative") {
      return { ok: true, text: JSON.stringify([{ text: "Kill the feature, not the dream." }]) };
    }
    return { ok: true, text: "[]" };
  };
  const { candidates } = await ideateCore(
    {
      context: { slug: "demo" },
      humanIdeas: ["Kill the feature, not the dream!!"], // punctuation-only diff
    },
    baseDeps({ complete }),
  );
  const matching = candidates.filter((c) => /kill the feature/i.test(c.text));
  assert.equal(matching.length, 1);
  // The HUMAN survivor wins — its wording steers, not the generated twin's.
  assert.equal(matching[0].origin, "human");
  assert.equal(matching[0].text, "Kill the feature, not the dream!!");
});

test("foldHumanIdeas: persona bucket label, and the deprecated temperature alias (ideate-core#166)", () => {
  // (i) default: human candidates carry `persona` and no `temperature` key.
  const defaults = foldHumanIdeas([{ text: "Default bucket." }], { context: { slug: "demo" } });
  assert.equal(defaults[0].persona, "human");
  assert.equal(Object.hasOwn(defaults[0], "temperature"), false);

  // (ii) `{ persona: "workshop" }` sets the label.
  const viaPersona = foldHumanIdeas([{ text: "Workshop idea." }], {
    context: { slug: "demo" },
    persona: "workshop",
  });
  assert.equal(viaPersona[0].persona, "workshop");
  assert.equal(Object.hasOwn(viaPersona[0], "temperature"), false);

  // (iii) the deprecated `{ temperature: "workshop" }` alias still sets it.
  const viaDeprecatedAlias = foldHumanIdeas([{ text: "Legacy caller idea." }], {
    context: { slug: "demo" },
    temperature: "workshop",
  });
  assert.equal(viaDeprecatedAlias[0].persona, "workshop");
  assert.equal(Object.hasOwn(viaDeprecatedAlias[0], "temperature"), false);
});

test("empty / non-array humanIdeas is a no-op", async () => {
  assert.deepEqual(foldHumanIdeas(undefined), []);
  assert.deepEqual(foldHumanIdeas([]), []);
  assert.deepEqual(foldHumanIdeas("nope"), []);
});

// ── S1: persona-diverse independent multi-agent generation ───────────────────

function personaPrompt({ context, persona, stance, ideasPerAgent }) {
  return `R1 slug=${context.slug} PERSONA=${persona} N=${ideasPerAgent} ${stance}`;
}

// A scripted client that echoes which persona (and an optional provider tag)
// asked, so tests can assert independence + cross-provider routing. It NEVER
// sees another agent's output — round 1 is blind.
function personaClient(providerTag = "") {
  const calls = [];
  const fn = async (req) => {
    calls.push(req);
    const persona = req.persona || "unknown";
    return {
      ok: true,
      text: JSON.stringify([
        { text: `${providerTag}${persona} idea A`, persona },
        { text: `${providerTag}${persona} idea B`, persona },
      ]),
    };
  };
  fn.calls = calls;
  return fn;
}

test("default round-1 panel is the 5 distinct personas (S1); no candidate carries temperature (ideate-core#166)", async () => {
  const complete = personaClient();
  const { candidates, agents, meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: personaPrompt, complete },
  );
  assert.equal(agents.length, DEFAULT_AGENT_COUNT);
  const personas = new Set(agents.map((a) => a.persona));
  for (const p of DEFAULT_PERSONAS) {
    assert.ok(personas.has(p.persona), `missing persona ${p.persona}`);
  }
  assert.equal(meta.independence, "blind");
  for (const c of candidates.filter((x) => x.origin === "generated")) {
    assert.ok(c.persona, "candidate must carry its persona");
    assert.ok(c.agentId, "candidate must carry its agentId");
    // Regression lock (ideate-core#166): `temperature` on a candidate was a
    // duplicate of `persona`, not a distinct field, and has been removed
    // entirely — including as an explicit `undefined`.
    assert.equal(Object.hasOwn(c, "temperature"), false);
    assert.equal(typeof c.persona, "string");
    assert.ok(c.persona.length > 0);
  }
});

test("candidate ids stay unique when the panel wraps DEFAULT_PERSONAS (>5 agents) (S1)", async () => {
  // A panel larger than DEFAULT_PERSONAS.length wraps, so two agents share a
  // persona (agent 1 and agent 6 are both `pragmatist`). resolveAgents
  // de-collides them into `pragmatist` / `pragmatist-2`; the id generator must
  // consume THAT, not the shared persona label. A prompt/client keyed on the
  // agent id gives each agent distinct text so text-dedup can't mask a colliding
  // id — this fails before the fix (ids keyed on persona) and passes after.
  const idPrompt = ({ agent, persona }) => `R1 id=${agent.id} persona=${persona}`;
  const idClient = async (req) => {
    const id = (req.prompt.match(/id=(\S+)/) || [])[1];
    return {
      ok: true,
      text: JSON.stringify([{ text: `idea from ${id} #1` }, { text: `idea from ${id} #2` }]),
    };
  };
  const { candidates, agents } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: idPrompt, complete: idClient, agentCount: 7 },
  );
  assert.equal(agents.length, 7);
  assert.equal(new Set(agents.map((a) => a.id)).size, 7, "agent ids must be unique");
  const r1 = candidates.filter((c) => c.round === 1);
  const ids = r1.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, `round-1 ids must be unique, got ${ids.join(",")}`);
  // 7 agents × 2 ideas each, all distinct → nothing dropped by an id collision.
  assert.equal(r1.length, 14, "no candidate should be lost to a colliding id");
});

test("agentCount drives the panel size (S1)", async () => {
  const complete = personaClient();
  const { agents } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: personaPrompt, complete, agentCount: 3 },
  );
  assert.equal(agents.length, 3);
});

test("round-1 agents share NO context — independence is blind (S1)", async () => {
  const complete = personaClient();
  await ideateCore({ context: { slug: "demo" } }, { buildRound1Prompt: personaPrompt, complete });
  // exactly one round-1 call per agent, and no agent's prompt carries another
  // agent's produced idea text (blind — round 1 shares no seeds).
  assert.equal(complete.calls.length, DEFAULT_AGENT_COUNT);
  for (const call of complete.calls) {
    assert.ok(!/idea A|idea B/.test(call.prompt), "round-1 prompt must not carry sibling output");
  }
});

test("cross-provider panel routes each agent to its assigned client (S1)", async () => {
  // Two heterogeneous providers, selected per-agent by model id — offline mocks,
  // no secrets, no network.
  const anthropic = personaClient("ANTH:");
  const openai = personaClient("OAI:");
  const agents = [
    { persona: "pragmatist", model: "claude-x" },
    { persona: "contrarian", model: "gpt-x" },
    { persona: "visionary", model: "claude-x" },
  ];
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    {
      buildRound1Prompt: personaPrompt,
      clients: { "claude-x": anthropic, "gpt-x": openai },
      agents,
    },
  );
  assert.equal(meta.crossProvider, true);
  assert.equal(anthropic.calls.length, 2); // the two claude-x agents
  assert.equal(openai.calls.length, 1); // the one gpt-x agent
  const gptCand = candidates.find((c) => c.persona === "contrarian");
  assert.equal(gptCand.model, "gpt-x");
  assert.ok(candidates.some((c) => /^OAI:/.test(c.text)));
  assert.ok(candidates.some((c) => /^ANTH:/.test(c.text)));
});

test("resolveClient is used when the clients map lacks the model (S1)", async () => {
  const fallback = personaClient("FB:");
  const { candidates } = await ideateCore(
    { context: { slug: "demo" } },
    {
      buildRound1Prompt: personaPrompt,
      clients: {},
      resolveClient: (modelId) => (modelId === "grok-x" ? fallback : null),
      agents: [{ persona: "pragmatist", model: "grok-x" }],
    },
  );
  assert.ok(candidates.some((c) => /^FB:/.test(c.text)));
});

test("ideasPerAgent is passed to the prompt builder and defaults to 6 (S1)", async () => {
  let seenN;
  const complete = personaClient();
  await ideateCore(
    { context: { slug: "demo" } },
    {
      buildRound1Prompt: (a) => {
        seenN = a.ideasPerAgent;
        return personaPrompt(a);
      },
      complete,
      agentCount: 1,
    },
  );
  assert.equal(seenN, DEFAULT_IDEAS_PER_AGENT);
});

test("no client at all throws the inject-a-client error (S1)", async () => {
  await assert.rejects(
    () => ideateCore({ context: { slug: "demo" } }, { buildRound1Prompt: personaPrompt }),
    /inject/i,
  );
});

test("resolveAgents fills named-persona defaults and de-collides ids (S1)", () => {
  const agents = resolveAgents({ agents: [{ persona: "pragmatist" }, { persona: "pragmatist" }] });
  assert.equal(agents.length, 2);
  assert.notEqual(agents[0].id, agents[1].id); // id collision de-collided
  assert.ok(Number.isFinite(agents[0].temperature));
  assert.equal(agents[0].ideasPerAgent, DEFAULT_IDEAS_PER_AGENT);
  // a named persona picks up that persona's stance, not a positional one
  const named = resolveAgents({ agents: [{ persona: "x" }, { persona: "visionary" }] });
  const vis = DEFAULT_PERSONAS.find((p) => p.persona === "visionary");
  assert.equal(named[1].stance, vis.stance);
});

test("de-collision handles an explicit name colliding with a generated suffix (ideate-core#95)", () => {
  // Reproduced before the fix as ["a","a-2","a-2"]: the second `a` de-collides to
  // `a-2`, and the explicit `a-2` was accepted alongside it (seen registered only
  // the base `a`). Now every assigned id is registered, so the explicit name is
  // pushed past the generated suffix.
  const agents = resolveAgents({ agents: [{ persona: "a" }, { persona: "a" }, { id: "a-2" }] });
  const ids = agents.map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length, `ids must be unique, got ${ids.join(",")}`);
  assert.deepEqual(ids, ["a", "a-2", "a-2-2"]);
});

test("de-collision still handles the plain wrapped/repeated case (ideate-core#95 regression)", () => {
  assert.deepEqual(
    resolveAgents({ agents: [{ persona: "a" }, { persona: "a" }] }).map((x) => x.id),
    ["a", "a-2"],
  );
  // an explicit suffix taken first still forces the natural collision past it
  assert.deepEqual(
    resolveAgents({ agents: [{ id: "a-2" }, { persona: "a" }, { persona: "a" }] }).map((x) => x.id),
    ["a-2", "a", "a-3"],
  );
});

test("makeResolveComplete precedence: clients > resolveClient > complete (S1)", () => {
  const a = async () => ({ ok: true, text: "[]" });
  const b = async () => ({ ok: true, text: "[]" });
  const c = async () => ({ ok: true, text: "[]" });
  const resolve = makeResolveComplete({ clients: { m1: a }, resolveClient: () => b, complete: c });
  assert.equal(resolve("m1"), a); // map wins
  assert.equal(resolve("m2"), b); // resolveClient next
  assert.equal(makeResolveComplete({ complete: c })("anything"), c); // single-client fallback
  assert.equal(makeResolveComplete({}), null); // nothing injected
});

// ── S2: configurable sharing policy (blind→pool) + dedupe-before-share ───────

// A client giving each persona a distinct round-1 idea (pragmatist + contrarian
// emit a near-duplicate pair to exercise dedupe-before-share), and a per-round
// build-on marker so pooled seeds are observable.
function poolClient() {
  const r2prompts = [];
  const fn = async (req) => {
    if (/^BUILDON/.test(req.prompt)) {
      r2prompts.push(req.prompt);
      const round = (req.prompt.match(/round=(\d+)/) || [])[1];
      return { ok: true, text: JSON.stringify([{ text: `built by ${req.persona} r${round}` }]) };
    }
    const persona = req.persona;
    if (persona === "pragmatist")
      return { ok: true, text: JSON.stringify([{ text: "Ship a referral loop." }]) };
    if (persona === "contrarian")
      return { ok: true, text: JSON.stringify([{ text: "Ship a referral loop!!" }]) };
    return { ok: true, text: JSON.stringify([{ text: `${persona} seed` }]) };
  };
  fn.r2prompts = r2prompts;
  return fn;
}
const poolR1Prompt = ({ persona }) => `R1 ${persona}`;
const poolR2Prompt = ({ persona, round, seeds, sharing, buildOnDirective, incubation }) =>
  `BUILDON persona=${persona} round=${round} sharing=${sharing} inc=${incubation} ` +
  `dir=${buildOnDirective ? "yes" : "no"} seeds=[${seeds.map((s) => s.text).join(" | ")}]`;

test("round 2 builds on the deduped SHARED pool, not per-agent seeds (S2)", async () => {
  const complete = poolClient();
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: poolR1Prompt, buildRound2Prompt: poolR2Prompt, complete },
  );
  assert.equal(meta.sharing[0], "blind"); // round 1 blind
  assert.equal(meta.sharing[1], "pool"); // round 2 pool by default
  assert.equal(meta.dedupeBeforeShare, true);
  // A single agent's round-2 prompt references OTHER agents' seeds — only pool
  // sharing can produce that (per-agent seeds never would).
  const prag = complete.r2prompts.find((p) => /persona=pragmatist/.test(p));
  assert.ok(
    /visionary seed/.test(prag) && /outsider-analogy seed/.test(prag),
    "must see sibling seeds (pool)",
  );
  // dedupe-before-share: the near-duplicate referral-loop pair is collapsed to 1.
  assert.equal((prag.match(/Ship a referral loop/g) || []).length, 1);
  // build-on directive + incubation are wired into the prompt.
  assert.ok(/dir=yes/.test(prag));
  assert.ok(/inc=true/.test(prag)); // incubation defaults true on build-on rounds
});

test("sharing:'blind' round 2 uses only the agent's own seeds (S2)", async () => {
  const complete = poolClient();
  await ideateCore(
    { context: { slug: "demo" } },
    {
      buildRound1Prompt: poolR1Prompt,
      buildRound2Prompt: poolR2Prompt,
      complete,
      rounds: [{}, { sharing: "blind" }],
    },
  );
  const prag = complete.r2prompts.find((p) => /persona=pragmatist/.test(p));
  assert.ok(/sharing=blind/.test(prag));
  assert.ok(/Ship a referral loop/.test(prag));
  assert.ok(!/visionary seed/.test(prag), "blind sharing must not leak sibling seeds");
});

test("maxRounds is configurable; default is 2 (S2)", async () => {
  const complete = poolClient();
  const { candidates, meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: poolR1Prompt, buildRound2Prompt: poolR2Prompt, complete, maxRounds: 3 },
  );
  assert.equal(meta.maxRounds, 3);
  assert.ok(
    candidates.some((c) => c.round === 3),
    "expected a round-3 candidate",
  );
  const { meta: m2 } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: poolR1Prompt, buildRound2Prompt: poolR2Prompt, complete },
  );
  assert.equal(m2.maxRounds, DEFAULT_MAX_ROUNDS);
  assert.ok(
    !(
      await ideateCore(
        { context: { slug: "demo" } },
        { buildRound1Prompt: poolR1Prompt, buildRound2Prompt: poolR2Prompt, complete },
      )
    ).candidates.some((c) => c.round === 3),
  );
});

test("meta reports EXECUTED rounds, not configured ones (ideate-core#91)", async () => {
  // No round-2 builder → only round 1 runs, though maxRounds defaults to 2.
  const complete = personaClient();
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: personaPrompt, complete }, // no buildRound2Prompt
  );
  assert.equal(meta.roundsRun, 1);
  assert.deepEqual(meta.sharing, ["blind"], "sharing must reflect the one round that ran");
  assert.equal(meta.maxRounds, DEFAULT_MAX_ROUNDS, "configured maxRounds still reported");
});

test("meta does not summarize a mixed ideasPerAgent panel as one scalar (ideate-core#91)", async () => {
  const complete = personaClient();
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    {
      buildRound1Prompt: personaPrompt,
      complete,
      agents: [
        { persona: "pragmatist", ideasPerAgent: 3 },
        { persona: "contrarian", ideasPerAgent: 8 },
      ],
    },
  );
  assert.equal(meta.ideasPerAgent, null, "mixed panel ⇒ no misleading scalar");
  assert.deepEqual(meta.ideasPerAgentByAgent, [3, 8]);
});

test("meta reports a uniform ideasPerAgent as the scalar plus the array (ideate-core#91)", async () => {
  const complete = personaClient();
  const { meta } = await ideateCore(
    { context: { slug: "demo" } },
    { buildRound1Prompt: personaPrompt, complete, agentCount: 3 },
  );
  assert.equal(meta.ideasPerAgent, DEFAULT_IDEAS_PER_AGENT);
  assert.deepEqual(meta.ideasPerAgentByAgent, [
    DEFAULT_IDEAS_PER_AGENT,
    DEFAULT_IDEAS_PER_AGENT,
    DEFAULT_IDEAS_PER_AGENT,
  ]);
});

test("roundConfig defaults: round 1 blind, round 2+ pool; per-round override (S2)", () => {
  assert.equal(roundConfig(1, {}).sharing, "blind");
  assert.equal(roundConfig(2, {}).sharing, "pool");
  assert.equal(roundConfig(1, {}).buildOnDirective, null); // no build-on directive on round 1
  assert.ok(roundConfig(2, {}).buildOnDirective); // present on build-on rounds
  assert.equal(roundConfig(2, { rounds: [{}, { sharing: "blind" }] }).sharing, "blind");
  assert.equal(roundConfig(2, { rounds: [{}, { incubation: false }] }).incubation, false);
  assert.equal(resolveMaxRounds({}), DEFAULT_MAX_ROUNDS);
  assert.equal(resolveMaxRounds({ maxRounds: 4 }), 4);
  assert.equal(resolveMaxRounds({ rounds: [{}, {}, {}] }), 3);
});

// ── extractCandidates unit coverage ─────────────────────────────────────────
test("extractCandidates tolerates fences, prose, and object wrappers", () => {
  assert.deepEqual(extractCandidates('[{"text":"a"}]'), [{ text: "a" }]);
  assert.deepEqual(extractCandidates('```json\n[{"text":"b"}]\n```'), [{ text: "b" }]);
  assert.deepEqual(extractCandidates('Sure:\n[{"text":"c"}]\nthanks'), [{ text: "c" }]);
  assert.deepEqual(extractCandidates('{"candidates":[{"text":"d"}]}'), [{ text: "d" }]);
  assert.deepEqual(extractCandidates('{"ideas":[{"text":"e"}]}'), [{ text: "e" }]);
  assert.deepEqual(extractCandidates("garbage"), []);
  assert.deepEqual(extractCandidates(""), []);
});

test("extractCandidates gives the same result for every fence layout", () => {
  const want = [{ text: "a" }];
  const json = '[{"text":"a"}]';
  const replies = {
    "language tag": "```json\n" + json + "\n```",
    "upper-case tag": "```JSON\n" + json + "\n```",
    "no tag": "```\n" + json + "\n```",
    "single line": "```json" + json + "```",
    "blank lines and tabs": "```json \t\n\n\t " + json + " \n\t\n```",
    "CRLF line endings": "```json\r\n" + json + "\r\n```",
    "prose on both sides": "Here you go:\n```json\n" + json + "\n```\nDone.",
    "first of two fences": "```json\n" + json + '\n```\n```json\n[{"text":"z"}]\n```',
    "prose inside the fence": "```\nideas: " + json + "\n```",
    "object wrapper": '```json\n{"candidates":' + json + "}\n```",
    "unclosed fence": "```json\n" + json,
  };
  for (const [layout, reply] of Object.entries(replies)) {
    assert.deepEqual(extractCandidates(reply), want, layout);
  }
  assert.deepEqual(extractCandidates("``````"), []);
  assert.deepEqual(extractCandidates("```json\n \t\n```"), []);
  assert.deepEqual(extractCandidates("```json\n\t\t\t"), []);
});
