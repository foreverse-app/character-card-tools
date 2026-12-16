/**
 * 世界书触发模拟引擎（浏览器/Node 双跑纯逻辑，零依赖、零 IO）。
 *
 * 语义真源 = App 侧 `LoreActivator.kt`（行为对齐 SillyTavern 1.18 checkWorldInfo）+
 * 世界书 JSON 解析真源 = `StBackupZipImporter.parseWorldInfoJson` / `SillyTavernToWorld.stLoreFromImported`。
 * 行为对齐依据 = App 侧 `LoreActivatorTest.kt` 用例集（本仓 scripts/st-sim-selftest.mts 搬了代表性 case 当金标）。
 *
 * 网页版支持面（不一致 = 工具给出错误结论，宁可少支持也不走样）：
 * - ✓ 关键词匹配全语义：大小写敏感（entry override > 全局）、整词匹配（多词 key = substring、
 *   单词 key = `(?:^|\W)key(?:$|\W)` 边界形态 —— CJK 字符属 \W，中文 key 在中文正文可命中）、
 *   regex key（`/pattern/flags` 兼容 + 长度/灾难回溯结构守卫）
 * - ✓ secondary keys 四逻辑（AND_ANY / AND_ALL / NOT_ANY / NOT_ALL），selective=false 时忽略
 * - ✓ constant 恒定注入
 * - ✓ V3 decorators：@@activate / @@dont_activate（含 @@@fallback 形态与剥离语义）
 * - ✓ 递归扫描：recursive / maxRecursionSteps（0=不限）/ excludeRecursion / preventRecursion /
 *   delayUntilRecursion（含 availableDelayLevels init-shift 与「delayed shift 不受 recursive 约束」）
 * - ✓ probability / useProbability（随机源注入，可「重掷」）
 * - ✓ inclusion group（groupOverride > groupScoring（按真实命中数）> 按 weight 加权随机）
 * - ✓ per-entry scanDepth / caseSensitive / matchWholeWords override
 * - ✓ triggers（generation type 过滤；模拟恒按 "normal" 轮）
 * - ✓ delay（首轮语义：delay>0 且无历史状态 → 本轮不激活，与 App 新会话第一轮一致）
 * - ✓ vectorized 词条按普通关键词词条处理（= App vectorizedHandled=false 的行为）
 * - ✗ token 预算裁剪 / 注入相对顺序（App/酒馆运行时行为，模拟不覆盖，UI 诚实边界声明）
 * - ✗ sticky / cooldown 跨轮状态（按消息计数的会话状态，单次模拟按「无历史状态」处理）
 * - ✗ characterFilter（无当前角色语境，带过滤的条目按不过滤处理并打提示徽标）
 * - ✗ 额外扫描源（persona / character description 等，无卡片语境）
 * - ✗ min activations 兜底（App 默认 0，模拟同默认）
 */

/* ============================================================
 * 类型
 * ============================================================ */

export type SelectiveLogic = "AND_ANY" | "NOT_ALL" | "NOT_ANY" | "AND_ALL";

export type LorePosition =
  | "before_char"
  | "after_char"
  | "an_top"
  | "an_bottom"
  | "at_depth"
  | "em_top"
  | "em_bottom"
  | "outlet";

export const ALL_POSITIONS: LorePosition[] = [
  "before_char",
  "after_char",
  "an_top",
  "an_bottom",
  "at_depth",
  "em_top",
  "em_bottom",
  "outlet",
];

export type LoreSimEntry = {
  id: string;
  /** 主关键字（OR 触发） */
  keys: string[];
  secondaryKeys: string[];
  comment: string;
  content: string;
  constant: boolean;
  selective: boolean;
  insertionOrder: number;
  enabled: boolean;
  position: LorePosition;
  useRegex: boolean;
  selectiveLogic: SelectiveLogic;
  scanDepth: number | null;
  caseSensitive: boolean | null;
  matchWholeWords: boolean | null;
  probability: number;
  useProbability: boolean;
  excludeRecursion: boolean;
  preventRecursion: boolean;
  delayUntilRecursion: number;
  delayUntilRecursionEnabled: boolean;
  group: string;
  groupOverride: boolean;
  groupWeight: number;
  useGroupScoring: boolean;
  sticky: number;
  cooldown: number;
  delay: number;
  /** 展示/提示用：带角色过滤（模拟忽略该过滤） */
  hasCharacterFilter: boolean;
  triggers: string[];
  ignoreBudget: boolean;
  vectorized: boolean;
  /** 展示/提示用：声明了额外扫描源（persona/description 等，模拟无此语境） */
  hasExtraScanSources: boolean;
};

export type LoreSimPrefs = {
  scanDepth: number;
  recursive: boolean;
  maxRecursionSteps: number;
  caseSensitive: boolean;
  matchWholeWords: boolean;
};

/** App LorePrefs 默认值对齐（scanDepth=4 / recursive=true / maxRecursionSteps=3 / cs=false / mw=false） */
export const DEFAULT_LORE_PREFS: LoreSimPrefs = {
  scanDepth: 4,
  recursive: true,
  maxRecursionSteps: 3,
  caseSensitive: false,
  matchWholeWords: false,
};

export type LoreDropReason =
  | "disabled"
  | "decorator" // @@dont_activate
  | "no-keys" // 死条目：非 constant 且 keys 为空
  | "no-key-match"
  | "secondary-failed"
  | "probability"
  | "group"
  | "delay" // delay>0 首轮不激活
  | "delay-recursion" // delayUntilRecursion 层未到 / 无递归来源
  | "triggers";

export type LoreCaveat = "character-filter-ignored" | "sticky-cooldown-stateless" | "extra-sources-unavailable";

export type LoreTrace = {
  entryId: string;
  activated: boolean;
  /** 命中的 keys（含 <constant> / <decorator:@@activate> 哨兵值） */
  matchedKeys: string[];
  byRecursion: boolean;
  /** 激活发生在第几轮（0 = 首轮扫描） */
  round: number;
  byDecorator: boolean;
  byConstant: boolean;
  /** 概率条目：本次模拟是否掷过 / 掷中 */
  probabilityRolled: boolean;
  probabilityPassed: boolean;
  /** 递归归因：命中 keys 出现在哪些已激活条目的内容里（展示层增强，不影响判定） */
  triggeredBy: string[];
  dropped: LoreDropReason | null;
  caveats: LoreCaveat[];
};

export type LoreSimResult = {
  /** 最终激活集，按注入排序（constant 优先 → insertionOrder 升序 → id）与 position 桶名 */
  activated: Array<{ entry: LoreSimEntry; position: LorePosition }>;
  traces: LoreTrace[];
  /** 实际发生的递归层数（0 = 没递归） */
  recursionDepth: number;
};

/* ============================================================
 * 正则守卫（对齐 App StSafeRegex：长度守卫 + 嵌套无界量词结构守卫）
 * ============================================================ */

export const MAX_PATTERN_LENGTH = 2000;

function isUnboundedQuantifierAt(pattern: string, index: number): boolean {
  const c = pattern[index];
  if (c === "*" || c === "+") return true;
  if (c === "{") {
    const close = pattern.indexOf("}", index);
    if (close < 0) return false;
    return pattern.slice(index + 1, close).endsWith(",");
  }
  return false;
}

function bodyHasUnboundedQuantifier(body: string): boolean {
  let i = 0;
  let inClass = false;
  while (i < body.length) {
    const c = body[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "*" || c === "+") {
      return true;
    } else if (c === "{" && isUnboundedQuantifierAt(body, i)) {
      return true;
    }
    i++;
  }
  return false;
}

/** 静态识别嵌套无界量词（`(a+)+` / `(.*)*` 族经典指数回溯结构）。 */
export function hasCatastrophicBacktracking(pattern: string): boolean {
  const openStack: number[] = [];
  let i = 0;
  let inClass = false;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "(") {
      openStack.push(i);
    } else if (c === ")") {
      const open = openStack.pop();
      if (open !== undefined && isUnboundedQuantifierAt(pattern, i + 1)) {
        if (bodyHasUnboundedQuantifier(pattern.slice(open + 1, i))) return true;
      }
    }
    i++;
  }
  return false;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 兼容 ST 风 `/pattern/flags` 的 regex key 编译（对齐 App LoreActivator.compileRegex）：
 * 非大小写敏感 或 flags 含 i → i；m / s 透传。超长 / 灾难结构 / 语法错 → null（按无效 key 跳过）。
 */
export function compileLoreRegexKey(pattern: string, cs: boolean): RegExp | null {
  let raw = pattern;
  let extraFlags = "";
  if (pattern.startsWith("/") && pattern.length > 1) {
    const end = pattern.lastIndexOf("/");
    if (end > 0) {
      raw = pattern.slice(1, end);
      extraFlags = pattern.slice(end + 1);
    }
  }
  if (raw.length > MAX_PATTERN_LENGTH) return null;
  if (hasCatastrophicBacktracking(raw)) return null;
  let flags = "";
  if (!cs || extraFlags.includes("i")) flags += "i";
  if (extraFlags.includes("m")) flags += "m";
  if (extraFlags.includes("s")) flags += "s";
  try {
    return new RegExp(raw, flags);
  } catch {
    return null;
  }
}

/* ============================================================
 * 关键词匹配（对齐 App LoreActivator.matchKeys / evalSecondary）
 * ============================================================ */

function effectiveCs(e: LoreSimEntry, prefs: LoreSimPrefs): boolean {
  return e.caseSensitive ?? prefs.caseSensitive;
}

function effectiveMw(e: LoreSimEntry, prefs: LoreSimPrefs): boolean {
  return e.matchWholeWords ?? prefs.matchWholeWords;
}

export function matchKeys(e: LoreSimEntry, scanText: string, prefs: LoreSimPrefs): string[] {
  if (e.keys.length === 0) return [];
  const cs = effectiveCs(e, prefs);
  const mw = effectiveMw(e, prefs);
  const haystack = cs ? scanText : scanText.toLowerCase();
  const out: string[] = [];
  for (const key of e.keys) {
    if (key.trim() === "") continue;
    if (e.useRegex) {
      const re = compileLoreRegexKey(key, cs);
      if (re && re.test(scanText)) out.push(key);
    } else {
      const needle = cs ? key : key.toLowerCase();
      if (mw) {
        // 对齐酒馆 WorldInfoBuffer.matchKeys 整词边界形态：多词 key（含空白）= substring；
        // 单词 key = (?:^|\W)key(?:$|\W)。JS 的 \W 同 [^A-Za-z0-9_]，CJK 属 \W → 中文 key 可命中。
        if (/\s/.test(needle)) {
          if (haystack.includes(needle)) out.push(key);
        } else {
          const re = new RegExp("(?:^|\\W)" + escapeRegex(needle) + "(?:$|\\W)", cs ? "" : "i");
          if (re.test(scanText)) out.push(key);
        }
      } else if (haystack.includes(needle)) {
        out.push(key);
      }
    }
  }
  return out;
}

function compileLiteralOrRegex(key: string, useRegex: boolean, cs: boolean, mw: boolean): RegExp | null {
  if (key.trim() === "") return null;
  if (useRegex) return compileLoreRegexKey(key, cs);
  const esc = escapeRegex(key);
  const pat = mw && !/\s/.test(key) ? `(?:^|\\W)${esc}(?:$|\\W)` : esc;
  try {
    return new RegExp(pat, cs ? "" : "i");
  } catch {
    return null;
  }
}

export function evalSecondary(e: LoreSimEntry, scanText: string, prefs: LoreSimPrefs): boolean {
  if (!e.selective || e.secondaryKeys.length === 0) return true;
  const cs = effectiveCs(e, prefs);
  const mw = effectiveMw(e, prefs);
  const hits = e.secondaryKeys.map((k) => {
    const r = compileLiteralOrRegex(k, e.useRegex, cs, mw);
    return r !== null && r.test(scanText);
  });
  switch (e.selectiveLogic) {
    case "AND_ANY":
      return hits.some(Boolean);
    case "AND_ALL":
      return hits.every(Boolean);
    case "NOT_ANY":
      return !hits.some(Boolean);
    case "NOT_ALL":
      return hits.some((h) => !h);
  }
}

/* ============================================================
 * V3 decorators（对齐 App LoreActivator.parseDecorators / 酒馆 1.18 parseDecorators）
 * ============================================================ */

const KNOWN_DECORATORS = ["@@activate", "@@dont_activate"];

export function parseDecorators(content: string): { decorators: string[]; content: string } {
  if (!content.startsWith("@@")) return { decorators: [], content };
  const isKnown = (line: string): boolean => {
    const d = line.startsWith("@@@") ? line.slice(1) : line;
    return KNOWN_DECORATORS.some((k) => d.startsWith(k));
  };
  const lines = content.split("\n");
  const decorators: string[] = [];
  let newContent = content;
  let fallbacked = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("@@")) {
      // 对齐 App：无前置未知 decorator 的 @@@ 行直接跳过（continue 同时跳过尾行清空判定）
      if (line.startsWith("@@@") && !fallbacked) continue;
      if (isKnown(line)) {
        decorators.push(line.startsWith("@@@") ? line.slice(1) : line);
        fallbacked = false;
      } else {
        fallbacked = true;
      }
    } else {
      newContent = lines.slice(i).join("\n");
      break;
    }
    if (i === lines.length - 1) newContent = "";
  }
  return { decorators, content: newContent };
}

/* ============================================================
 * 主模拟循环（对齐 App LoreActivator.run 的激活相位；预算/timed 段不进模拟）
 * ============================================================ */

export type RandomSource = () => number;

function scanBufferOfHistory(historyLines: string[], depth: number): string {
  const recent = depth === 0 ? historyLines : historyLines.slice(-depth);
  return recent.map((l) => l + "\n").join("");
}

export function runLoreSim(
  rawEntries: LoreSimEntry[],
  chatText: string,
  prefs: LoreSimPrefs = DEFAULT_LORE_PREFS,
  random: RandomSource = Math.random,
): LoreSimResult {
  // 对话文本按行分轮（每个非空行 = 一条消息），与 App history: List<StMessage> 对位
  const historyLines = chatText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

  // 入场剥 decorator（与 App run() 一致：注入与递归 buffer 都不含 @@ 行）
  const decoratorsById = new Map<string, string[]>();
  const all = rawEntries.map((e) => {
    if (!e.content.startsWith("@@")) return e;
    const parsed = parseDecorators(e.content);
    if (parsed.decorators.length > 0) decoratorsById.set(e.id, parsed.decorators);
    return parsed.content === e.content ? e : { ...e, content: parsed.content };
  });

  const traces: LoreTrace[] = [];
  const traceOf = new Map<string, LoreTrace>();
  const pushTrace = (t: LoreTrace) => {
    traces.push(t);
    if (!traceOf.has(t.entryId)) traceOf.set(t.entryId, t);
    else if (t.activated || traceOf.get(t.entryId)?.activated === false) traceOf.set(t.entryId, t);
  };
  const caveatsOf = (e: LoreSimEntry): LoreCaveat[] => {
    const c: LoreCaveat[] = [];
    if (e.hasCharacterFilter) c.push("character-filter-ignored");
    if (e.sticky > 0 || e.cooldown > 0) c.push("sticky-cooldown-stateless");
    if (e.hasExtraScanSources) c.push("extra-sources-unavailable");
    return c;
  };
  const baseTrace = (e: LoreSimEntry): LoreTrace => ({
    entryId: e.id,
    activated: false,
    matchedKeys: [],
    byRecursion: false,
    round: 0,
    byDecorator: false,
    byConstant: false,
    probabilityRolled: false,
    probabilityPassed: false,
    triggeredBy: [],
    dropped: null,
    caveats: caveatsOf(e),
  });

  const activated = new Map<string, LoreSimEntry>(); // 按 id 去重、保持激活序
  const activatedRound = new Map<string, number>();
  const maxRecursion = prefs.maxRecursionSteps <= 0 ? Number.MAX_SAFE_INTEGER : prefs.maxRecursionSteps;

  // shouldConsider（对齐 App：disabled / triggers / delay；characterFilter 网页版忽略 + 徽标；
  // sticky/cooldown 无历史状态 = 恒不拦）
  const shouldConsider = (e: LoreSimEntry, round: number): boolean => {
    if (!e.enabled) {
      if (round === 0) pushTrace({ ...baseTrace(e), dropped: "disabled" });
      return false;
    }
    if (e.triggers.length > 0 && !e.triggers.includes("normal")) {
      if (round === 0) pushTrace({ ...baseTrace(e), dropped: "triggers" });
      return false;
    }
    // delay：新会话首轮 delayElapsed=0 < delay → 不激活（App 同语义）
    if (e.delay > 0) {
      if (round === 0) pushTrace({ ...baseTrace(e), dropped: "delay" });
      return false;
    }
    return true;
  };

  const passProbability = (e: LoreSimEntry): { passed: boolean; rolled: boolean } => {
    if (!e.useProbability) return { passed: true, rolled: false };
    if (e.probability >= 100) return { passed: true, rolled: false };
    if (e.probability <= 0) return { passed: false, rolled: true };
    const roll = Math.floor(random() * 100);
    return { passed: roll < e.probability, rolled: true };
  };

  // delayed recursion levels（对齐 App/ST：init 时 shift 一次；delayed shift 不受 recursive 约束）
  const availableDelayLevels: number[] = Array.from(
    new Set(
      all
        .filter((e) => e.delayUntilRecursionEnabled)
        .map((e) => (e.delayUntilRecursion > 0 ? e.delayUntilRecursion : 1)),
    ),
  ).sort((a, b) => a - b);
  let currentDelayLevel = availableDelayLevels.length > 0 ? (availableDelayLevels.shift() as number) : 0;

  let round = 0;
  let recursiveBuf = "";
  // 递归归因素材：上一轮进 buffer 的条目（id + content）
  let recursiveBufSources: Array<{ id: string; content: string }> = [];
  let keepLooping = true;

  while (keepLooping && round <= maxRecursion) {
    const isRecursionPhase = round > 0;
    const newlyAdded: LoreSimEntry[] = [];
    const candidates = all.filter((e) => !activated.has(e.id) && shouldConsider(e, round));
    for (const e of candidates) {
      const baseScan = scanBufferOfHistory(historyLines, Math.max(e.scanDepth ?? prefs.scanDepth, 0));
      const scanText = isRecursionPhase && recursiveBuf.trim() !== "" ? recursiveBuf + "\n" + baseScan : baseScan;
      const decorators = decoratorsById.get(e.id) ?? [];
      if (decorators.includes("@@dont_activate")) {
        pushTrace({ ...baseTrace(e), dropped: "decorator" });
        continue;
      }
      const forcedByDecorator = decorators.includes("@@activate");
      const natural = forcedByDecorator
        ? ["<decorator:@@activate>"]
        : e.constant
          ? ["<constant>"]
          : matchKeys(e, scanText, prefs);
      const forced = forcedByDecorator || e.constant;
      if (natural.length === 0 && !forced) continue; // 未命中：留给循环后诊断
      if (!forced && !evalSecondary(e, scanText, prefs)) {
        if (!traceOf.get(e.id)?.dropped) pushTrace({ ...baseTrace(e), dropped: "secondary-failed" });
        continue;
      }
      if (isRecursionPhase && e.excludeRecursion) continue;
      if (e.delayUntilRecursionEnabled) {
        const entryLevel = e.delayUntilRecursion > 0 ? e.delayUntilRecursion : 1;
        if (!isRecursionPhase) continue;
        if (entryLevel > currentDelayLevel) continue;
      }
      let rolled = false;
      let probPassed = true;
      if (!forcedByDecorator) {
        const p = passProbability(e);
        rolled = p.rolled;
        probPassed = p.passed;
        if (!p.passed) {
          pushTrace({ ...baseTrace(e), probabilityRolled: true, probabilityPassed: false, dropped: "probability" });
          continue;
        }
      }
      // 递归归因（展示层）：命中 key 出现在上一轮 buffer 的哪些来源条目里
      const triggeredBy: string[] = [];
      if (isRecursionPhase && !forced) {
        for (const src of recursiveBufSources) {
          const probe: LoreSimEntry = { ...e };
          if (matchKeys(probe, src.content, prefs).length > 0) triggeredBy.push(src.id);
        }
      }
      activated.set(e.id, e);
      activatedRound.set(e.id, round);
      newlyAdded.push(e);
      pushTrace({
        ...baseTrace(e),
        activated: true,
        matchedKeys: natural,
        byRecursion: isRecursionPhase,
        round,
        byDecorator: forcedByDecorator,
        byConstant: e.constant && !forcedByDecorator,
        probabilityRolled: rolled,
        probabilityPassed: probPassed,
        triggeredBy,
      });
    }
    const recursionContributors = newlyAdded.filter((e) => !e.preventRecursion);
    const hasSuccessForRecursion = recursionContributors.length > 0;
    if (hasSuccessForRecursion) {
      recursiveBuf = recursionContributors.map((e) => e.content).join("\n");
      recursiveBufSources = recursionContributors.map((e) => ({ id: e.id, content: e.content }));
    }
    const normalRecursionContinue = prefs.recursive && hasSuccessForRecursion;
    const shouldShiftDelay = !normalRecursionContinue && availableDelayLevels.length > 0;
    if (normalRecursionContinue) {
      round++;
    } else if (shouldShiftDelay) {
      currentDelayLevel = availableDelayLevels.shift() as number;
      round++;
    } else {
      keepLooping = false;
    }
  }

  // inclusion group：同组只保留 winner（对齐 App applyInclusionGroup）
  const finalList = Array.from(activated.values());
  const matchedCountOf = (e: LoreSimEntry): number => {
    const t = traces.find((t) => t.entryId === e.id && t.activated);
    return t ? t.matchedKeys.length : 0;
  };
  const groups = new Map<string, LoreSimEntry[]>();
  for (const e of finalList) {
    const g = groups.get(e.group) ?? [];
    g.push(e);
    groups.set(e.group, g);
  }
  const afterGroup: LoreSimEntry[] = [];
  for (const [group, list] of groups) {
    if (group.trim() === "" || list.length <= 1) {
      afterGroup.push(...list);
      continue;
    }
    const overrides = list.filter((e) => e.groupOverride);
    let winner: LoreSimEntry;
    if (overrides.length > 0) {
      winner = overrides.reduce((best, e) => (e.insertionOrder > best.insertionOrder ? e : best));
    } else if (list.some((e) => e.useGroupScoring)) {
      winner = list.reduce((best, e) => {
        const d = matchedCountOf(e) - matchedCountOf(best);
        if (d > 0) return e;
        if (d < 0) return best;
        if (e.groupWeight > best.groupWeight) return e;
        if (e.groupWeight < best.groupWeight) return best;
        return e.insertionOrder > best.insertionOrder ? e : best;
      });
    } else {
      const total = list.reduce((s, e) => s + Math.max(e.groupWeight, 0), 0);
      if (total <= 0) {
        winner = list[0];
      } else {
        let roll = Math.floor(random() * total);
        winner = list[0];
        for (const e of list) {
          roll -= Math.max(e.groupWeight, 0);
          if (roll < 0) {
            winner = e;
            break;
          }
        }
      }
    }
    for (const e of list) {
      if (e.id === winner.id) {
        afterGroup.push(e);
      } else {
        activated.delete(e.id);
        // 覆盖原激活 trace：组内竞争失败
        const idx = traces.findIndex((t) => t.entryId === e.id && t.activated);
        if (idx >= 0) traces[idx] = { ...traces[idx], activated: false, dropped: "group" };
      }
    }
  }

  // 排序（对齐 App applyInsertionStrategy characterStrategy=0 evenly + M141-W5 tie 序 canonical）：
  // constant 降序 → insertionOrder 升序 → id 升序
  const sorted = afterGroup.slice().sort((a, b) => {
    if (a.constant !== b.constant) return a.constant ? -1 : 1;
    if (a.insertionOrder !== b.insertionOrder) return a.insertionOrder - b.insertionOrder;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // 循环后诊断：未激活且无 drop trace 的条目 → 死条目 / 关键词未命中
  for (const e of all) {
    if (activated.has(e.id)) continue;
    const existing = traces.find((t) => t.entryId === e.id);
    if (existing && (existing.dropped !== null || existing.activated)) continue;
    if (!e.enabled) continue; // 已有 disabled trace
    if (!e.constant && e.keys.filter((k) => k.trim() !== "").length === 0) {
      pushTrace({ ...baseTrace(e), dropped: "no-keys" });
    } else if (e.delayUntilRecursionEnabled) {
      pushTrace({ ...baseTrace(e), dropped: "delay-recursion" });
    } else {
      pushTrace({ ...baseTrace(e), dropped: "no-key-match" });
    }
  }

  // 每个条目只保留一条最终 trace（激活 > drop），按输入序输出
  const finalTraces: LoreTrace[] = [];
  for (const e of all) {
    const act = traces.find((t) => t.entryId === e.id && t.activated);
    const drop = traces.find((t) => t.entryId === e.id && t.dropped !== null);
    const t = act ?? drop;
    if (t) finalTraces.push(t);
  }

  return {
    activated: sorted.map((e) => ({ entry: e, position: e.position })),
    traces: finalTraces,
    recursionDepth: Math.max(round - 1, 0),
  };
}

/* ============================================================
 * 世界书 JSON 解析（双格式：独立世界书 / 卡内嵌 character_book）
 * 对齐 App StBackupZipImporter.parseWorldInfoJson + SillyTavernToWorld.stLoreFromImported
 * ============================================================ */

export type ParsedWorldbook = {
  name: string;
  /** "worldinfo" = 酒馆世界书面板导出；"character_book" = 角色卡内嵌（已顺手提出） */
  source: "worldinfo" | "character_book";
  entries: LoreSimEntry[];
};

export type WorldbookParseFailure = "bad-json" | "not-worldbook" | "empty";

export type WorldbookParseOutcome =
  | { ok: true; book: ParsedWorldbook }
  | { ok: false; failure: WorldbookParseFailure };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string").join(" ");
  return "";
}

function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string").filter((s) => s.trim() !== "");
  if (typeof v === "string" && v.trim() !== "") return [v];
  return [];
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null;
}

function bool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  return null;
}

/** 酒馆 world_info_logic 数字 → 四逻辑（0=AND_ANY 1=NOT_ALL 2=NOT_ANY 3=AND_ALL） */
function mapSelectiveLogic(v: number | null): SelectiveLogic {
  switch (v) {
    case 1:
      return "NOT_ALL";
    case 2:
      return "NOT_ANY";
    case 3:
      return "AND_ALL";
    default:
      return "AND_ANY";
  }
}

/** 酒馆 0-7 数字 position / 文本枚举 → 8 档（未知 fallback before_char） */
function normalizePosition(p: unknown): LorePosition {
  if (typeof p === "string" && (ALL_POSITIONS as string[]).includes(p)) return p as LorePosition;
  const n = typeof p === "number" ? p : typeof p === "string" ? Number(p) : NaN;
  switch (n) {
    case 0:
      return "before_char";
    case 1:
      return "after_char";
    case 2:
      return "an_top";
    case 3:
      return "an_bottom";
    case 4:
      return "at_depth";
    case 5:
      return "em_top";
    case 6:
      return "em_bottom";
    case 7:
      return "outlet";
    default:
      return "before_char";
  }
}

/** snake_case / camelCase 双写法读字段（独立世界书顶层是 camel、卡内嵌 extensions 是 snake） */
function pick(o: Record<string, unknown>, snake: string, camel: string): unknown {
  return o[snake] !== undefined ? o[snake] : o[camel];
}

/**
 * 统一条目映射（extensions 已并进 o 的视图；`enabled` 由调用方按各自格式先算好）。
 * delay_until_recursion 双语义：boolean → enabled=bool/level=0；number → enabled=n>0/level=n。
 */
function entryFromUnified(
  o: Record<string, unknown>,
  ext: Record<string, unknown>,
  base: {
    id: string;
    keys: string[];
    secondaryKeys: string[];
    comment: string;
    content: string;
    constant: boolean;
    selective: boolean;
    insertionOrder: number;
    enabled: boolean;
    useRegex: boolean;
  },
): LoreSimEntry {
  const merged: Record<string, unknown> = { ...o, ...ext };
  const durRaw = pick(merged, "delay_until_recursion", "delayUntilRecursion");
  let delayUntilRecursionEnabled = false;
  let delayUntilRecursion = 0;
  if (typeof durRaw === "boolean") {
    delayUntilRecursionEnabled = durRaw;
  } else if (typeof durRaw === "number" && Number.isFinite(durRaw)) {
    delayUntilRecursionEnabled = durRaw > 0;
    delayUntilRecursion = Math.max(Math.trunc(durRaw), 0);
  }
  const cf = pick(merged, "character_filter", "characterFilter");
  const hasCharacterFilter =
    isObj(cf) && (strList((cf as Record<string, unknown>).names).length > 0 || strList((cf as Record<string, unknown>).tags).length > 0);
  const hasExtraScanSources = [
    ["match_persona_description", "matchPersonaDescription"],
    ["match_character_description", "matchCharacterDescription"],
    ["match_character_personality", "matchCharacterPersonality"],
    ["match_character_depth_prompt", "matchCharacterDepthPrompt"],
    ["match_scenario", "matchScenario"],
    ["match_creator_notes", "matchCreatorNotes"],
  ].some(([s, c]) => bool(pick(merged, s, c)) === true);

  return {
    ...base,
    position: normalizePosition(merged.position),
    selectiveLogic: mapSelectiveLogic(num(pick(merged, "selective_logic", "selectiveLogic"))),
    scanDepth: num(pick(merged, "scan_depth", "scanDepth")),
    caseSensitive: bool(pick(merged, "case_sensitive", "caseSensitive")),
    matchWholeWords: bool(pick(merged, "match_whole_words", "matchWholeWords")),
    probability: num(merged.probability) ?? 100,
    useProbability: bool(pick(merged, "use_probability", "useProbability")) ?? true,
    excludeRecursion: bool(pick(merged, "exclude_recursion", "excludeRecursion")) ?? false,
    preventRecursion: bool(pick(merged, "prevent_recursion", "preventRecursion")) ?? false,
    delayUntilRecursion,
    delayUntilRecursionEnabled,
    group: str(merged.group ?? ""),
    groupOverride: bool(pick(merged, "group_override", "groupOverride")) ?? false,
    groupWeight: num(pick(merged, "group_weight", "groupWeight")) ?? 100,
    useGroupScoring: bool(pick(merged, "use_group_scoring", "useGroupScoring")) ?? false,
    sticky: num(merged.sticky) ?? 0,
    cooldown: num(merged.cooldown) ?? 0,
    delay: num(merged.delay) ?? 0,
    hasCharacterFilter,
    triggers: strList(merged.triggers),
    ignoreBudget: bool(pick(merged, "ignore_budget", "ignoreBudget")) ?? false,
    vectorized: bool(merged.vectorized) ?? false,
    hasExtraScanSources,
  };
}

/** 独立世界书条目（key/keysecondary/order/disable 字段族 + 顶层扩展字段） */
function entryFromWorldInfo(o: Record<string, unknown>, idx: number): LoreSimEntry | null {
  const content = str(o.content);
  const keys = strList(o.key);
  if (content.trim() === "" && keys.length === 0) return null;
  const uid = num(o.uid) ?? idx;
  return entryFromUnified(o, {}, {
    id: `l${String(Math.max(uid, 0)).padStart(3, "0")}`,
    keys,
    secondaryKeys: strList(o.keysecondary),
    comment: str(o.comment),
    content,
    constant: bool(o.constant) ?? false,
    selective: bool(o.selective) ?? false,
    insertionOrder: num(o.order) ?? 100,
    enabled: !(bool(o.disable) ?? false),
    // 独立世界书无 use_regex 顶层字段惯例；酒馆条目模板缺省按普通关键词
    useRegex: bool(pick(o, "use_regex", "useRegex")) ?? false,
  });
}

/** 卡内嵌 character_book 条目（keys/secondary_keys/insertion_order/enabled + extensions） */
function entryFromCharacterBook(o: Record<string, unknown>, idx: number): LoreSimEntry | null {
  const content = str(o.content);
  const keys = strList(o.keys ?? o.key);
  if (content.trim() === "" && keys.length === 0) return null;
  const ext = isObj(o.extensions) ? (o.extensions as Record<string, unknown>) : {};
  const rawId = num(o.id);
  const safeId = rawId === null || rawId === 2147483647 || rawId === -2147483648 ? idx : rawId;
  return entryFromUnified(o, ext, {
    id: `l${String(Math.max(safeId, 0)).padStart(3, "0")}`,
    keys,
    secondaryKeys: strList(o.secondary_keys ?? o.keysecondary),
    comment: str(o.comment ?? o.name),
    content,
    constant: bool(o.constant) ?? false,
    selective: bool(o.selective) ?? false,
    insertionOrder: num(pick(o, "insertion_order", "insertionOrder")) ?? 100,
    enabled: (bool(o.enabled) ?? true) && !(bool(o.disable) ?? false),
    // character_book 规范缺省 use_regex=true（对齐 App SillyTavernLoreEntry 默认）
    useRegex: bool(pick(o, "use_regex", "useRegex")) ?? true,
  });
}

/** 去重条目 id（同 id 条目按序补后缀，防 UI 键冲突与激活集互吞） */
function dedupeIds(entries: LoreSimEntry[]): LoreSimEntry[] {
  const seen = new Map<string, number>();
  return entries.map((e) => {
    const n = seen.get(e.id) ?? 0;
    seen.set(e.id, n + 1);
    return n === 0 ? e : { ...e, id: `${e.id}-${n}` };
  });
}

/**
 * 解析世界书 JSON 文本。接受：
 * 1) 酒馆世界书面板导出：`{ entries: { "0": {...} } | [...] }`
 * 2) 角色卡 JSON（V1/V2/V3）：自动提取 data.character_book（顺手逻辑，与 App/体检器同款贴心）
 * 3) 裸 character_book 对象：`{ name, entries: [...] }`（entries 是数组且条目带 keys 字段）
 */
export function parseWorldbookJson(text: string): WorldbookParseOutcome {
  let root: unknown;
  try {
    root = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, failure: "bad-json" };
  }
  if (!isObj(root)) return { ok: false, failure: "not-worldbook" };

  // 角色卡（含 data 对象或 spec 声明）→ 提内嵌 character_book
  const data = isObj(root.data) ? (root.data as Record<string, unknown>) : null;
  const cardBook = data
    ? data.character_book
    : typeof root.spec !== "string" && root.first_mes !== undefined
      ? root.character_book
      : undefined;
  if (data || typeof root.spec === "string" || root.first_mes !== undefined) {
    if (!isObj(cardBook)) return { ok: false, failure: "not-worldbook" };
    const bookObj = cardBook as Record<string, unknown>;
    const list = Array.isArray(bookObj.entries)
      ? (bookObj.entries as unknown[])
      : isObj(bookObj.entries)
        ? Object.values(bookObj.entries as Record<string, unknown>)
        : [];
    const entries = dedupeIds(
      list.filter(isObj).map((o, i) => entryFromCharacterBook(o, i)).filter((e): e is LoreSimEntry => e !== null),
    );
    if (entries.length === 0) return { ok: false, failure: "empty" };
    return { ok: true, book: { name: str(bookObj.name) || str(data?.name ?? root.name), source: "character_book", entries } };
  }

  // 独立世界书 / 裸 character_book
  const entriesEl = root.entries;
  if (entriesEl === undefined) return { ok: false, failure: "not-worldbook" };
  const objs: Record<string, unknown>[] = Array.isArray(entriesEl)
    ? (entriesEl as unknown[]).filter(isObj)
    : isObj(entriesEl)
      ? Object.values(entriesEl as Record<string, unknown>).filter(isObj)
      : [];
  if (objs.length === 0) return { ok: false, failure: "empty" };
  // 判别字段族：条目带 keys（复数）→ character_book 形态；带 key（单数）→ world info 形态
  const looksLikeCharacterBook = objs.some((o) => Array.isArray(o.keys)) && !objs.some((o) => Array.isArray(o.key));
  const entries = dedupeIds(
    objs
      .map((o, i) => (looksLikeCharacterBook ? entryFromCharacterBook(o, i) : entryFromWorldInfo(o, i)))
      .filter((e): e is LoreSimEntry => e !== null),
  );
  if (entries.length === 0) return { ok: false, failure: "empty" };
  return {
    ok: true,
    book: { name: str(root.name), source: looksLikeCharacterBook ? "character_book" : "worldinfo", entries },
  };
}
