import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS_PATH = path.join(ROOT, "ledger", "benchmark-results.json");
const BUDGET_PATH = path.join(ROOT, "ledger", "budget.json");

const FIXED_TASKS = [
  "catalog-search",
  "report-currency-mix",
  "csv-parse",
  "format-negative-code",
  "allocate-remainder",
];

function fail(reason, details = {}) {
  console.error(JSON.stringify({ ok: false, reason, details }, null, 2));
  process.exit(1);
}

execFileSync("node", ["--test", path.join(ROOT, "test", "astra-surgeon.test.mjs")], {
  cwd: ROOT,
  stdio: "inherit",
});

if (!fs.existsSync(BUDGET_PATH)) {
  fail("Missing ledger/budget.json");
}
if (!fs.existsSync(RESULTS_PATH)) {
  fail("Missing ledger/benchmark-results.json (benchmarks have not completed yet)");
}

const budget = JSON.parse(fs.readFileSync(BUDGET_PATH, "utf8"));
const results = JSON.parse(fs.readFileSync(RESULTS_PATH, "utf8"));

if (Number(budget.astraSpendUsd || 0) > 10.0) {
  fail("Loop Astra spend exceeded $10.00 hard cap", { astraSpendUsd: budget.astraSpendUsd });
}
if (Number(budget.over272kCalls || 0) > 0) {
  fail("Detected Astra call over 272k context guard", { over272kCalls: budget.over272kCalls });
}
if (results.mocksUsed !== false) {
  fail("Benchmark must verify mocksUsed === false");
}

const tasks = results.tasks || [];
for (const expected of FIXED_TASKS) {
  if (!tasks.includes(expected)) {
    fail("Task set mismatch", { expected: FIXED_TASKS, got: tasks });
  }
}

const armA = results.arms?.armA;
const armB = results.arms?.armB;
const armC = results.arms?.armC;
if (!armA || !armB || !armC) {
  fail("Missing armA, armB, or armC benchmark results", { arms: Object.keys(results.arms || {}) });
}
if (armA.total !== FIXED_TASKS.length || armB.total !== FIXED_TASKS.length || armC.total !== FIXED_TASKS.length) {
  fail("Each arm must run all 5 fixed tasks", {
    armA: armA.total,
    armB: armB.total,
    armC: armC.total,
  });
}

const armCTasks = Array.isArray(armC.tasks) ? armC.tasks : [];
let armCBurstCount = 0;
for (const t of armCTasks) {
  for (const d of t.burstDetails || []) {
    armCBurstCount += 1;
    if (!d || typeof d.briefTokens !== "number" || d.briefTokens <= 0 || d.briefTokens > 25_000) {
      fail("Invalid or failed ask_astra burst detected in armC", { task: t.task, detail: d });
    }
  }
}
if (armCBurstCount === 0) {
  fail("Arm C must execute at least one verified ask_astra burst");
}

const minPassRate = 0.95 * armA.passRate;
const maxAstraUsd = 0.1 * armA.astraSpendUsd;

const passRateOk = armC.passRate >= minPassRate;
const astraCostOk = armA.astraSpendUsd > 0 && armC.astraSpendUsd >= 0 && armC.astraSpendUsd <= maxAstraUsd;

const summary = {
  ok: passRateOk && astraCostOk,
  tasks: FIXED_TASKS,
  armA: { passRate: armA.passRate, passed: armA.passed, astraSpendUsd: armA.astraSpendUsd },
  armB: { passRate: armB.passRate, passed: armB.passed, astraSpendUsd: armB.astraSpendUsd },
  armC: { passRate: armC.passRate, passed: armC.passed, astraSpendUsd: armC.astraSpendUsd },
  thresholds: { minPassRate, maxAstraUsd },
  budget: {
    astraSpendUsd: budget.astraSpendUsd,
    capUsd: budget.capUsd,
    over272kCalls: budget.over272kCalls,
  },
};

console.log(JSON.stringify(summary, null, 2));
if (!summary.ok) {
  process.exit(1);
}
