import fs from "node:fs";
import path from "node:path";

export const ASTRA_LOOP_HARD_CAP_USD = 10.0;
export const ASTRA_DAILY_POLICY_USD = 25.0;
export const LONG_CONTEXT_THRESHOLD = 272_000;
export const BRIEF_TOKEN_CAP = 25_000;

export const MODEL_RATES = {
  "gpt-6.2-astra": {
    astraPool: true,
    tier: LONG_CONTEXT_THRESHOLD,
    base: { input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 10.0 },
    long: { input: 16.0, output: 60.0, cacheRead: 0.8, cacheWrite: 20.0 },
  },
  "gpt-6.3-astra": {
    astraPool: true,
    tier: LONG_CONTEXT_THRESHOLD,
    base: { input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 10.0 },
    long: { input: 16.0, output: 60.0, cacheRead: 0.8, cacheWrite: 20.0 },
  },
  "gpt-6-astra": {
    astraPool: true,
    tier: LONG_CONTEXT_THRESHOLD,
    base: { input: 10.0, output: 50.0, cacheRead: 1.0, cacheWrite: 12.5 },
    long: { input: 20.0, output: 75.0, cacheRead: 2.0, cacheWrite: 25.0 },
  },
  "claude-opus-5-5": {
    astraPool: false,
    tier: 1_000_000,
    base: { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
    long: { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  },
  "gpt-5.6-sol": {
    astraPool: false,
    tier: 1_000_000,
    base: { input: 5.0, output: 30.0, cacheRead: 0.5, cacheWrite: 6.25 },
    long: { input: 5.0, output: 30.0, cacheRead: 0.5, cacheWrite: 6.25 },
  },
  "gpt-5.6-luna": {
    astraPool: false,
    tier: 1_000_000,
    base: { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.5 },
    long: { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0.5 },
  },
  "gemini-4-neon": {
    astraPool: false,
    tier: 200_000,
    base: { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0.0 },
    long: { input: 4.0, output: 18.0, cacheRead: 0.4, cacheWrite: 0.0 },
  },
};

export function normalizeModelId(modelId) {
  return String(modelId || "unknown").split("/").pop().toLowerCase();
}

export function getRateSpec(modelId) {
  const key = normalizeModelId(modelId);
  if (MODEL_RATES[key]) {
    return MODEL_RATES[key];
  }
  for (const [candidate, spec] of Object.entries(MODEL_RATES)) {
    if (key.includes(candidate)) {
      return spec;
    }
  }
  if (key.includes("astra") || key.includes("fable")) {
    return MODEL_RATES["gpt-6-astra"];
  }
  return {
    astraPool: false,
    tier: 1_000_000,
    base: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
    long: { input: 6.0, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 },
  };
}

export function isAstraPoolModel(modelId) {
  return getRateSpec(modelId).astraPool;
}

export function calculateTieredCost(modelId, usage) {
  const spec = getRateSpec(modelId);
  const input = Math.max(0, Number(usage?.input || 0));
  const output = Math.max(0, Number(usage?.output || 0));
  const cacheRead = Math.max(0, Number(usage?.cacheRead || 0));
  const cacheWrite = Math.max(0, Number(usage?.cacheWrite || 0));
  const contextTokens = input + cacheRead + cacheWrite;
  const overTier = contextTokens > spec.tier;
  const rate = overTier ? spec.long : spec.base;
  const usd =
    (input * rate.input +
      output * rate.output +
      cacheRead * rate.cacheRead +
      cacheWrite * rate.cacheWrite) /
    1_000_000;
  return {
    model: normalizeModelId(modelId),
    astraPool: spec.astraPool,
    contextTokens,
    overLongContextTier: overTier,
    over272k: contextTokens > LONG_CONTEXT_THRESHOLD,
    usd,
  };
}

export function estimateWorstCaseBurstUsd(modelId, estimatedInputTokens, maxOutputTokens = 2500) {
  const result = calculateTieredCost(modelId, {
    input: estimatedInputTokens,
    output: maxOutputTokens,
    cacheRead: 0,
    cacheWrite: 0,
  });
  return result.usd;
}

export function createEmptyBudgetState(capUsd = ASTRA_LOOP_HARD_CAP_USD) {
  return {
    capUsd,
    dailyPolicyUsd: ASTRA_DAILY_POLICY_USD,
    astraSpendUsd: 0,
    everydaySpendUsd: 0,
    totalSpendUsd: 0,
    astraCalls: 0,
    over272kCalls: 0,
    blockedCalls: 0,
    byArm: {},
    updatedAt: new Date().toISOString(),
  };
}

export class Tollgate {
  constructor(ledgerDir, capUsd = ASTRA_LOOP_HARD_CAP_USD) {
    this.ledgerDir = ledgerDir;
    this.budgetPath = path.join(ledgerDir, "budget.json");
    this.callsPath = path.join(ledgerDir, "calls.jsonl");
    this.capUsd = capUsd;
    fs.mkdirSync(ledgerDir, { recursive: true });
    if (!fs.existsSync(this.budgetPath)) {
      this.saveState(createEmptyBudgetState(capUsd));
    }
  }

  loadState() {
    if (!fs.existsSync(this.budgetPath)) {
      return createEmptyBudgetState(this.capUsd);
    }
    const parsed = JSON.parse(fs.readFileSync(this.budgetPath, "utf8"));
    return {
      ...createEmptyBudgetState(this.capUsd),
      ...parsed,
    };
  }

  saveState(state) {
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(this.budgetPath, `${JSON.stringify(state, null, 2)}\n`);
  }

  assertCanCall({ model, estimatedInputTokens, maxOutputTokens = 2500, enforceBriefCap = false }) {
    const state = this.loadState();
    const astraPool = isAstraPoolModel(model);
    if (astraPool && estimatedInputTokens > LONG_CONTEXT_THRESHOLD) {
      state.blockedCalls += 1;
      this.saveState(state);
      throw new Error(
        `TOLLGATE_OVER_272K: Refused ${model} call with ${estimatedInputTokens} context tokens (> ${LONG_CONTEXT_THRESHOLD})`
      );
    }
    if (astraPool && enforceBriefCap && estimatedInputTokens > BRIEF_TOKEN_CAP) {
      state.blockedCalls += 1;
      this.saveState(state);
      throw new Error(
        `TOLLGATE_BRIEF_CAP: Refused ${model} burst with ${estimatedInputTokens} tokens (> ${BRIEF_TOKEN_CAP})`
      );
    }
    if (astraPool) {
      const worstUsd = estimateWorstCaseBurstUsd(model, estimatedInputTokens, maxOutputTokens);
      if (state.astraSpendUsd + worstUsd > state.capUsd) {
        state.blockedCalls += 1;
        this.saveState(state);
        throw new Error(
          `TOLLGATE_CAP_EXCEEDED: Current Astra spend $${state.astraSpendUsd.toFixed(4)} + worst-case $${worstUsd.toFixed(4)} exceeds hard cap $${state.capUsd.toFixed(2)}`
        );
      }
    }
    return state;
  }

  recordUsage({ arm = "unknown", task = "unknown", mode = "turn", model, usage }) {
    const state = this.loadState();
    const cost = calculateTieredCost(model, usage);
    if (cost.astraPool) {
      state.astraSpendUsd = Number((state.astraSpendUsd + cost.usd).toFixed(6));
      state.astraCalls += 1;
      if (cost.over272k) {
        state.over272kCalls += 1;
      }
    } else {
      state.everydaySpendUsd = Number((state.everydaySpendUsd + cost.usd).toFixed(6));
    }
    state.totalSpendUsd = Number((state.astraSpendUsd + state.everydaySpendUsd).toFixed(6));
    if (!state.byArm[arm]) {
      state.byArm[arm] = {
        astraSpendUsd: 0,
        everydaySpendUsd: 0,
        totalSpendUsd: 0,
        astraCalls: 0,
        over272kCalls: 0,
      };
    }
    const bucket = state.byArm[arm];
    if (cost.astraPool) {
      bucket.astraSpendUsd = Number((bucket.astraSpendUsd + cost.usd).toFixed(6));
      bucket.astraCalls += 1;
      if (cost.over272k) {
        bucket.over272kCalls += 1;
      }
    } else {
      bucket.everydaySpendUsd = Number((bucket.everydaySpendUsd + cost.usd).toFixed(6));
    }
    bucket.totalSpendUsd = Number((bucket.astraSpendUsd + bucket.everydaySpendUsd).toFixed(6));
    this.saveState(state);

    const record = {
      ts: new Date().toISOString(),
      arm,
      task,
      mode,
      model: cost.model,
      astraPool: cost.astraPool,
      contextTokens: cost.contextTokens,
      over272k: cost.over272k,
      usage,
      usd: Number(cost.usd.toFixed(6)),
    };
    fs.appendFileSync(this.callsPath, `${JSON.stringify(record)}\n`);
    return { record, state };
  }
}
