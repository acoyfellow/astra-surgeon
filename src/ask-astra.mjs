import { compileSurgicalBrief } from "./brief-compiler.mjs";
import { BRIEF_TOKEN_CAP } from "./tollgate.mjs";

const DEFAULT_RESPONSES_URL = "https://api.openai.com/v1/responses";

export function resolveResponsesUrl() {
  if (process.env.ASTRA_SURGEON_RESPONSES_URL) {
    return process.env.ASTRA_SURGEON_RESPONSES_URL.trim();
  }
  if (process.env.OPENAI_BASE_URL) {
    return `${process.env.OPENAI_BASE_URL.replace(/\/+$/, "")}/responses`;
  }
  return DEFAULT_RESPONSES_URL;
}

export function resolveApiToken() {
  const token = process.env.ASTRA_SURGEON_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  if (!token) {
    throw new Error("Missing API token: set ASTRA_SURGEON_API_KEY or OPENAI_API_KEY");
  }
  return token;
}

function resolveExtraHeaders(token) {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
  };
  const raw = process.env.ASTRA_SURGEON_EXTRA_HEADERS;
  if (raw) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed || {})) {
      headers[k] = String(v).replaceAll("{token}", token);
    }
  }
  return headers;
}

function extractOutputText(payload) {
  if (typeof payload?.output_text === "string" && payload.output_text) {
    return payload.output_text;
  }
  const parts = [];
  for (const item of payload?.output || []) {
    if (item?.type === "message") {
      for (const content of item.content || []) {
        if (typeof content?.text === "string") {
          parts.push(content.text);
        }
      }
    }
  }
  return parts.join("\n").trim();
}

async function callOpenAIResponses({
  tollgate,
  arm,
  task,
  mode,
  model,
  instructions,
  input,
  prefixHash,
  maxOutputTokens,
  reasoningEffort,
  enforceBriefCap,
}) {
  const estTokens = Math.ceil((instructions.length + input.length) / 3.6);
  tollgate.assertCanCall({
    model,
    estimatedInputTokens: estTokens,
    maxOutputTokens,
    enforceBriefCap,
  });

  const token = resolveApiToken();
  const body = {
    model,
    instructions,
    input,
    max_output_tokens: maxOutputTokens,
    store: false,
    prompt_cache_key: `astra-surgeon:${prefixHash}`,
    reasoning: { effort: reasoningEffort },
  };

  const response = await fetch(resolveResponsesUrl(), {
    method: "POST",
    headers: resolveExtraHeaders(token),
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Responses HTTP ${response.status} (${model}): ${errText.slice(0, 300)}`);
  }

  const data = await response.json();
  const rawUsage = data.usage || {};
  const inputTotal = Number(rawUsage.input_tokens || 0);
  const cachedInput = Number(rawUsage.input_tokens_details?.cached_tokens || 0);
  const usage = {
    input: Math.max(0, inputTotal - cachedInput),
    output: Number(rawUsage.output_tokens || 0),
    cacheRead: cachedInput,
    cacheWrite: 0,
  };

  const { record, state } = tollgate.recordUsage({
    arm,
    task,
    mode,
    model,
    usage,
  });

  return {
    text: extractOutputText(data),
    briefTokens: estTokens,
    prefixHash,
    model,
    usage,
    costUsd: record.usd,
    astraPool: record.astraPool,
    cumulativeAstraUsd: state.astraSpendUsd,
  };
}

export async function askAstraBurst({
  tollgate,
  arm = "armC",
  task = "unknown",
  mode = "unstick",
  model = "gpt-6.3-astra",
  repoDir,
  conventions = "",
  goal = "",
  failureOutput = "",
  files = [],
  dejaNotes = [],
  maxOutputTokens = 1200,
  maxBriefTokens = BRIEF_TOKEN_CAP,
}) {
  const brief = compileSurgicalBrief({
    mode,
    repoDir,
    conventions,
    goal,
    failureOutput,
    files,
    dejaNotes,
    maxTokens: maxBriefTokens,
  });

  return callOpenAIResponses({
    tollgate,
    arm,
    task,
    mode,
    model,
    instructions: brief.systemPrefix,
    input: brief.userPrompt,
    prefixHash: brief.prefixHash,
    maxOutputTokens,
    reasoningEffort: mode === "architect" ? "low" : "medium",
    enforceBriefCap: true,
  });
}

function parseSkepticVerdict(text) {
  const match = String(text || "").match(/\{[\s\S]*\}/);
  if (!match) {
    return { verdict: "ESCALATE_ASTRA", confidence: 0.5, issues: ["Unstructured skeptic response"] };
  }
  try {
    const parsed = JSON.parse(match[0]);
    return {
      verdict: String(parsed.verdict || "ESCALATE_ASTRA").toUpperCase(),
      confidence: Number(parsed.confidence ?? 0.5),
      issues: Array.isArray(parsed.issues) ? parsed.issues.map(String) : [],
    };
  } catch {
    return { verdict: "ESCALATE_ASTRA", confidence: 0.5, issues: ["Invalid JSON skeptic response"] };
  }
}

export async function runSpeculativeJudge({
  tollgate,
  arm = "armC",
  task = "unknown",
  skepticModel = "gpt-5.6-sol",
  astraModel = "gpt-6.3-astra",
  repoDir,
  conventions = "",
  goal = "",
  failureOutput = "",
  files = [],
  dejaNotes = [],
  maxBriefTokens = BRIEF_TOKEN_CAP,
}) {
  const skepticGoal = `${goal}

STRICT AUDIT INSTRUCTIONS:
Compare every single acceptance requirement word-for-word against the provided source code. Check exact formatting, ordering, tie-breakers, empty inputs, negative values, rounding, and public exports.
Respond ONLY with JSON:
{"verdict":"SHIP"|"FIX"|"ESCALATE_ASTRA","confidence":0.0-1.0,"issues":["concrete exact bug or edge case with file/line"]}`;

  const brief = compileSurgicalBrief({
    mode: "judge",
    repoDir,
    conventions,
    goal: skepticGoal,
    failureOutput,
    files,
    dejaNotes,
    maxTokens: maxBriefTokens,
  });

  const skeptic = await callOpenAIResponses({
    tollgate,
    arm,
    task,
    mode: "skeptic_judge",
    model: skepticModel,
    instructions: brief.systemPrefix,
    input: brief.userPrompt,
    prefixHash: brief.prefixHash,
    maxOutputTokens: 900,
    reasoningEffort: "low",
    enforceBriefCap: false,
  });

  const parsed = parseSkepticVerdict(skeptic.text);
  const needsAstra = parsed.verdict === "ESCALATE_ASTRA" || parsed.confidence < 0.85;

  if (!needsAstra) {
    return {
      escalatedToAstra: false,
      verdict: parsed.verdict,
      confidence: parsed.confidence,
      issues: parsed.issues,
      text:
        parsed.verdict === "SHIP"
          ? `SKEPTIC VERDICT: SHIP (confidence ${parsed.confidence}). No discrepancies found against acceptance criteria.`
          : `SKEPTIC VERDICT: FIX (confidence ${parsed.confidence}). Fix these exact acceptance discrepancies:\n- ${parsed.issues.join("\n- ")}`,
      briefTokens: skeptic.briefTokens,
      prefixHash: skeptic.prefixHash,
      costUsd: 0,
      everydayCostUsd: skeptic.costUsd,
      cumulativeAstraUsd: skeptic.cumulativeAstraUsd,
    };
  }

  const astra = await askAstraBurst({
    tollgate,
    arm,
    task,
    mode: "judge",
    model: astraModel,
    repoDir,
    conventions,
    goal: `${goal}\n\nSkeptic flagged uncertainty (${parsed.confidence}): ${parsed.issues.join("; ")}\nGive exact concrete fixes or confirm SHIP.`,
    failureOutput,
    files,
    dejaNotes,
    maxOutputTokens: 900,
    maxBriefTokens,
  });

  return {
    escalatedToAstra: true,
    verdict: "ESCALATE_ASTRA",
    confidence: parsed.confidence,
    issues: parsed.issues,
    text: astra.text,
    briefTokens: astra.briefTokens,
    prefixHash: astra.prefixHash,
    costUsd: astra.costUsd,
    everydayCostUsd: skeptic.costUsd,
    cumulativeAstraUsd: astra.cumulativeAstraUsd,
  };
}
