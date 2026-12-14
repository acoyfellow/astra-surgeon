import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { askAstraBurst, runSpeculativeJudge } from "../src/ask-astra.mjs";
import { CompileHookStore } from "../src/compile-hook.mjs";
import { ASTRA_LOOP_HARD_CAP_USD, Tollgate } from "../src/tollgate.mjs";

const ASK_ASTRA_PARAMS = Type.Object({
  mode: Type.Union([
    Type.Literal("architect"),
    Type.Literal("unstick"),
    Type.Literal("judge"),
    Type.Literal("compile"),
  ]),
  goal: Type.String({ description: "Specific task, question, or invariant to resolve in one turn" }),
  files: Type.Optional(
    Type.Array(Type.String(), { description: "Minimal relative file paths needed for the <25k brief" })
  ),
  failureOutput: Type.Optional(Type.String({ description: "Exact failing test or compiler output" })),
  patternKey: Type.Optional(
    Type.String({ description: "Optional stable pattern key for cast/pantry compile-hook reuse" })
  ),
});

function resolveLedgerDir(): string {
  return process.env.ASTRA_SURGEON_LEDGER_DIR || path.join(os.homedir(), ".astra-surgeon", "ledger");
}

function resolveCapUsd(): number {
  const parsed = Number(process.env.ASTRA_SURGEON_CAP_USD || ASTRA_LOOP_HARD_CAP_USD);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : ASTRA_LOOP_HARD_CAP_USD;
}

function readConventions(cwd: string): string {
  const candidates = [
    path.join(cwd, "README.md"),
    process.env.ASTRA_SURGEON_CONVENTIONS_PATH || "",
  ].filter(Boolean);
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, "utf8").slice(0, 4000);
    }
  }
  return "";
}

function looksLikeTestFailure(event: any): boolean {
  if (event?.toolName !== "bash") {
    return false;
  }
  const text = (event?.content || [])
    .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
    .join("\n");
  if (event?.isError) {
    return true;
  }
  return /not ok \d+|AssertionError|fail [1-9]\d*|ELIFECYCLE|ERR_ASSERTION|Command failed/i.test(text);
}

export default function astraSurgeonExtension(pi: ExtensionAPI) {
  let consecutiveFailures = 0;
  let burstCount = 0;

  const ledgerDir = resolveLedgerDir();
  const capUsd = resolveCapUsd();
  const tollgate = new Tollgate(ledgerDir, capUsd);
  const compileStore = new CompileHookStore(path.join(ledgerDir, "compiled"));

  pi.registerTool({
    name: "ask_astra",
    label: "Ask Astra Surgeon",
    description:
      "Call gpt-6.3-astra as a stateless single-turn surgeon with a compiled <25k context brief. Use ONLY when genuinely stuck (2+ test failures), for a 1-turn hard design/edge-case check, or to compile a reusable checker. Enforces >272k guard and hard USD cap.",
    promptSnippet: "Escalate a hard bug, subtle edge case, or diff check to stateless single-turn gpt-6.3-astra (<25k brief)",
    promptGuidelines: [
      "Solve straightforward code and tests yourself first; call ask_astra only when stuck on failing tests, tricky edge cases, or final adversarial edge-case verification.",
      "Pass ONLY the minimal relevant file paths (2-4 files) and exact failing output so the brief stays compact.",
      "Do not call ask_astra more than 2 times per task.",
    ],
    parameters: ASK_ASTRA_PARAMS,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const maxBursts = Number(process.env.ASTRA_SURGEON_MAX_BURSTS || 2);
      if (burstCount >= maxBursts) {
        return {
          content: [
            {
              type: "text",
              text: `ASTRA_BURST_LIMIT: Already used ${burstCount}/${maxBursts} Astra bursts in this task. Apply the guidance already received and finish locally.`,
            },
          ],
          details: { blocked: true, reason: "burst_limit", burstCount },
        };
      }

      let effectiveMode = params.mode;
      if (params.patternKey) {
        const obs = compileStore.observe(params.patternKey);
        if (obs.action === "reuse") {
          return {
            content: [
              {
                type: "text",
                text: `[CAST/PANTRY REUSE · $0.00 ASTRA]\nReusing compiled recipe ${obs.recipePath}:\n\n${obs.code}`,
              },
            ],
            details: { reused: true, recipePath: obs.recipePath, costUsd: 0 },
          };
        }
        if (obs.action === "compile") {
          effectiveMode = "compile";
        }
      }

      const cwd = ctx?.cwd || process.cwd();
      if (effectiveMode === "judge") {
        const judged = await runSpeculativeJudge({
          tollgate,
          arm: process.env.ASTRA_SURGEON_ARM || "armC",
          task: process.env.ASTRA_SURGEON_TASK || path.basename(cwd),
          skepticModel: process.env.ASTRA_SURGEON_SKEPTIC_MODEL || "gpt-5.6-sol",
          astraModel: process.env.ASTRA_SURGEON_MODEL || "gpt-6.3-astra",
          repoDir: cwd,
          conventions: readConventions(cwd),
          goal: params.goal,
          failureOutput: params.failureOutput || "",
          files: params.files || [],
        });

        burstCount += 1;
        consecutiveFailures = 0;

        return {
          content: [
            {
              type: "text",
              text: `[ASTRA SURGEON · judge · escalated=${judged.escalatedToAstra} · ${judged.briefTokens} tok brief · astra=$${judged.costUsd.toFixed(4)} · loop total $${judged.cumulativeAstraUsd.toFixed(4)}/$${capUsd.toFixed(2)}]\n\n${judged.text}`,
            },
          ],
          details: {
            mode: "judge",
            escalatedToAstra: judged.escalatedToAstra,
            verdict: judged.verdict,
            briefTokens: judged.briefTokens,
            prefixHash: judged.prefixHash,
            costUsd: judged.costUsd,
            everydayCostUsd: judged.everydayCostUsd,
            cumulativeAstraUsd: judged.cumulativeAstraUsd,
          },
        };
      }

      const result = await askAstraBurst({
        tollgate,
        arm: process.env.ASTRA_SURGEON_ARM || "armC",
        task: process.env.ASTRA_SURGEON_TASK || path.basename(cwd),
        mode: effectiveMode,
        model: process.env.ASTRA_SURGEON_MODEL || "gpt-6.3-astra",
        repoDir: cwd,
        conventions: readConventions(cwd),
        goal: params.goal,
        failureOutput: params.failureOutput || "",
        files: params.files || [],
        maxOutputTokens: Number(process.env.ASTRA_SURGEON_MAX_OUTPUT_TOKENS || 1200),
      });

      burstCount += 1;
      consecutiveFailures = 0;

      if (effectiveMode === "compile" && params.patternKey && result.text) {
        compileStore.saveRecipe(params.patternKey, result.text);
      }

      return {
        content: [
          {
            type: "text",
            text: `[ASTRA SURGEON · ${effectiveMode} · ${result.briefTokens} tok brief · $${result.costUsd.toFixed(4)} · loop total $${result.cumulativeAstraUsd.toFixed(4)}/$${capUsd.toFixed(2)}]\n\n${result.text}`,
          },
        ],
        details: {
          mode: effectiveMode,
          briefTokens: result.briefTokens,
          prefixHash: result.prefixHash,
          usage: result.usage,
          costUsd: result.costUsd,
          cumulativeAstraUsd: result.cumulativeAstraUsd,
        },
      };
    },
  });

  pi.on("tool_result", (event: any) => {
    if (event?.toolName !== "bash") {
      return undefined;
    }
    if (looksLikeTestFailure(event)) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 2 && burstCount < Number(process.env.ASTRA_SURGEON_MAX_BURSTS || 2)) {
        const existing = Array.isArray(event.content) ? event.content : [];
        return {
          content: [
            ...existing,
            {
              type: "text",
              text: `\n[ASTRA-SURGEON AUTO-UNSTICK] Detected ${consecutiveFailures} consecutive test failures. Call ask_astra(mode="unstick", goal="...", files=[...], failureOutput="...") ONCE with the minimal failing files to get an exact root-cause fix instead of looping.`,
            },
          ],
        };
      }
    } else {
      consecutiveFailures = 0;
    }
    return undefined;
  });

  pi.on("session_start", (_event, ctx) => {
    consecutiveFailures = 0;
    burstCount = 0;
    const state = tollgate.loadState();
    ctx.ui?.setStatus?.(
      "astra-surgeon",
      `astra $${state.astraSpendUsd.toFixed(2)}/$${state.capUsd.toFixed(0)}`
    );
  });
}
