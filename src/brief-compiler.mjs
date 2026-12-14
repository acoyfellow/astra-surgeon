import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BRIEF_TOKEN_CAP } from "./tollgate.mjs";

const CHARS_PER_TOKEN = 3.6;

export function estimateTokens(text) {
  if (!text) {
    return 0;
  }
  return Math.ceil(String(text).length / CHARS_PER_TOKEN);
}

export function truncateToTokens(text, maxTokens) {
  const maxChars = Math.max(0, Math.floor(maxTokens * CHARS_PER_TOKEN));
  const str = String(text || "");
  if (str.length <= maxChars) {
    return str;
  }
  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = Math.max(0, maxChars - headChars - 40);
  return `${str.slice(0, headChars)}\n...[truncated ${str.length - headChars - tailChars} chars]...\n${str.slice(str.length - tailChars)}`;
}

export function buildRepoManifest(repoDir, maxFiles = 60) {
  const lines = [];
  function walk(dir, depth) {
    if (depth > 4 || lines.length >= maxFiles) {
      return;
    }
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "dist")
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (lines.length >= maxFiles) {
        return;
      }
      const full = path.join(dir, entry.name);
      const rel = path.relative(repoDir, full);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else {
        const stat = fs.statSync(full);
        lines.push(`${rel} (${stat.size}B)`);
      }
    }
  }
  if (repoDir && fs.existsSync(repoDir)) {
    walk(repoDir, 0);
  }
  return lines.join("\n");
}

export function buildStaticPrefix({ repoDir, conventions = "" }) {
  const manifest = buildRepoManifest(repoDir);
  const blocks = [
    "ROLE: Stateless single-turn surgical code advisor (Astra Surgeon).",
    "RULES:",
    "- Respond in ONE turn with concrete, minimal, exact file edits or root-cause diagnosis.",
    "- Never ask follow-up questions. Never propose mocks or weakened assertions.",
    "- Preserve all existing passing tests and public function signatures.",
    conventions ? `CONVENTIONS:\n${truncateToTokens(conventions, 1800)}` : "",
    manifest ? `REPO_MANIFEST:\n${truncateToTokens(manifest, 1200)}` : "",
  ].filter(Boolean);
  const prefix = blocks.join("\n\n");
  const prefixHash = crypto.createHash("sha256").update(prefix).digest("hex").slice(0, 12);
  return { prefix, prefixHash, tokens: estimateTokens(prefix) };
}

export function compileSurgicalBrief({
  mode = "unstick",
  repoDir,
  conventions = "",
  goal = "",
  failureOutput = "",
  files = [],
  dejaNotes = [],
  maxTokens = BRIEF_TOKEN_CAP,
}) {
  const hardLimit = Math.min(maxTokens, BRIEF_TOKEN_CAP);
  const staticPart = buildStaticPrefix({ repoDir, conventions });
  let remaining = hardLimit - staticPart.tokens - 400;

  const goalBlock = `MODE: ${mode}\nGOAL:\n${truncateToTokens(goal, Math.min(2500, Math.floor(remaining * 0.2)))}`;
  remaining -= estimateTokens(goalBlock);

  const dejaText = dejaNotes.length
    ? `PRIOR_DEJA_NOTES:\n${truncateToTokens(dejaNotes.join("\n- "), Math.min(1200, Math.floor(remaining * 0.1)))}`
    : "";
  remaining -= estimateTokens(dejaText);

  const failBlock = failureOutput
    ? `FAILURE_OUTPUT:\n${truncateToTokens(failureOutput, Math.min(3500, Math.floor(remaining * 0.25)))}`
    : "";
  remaining -= estimateTokens(failBlock);

  const fileBlocks = [];
  const perFileBudget = files.length > 0 ? Math.max(400, Math.floor(remaining / files.length)) : 0;
  for (const item of files) {
    if (remaining < 150) {
      break;
    }
    const relPath = typeof item === "string" ? item : item.path;
    let content = typeof item === "string" ? "" : item.content;
    if (!content && repoDir && relPath) {
      const full = path.isAbsolute(relPath) ? relPath : path.join(repoDir, relPath);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        content = fs.readFileSync(full, "utf8");
      }
    }
    if (!content) {
      continue;
    }
    const slice = truncateToTokens(content, Math.min(perFileBudget, remaining - 40));
    const block = `FILE: ${relPath}\n\`\`\`\n${slice}\n\`\`\``;
    const tok = estimateTokens(block);
    if (tok <= remaining) {
      fileBlocks.push(block);
      remaining -= tok;
    }
  }

  const dynamicBody = [goalBlock, dejaText, failBlock, ...fileBlocks].filter(Boolean).join("\n\n");
  const totalTokens = staticPart.tokens + estimateTokens(dynamicBody);

  return {
    systemPrefix: staticPart.prefix,
    prefixHash: staticPart.prefixHash,
    userPrompt: dynamicBody,
    estimatedTokens: totalTokens,
    withinCap: totalTokens <= hardLimit,
  };
}
