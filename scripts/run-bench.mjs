import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ASTRA_LOOP_HARD_CAP_USD, Tollgate, calculateTieredCost, isAstraPoolModel } from "../src/tollgate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BENCH_ROOT = process.env.ASTRA_SURGEON_BENCH_ROOT || path.resolve(ROOT, "..", "gleam-agents", "bench", "hard");
const SEED_DIR = path.join(BENCH_ROOT, "seed");
const PROMPTS_DIR = path.join(BENCH_ROOT, "prompts");
const ACCEPT_DIR = path.join(BENCH_ROOT, "accept");
const PROVIDER_EXT = process.env.ASTRA_SURGEON_PROVIDER_EXT || "";
const PROVIDER_NAME = process.env.ASTRA_SURGEON_PROVIDER || "openai";
const SURGEON_EXT = path.join(ROOT, "extension", "index.ts");
const LEDGER_DIR = path.join(ROOT, "ledger");
const RESULTS_PATH = path.join(LEDGER_DIR, "benchmark-results.json");

export const FIXED_TASKS = [
  "catalog-search",
  "report-currency-mix",
  "csv-parse",
  "format-negative-code",
  "allocate-remainder",
];

function copyDirClean(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}

function gradeHidden(workDir, task) {
  const acceptTarget = path.join(workDir, "test", "accept");
  fs.mkdirSync(acceptTarget, { recursive: true });
  fs.copyFileSync(path.join(ACCEPT_DIR, `${task}.test.ts`), path.join(acceptTarget, `${task}.test.ts`));
  fs.copyFileSync(path.join(ACCEPT_DIR, "fixtures.ts"), path.join(acceptTarget, "fixtures.ts"));
  try {
    const out = execFileSync(
      "node",
      ["--test", "--test-reporter=dot", path.join("test", "accept", `${task}.test.ts`)],
      { cwd: workDir, encoding: "utf8", timeout: 30_000 }
    );
    return { passed: true, output: out.slice(0, 1200) };
  } catch (err) {
    const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    return { passed: false, output: combined.slice(-1600) };
  } finally {
    fs.rmSync(acceptTarget, { recursive: true, force: true });
  }
}

function buildArmPrompt(armKey, task, basePrompt) {
  if (armKey === "armC") {
    return `${basePrompt}

OPERATING DISCIPLINE (ASTRA SURGEON):
1. Read the relevant source and test files, implement the full solution and edge-case tests yourself, and run \`node --test\`.
2. After your initial implementation passes your own tests (OR immediately if you hit 2 consecutive test failures), call \`ask_astra\` ONCE:
   - If stuck on failing tests: \`ask_astra(mode="unstick", goal="<paste exact acceptance criteria>", files=[<modified src files>], failureOutput="<exact test failure>")\`.
   - If your own tests pass: \`ask_astra(mode="judge", goal="<paste the exact Acceptance bullets from this prompt verbatim>", files=[<the 1-2 modified src files>])\` to audit every acceptance bullet and hidden edge case before finishing.
3. Apply every concrete fix returned by \`ask_astra\`, add tests for any caught edge case, re-run \`node --test\`, and stop once all tests pass.`;
  }
  return `${basePrompt}

Complete the task cleanly, add thorough unit tests covering every edge case, run \`node --test\` to verify everything passes, and stop.`;
}

function runPiSeat({ armKey, task, model, thinking, useSurgeon, workDir, tollgate, maxTaskAstraUsd, timeoutMs }) {
  return new Promise((resolve) => {
    const basePrompt = fs.readFileSync(path.join(PROMPTS_DIR, `${task}.md`), "utf8");
    const prompt = buildArmPrompt(armKey, task, basePrompt);
    const args = [
      "--print",
      "--mode",
      "json",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-session",
      ...(PROVIDER_EXT ? ["-e", PROVIDER_EXT] : []),
      ...(useSurgeon ? ["-e", SURGEON_EXT] : []),
      "--provider",
      PROVIDER_NAME,
      "--model",
      model,
      "--thinking",
      thinking,
      prompt,
    ];

    const env = {
      ...process.env,
      ASTRA_SURGEON_LEDGER_DIR: LEDGER_DIR,
      ASTRA_SURGEON_CAP_USD: String(ASTRA_LOOP_HARD_CAP_USD),
      ASTRA_SURGEON_ARM: armKey,
      ASTRA_SURGEON_TASK: task,
      ASTRA_SURGEON_MAX_BURSTS: "2",
      ASTRA_SURGEON_MAX_OUTPUT_TOKENS: "1800",
    };

    const started = Date.now();
    const child = spawn("pi", args, { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    let stderr = "";
    let turns = 0;
    let taskAstraUsd = 0;
    let taskEverydayUsd = 0;
    let maxContextTokens = 0;
    let abortedReason = null;
    let burstDetails = [];

    const timer = setTimeout(() => {
      abortedReason = `TIMEOUT_${timeoutMs}ms`;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) {
          continue;
        }
        let evt;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (evt.type === "message_end" && evt.message?.role === "assistant" && evt.message?.usage) {
          turns += 1;
          const u = evt.message.usage;
          const usage = {
            input: Number(u.input || 0),
            output: Number(u.output || 0),
            cacheRead: Number(u.cacheRead || 0),
            cacheWrite: Number(u.cacheWrite || 0),
          };
          const turnModel = evt.message.model || model;
          const cost = calculateTieredCost(turnModel, usage);
          maxContextTokens = Math.max(maxContextTokens, cost.contextTokens);
          const { state } = tollgate.recordUsage({
            arm: armKey,
            task,
            mode: "pi_turn",
            model: turnModel,
            usage,
          });
          if (cost.astraPool) {
            taskAstraUsd += cost.usd;
          } else {
            taskEverydayUsd += cost.usd;
          }
          if (cost.astraPool && cost.over272k) {
            abortedReason = "OVER_272K_GUARD";
            child.kill("SIGTERM");
          } else if (cost.astraPool && taskAstraUsd >= maxTaskAstraUsd) {
            abortedReason = `TASK_ASTRA_CAP_${maxTaskAstraUsd}`;
            child.kill("SIGTERM");
          } else if (state.astraSpendUsd >= ASTRA_LOOP_HARD_CAP_USD - 0.25) {
            abortedReason = "LOOP_ASTRA_HARD_CAP";
            child.kill("SIGTERM");
          }
        }
        if (evt.type === "tool_execution_end" && evt.toolName === "ask_astra" && evt.result?.details) {
          burstDetails.push(evt.result.details);
        }
      }
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const astraFromBursts = burstDetails.reduce((acc, d) => acc + Number(d.costUsd || 0), 0);
      const everydayFromBursts = burstDetails.reduce((acc, d) => acc + Number(d.everydayCostUsd || 0), 0);
      const totalTaskAstraUsd = isAstraPoolModel(model) ? taskAstraUsd : astraFromBursts;
      const totalTaskEverydayUsd = taskEverydayUsd + everydayFromBursts;
      resolve({
        exitCode: code,
        elapsedMs: Date.now() - started,
        turns,
        maxContextTokens,
        astraSpendUsd: Number(totalTaskAstraUsd.toFixed(6)),
        everydaySpendUsd: Number(totalTaskEverydayUsd.toFixed(6)),
        bursts: burstDetails.length,
        burstDetails,
        abortedReason,
        stderr: stderr.slice(-500),
      });
    });
  });
}

function loadResults() {
  if (fs.existsSync(RESULTS_PATH)) {
    return JSON.parse(fs.readFileSync(RESULTS_PATH, "utf8"));
  }
  return {
    benchmark: "gleam-agents/bench/hard",
    tasks: FIXED_TASKS,
    mocksUsed: false,
    arms: {},
    updatedAt: new Date().toISOString(),
  };
}

function saveResults(data) {
  data.updatedAt = new Date().toISOString();
  fs.mkdirSync(LEDGER_DIR, { recursive: true });
  fs.writeFileSync(RESULTS_PATH, `${JSON.stringify(data, null, 2)}\n`);
}

async function main() {
  const armArg = process.argv[2] || "armB";
  const modelArg = process.argv[3];
  const tollgate = new Tollgate(LEDGER_DIR, ASTRA_LOOP_HARD_CAP_USD);
  const stateBefore = tollgate.loadState();

  const armConfigs = {
    armB: {
      label: "Cheap Everyday Baseline (gpt-5.6-luna)",
      model: modelArg || "gpt-5.6-luna",
      thinking: "low",
      useSurgeon: false,
      maxTaskAstraUsd: 0,
      timeoutMs: 180_000,
    },
    armA: {
      label: "Pure gpt-6.3-astra Baseline",
      model: modelArg || "gpt-6.3-astra",
      thinking: "medium",
      useSurgeon: false,
      maxTaskAstraUsd: 1.2,
      timeoutMs: 120_000,
    },
    armC: {
      label: "Astra Surgeon (gpt-5.6-luna + stateless <25k ask_astra gpt-6.3-astra)",
      model: modelArg || "gpt-5.6-luna",
      thinking: "low",
      useSurgeon: true,
      maxTaskAstraUsd: 0.4,
      timeoutMs: 120_000,
    },
  };

  const cfg = armConfigs[armArg];
  if (!cfg) {
    throw new Error(`Unknown arm "${armArg}". Use armB, armA, or armC.`);
  }

  if (armArg !== "armB" && stateBefore.astraSpendUsd >= 9.5) {
    throw new Error(`Refusing to start ${armArg}: Astra spend $${stateBefore.astraSpendUsd.toFixed(4)} >= $9.50`);
  }

  const taskResults = [];
  for (const task of FIXED_TASKS) {
    const curBudget = tollgate.loadState();
    if (armArg !== "armB" && curBudget.astraSpendUsd >= 9.5) {
      throw new Error(`Halted ${armArg} before ${task}: Astra spend $${curBudget.astraSpendUsd.toFixed(4)} >= $9.50`);
    }
    const workDir = path.join(ROOT, "runs", armArg, task);
    copyDirClean(SEED_DIR, workDir);
    console.log(`[${armArg}] starting ${task} (${cfg.model})...`);
    const run = await runPiSeat({
      armKey: armArg,
      task,
      model: cfg.model,
      thinking: cfg.thinking,
      useSurgeon: cfg.useSurgeon,
      workDir,
      tollgate,
      maxTaskAstraUsd: cfg.maxTaskAstraUsd,
      timeoutMs: cfg.timeoutMs,
    });
    const grade = gradeHidden(workDir, task);
    const row = {
      task,
      passed: grade.passed,
      gradeOutput: grade.output,
      ...run,
    };
    taskResults.push(row);
    console.log(
      `[${armArg}] ${task}: ${grade.passed ? "PASS" : "FAIL"} | turns=${run.turns} | bursts=${run.bursts} | astra=$${run.astraSpendUsd.toFixed(4)} | everyday=$${run.everydaySpendUsd.toFixed(4)} | maxCtx=${run.maxContextTokens} | ${(run.elapsedMs / 1000).toFixed(1)}s`
    );
  }

  const passed = taskResults.filter((r) => r.passed).length;
  const total = taskResults.length;
  const astraSpendUsd = Number(taskResults.reduce((s, r) => s + r.astraSpendUsd, 0).toFixed(6));
  const everydaySpendUsd = Number(taskResults.reduce((s, r) => s + r.everydaySpendUsd, 0).toFixed(6));

  const results = loadResults();
  results.arms[armArg] = {
    label: cfg.label,
    model: cfg.model,
    passed,
    total,
    passRate: Number((passed / total).toFixed(4)),
    astraSpendUsd,
    everydaySpendUsd,
    totalSpendUsd: Number((astraSpendUsd + everydaySpendUsd).toFixed(6)),
    tasks: taskResults,
    completedAt: new Date().toISOString(),
  };
  saveResults(results);

  console.log(
    JSON.stringify(
      {
        arm: armArg,
        passed,
        total,
        passRate: results.arms[armArg].passRate,
        astraSpendUsd,
        everydaySpendUsd,
        cumulativeLoopAstraUsd: tollgate.loadState().astraSpendUsd,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
