import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCardFile,
  runCheckup,
  detectCardVersion,
  convertCard,
  diffCards,
  parseWorldbookJson,
  runLoreSim,
  DEFAULT_LORE_PREFS,
  parseRegexScripts,
  runScriptsSync,
  hasCatastrophicBacktracking,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);

const SAMPLE_V2 = {
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: {
    name: "Elena Vance",
    description: "An archivist stationed at the harbor lighthouse.",
    personality: "Dry humor, observant, reluctant to trust strangers.",
    scenario: "Storm night on the pier.",
    first_mes: "She sets the brass lantern down. \"You're late, {{user}}.\"",
    mes_example: "<START>\n{{user}}: What is in the ledger?\n{{char}}: Names the tide didn't return.",
    tags: ["mystery", "maritime"],
    alternate_greetings: ["The foghorn blows twice before she opens the hatch."],
    character_book: {
      name: "Harbor Lore",
      entries: [
        {
          id: 1,
          name: "Brass Lantern",
          keys: ["lantern", "beacon"],
          content: "The lantern burns pale green when fog ghosts approach.",
          enabled: true,
          constant: false,
          insertion_order: 10,
        },
        {
          id: 2,
          name: "Harbor Rules",
          keys: [],
          content: "Never open the sea gate after midnight.",
          enabled: true,
          constant: true,
          insertion_order: 5,
        },
      ],
    },
  },
};

test("parseCardFile & runCheckup on v2 JSON card", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(SAMPLE_V2));
  const parsed = await parseCardFile(bytes, "elena.json");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.card.spec, "v2");
  assert.equal(parsed.card.data.name, "Elena Vance");
  assert.equal(parsed.card.data.book?.entries.length, 2);

  const checkup = runCheckup(parsed.card);
  assert.equal(checkup.counts.bad, 0);
  assert.ok(checkup.permanentTokens > 0);
  assert.ok(checkup.constantBookTokens > 0);
});

test("detectCardVersion & convertCard v1 -> v2 -> v3 -> v2 lossy reporting", () => {
  const v1 = {
    name: "Old Guard",
    description: "Stands by the north gate.",
    personality: "Stoic",
    scenario: "Dusk",
    first_mes: "Halt.",
    mes_example: "",
  };
  const d1 = detectCardVersion(v1);
  assert.equal(d1?.spec, "v1");
  const r2 = convertCard(d1!, "v2");
  assert.equal(r2.targetSpec, "v2");
  assert.equal((r2.card.data as Record<string, unknown>).name, "Old Guard");

  const d2 = detectCardVersion(r2.card);
  const r3 = convertCard(d2!, "v3");
  assert.equal(r3.card.spec, "chara_card_v3");

  // Add a v3-only field and downgrade to v2 -> must report lostFields
  (r3.card.data as Record<string, unknown>).nickname = "Gatekeeper";
  const d3 = detectCardVersion(r3.card);
  const down = convertCard(d3!, "v2");
  assert.equal(down.targetSpec, "v2");
  assert.ok(down.lostFields.some((f) => f.field.includes("nickname")));
});

test("diffCards detects text, tag, and lorebook changes", async () => {
  const modified = structuredClone(SAMPLE_V2);
  modified.data.personality = "Sharp-tongued and fiercely protective of the harbor.";
  modified.data.tags.push("supernatural");
  modified.data.character_book.entries[0].keys.push("lamp");

  const a = await parseCardFile(new TextEncoder().encode(JSON.stringify(SAMPLE_V2)), "a.json");
  const b = await parseCardFile(new TextEncoder().encode(JSON.stringify(modified)), "b.json");
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;

  const diff = diffCards(a.card, b.card);
  assert.equal(diff.anyVisibleChange, true);
  assert.ok(diff.tags.added.includes("supernatural"));
  assert.equal(diff.book.modified, 1);
});

test("runLoreSim activates constant and keyword-matched entries", () => {
  const parsed = parseWorldbookJson(JSON.stringify(SAMPLE_V2));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const res = runLoreSim(parsed.book.entries, "I lift the brass lantern toward the pier.", DEFAULT_LORE_PREFS, () => 0);
  const names = res.activated.map((x) => x.entry.comment);
  assert.ok(names.includes("Harbor Rules"));
  assert.ok(names.includes("Brass Lantern"));
});

test("regex-sim pipeline & ReDoS guard", () => {
  assert.equal(hasCatastrophicBacktracking("(a+)+$"), true);
  assert.equal(hasCatastrophicBacktracking("\\*([^*]+)\\*"), false);

  const scriptsJson = JSON.stringify([
    {
      id: "strip-ooc",
      scriptName: "Strip OOC",
      findRegex: "/\\(OOC:[^)]*\\)/g",
      replaceString: "",
      placement: [2],
      disabled: false,
    },
  ]);
  const parsed = parseRegexScripts(scriptsJson);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const out = runScriptsSync("Hello there. (OOC: skipping ahead)", "AI_OUTPUT", parsed.scripts);
  assert.equal(out.trim(), "Hello there.");
});

test("CLI end-to-end checkup, diff, and lore-sim", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cct-test-"));
  try {
    const p1 = join(dir, "card.json");
    await writeFile(p1, JSON.stringify(SAMPLE_V2), "utf8");

    const { stdout: checkOut } = await execFileAsync(process.execPath, ["bin/cct.ts", "checkup", p1, "--json"]);
    const checkJson = JSON.parse(checkOut);
    assert.equal(checkJson.card.name, "Elena Vance");
    assert.equal(checkJson.checkup.counts.bad, 0);

    const { stdout: loreOut } = await execFileAsync(process.execPath, [
      "bin/cct.ts", "lore-sim", p1, "--chat", "Check the lantern.", "--json",
    ]);
    const loreJson = JSON.parse(loreOut);
    assert.equal(loreJson.activated.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
