# character-card-tools

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](package.json)

**Zero-dependency TypeScript library & CLI for SillyTavern character cards (`chara_card` v1 / v2 / v3 — PNG, JSON, `.charx`), worldbooks/lorebooks, and regex script pipelines.**

Runs in both **Node.js (≥ 22.18)** and **modern browsers** with no external runtime dependencies and no network calls.

简体中文 → [README_CN.md](README_CN.md) · Hosted browser UI (no install, local-only): [foreverse.app/labs](https://foreverse.app/labs)

---

## What's Inside (5 Pure Engines)

| Module | What It Does | Browser UI Mirror |
| :--- | :--- | :--- |
| **`src/card-parse.ts`** | Parse PNG (`tEXt`/`iTXt`/`zTXt`, `ccv3` priority over `chara`), JSON (v1/v2/v3 & semi-spec cards), and `.charx` ZIP containers; run import audit (`runCheckup`) for token budgets, dead lorebook entries, broken macros (`{{ user }}`), and SillyTavern compatibility | [Card Checkup](https://foreverse.app/labs/card-checkup) |
| **`src/card-convert.ts`** | Lossless structural conversion between `chara_card` v1 ↔ v2 ↔ v3 with explicit reporting of lossy downgrade fields (`v3 → v2`) and ignored non-spec top-level keys | [Card Converter](https://foreverse.app/labs/card-convert) |
| **`src/card-diff.ts`** | Line + token Myers diff across card fields, greeting comparison, 5-pass lorebook entry matching (`added` / `removed` / `modified`), and per-field token deltas | [Card Diff](https://foreverse.app/labs/card-diff) |
| **`src/lore-sim.ts`** | SillyTavern World Info / Lorebook trigger simulator: constant (blue-light) & keyword (green-light) entries, regex keys with ReDoS guard, secondary keys, V3 `@@` decorators, recursion depth, and token budget drops | [Lore Trigger](https://foreverse.app/labs/lore-trigger) |
| **`src/regex-sim.ts`** | SillyTavern regex script parser & synchronous pipeline runner with placement/depth filters, variable macro expansion, and catastrophic backtracking protection | [Regex Tester](https://foreverse.app/labs/regex-tester) |

---

## Quick Start (CLI — Node ≥ 22.18, Zero `npm install`)

```bash
git clone https://github.com/foreverse-app/character-card-tools
cd character-card-tools

# 1. Inspect a PNG / JSON / .charx character card
node bin/cct.ts checkup path/to/card.png

# 2. Convert chara_card v1/v2/v3 JSON (reports lossy fields on v3 -> v2)
node bin/cct.ts convert path/to/card.json --to v3 -o card.v3.json

# 3. Diff two card versions (fields, tags, greetings, lorebook entries, token deltas)
node bin/cct.ts diff card-v1.png card-v2.png

# 4. Simulate lorebook triggers against a chat snippet
node bin/cct.ts lore-sim path/to/worldbook-or-card.json --chat "Lift the brass lantern." --budget 2048

# 5. Test a SillyTavern regex script JSON against sample output
node bin/cct.ts regex-sim path/to/regex.json --text "Hello (OOC: test)" --placement ai_output
```

Add `--json` to any command for machine-readable output suitable for CI gates or agent pipelines.

---

## Programmatic Usage (Browser or Node)

```ts
import { readFile } from "node:fs/promises";
import { parseCardFile, runCheckup, parseWorldbookJson, runLoreSim } from "./src/index.ts";

const bytes = new Uint8Array(await readFile("character.png"));
const parsed = await parseCardFile(bytes, "character.png");
if (parsed.ok) {
  const report = runCheckup(parsed.card);
  console.log(parsed.card.data.name, parsed.card.spec, report.permanentTokens, report.findings);
}
```

---

## Run Tests

```bash
npm test
```

---

## Origin & Related Open-Source Repos

These engines power the browser-local tools at [foreverse.app/labs](https://foreverse.app/labs) and align with the import behavior of [Foreverse](https://github.com/foreverse-app/foreverse) (Android & iOS). Released independently under MIT so card authors, frontend builders, and CI workflows can inspect cards anywhere without installing an app.

- **[`foreverse-app/character-card-skills`](https://github.com/foreverse-app/character-card-skills)** — Agent skills, 18 original cards & calibrated AI-flavor detectors
- **[`foreverse-app/awesome-sillytavern-mobile`](https://github.com/foreverse-app/awesome-sillytavern-mobile)** — Neutral directory of mobile SillyTavern routes (Android & iOS)
- **[`foreverse-app/foreverse`](https://github.com/foreverse-app/foreverse)** — Official Foreverse app hub (Android & iOS)

## License

[MIT](LICENSE)
