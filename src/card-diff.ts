/**
 * 角色卡对比器纯逻辑（浏览器/Node 双跑，零依赖、零 IO）。
 *
 * 三层对照：
 * 1) 字段级文本 diff —— 行级 Myers 先切块，改动块内再做 token 级精修
 *    （CJK 逐字、拉丁按词、空白成串），超预算的块诚实退化成整块增删，
 *    绝不给「看起来精确其实截断」的假高亮。
 * 2) 世界书条目级对照 —— 五轮配对（全等 → 内容同 → 名字同 → 关键词签名同 →
 *    内容相似度贪心 ≥0.5），配不上的才算新增/删除；「修改」给出改了哪些面
 *    （关键词/内容/constant/enabled/改名）。
 * 3) token 变化表 —— 与 card-checkup 同一把尺（estimateTokens），
 *    逐字段旧→新→Δ，常驻合计单列。
 *
 * 边界纪律：diff 只吃 card-parse 规范化后的字段子集；extensions、正则脚本这些
 * 没进规范化的部分，靠 compareRaw 的「原始 JSON 三态」兜底告知（一致/仅键序不同/
 * 规范化字段之外仍有差异），不假装字段级 diff 覆盖了全量。
 */

import { estimateTokens, type BookEntry, type CharacterBook, type ParsedCard } from "./card-parse.ts";

/* ============================================================
 * diff 原语
 * ============================================================ */

export type DiffOp = "eq" | "del" | "ins";
export type DiffSeg = { op: DiffOp; text: string };

const CJK_RANGES: Array<[number, number]> = [
  [0x2e80, 0x9fff],
  [0xac00, 0xd7af],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xffef],
  [0x20000, 0x3ffff],
];

function isCjkCp(cp: number): boolean {
  for (const [lo, hi] of CJK_RANGES) {
    if (cp >= lo && cp <= hi) return true;
  }
  return false;
}

const WORD_RE = /[A-Za-z0-9_']/;

/** diff 原子切分：CJK 逐字、拉丁词成串、空白成串、其余单字符 */
export function tokenizeForDiff(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const cp = text.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    if (isCjkCp(cp)) {
      out.push(ch);
      i += ch.length;
      continue;
    }
    if (WORD_RE.test(ch) && ch.length === 1) {
      let j = i + 1;
      while (j < n && WORD_RE.test(text[j])) j++;
      out.push(text.slice(i, j));
      i = j;
      continue;
    }
    if (ch === " " || ch === "\t") {
      let j = i + 1;
      while (j < n && (text[j] === " " || text[j] === "\t")) j++;
      out.push(text.slice(i, j));
      i = j;
      continue;
    }
    out.push(ch);
    i += ch.length;
  }
  return out;
}

/** 行切分（保留行尾 \n 在原子内：原子串接 === 原文，重建零丢失） */
export function splitLinesKeepEnds(text: string): string[] {
  if (text === "") return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

type RawOp = { op: DiffOp; text: string };

/**
 * Myers O(ND) 贪心 diff（原子数组级）。dCap 超限返回 null（调用方退化处理），
 * 绝不返回部分结果。先做公共前后缀剪枝——「长文本里改一小处」是主场景。
 */
export function myersOps(aAtoms: string[], bAtoms: string[], dCap: number): RawOp[] | null {
  // 前后缀剪枝
  let pre = 0;
  while (pre < aAtoms.length && pre < bAtoms.length && aAtoms[pre] === bAtoms[pre]) pre++;
  let sufA = aAtoms.length;
  let sufB = bAtoms.length;
  while (sufA > pre && sufB > pre && aAtoms[sufA - 1] === bAtoms[sufB - 1]) {
    sufA--;
    sufB--;
  }
  const a = aAtoms.slice(pre, sufA);
  const b = bAtoms.slice(pre, sufB);
  const n = a.length;
  const m = b.length;

  const emit = (core: RawOp[]): RawOp[] => {
    const out: RawOp[] = [];
    if (pre > 0) out.push({ op: "eq", text: aAtoms.slice(0, pre).join("") });
    out.push(...core);
    if (sufA < aAtoms.length) out.push({ op: "eq", text: aAtoms.slice(sufA).join("") });
    return out;
  };

  if (n === 0 && m === 0) return emit([]);
  if (n === 0) return emit([{ op: "ins", text: b.join("") }]);
  if (m === 0) return emit([{ op: "del", text: a.join("") }]);

  // 原子 → 整数 id（加速相等比较）
  const idOf = new Map<string, number>();
  const aId = new Int32Array(n);
  const bId = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    let id = idOf.get(a[i]);
    if (id === undefined) {
      id = idOf.size;
      idOf.set(a[i], id);
    }
    aId[i] = id;
  }
  for (let i = 0; i < m; i++) {
    let id = idOf.get(b[i]);
    if (id === undefined) {
      id = idOf.size;
      idOf.set(b[i], id);
    }
    bId[i] = id;
  }

  const maxD = Math.min(n + m, dCap);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  // trace[d] = 第 d 轮结束后的 V（按 [-d, d] 裁剪存，回溯层 d 只读 trace[d-1] 的 [-(d-1), d-1]）
  const trace: Int32Array[] = [];
  let found = false;
  let finalD = 0;
  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && aId[x] === bId[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        finalD = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (found) break;
  }
  if (!found) return null;

  // 回溯
  const rev: RawOp[] = [];
  let x = n;
  let y = m;
  for (let d = finalD; d > 0; d--) {
    const vPrev = trace[d - 1];
    const prevOffset = d - 1;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && vPrev[prevOffset + k - 1] < vPrev[prevOffset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = vPrev[prevOffset + prevK];
    const prevY = prevX - prevK;
    // snake（对角线相等段）
    while (x > prevX && y > prevY && x > 0 && y > 0) {
      rev.push({ op: "eq", text: a[x - 1] });
      x--;
      y--;
    }
    if (prevK === k + 1) {
      // 向下一步 = 插入 b[prevY..y)
      rev.push({ op: "ins", text: b[y - 1] });
      y--;
    } else {
      rev.push({ op: "del", text: a[x - 1] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ op: "eq", text: a[x - 1] });
    x--;
    y--;
  }
  while (x > 0) {
    rev.push({ op: "del", text: a[x - 1] });
    x--;
  }
  while (y > 0) {
    rev.push({ op: "ins", text: b[y - 1] });
    y--;
  }
  rev.reverse();
  return emit(rev);
}

function mergeSegs(ops: RawOp[]): DiffSeg[] {
  const out: DiffSeg[] = [];
  for (const o of ops) {
    if (o.text === "") continue;
    const last = out[out.length - 1];
    if (last && last.op === o.op) last.text += o.text;
    else out.push({ op: o.op, text: o.text });
  }
  return out;
}

/** 改动块 token 精修上限（两侧原子合计）；超限 = 整块增删，不做假精确 */
export const TOKEN_REFINE_CAP = 2400;
/** token 精修的编辑距离上限（改动大到这个量级，字符高亮只剩噪音，整块呈现更诚实） */
export const REFINE_D_CAP = 800;
/** 行级 Myers 的 D 上限（行数级别；超限退化整字段增删） */
export const LINE_D_CAP = 1200;

/**
 * 字段文本 diff：行级切块 → 改动块 token 精修。
 * 恒有结果（超预算退化成粗块），且 del 段拼接 === a、ins+eq 段拼接 === b（selftest 锁）。
 */
export function diffText(a: string, b: string): DiffSeg[] {
  if (a === b) return a === "" ? [] : [{ op: "eq", text: a }];
  if (a === "") return [{ op: "ins", text: b }];
  if (b === "") return [{ op: "del", text: a }];

  const aLines = splitLinesKeepEnds(a);
  const bLines = splitLinesKeepEnds(b);
  const lineOps = myersOps(aLines, bLines, LINE_D_CAP);
  if (!lineOps) return [{ op: "del", text: a }, { op: "ins", text: b }];

  // 行级 op 流 → 相邻 del/ins 块合并做 token 精修
  const out: RawOp[] = [];
  let pendDel = "";
  let pendIns = "";
  const flush = () => {
    if (pendDel === "" && pendIns === "") return;
    if (pendDel !== "" && pendIns !== "") {
      const aTok = tokenizeForDiff(pendDel);
      const bTok = tokenizeForDiff(pendIns);
      const refined = aTok.length + bTok.length <= TOKEN_REFINE_CAP ? myersOps(aTok, bTok, REFINE_D_CAP) : null;
      if (refined) out.push(...refined);
      else out.push({ op: "del", text: pendDel }, { op: "ins", text: pendIns });
    } else if (pendDel !== "") {
      out.push({ op: "del", text: pendDel });
    } else {
      out.push({ op: "ins", text: pendIns });
    }
    pendDel = "";
    pendIns = "";
  };
  for (const op of lineOps) {
    if (op.op === "eq") {
      flush();
      out.push(op);
    } else if (op.op === "del") {
      pendDel += op.text;
    } else {
      pendIns += op.text;
    }
  }
  flush();
  return mergeSegs(out);
}

/** token 袋 Dice 相似度（0..1；空白原子不计袋）——条目配对与备选开场配对用 */
export function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const bag = (t: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (const tok of tokenizeForDiff(t)) {
      if (tok.trim() === "") continue;
      m.set(tok, (m.get(tok) ?? 0) + 1);
    }
    return m;
  };
  const ba = bag(a);
  const bb = bag(b);
  let na = 0;
  let nb = 0;
  for (const v of ba.values()) na += v;
  for (const v of bb.values()) nb += v;
  if (na === 0 && nb === 0) return 1;
  if (na === 0 || nb === 0) return 0;
  let inter = 0;
  for (const [k, v] of ba) {
    const w = bb.get(k);
    if (w !== undefined) inter += Math.min(v, w);
  }
  return (2 * inter) / (na + nb);
}

/* ============================================================
 * 字段级 diff
 * ============================================================ */

export type FieldKind = "unchanged" | "added" | "removed" | "modified";

export type CardFieldDiff = {
  id: string;
  a: string;
  b: string;
  kind: FieldKind;
  aTokens: number;
  bTokens: number;
  /** modified 时的精修分段；added/removed/unchanged 为 null */
  segs: DiffSeg[] | null;
};

const TEXT_FIELDS: Array<{ id: string; pick: (c: ParsedCard) => string }> = [
  { id: "name", pick: (c) => c.data.name },
  { id: "nickname", pick: (c) => c.data.nickname },
  { id: "description", pick: (c) => c.data.description },
  { id: "personality", pick: (c) => c.data.personality },
  { id: "scenario", pick: (c) => c.data.scenario },
  { id: "first_mes", pick: (c) => c.data.firstMes },
  { id: "mes_example", pick: (c) => c.data.mesExample },
  { id: "system_prompt", pick: (c) => c.data.systemPrompt },
  { id: "post_history_instructions", pick: (c) => c.data.postHistoryInstructions },
  { id: "creator_notes", pick: (c) => c.data.creatorNotes },
  { id: "creator", pick: (c) => c.data.creator },
  { id: "character_version", pick: (c) => c.data.characterVersion },
];

export function diffField(id: string, a: string, b: string): CardFieldDiff {
  const aTokens = estimateTokens(a);
  const bTokens = estimateTokens(b);
  let kind: FieldKind;
  if (a === b) kind = "unchanged";
  else if (a.trim() === "" && b.trim() !== "") kind = "added";
  else if (a.trim() !== "" && b.trim() === "") kind = "removed";
  else kind = "modified";
  return { id, a, b, kind, aTokens, bTokens, segs: kind === "modified" ? diffText(a, b) : null };
}

export type ListDiff = { added: string[]; removed: string[]; kept: string[] };

export function diffStringList(a: string[], b: string[]): ListDiff {
  const aSet = new Map<string, number>();
  for (const t of a) aSet.set(t, (aSet.get(t) ?? 0) + 1);
  const added: string[] = [];
  const kept: string[] = [];
  for (const t of b) {
    const n = aSet.get(t) ?? 0;
    if (n > 0) {
      aSet.set(t, n - 1);
      kept.push(t);
    } else {
      added.push(t);
    }
  }
  const removed: string[] = [];
  for (const [t, n] of aSet) {
    for (let i = 0; i < n; i++) removed.push(t);
  }
  return { added, removed, kept };
}

export type GreetingDiff = {
  kind: FieldKind;
  aIndex: number | null;
  bIndex: number | null;
  aText: string | null;
  bText: string | null;
  segs: DiffSeg[] | null;
};

/** 备选开场配对：先全等，再相似度贪心 ≥0.55，剩余算新增/删除 */
export function diffGreetings(a: string[], b: string[]): GreetingDiff[] {
  const aUsed = new Array<boolean>(a.length).fill(false);
  const bUsed = new Array<boolean>(b.length).fill(false);
  const out: GreetingDiff[] = [];
  // 1) 全等
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (!aUsed[i] && !bUsed[j] && a[i] === b[j]) {
        aUsed[i] = true;
        bUsed[j] = true;
        out.push({ kind: "unchanged", aIndex: i, bIndex: j, aText: a[i], bText: b[j], segs: null });
        break;
      }
    }
  }
  // 2) 相似度贪心
  type Cand = { i: number; j: number; sim: number };
  const cands: Cand[] = [];
  for (let i = 0; i < a.length; i++) {
    if (aUsed[i]) continue;
    for (let j = 0; j < b.length; j++) {
      if (bUsed[j]) continue;
      const sim = tokenSimilarity(a[i], b[j]);
      if (sim >= 0.55) cands.push({ i, j, sim });
    }
  }
  cands.sort((x, y) => y.sim - x.sim || x.i - y.i || x.j - y.j);
  for (const c of cands) {
    if (aUsed[c.i] || bUsed[c.j]) continue;
    aUsed[c.i] = true;
    bUsed[c.j] = true;
    out.push({ kind: "modified", aIndex: c.i, bIndex: c.j, aText: a[c.i], bText: b[c.j], segs: diffText(a[c.i], b[c.j]) });
  }
  for (let i = 0; i < a.length; i++) {
    if (!aUsed[i]) out.push({ kind: "removed", aIndex: i, bIndex: null, aText: a[i], bText: null, segs: null });
  }
  for (let j = 0; j < b.length; j++) {
    if (!bUsed[j]) out.push({ kind: "added", aIndex: null, bIndex: j, aText: null, bText: b[j], segs: null });
  }
  out.sort((x, y) => (x.bIndex ?? x.aIndex ?? 0) - (y.bIndex ?? y.aIndex ?? 0) || (x.aIndex ?? 99) - (y.aIndex ?? 99));
  return out;
}

/* ============================================================
 * 世界书条目级对照
 * ============================================================ */

export type BookEntryChange = {
  renamed: boolean;
  keysAdded: string[];
  keysRemoved: string[];
  secAdded: string[];
  secRemoved: string[];
  constantFlip: boolean;
  enabledFlip: boolean;
  contentChanged: boolean;
  contentSegs: DiffSeg[] | null;
};

export type BookEntryDiff = {
  kind: FieldKind;
  aIndex: number | null;
  bIndex: number | null;
  a: BookEntry | null;
  b: BookEntry | null;
  aTokens: number;
  bTokens: number;
  changes: BookEntryChange | null;
};

export type BookDiff = {
  aCount: number;
  bCount: number;
  entries: BookEntryDiff[];
  added: number;
  removed: number;
  modified: number;
  unchanged: number;
  nameChanged: boolean;
};

export function entryDisplayName(e: BookEntry, index: number): string {
  const name = e.name.trim();
  if (name !== "") return name;
  if (e.keys.length > 0) return e.keys.slice(0, 3).join(" / ");
  const head = e.content.trim().slice(0, 18);
  return head !== "" ? head : `#${index + 1}`;
}

function keysSignature(e: BookEntry): string {
  return e.keys
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k !== "")
    .sort()
    .join("\u0000");
}

function entryIdentity(e: BookEntry): string {
  return JSON.stringify([e.name, e.keys, e.secondaryKeys, e.content, e.constant, e.enabled]);
}

function entryChanges(a: BookEntry, b: BookEntry): BookEntryChange {
  const keys = diffStringList(a.keys, b.keys);
  const sec = diffStringList(a.secondaryKeys, b.secondaryKeys);
  const contentChanged = a.content !== b.content;
  return {
    renamed: a.name.trim() !== b.name.trim(),
    keysAdded: keys.added,
    keysRemoved: keys.removed,
    secAdded: sec.added,
    secRemoved: sec.removed,
    constantFlip: a.constant !== b.constant,
    enabledFlip: a.enabled !== b.enabled,
    contentChanged,
    contentSegs: contentChanged ? diffText(a.content, b.content) : null,
  };
}

/** 条目相似度配对阈值（低于它 = 宁可报「删一条 + 加一条」也不硬凑「修改」） */
export const ENTRY_SIM_THRESHOLD = 0.5;
/** 短条目（token 袋 < 8）的从严阈值：五个字重叠三个就算 0.6，硬凑成「修改」是误报 */
export const ENTRY_SIM_THRESHOLD_SHORT = 0.8;
const ENTRY_SHORT_BAG = 8;

function bagSize(text: string): number {
  let n = 0;
  for (const tok of tokenizeForDiff(text)) {
    if (tok.trim() !== "") n++;
  }
  return n;
}

export function diffBooks(a: CharacterBook | null, b: CharacterBook | null): BookDiff {
  const ae = a?.entries ?? [];
  const be = b?.entries ?? [];
  const aUsed = new Array<boolean>(ae.length).fill(false);
  const bUsed = new Array<boolean>(be.length).fill(false);
  const pairs: Array<{ i: number; j: number }> = [];

  // 1) 全等（含 flag）
  {
    const byIdentity = new Map<string, number[]>();
    for (let j = 0; j < be.length; j++) {
      const k = entryIdentity(be[j]);
      const list = byIdentity.get(k);
      if (list) list.push(j);
      else byIdentity.set(k, [j]);
    }
    for (let i = 0; i < ae.length; i++) {
      const list = byIdentity.get(entryIdentity(ae[i]));
      const j = list?.find((x) => !bUsed[x]);
      if (j !== undefined) {
        aUsed[i] = true;
        bUsed[j] = true;
        pairs.push({ i, j });
      }
    }
  }

  // 2) 内容全等（flag/keys 变了）
  for (let i = 0; i < ae.length; i++) {
    if (aUsed[i] || ae[i].content.trim() === "") continue;
    for (let j = 0; j < be.length; j++) {
      if (bUsed[j]) continue;
      if (ae[i].content === be[j].content) {
        aUsed[i] = true;
        bUsed[j] = true;
        pairs.push({ i, j });
        break;
      }
    }
  }

  // 3) 名字全等（两侧唯一且非空）
  {
    const uniqueByName = (entries: BookEntry[], used: boolean[]): Map<string, number> => {
      const count = new Map<string, number[]>();
      for (let i = 0; i < entries.length; i++) {
        if (used[i]) continue;
        const nm = entries[i].name.trim().toLowerCase();
        if (nm === "") continue;
        const list = count.get(nm);
        if (list) list.push(i);
        else count.set(nm, [i]);
      }
      const out = new Map<string, number>();
      for (const [nm, list] of count) {
        if (list.length === 1) out.set(nm, list[0]);
      }
      return out;
    };
    const an = uniqueByName(ae, aUsed);
    const bn = uniqueByName(be, bUsed);
    for (const [nm, i] of an) {
      const j = bn.get(nm);
      if (j !== undefined) {
        aUsed[i] = true;
        bUsed[j] = true;
        pairs.push({ i, j });
      }
    }
  }

  // 4) 关键词签名全等（两侧唯一且非空）
  {
    const uniqueBySig = (entries: BookEntry[], used: boolean[]): Map<string, number> => {
      const count = new Map<string, number[]>();
      for (let i = 0; i < entries.length; i++) {
        if (used[i]) continue;
        const sig = keysSignature(entries[i]);
        if (sig === "") continue;
        const list = count.get(sig);
        if (list) list.push(i);
        else count.set(sig, [i]);
      }
      const out = new Map<string, number>();
      for (const [sig, list] of count) {
        if (list.length === 1) out.set(sig, list[0]);
      }
      return out;
    };
    const asig = uniqueBySig(ae, aUsed);
    const bsig = uniqueBySig(be, bUsed);
    for (const [sig, i] of asig) {
      const j = bsig.get(sig);
      if (j !== undefined) {
        aUsed[i] = true;
        bUsed[j] = true;
        pairs.push({ i, j });
      }
    }
  }

  // 5) 内容相似度贪心
  {
    type Cand = { i: number; j: number; sim: number };
    const cands: Cand[] = [];
    for (let i = 0; i < ae.length; i++) {
      if (aUsed[i]) continue;
      for (let j = 0; j < be.length; j++) {
        if (bUsed[j]) continue;
        const sim = tokenSimilarity(ae[i].content, be[j].content);
        const short = Math.min(bagSize(ae[i].content), bagSize(be[j].content)) < ENTRY_SHORT_BAG;
        if (sim >= (short ? ENTRY_SIM_THRESHOLD_SHORT : ENTRY_SIM_THRESHOLD)) cands.push({ i, j, sim });
      }
    }
    cands.sort((x, y) => y.sim - x.sim || x.i - y.i || x.j - y.j);
    for (const c of cands) {
      if (aUsed[c.i] || bUsed[c.j]) continue;
      aUsed[c.i] = true;
      bUsed[c.j] = true;
      pairs.push({ i: c.i, j: c.j });
    }
  }

  const entries: BookEntryDiff[] = [];
  for (const { i, j } of pairs) {
    const ea = ae[i];
    const eb = be[j];
    const identical = entryIdentity(ea) === entryIdentity(eb);
    entries.push({
      kind: identical ? "unchanged" : "modified",
      aIndex: i,
      bIndex: j,
      a: ea,
      b: eb,
      aTokens: estimateTokens(ea.content),
      bTokens: estimateTokens(eb.content),
      changes: identical ? null : entryChanges(ea, eb),
    });
  }
  for (let i = 0; i < ae.length; i++) {
    if (!aUsed[i]) {
      entries.push({ kind: "removed", aIndex: i, bIndex: null, a: ae[i], b: null, aTokens: estimateTokens(ae[i].content), bTokens: 0, changes: null });
    }
  }
  for (let j = 0; j < be.length; j++) {
    if (!bUsed[j]) {
      entries.push({ kind: "added", aIndex: null, bIndex: j, a: null, b: be[j], aTokens: 0, bTokens: estimateTokens(be[j].content), changes: null });
    }
  }
  entries.sort((x, y) => (x.bIndex ?? Number.MAX_SAFE_INTEGER) - (y.bIndex ?? Number.MAX_SAFE_INTEGER) || (x.aIndex ?? 0) - (y.aIndex ?? 0));

  return {
    aCount: ae.length,
    bCount: be.length,
    entries,
    added: entries.filter((e) => e.kind === "added").length,
    removed: entries.filter((e) => e.kind === "removed").length,
    modified: entries.filter((e) => e.kind === "modified").length,
    unchanged: entries.filter((e) => e.kind === "unchanged").length,
    nameChanged: (a?.name ?? "").trim() !== (b?.name ?? "").trim(),
  };
}

/* ============================================================
 * token 变化表（与 card-checkup 同一把尺）
 * ============================================================ */

export type TokenDeltaRow = { id: string; aTokens: number; bTokens: number };

export type TokenDeltas = {
  rows: TokenDeltaRow[];
  /** description+personality+scenario 常驻合计（card-checkup 同口径） */
  aPermanent: number;
  bPermanent: number;
  aConstBook: number;
  bConstBook: number;
  /** 卡面全部文本 + 世界书启用条目（量级对照用） */
  aTotal: number;
  bTotal: number;
};

function bookTokens(card: ParsedCard, constantOnly: boolean): number {
  return (card.data.book?.entries ?? [])
    .filter((e) => e.enabled && (!constantOnly || e.constant))
    .reduce((s, e) => s + estimateTokens(e.content), 0);
}

export function tokenDeltas(a: ParsedCard, b: ParsedCard): TokenDeltas {
  const rows: TokenDeltaRow[] = [];
  for (const f of TEXT_FIELDS) {
    if (f.id === "creator" || f.id === "character_version" || f.id === "name" || f.id === "nickname") continue;
    rows.push({ id: f.id, aTokens: estimateTokens(f.pick(a)), bTokens: estimateTokens(f.pick(b)) });
  }
  rows.push({
    id: "alternate_greetings",
    aTokens: a.data.alternateGreetings.reduce((s, g) => s + estimateTokens(g), 0),
    bTokens: b.data.alternateGreetings.reduce((s, g) => s + estimateTokens(g), 0),
  });
  rows.push({ id: "book_constant", aTokens: bookTokens(a, true), bTokens: bookTokens(b, true) });
  rows.push({
    id: "book_keyed",
    aTokens: bookTokens(a, false) - bookTokens(a, true),
    bTokens: bookTokens(b, false) - bookTokens(b, true),
  });

  const perm = (c: ParsedCard) => estimateTokens(c.data.description) + estimateTokens(c.data.personality) + estimateTokens(c.data.scenario);
  const aTotal = rows.reduce((s, r) => s + r.aTokens, 0);
  const bTotal = rows.reduce((s, r) => s + r.bTokens, 0);
  return {
    rows,
    aPermanent: perm(a),
    bPermanent: perm(b),
    aConstBook: bookTokens(a, true),
    bConstBook: bookTokens(b, true),
    aTotal,
    bTotal,
  };
}

/* ============================================================
 * 整卡 diff + 原始 JSON 三态
 * ============================================================ */

export type CardDiffReport = {
  fields: CardFieldDiff[];
  tags: ListDiff;
  greetings: GreetingDiff[];
  book: BookDiff;
  tokens: TokenDeltas;
  specChanged: boolean;
  /** 有任何字段/标签/开场/世界书层面的可见变化 */
  anyVisibleChange: boolean;
};

export function diffCards(a: ParsedCard, b: ParsedCard): CardDiffReport {
  const fields = TEXT_FIELDS.map((f) => diffField(f.id, f.pick(a), f.pick(b)));
  const tags = diffStringList(a.data.tags, b.data.tags);
  const greetings = diffGreetings(a.data.alternateGreetings, b.data.alternateGreetings);
  const book = diffBooks(a.data.book, b.data.book);
  const anyVisibleChange =
    fields.some((f) => f.kind !== "unchanged") ||
    tags.added.length > 0 ||
    tags.removed.length > 0 ||
    greetings.some((g) => g.kind !== "unchanged") ||
    book.entries.some((e) => e.kind !== "unchanged");
  return {
    fields,
    tags,
    greetings,
    book,
    tokens: tokenDeltas(a, b),
    specChanged: a.spec !== b.spec || a.specString !== b.specString,
    anyVisibleChange,
  };
}

/** 稳定序 JSON（对象键排序；数组保序）——「仅键序/空白不同」与「真差异」分开 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(",")}]`;
  if (typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .filter((k) => rec[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
      .join(",")}}`;
  }
  return "null";
}

export type RawCompareVerdict = "identical-bytes" | "identical-canonical" | "differs" | "unavailable";

/**
 * 原始卡 JSON 三态：逐字节一致 / 仅键序与空白不同（语义一致）/ 确有差异。
 * 任一侧拿不到原文（charx 或解析失败）→ unavailable，UI 如实说明。
 */
export function compareRaw(aJson: string | null, bJson: string | null): RawCompareVerdict {
  if (aJson === null || bJson === null) return "unavailable";
  if (aJson === bJson) return "identical-bytes";
  try {
    const a = JSON.parse(aJson.replace(/^\uFEFF/, "")) as unknown;
    const b = JSON.parse(bJson.replace(/^\uFEFF/, "")) as unknown;
    return canonicalJson(a) === canonicalJson(b) ? "identical-canonical" : "differs";
  } catch {
    return "differs";
  }
}
