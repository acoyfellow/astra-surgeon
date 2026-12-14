import path from "node:path";
import { fileURLToPath } from "node:url";
import { askAstraBurst } from "../src/ask-astra.mjs";
import { Tollgate } from "../src/tollgate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tg = new Tollgate(path.join(ROOT, "ledger"), 10.0);
const sol = await askAstraBurst({
  tollgate: tg,
  arm: "smoke",
  task: "gateway-smoke-sol",
  mode: "architect",
  model: "gpt-5.6-sol",
  repoDir: ROOT,
  goal: "Reply with the single word OK.",
  maxOutputTokens: 64,
});
console.log("SOL:", JSON.stringify({ text: sol.text, costUsd: sol.costUsd, usage: sol.usage }));
const astra = await askAstraBurst({
  tollgate: tg,
  arm: "smoke",
  task: "gateway-smoke-astra",
  mode: "architect",
  model: "gpt-6.3-astra",
  repoDir: ROOT,
  goal: "Reply with the single word OK.",
  maxOutputTokens: 64,
});
console.log("ASTRA:", JSON.stringify({ text: astra.text, costUsd: astra.costUsd, usage: astra.usage, cumAstra: astra.cumulativeAstraUsd }));
