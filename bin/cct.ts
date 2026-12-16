#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseCardFile, runCheckup } from "../src/card-parse.ts";
import { detectCardVersion, convertCard, convertResultJson } from "../src/card-convert.ts";
import { diffCards } from "../src/card-diff.ts";
import { DEFAULT_LORE_PREFS, parseWorldbookJson, runLoreSim } from "../src/lore-sim.ts";
import { parseRegexScripts, runScriptsSync, type RegexPlacement } from "../src/regex-sim.ts";

function usage(): void {
  console.log(`character-card-tools (cct) — Zero-dependency diagnostics for SillyTavern cards & lorebooks

Usage:
  node bin/cct.ts checkup <card.png|card.json|card.charx> [--json]
  node bin/cct.ts convert <card.json> --to <v2|v3> [-o out.json] [--json]
  node bin/cct.ts diff <cardA> <cardB> [--json]
  node bin/cct.ts lore-sim <worldbook.json|card.json> --chat <text> [--budget 2048] [--json]
  node bin/cct.ts regex-sim <scripts.json> --text <text> [--placement ai_output|user_input] [--json]
`);
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function cmdCheckup(args: string[]): Promise<number> {
  const file = args.find((a) => !a.startsWith("-"));
  const asJson = args.includes("--json");
  if (!file) {
    console.error("Error: missing input card file.");
    return 2;
  }
  const bytes = new Uint8Array(await readFile(file));
  const outcome = await parseCardFile(bytes, basename(file));
  if (!outcome.ok) {
    if (asJson) console.log(JSON.stringify(outcome, null, 2));
    else console.error(`Parse failed (${outcome.failure.kind}): ${outcome.failure.detail ?? ""}`);
    return 1;
  }
  const checkup = runCheckup(outcome.card);
  if (asJson) {
    console.log(JSON.stringify({ card: { name: outcome.card.data.name, format: outcome.card.format, spec: outcome.card.spec, pngChunkUsed: outcome.card.pngChunkUsed, pngHasBothChunks: outcome.card.pngHasBothChunks }, checkup }, null, 2));
    return checkup.counts.bad > 0 ? 1 : 0;
  }
  const c = outcome.card;
  console.log(`Card: ${c.data.name || "(unnamed)"}`);
  console.log(`Format: ${c.format.toUpperCase()} | Spec: ${c.spec.toUpperCase()}${c.specString ? ` (${c.specString})` : ""}${c.pngChunkUsed ? ` | PNG chunk: ${c.pngChunkUsed}${c.pngHasBothChunks ? " (both ccv3 & chara present)" : ""}` : ""}`);
  console.log(`Permanent tokens (est.): ${checkup.permanentTokens} | Constant lorebook tokens: ${checkup.constantBookTokens}`);
  console.log(`Lorebook entries: ${c.data.book ? c.data.book.entries.length : 0} | Alternate greetings: ${c.data.alternateGreetings.length}`);
  console.log(`Findings: ${checkup.counts.ok} ok, ${checkup.counts.warn} warn, ${checkup.counts.bad} bad`);
  for (const f of checkup.findings) {
    if (f.level !== "ok") {
      console.log(`  [${f.level.toUpperCase()}] (${f.group}) ${f.id}${f.detail ? ` — ${f.detail}` : ""}`);
    }
  }
  return checkup.counts.bad > 0 ? 1 : 0;
}

async function cmdConvert(args: string[]): Promise<number> {
  const file = args.find((a) => !a.startsWith("-"));
  const target = getFlag(args, "--to");
  const outFile = getFlag(args, "-o") ?? getFlag(args, "--out");
  const asJson = args.includes("--json");
  if (!file || (target !== "v2" && target !== "v3")) {
    console.error("Usage: convert <card.json> --to <v2|v3> [-o out.json]");
    return 2;
  }
  const raw = JSON.parse(await readFile(file, "utf8"));
  const detected = detectCardVersion(raw);
  if (!detected) {
    console.error("Error: input JSON is not a recognized chara_card v1/v2/v3 object.");
    return 1;
  }
  const result = convertCard(detected, target);
  const serialized = convertResultJson(result);
  if (outFile) {
    await writeFile(outFile, serialized + "\n", "utf8");
  }
  if (asJson) {
    console.log(JSON.stringify({ sourceSpec: result.sourceSpec, targetSpec: result.targetSpec, lostFields: result.lostFields, emptyV3Fields: result.emptyV3Fields, ignoredTopLevel: result.ignoredTopLevel, notes: result.notes, outFile: outFile ?? null }, null, 2));
  } else if (!outFile) {
    console.log(serialized);
  } else {
    console.log(`Converted ${result.sourceSpec} -> ${result.targetSpec} (${outFile})`);
    if (result.lostFields.length > 0) {
      console.log(`Lossy downgrade fields (${result.lostFields.length}): ${result.lostFields.map((x) => x.field).join(", ")}`);
    }
  }
  return 0;
}

async function cmdDiff(args: string[]): Promise<number> {
  const files = args.filter((a) => !a.startsWith("-"));
  const asJson = args.includes("--json");
  if (files.length < 2) {
    console.error("Usage: diff <cardA> <cardB> [--json]");
    return 2;
  }
  const [outA, outB] = await Promise.all(
    files.slice(0, 2).map(async (f) => parseCardFile(new Uint8Array(await readFile(f)), basename(f)))
  );
  if (!outA.ok || !outB.ok) {
    console.error("Error: failed to parse one or both input cards.");
    return 1;
  }
  const report = diffCards(outA.card, outB.card);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log(`Diff: ${outA.card.data.name} (${outA.card.spec}) -> ${outB.card.data.name} (${outB.card.spec})`);
  console.log(`Visible changes: ${report.anyVisibleChange ? "yes" : "no"} | Spec changed: ${report.specChanged ? "yes" : "no"}`);
  const changed = report.fields.filter((f) => f.kind !== "unchanged");
  console.log(`Changed text fields (${changed.length}): ${changed.map((f) => f.id).join(", ") || "none"}`);
  console.log(`Tags: +${report.tags.added.length} / -${report.tags.removed.length}`);
  console.log(`Lorebook entries: +${report.book.added} / -${report.book.removed} / ~${report.book.modified}`);
  return 0;
}

async function cmdLoreSim(args: string[]): Promise<number> {
  const file = args.find((a) => !a.startsWith("-"));
  const chatText = getFlag(args, "--chat");
  const budgetRaw = getFlag(args, "--budget");
  const asJson = args.includes("--json");
  if (!file || chatText === undefined) {
    console.error('Usage: lore-sim <worldbook.json|card.json> --chat "message text" [--budget 2048] [--json]');
    return 2;
  }
  const parsed = parseWorldbookJson(await readFile(file, "utf8"));
  if (!parsed.ok) {
    console.error(`Error: failed to parse worldbook (${parsed.failure})`);
    return 1;
  }
  const prefs = {
    ...DEFAULT_LORE_PREFS,
    ...(budgetRaw ? { budgetTokens: Number(budgetRaw) } : {}),
  };
  const res = runLoreSim(parsed.book.entries, chatText, prefs, () => 0.0);
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }
  console.log(`Entries scanned: ${parsed.book.entries.length} | Activated: ${res.activated.length} | Recursion depth: ${res.recursionDepth}`);
  for (const item of res.activated) {
    console.log(`  [HIT] (${item.position}) ${item.entry.comment || item.entry.id}`);
  }
  return 0;
}

async function cmdRegexSim(args: string[]): Promise<number> {
  const file = args.find((a) => !a.startsWith("-"));
  const text = getFlag(args, "--text");
  const placement = (getFlag(args, "--placement") ?? "AI_OUTPUT").toUpperCase() as RegexPlacement;
  const asJson = args.includes("--json");
  if (!file || text === undefined) {
    console.error('Usage: regex-sim <scripts.json> --text "sample text" [--placement ai_output|user_input] [--json]');
    return 2;
  }
  const parsed = parseRegexScripts(await readFile(file, "utf8"));
  if (!parsed.ok) {
    console.error(`Error: failed to parse regex scripts (${parsed.failure})`);
    return 1;
  }
  const output = runScriptsSync(text, placement, parsed.scripts);
  if (asJson) {
    console.log(JSON.stringify({ scriptsLoaded: parsed.scripts.length, placement, input: text, output }, null, 2));
  } else {
    console.log(output);
  }
  return 0;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    process.exit(0);
  }
  let code = 0;
  if (cmd === "checkup") code = await cmdCheckup(rest);
  else if (cmd === "convert") code = await cmdConvert(rest);
  else if (cmd === "diff") code = await cmdDiff(rest);
  else if (cmd === "lore-sim") code = await cmdLoreSim(rest);
  else if (cmd === "regex-sim") code = await cmdRegexSim(rest);
  else {
    console.error(`Unknown command: ${cmd}`);
    usage();
    code = 2;
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
