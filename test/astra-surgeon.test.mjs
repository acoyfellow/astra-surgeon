import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compileSurgicalBrief, estimateTokens } from "../src/brief-compiler.mjs";
import { CompileHookStore } from "../src/compile-hook.mjs";
import {
  ASTRA_LOOP_HARD_CAP_USD,
  BRIEF_TOKEN_CAP,
  LONG_CONTEXT_THRESHOLD,
  Tollgate,
  calculateTieredCost,
} from "../src/tollgate.mjs";

test("calculateTieredCost applies exact 6.2-astra base and >272k 2x rates", () => {
  const base = calculateTieredCost("gpt-6.2-astra", {
    input: 100_000,
    output: 10_000,
    cacheRead: 100_000,
    cacheWrite: 0,
  });
  assert.equal(base.astraPool, true);
  assert.equal(base.over272k, false);
  assert.ok(Math.abs(base.usd - (0.8 + 0.4 + 0.04)) < 1e-6);

  const over = calculateTieredCost("gpt-6.2-astra", {
    input: 100_000,
    output: 10_000,
    cacheRead: 200_000,
    cacheWrite: 0,
  });
  assert.equal(over.over272k, true);
  assert.ok(Math.abs(over.usd - (1.6 + 0.6 + 0.16)) < 1e-6);
});

test("Tollgate refuses >272k, >25k burst cap, and >$10 hard cap", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tollgate-test-"));
  const tg = new Tollgate(dir, ASTRA_LOOP_HARD_CAP_USD);

  assert.throws(
    () => tg.assertCanCall({ model: "gpt-6.2-astra", estimatedInputTokens: LONG_CONTEXT_THRESHOLD + 1 }),
    /TOLLGATE_OVER_272K/
  );
  assert.throws(
    () =>
      tg.assertCanCall({
        model: "gpt-6.2-astra",
        estimatedInputTokens: BRIEF_TOKEN_CAP + 500,
        enforceBriefCap: true,
      }),
    /TOLLGATE_BRIEF_CAP/
  );

  tg.recordUsage({
    arm: "armA",
    task: "t1",
    model: "gpt-6.2-astra",
    usage: { input: 1_200_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
  });
  assert.throws(
    () => tg.assertCanCall({ model: "gpt-6.2-astra", estimatedInputTokens: 20_000, maxOutputTokens: 2500 }),
    /TOLLGATE_CAP_EXCEEDED/
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("compileSurgicalBrief stays under 25k tokens with deterministic static prefix hash", () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "brief-test-"));
  fs.writeFileSync(path.join(repoDir, "huge.ts"), "export const x = 1;\n".repeat(40_000));

  const b1 = compileSurgicalBrief({
    mode: "unstick",
    repoDir,
    conventions: "No mocks.",
    goal: "Fix rounding bug",
    failureOutput: "Expected 100, got 99\n".repeat(1000),
    files: ["huge.ts"],
  });
  const b2 = compileSurgicalBrief({
    mode: "unstick",
    repoDir,
    conventions: "No mocks.",
    goal: "Different task",
    failureOutput: "Other error",
    files: ["huge.ts"],
  });

  assert.equal(b1.prefixHash, b2.prefixHash);
  assert.equal(b1.withinCap, true);
  assert.ok(b1.estimatedTokens <= BRIEF_TOKEN_CAP);
  assert.ok(estimateTokens(b1.systemPrefix) + estimateTokens(b1.userPrompt) <= BRIEF_TOKEN_CAP);
  fs.rmSync(repoDir, { recursive: true, force: true });
});

test("CompileHookStore escalates repeated patterns to compile then reuses at $0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compile-hook-test-"));
  const store = new CompileHookStore(dir);

  assert.equal(store.observe("rounding-audit").action, "single");
  assert.equal(store.observe("rounding-audit").action, "compile");
  store.saveRecipe("rounding-audit", "export function check() { return true; }\n");
  const hit = store.observe("rounding-audit");
  assert.equal(hit.action, "reuse");
  assert.match(hit.code, /return true/);
  fs.rmSync(dir, { recursive: true, force: true });
});
