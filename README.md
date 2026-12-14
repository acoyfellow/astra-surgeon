# astra-surgeon

**Stateless single-turn surgical escalation for frontier reasoning models (`gpt-6.3-astra`).**

Most frontier-model spend in coding agents is not thinking—it is **context rent**: paying a frontier model to sit inside a 150k–400k context window while running bash, grepping files, and iterating trivial test loops (and crossing long-context `>272k` 2x surcharge cliffs).

`astra-surgeon` inverts the loop:
1. **Everyday worker (`gpt-5.6-luna` / `claude-opus-5-5` / `gpt-5.6-sol`)** handles all file reading, editing, bash, and test loops.
2. **Tier-2.5 Speculative Skeptic (`gpt-5.6-sol`)** audits diffs word-for-word against acceptance criteria first at `$0.00` frontier-pool spend.
3. **Stateless Surgical Bursts (`ask_astra`, default `gpt-6.3-astra`)** fire *only* on verified escalation triggers (2 consecutive test failures via auto-unstick, skeptic uncertainty, or explicit architecture/compile bursts) with a deterministically compiled **`<25k`-token brief** and a byte-identical static prefix (`prompt_cache_key`).
4. **Builder-Not-Player Compile Hook** detects repeated patterns (`single` → `compile` → `$0` `reuse`) and caches deterministic checkers instead of re-paying the model.
5. **Mechanical `Tollgate`** enforces exact tiered pricing (`<=272k` vs `>272k` 2x), a hard USD loop cap, and pre-call refusal (`TOLLGATE_OVER_272K`, `TOLLGATE_BRIEF_CAP`, `TOLLGATE_CAP_EXCEEDED`).

## Install (GitHub notation)

```bash
git clone https://github.com/acoyfellow/astra-surgeon.git
cd astra-surgeon
npm test
```

Or add directly from GitHub in `package.json`:

```json
{
  "dependencies": {
    "astra-surgeon": "github:acoyfellow/astra-surgeon"
  }
}
```

Load as a Pi extension:

```bash
pi --extension ./extension/index.ts
```

## Configuration

| Environment Variable | Default | Purpose |
|---|---|---|
| `ASTRA_SURGEON_MODEL` | `gpt-6.3-astra` | Frontier model for surgical bursts |
| `ASTRA_SURGEON_SKEPTIC_MODEL` | `gpt-5.6-sol` | Tier-2.5 everyday skeptic model |
| `ASTRA_SURGEON_RESPONSES_URL` | `https://api.openai.com/v1/responses` | OpenAI Responses API endpoint (or set `OPENAI_BASE_URL`) |
| `ASTRA_SURGEON_API_KEY` | `OPENAI_API_KEY` | Bearer token for Responses API |
| `ASTRA_SURGEON_EXTRA_HEADERS` | `{}` | Optional JSON map of extra headers (supports `{token}` substitution) |
| `ASTRA_SURGEON_CAP_USD` | `10` | Hard cumulative Astra-pool spend cap before pre-call refusal |
| `ASTRA_SURGEON_LEDGER_DIR` | `~/.astra-surgeon/ledger` | Persistent budget and call ledger directory |
| `ASTRA_SURGEON_MAX_BURSTS` | `2` | Maximum `ask_astra` bursts per task |

## Architecture

- `src/tollgate.mjs` — Tiered pricing (`<=272k` vs `>272k` 2x), pre-call hard-cap & context refusal, persistent ledger (`budget.json`, `calls.jsonl`).
- `src/brief-compiler.mjs` — Deterministic `<25k`-token context-brief compiler with byte-identical static prefix hash for prompt caching.
- `src/compile-hook.mjs` — Repeated-pattern escalation (`single` → `compile` → `$0` `reuse`).
- `src/ask-astra.mjs` — Stateless single-turn Responses API client (`store: false`) + speculative `runSpeculativeJudge`.
- `extension/index.ts` — Pi extension exposing `ask_astra`, 2-failure auto-unstick hook, and footer spend meter.
- `scripts/run-bench.mjs` & `scripts/verify-gate.mjs` — Real 3-arm hidden-test harness and binary stop-gate verifier.

## Verified Benchmark (`gleam-agents/bench/hard`, 5 hardest tasks, hidden acceptance tests, 0 mocks)

Fixed task set: `catalog-search`, `report-currency-mix`, `csv-parse`, `format-negative-code`, `allocate-remainder`.

| Arm | Model / Strategy | Hidden Pass | Pass Rate | Frontier-Pool USD | Everyday-Pool USD | Max Context |
|---|---|---:|---:|---:|---:|---:|
| **Arm A (`6.2`)** | Pure `gpt-6.2-astra` | 5 / 5 | 100% | `$0.5459` | `$0.0000` | `5,951` |
| **Arm A (`6.3`)** | Pure `gpt-6.3-astra` | 4 / 5 *(1 gateway timeout)* | 80% | `$0.4377` | `$0.0000` | `5,298` |
| **Arm B** | Pure `gpt-5.6-luna` | 4 / 5 *(failed `report-currency-mix`)* | 80% | `$0.0000` | `$0.0421` | `7,716` |
| **Arm C (`6.2`)** | `astra-surgeon` (`gpt-5.6-luna` + `ask_astra`) | **5 / 5** | **100%** | **`$0.0219`** (`4.0%` of Arm A, **24.9x cheaper**) | `$0.1332` | `9,522` |
| **Arm C (`6.3`)** | `astra-surgeon` (`gpt-5.6-luna` + `ask_astra`) | **5 / 5** | **100%** | **`$0.0000`** (`0.0%` of Arm A; 5/5 valid `1.2k–2.9k` tok skeptic bursts) | `$0.1389` | `8,223` |

## Verify

```bash
npm test
node scripts/verify-gate.mjs
```
