// Pins the merge-queue contract for the required "CI Required" check.
//
// A GitHub merge queue tests each batch under a `merge_group` event. A required
// check whose workflow never triggers on `merge_group` never reports for the
// batch, so every queued PR waits until the queue's timeout. These tests assert
// that every workflow producing "CI Required":
//   1. triggers on `merge_group: types: [checks_requested]`;
//   2. reads no PR-only context unless that step is guarded off merge_group;
//   3. keys any `concurrency:` group on something that exists on merge_group.
//
// The package ships zero dependencies, so the workflow files are read as text
// rather than parsed with a YAML library.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(fileURLToPath(new URL(".", import.meta.url)), "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const REQUIRED_CHECK = "CI Required";

// Context that only exists on pull_request events.
const PR_ONLY = [
  "github.head_ref",
  "github.base_ref",
  "github.event.pull_request",
  "github.event.number",
];
const MERGE_GROUP_GUARD = /if:\s*\$?\{?\{?\s*github\.event_name\s*!=\s*'merge_group'/;

function workflowFiles() {
  return fs
    .readdirSync(WORKFLOWS)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .map((f) => path.join(WORKFLOWS, f));
}

function producesRequiredCheck(text) {
  return text.split("\n").some((line) => line.trim() === `name: ${REQUIRED_CHECK}`);
}

// The top-level `on:` block: from the `on:` line to the next column-0 key.
function onBlock(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^(on|"on"|'on'):\s*$/.test(l));
  assert.notEqual(start, -1, "workflow has no block-style top-level on:");
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\S/.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

// Split the steps of a workflow into chunks, one per `- ` list item under a
// `steps:` key, so a guard can be matched to the step that needs it.
function stepChunks(text) {
  const chunks = [];
  let current = null;
  let stepIndent = -1;
  for (const line of text.split("\n")) {
    if (/^\s*steps:\s*$/.test(line)) {
      stepIndent = -1;
      current = null;
      continue;
    }
    const m = /^(\s*)- /.exec(line);
    if (m && (stepIndent === -1 || m[1].length === stepIndent)) {
      stepIndent = m[1].length;
      current = [line];
      chunks.push(current);
    } else if (current) {
      current.push(line);
    }
  }
  return chunks.map((c) => c.join("\n"));
}

const producers = workflowFiles().filter((f) => producesRequiredCheck(fs.readFileSync(f, "utf8")));

test("at least one workflow produces the required check", () => {
  assert.ok(
    producers.length > 0,
    `no workflow under .github/workflows has a job named "${REQUIRED_CHECK}"`,
  );
});

for (const file of producers) {
  const name = path.basename(file);
  const text = fs.readFileSync(file, "utf8");

  test(`${name}: triggers on merge_group checks_requested`, () => {
    const on = onBlock(text);
    assert.match(
      on,
      /^\s+merge_group:\s*\n\s+types:\s*\[\s*checks_requested\s*\]/m,
      `${name} produces "${REQUIRED_CHECK}" but has no merge_group: types: [checks_requested] trigger`,
    );
    // The PR trigger stays, so the PR itself still gets a run.
    assert.match(on, /^\s+pull_request:/m);
  });

  test(`${name}: PR-only context is guarded off merge_group`, () => {
    for (const step of stepChunks(text)) {
      for (const ctx of PR_ONLY) {
        if (step.includes(ctx)) {
          assert.match(
            step,
            MERGE_GROUP_GUARD,
            `${name}: a step reads ${ctx} without an if: github.event_name != 'merge_group' guard:\n${step}`,
          );
        }
      }
    }
  });

  test(`${name}: concurrency groups are safe on merge_group`, () => {
    const groups = text
      .split("\n")
      .filter((l) => /^\s*group:/.test(l))
      .join("\n");
    for (const ctx of PR_ONLY) {
      assert.ok(
        !groups.includes(ctx),
        `${name}: a concurrency group is keyed on ${ctx}, which is empty on merge_group (use github.ref)`,
      );
    }
  });
}

// Negative controls: the helpers must reject the shapes they guard against,
// or the tests above could pass vacuously.
test("controls: a workflow without merge_group fails the trigger check", () => {
  const bad = "name: CI\non:\n  pull_request:\n    branches: [develop]\njobs:\n";
  assert.doesNotMatch(onBlock(bad), /merge_group:/);
});

test("controls: an unguarded head_ref step is detected", () => {
  const bad = [
    "jobs:",
    "  ci:",
    "    steps:",
    "      - name: lint branch",
    "        run: echo ${{ github.head_ref }}",
    "      - name: guarded",
    "        if: github.event_name != 'merge_group'",
    "        run: echo ${{ github.head_ref }}",
  ].join("\n");
  const [unguarded, guarded] = stepChunks(bad);
  assert.doesNotMatch(unguarded, MERGE_GROUP_GUARD);
  assert.match(guarded, MERGE_GROUP_GUARD);
});
