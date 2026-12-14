import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class CompileHookStore {
  constructor(storeDir) {
    this.storeDir = storeDir;
    this.indexPath = path.join(storeDir, "patterns.json");
    this.recipesDir = path.join(storeDir, "recipes");
    fs.mkdirSync(this.recipesDir, { recursive: true });
    if (!fs.existsSync(this.indexPath)) {
      this.saveIndex({ patterns: {}, hits: 0, compiledCount: 0 });
    }
  }

  loadIndex() {
    return JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
  }

  saveIndex(data) {
    fs.writeFileSync(this.indexPath, `${JSON.stringify(data, null, 2)}\n`);
  }

  signatureOf(signatureKey) {
    return crypto.createHash("sha256").update(String(signatureKey).trim().toLowerCase()).digest("hex").slice(0, 16);
  }

  observe(signatureKey, batchSize = 1) {
    const idx = this.loadIndex();
    const id = this.signatureOf(signatureKey);
    const entry = idx.patterns[id] || {
      id,
      key: signatureKey,
      seen: 0,
      recipeFile: null,
      hits: 0,
    };
    entry.seen += Math.max(1, batchSize);
    idx.patterns[id] = entry;
    this.saveIndex(idx);

    if (entry.recipeFile && fs.existsSync(entry.recipeFile)) {
      entry.hits += 1;
      idx.hits += 1;
      this.saveIndex(idx);
      return {
        action: "reuse",
        id,
        recipePath: entry.recipeFile,
        code: fs.readFileSync(entry.recipeFile, "utf8"),
      };
    }

    if (entry.seen >= 2) {
      return {
        action: "compile",
        id,
        seen: entry.seen,
      };
    }

    return {
      action: "single",
      id,
      seen: entry.seen,
    };
  }

  saveRecipe(signatureKey, code) {
    const idx = this.loadIndex();
    const id = this.signatureOf(signatureKey);
    const recipePath = path.join(this.recipesDir, `${id}.mjs`);
    fs.writeFileSync(recipePath, String(code));
    const entry = idx.patterns[id] || { id, key: signatureKey, seen: 2, hits: 0 };
    entry.recipeFile = recipePath;
    idx.patterns[id] = entry;
    idx.compiledCount = Object.values(idx.patterns).filter((p) => p.recipeFile).length;
    this.saveIndex(idx);
    return recipePath;
  }
}
