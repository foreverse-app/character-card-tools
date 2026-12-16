/**
 * 酒馆正则脚本引擎（浏览器/Node 双跑纯逻辑，零依赖）。
 *
 * 语义真源 = App 侧 `StRegexEngine.kt`（行为对齐酒馆 extensions/regex/engine.js 子集）+
 * 脚本 JSON 解析真源 = `StRegexImport.kt`。行为金标 = `StRegexEngineTest.kt` 用例集
 * （scripts/st-sim-selftest.mts 搬代表性 case）。
 *
 * 与 App 的已知实现差异（如实记录，UI 诚实边界同步声明）：
 * - `/pattern/flags` 形态：App（Java 方言）把 flags 转 `(?ims)` inline 前缀；JS 的 RegExp 不支持
 *   inline flags —— 网页版与酒馆原生一致，把 flags 直接交给 `new RegExp(source, flags)`。
 *   i/m/s/u 透传、g 恒加（替换恒全局，对齐 Kotlin Regex.replace / 酒馆 forEach 行为）、y/d 丢弃。
 * - `$N` 引用不存在的组：按 App 语义替换为空串（JS 原生 replace 会保留字面 `$N`，这里手写替换器对齐 App）。
 * - ReDoS 防护：长度守卫（2000）+ 嵌套无界量词结构守卫与 App 相同；执行超时熔断在组件层用
 *   Web Worker 实现（本文件的同步入口无超时，供 Node 自测与守卫后的正常路径）。
 */

import { hasCatastrophicBacktracking, MAX_PATTERN_LENGTH } from "./lore-sim.ts";

/* ============================================================
 * 类型与脚本解析（对齐 StRegexImport）
 * ============================================================ */

export type RegexPlacement = "USER_INPUT" | "AI_OUTPUT" | "SLASH_COMMAND" | "WORLD_INFO" | "REASONING";

export type StRegexScript = {
  id: string;
  name: string;
  /** 原始 findRegex（保留 /pattern/flags 形态原文，编译时再归一） */
  find: string;
  replace: string;
  placement: RegexPlacement[];
  enabled: boolean;
  markdownOnly: boolean;
  promptOnly: boolean;
  minDepth: number | null;
  maxDepth: number | null;
  trimOut: string[];
  /** 原始 placement 数字里出现过 deprecated / 未支持档（0 MD_DISPLAY、4）时为 true，供 UI 解读 */
  hadUnsupportedPlacement: boolean;
};

export type RegexScriptParseOutcome =
  | { ok: true; scripts: StRegexScript[] }
  | { ok: false; failure: "bad-json" | "no-scripts" };

/** ST `regex_placement` int → 枚举（0 MD_DISPLAY deprecated → null） */
export function mapPlacement(code: number): RegexPlacement | null {
  switch (code) {
    case 1:
      return "USER_INPUT";
    case 2:
      return "AI_OUTPUT";
    case 3:
      return "SLASH_COMMAND";
    case 5:
      return "WORLD_INFO";
    case 6:
      return "REASONING";
    default:
      return null;
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function strOf(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return s === "" ? "x" : s;
}

/** 单条 ST 正则对象 → 脚本（find 为空 → null 跳过），对齐 StRegexImport.fromObject */
export function scriptFromObject(obj: Record<string, unknown>, idx: number): StRegexScript | null {
  const rawFind = strOf(obj.findRegex) ?? strOf(obj.find);
  if (rawFind === null || rawFind.trim() === "") return null;
  const name = strOf(obj.scriptName) ?? strOf(obj.name) ?? `Regex ${idx + 1}`;
  const replace = strOf(obj.replaceString) ?? strOf(obj.replace) ?? "";
  const placementNums = Array.isArray(obj.placement)
    ? (obj.placement as unknown[]).filter((n): n is number => typeof n === "number")
    : [];
  const mapped = placementNums.map(mapPlacement).filter((p): p is RegexPlacement => p !== null);
  const placement = mapped.length > 0 ? Array.from(new Set(mapped)) : (["AI_OUTPUT"] as RegexPlacement[]);
  const hadUnsupportedPlacement = placementNums.some((n) => mapPlacement(n) === null);
  const trimOut = Array.isArray(obj.trimStrings)
    ? (obj.trimStrings as unknown[]).filter((s): s is string => typeof s === "string" && s !== "")
    : [];
  const id = strOf(obj.id)?.trim() || `regex-${slug(name)}-${idx}`;
  const intOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);
  return {
    id,
    name: name.trim(),
    find: rawFind,
    replace,
    placement,
    enabled: !(obj.disabled === true),
    markdownOnly: obj.markdownOnly === true,
    promptOnly: obj.promptOnly === true,
    minDepth: intOrNull(obj.minDepth),
    maxDepth: intOrNull(obj.maxDepth),
    trimOut,
    hadUnsupportedPlacement,
  };
}

/** 解析任意 ST 正则 JSON 文本（单对象 / 数组 / {regex|scripts|regexScripts:[...]}），对齐 StRegexImport.parse */
export function parseRegexScripts(jsonText: string): RegexScriptParseOutcome {
  let root: unknown;
  try {
    root = JSON.parse(jsonText.replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, failure: "bad-json" };
  }
  let objects: Record<string, unknown>[];
  if (Array.isArray(root)) {
    objects = (root as unknown[]).filter(isObj);
  } else if (isObj(root)) {
    const container = root.regex ?? root.scripts ?? root.regexScripts;
    objects = Array.isArray(container) ? (container as unknown[]).filter(isObj) : [root];
  } else {
    return { ok: false, failure: "no-scripts" };
  }
  const scripts = objects.map((o, i) => scriptFromObject(o, i)).filter((s): s is StRegexScript => s !== null);
  if (scripts.length === 0) return { ok: false, failure: "no-scripts" };
  return { ok: true, scripts };
}

/* ============================================================
 * find 编译（JS/酒馆语义：/pattern/flags 剥离 → new RegExp(source, flags)）
 * ============================================================ */

export type CompiledFind = { source: string; flags: string };

/**
 * `/pattern/flags` → {source, flags}；裸 pattern → {source: raw, flags: "g"}。
 * flags：i/m/s/u 透传，g 恒加（替换全局），y/d 丢弃。
 */
export function normalizeFind(raw: string): CompiledFind {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("/")) {
    const lastSlash = s.lastIndexOf("/");
    if (lastSlash > 0) {
      const body = s.slice(1, lastSlash);
      const rawFlags = s.slice(lastSlash + 1);
      // 分隔符后必须是纯 flag 字符才认为是 /pattern/flags 形态（防误伤含 / 的裸 pattern）
      if (/^[gimsuyd]*$/.test(rawFlags)) {
        let flags = "g";
        for (const f of ["i", "m", "s", "u"]) if (rawFlags.includes(f)) flags += f;
        return { source: body, flags };
      }
    }
  }
  return { source: raw, flags: "g" };
}

export type FindCompileOutcome =
  | { ok: true; re: RegExp; source: string; flags: string }
  | { ok: false; reason: "too-long" | "catastrophic" | "syntax"; detail?: string };

export function compileFind(raw: string, extraFlags = ""): FindCompileOutcome {
  const { source, flags } = normalizeFind(raw);
  let mergedFlags = flags;
  for (const f of extraFlags) if (!mergedFlags.includes(f) && "imsu".includes(f)) mergedFlags += f;
  if (source.length > MAX_PATTERN_LENGTH) return { ok: false, reason: "too-long" };
  if (hasCatastrophicBacktracking(source)) return { ok: false, reason: "catastrophic" };
  try {
    return { ok: true, re: new RegExp(source, mergedFlags), source, flags: mergedFlags };
  } catch (e) {
    return { ok: false, reason: "syntax", detail: e instanceof Error ? e.message : undefined };
  }
}

/* ============================================================
 * 匹配收集（供主线程同步路径 / Node 测试；Worker 版逻辑与此逐行对齐）
 * ============================================================ */

export type MatchInfo = {
  index: number;
  match: string;
  groups: Array<string | undefined>;
  named: Record<string, string | undefined>;
};

export const MAX_MATCHES = 2000;

export function collectMatches(re: RegExp, text: string, limit = MAX_MATCHES): MatchInfo[] {
  const out: MatchInfo[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({
      index: m.index,
      match: m[0],
      groups: m.slice(1),
      named: (m.groups ?? {}) as Record<string, string | undefined>,
    });
    if (m[0] === "") re.lastIndex += 1; // 空匹配防死循环（对齐 JS 全局替换语义）
    if (out.length >= limit) break;
  }
  return out;
}

/* ============================================================
 * replaceString 组装（对齐 StRegexEngine.applyOne 三步）
 * ============================================================ */

export type RegexVarState = {
  local: Map<string, string>;
  global: Map<string, string>;
};

export function newVarState(): RegexVarState {
  return { local: new Map(), global: new Map() };
}

function isJsonArray(v: string): boolean {
  const t = v.trim();
  if (!t.startsWith("[") || !t.endsWith("]")) return false;
  try {
    return Array.isArray(JSON.parse(t));
  } catch {
    return false;
  }
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(value);
}

/** ST `add` 语义（对齐 App StVariableMap.add）：数值相加 / JSON 数组 push / 字符串拼接。返回结果值。 */
export function varAdd(store: Map<string, string>, key: string, value: string): string {
  if (key.trim() === "") return "";
  const current = store.get(key);
  const currentNumber = current !== undefined ? Number(current.trim()) : NaN;
  const increment = Number(value.trim());
  let next: string;
  if (current !== undefined && current.trim() !== "" && Number.isFinite(currentNumber) && value.trim() !== "" && Number.isFinite(increment)) {
    next = formatNumber(currentNumber + increment);
  } else if (current !== undefined && isJsonArray(current)) {
    const arr = JSON.parse(current) as unknown[];
    arr.push(value);
    next = JSON.stringify(arr);
  } else {
    next = (current ?? "") + value;
  }
  store.set(key, next);
  return next;
}

const MATCH_PLACEHOLDER = /\{\{\s*match\s*\}\}/gi;
const SIMPLE_MACRO = /(\\)?\{\{([^{}]*)\}\}/g;
const MACRO_HEADER = /^([A-Za-z][A-Za-z0-9_]*)(?:(?:::|：：)\s*([\s\S]*)|\s+([\s\S]+))?$/;
const VAR_SHORTHAND =
  /^([.$])\s*([A-Za-z](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?)\s*(?:(\?\?=|\|\|=|\+\+|--|\+=|-=|==|!=|>=|<=|>|<|=|\|\||\?\?)\s*([\s\S]*))?$/;
const MAX_MACRO_PASSES = 12;

function macroCount(raw: string): number {
  const t = raw.trim();
  if (t === "") return 1;
  const n = Number(t);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return 1;
  return Math.max(n, 0);
}

function isFalsyMacroValue(value: string): boolean {
  const n = value.trim();
  return n === "" || n.toLowerCase() === "false" || n.toLowerCase() === "off" || n === "0";
}

function compareNumbers(left: string, right: string, op: (a: number, b: number) => boolean): string {
  const a = Number(left.trim());
  const b = Number(right.trim());
  if (left.trim() === "" || right.trim() === "" || !Number.isFinite(a) || !Number.isFinite(b)) return "false";
  return String(op(a, b));
}

function splitKeyValue(raw: string): [string, string] | null {
  let idx = raw.indexOf("::");
  if (idx < 0) idx = raw.indexOf("：：");
  if (idx < 0) {
    const key = raw.trim();
    return key === "" ? null : [key, ""];
  }
  const key = raw.slice(0, idx).trim();
  if (key === "") return null;
  return [key, raw.slice(idx + 2)];
}

function resolveVariableShorthand(inner: string, state: RegexVarState): string | null {
  const m = VAR_SHORTHAND.exec(inner);
  if (!m) return null;
  const store = m[1] === "$" ? state.global : state.local;
  const key = m[2].trim();
  const op = m[3] ?? "";
  const value = m[4] ?? "";
  const get = () => store.get(key) ?? "";
  switch (op) {
    case "":
      return get();
    case "++":
      return varAdd(store, key, "1");
    case "--":
      return varAdd(store, key, "-1");
    case "+=":
      varAdd(store, key, value);
      return "";
    case "-=": {
      const n = Number(value.trim());
      if (value.trim() === "" || !Number.isFinite(n)) return null;
      varAdd(store, key, formatNumber(-n));
      return "";
    }
    case "=":
      store.set(key, value);
      return "";
    case "||": {
      const cur = get();
      return isFalsyMacroValue(cur) ? value : cur;
    }
    case "??":
      return store.has(key) ? get() : value;
    case "||=": {
      const cur = get();
      if (isFalsyMacroValue(cur)) {
        store.set(key, value);
        return value;
      }
      return cur;
    }
    case "??=": {
      if (store.has(key)) return get();
      store.set(key, value);
      return value;
    }
    case "==":
      return String(get() === value);
    case "!=":
      return String(get() !== value);
    case ">":
      return compareNumbers(get(), value, (a, b) => a > b);
    case ">=":
      return compareNumbers(get(), value, (a, b) => a >= b);
    case "<":
      return compareNumbers(get(), value, (a, b) => a < b);
    case "<=":
      return compareNumbers(get(), value, (a, b) => a <= b);
    default:
      return null;
  }
}

function resolveReplaceMacro(inner: string, state: RegexVarState): string | null {
  if (inner.trim() === "") return null;
  const shorthand = resolveVariableShorthand(inner, state);
  if (shorthand !== null) return shorthand;

  const header = MACRO_HEADER.exec(inner);
  if (!header) return null;
  const name = header[1].toLowerCase();
  const rawArgs = (header[2] ?? "") !== "" ? (header[2] ?? "") : (header[3] ?? "");

  const kv = () => splitKeyValue(rawArgs);
  switch (name) {
    case "noop":
    case "trim":
      return "";
    case "newline":
      return "\n".repeat(macroCount(rawArgs));
    case "space":
      return " ".repeat(macroCount(rawArgs));
    case "setvar": {
      const p = kv();
      if (p) state.local.set(p[0], p[1]);
      return "";
    }
    case "addvar": {
      const p = kv();
      if (p) varAdd(state.local, p[0], p[1]);
      return "";
    }
    case "incvar":
      return varAdd(state.local, rawArgs.trim(), "1");
    case "decvar":
      return varAdd(state.local, rawArgs.trim(), "-1");
    case "getvar":
      return state.local.get(rawArgs.trim()) ?? "";
    case "hasvar":
    case "varexists":
      return String(rawArgs.trim() !== "" && state.local.has(rawArgs.trim()));
    case "deletevar":
    case "flushvar":
      state.local.delete(rawArgs.trim());
      return "";
    case "setglobalvar": {
      const p = kv();
      if (p) state.global.set(p[0], p[1]);
      return "";
    }
    case "addglobalvar": {
      const p = kv();
      if (p) varAdd(state.global, p[0], p[1]);
      return "";
    }
    case "incglobalvar":
      return varAdd(state.global, rawArgs.trim(), "1");
    case "decglobalvar":
      return varAdd(state.global, rawArgs.trim(), "-1");
    case "getglobalvar":
      return state.global.get(rawArgs.trim()) ?? "";
    case "hasglobalvar":
    case "globalvarexists":
      return String(rawArgs.trim() !== "" && state.global.has(rawArgs.trim()));
    case "deleteglobalvar":
    case "flushglobalvar":
      state.global.delete(rawArgs.trim());
      return "";
    default:
      return null;
  }
}

/** replaceString 末段变量宏求值（对齐 StRegexEngine.expandReplaceMacros：{{trim}} 吃换行 + 12 pass 上限） */
export function expandReplaceMacros(raw: string, state: RegexVarState): string {
  if (!raw.includes("{{")) return raw;
  let current = raw.replace(/(?:\r?\n)*\{\{\s*trim\s*\}\}(?:\r?\n)*/gi, "");
  for (let pass = 0; pass < MAX_MACRO_PASSES; pass++) {
    let changed = false;
    current = current.replace(SIMPLE_MACRO, (whole, esc: string | undefined, inner: string) => {
      if (esc) {
        changed = true;
        return whole.slice(1);
      }
      const replacement = resolveReplaceMacro(inner.trim(), state);
      if (replacement === null) return whole;
      changed = true;
      return replacement;
    });
    if (!changed) return current;
  }
  return current;
}

function filterTrim(value: string, trims: string[]): string {
  if (trims.length === 0 || value === "") return value;
  let out = value;
  for (const t of trims) out = out.split(t).join("");
  return out;
}

/** 三步组装（对齐 applyOne 内 lambda）：$N/$<name> → {{match}} → 变量宏 */
export function buildReplacement(script: StRegexScript, m: MatchInfo, state: RegexVarState): string {
  const trims = script.trimOut.filter((t) => t !== "");
  // 第 1 步：$0-$99 数字反向引用（越界 = 空串，对齐 App）+ $<name> 命名组（不存在 = 空串）
  const numbered = script.replace.replace(/\$(\d{1,2})/g, (_whole, d: string) => {
    const idx = Number(d);
    const v = idx === 0 ? m.match : m.groups[idx - 1];
    return filterTrim(v ?? "", trims);
  });
  const named = numbered.replace(/\$<([^>]+)>/g, (_whole, key: string) => filterTrim(m.named[key] ?? "", trims));
  // 第 2 步：{{match}}（大小写不敏感，字面值不再解释 $）
  const withMatch = named.replace(MATCH_PLACEHOLDER, () => filterTrim(m.match, trims));
  // 第 3 步：变量宏
  return expandReplaceMacros(withMatch, state);
}

/* ============================================================
 * 同步执行（Node 自测 / 守卫后的主线程路径）
 * ============================================================ */

export type AppliedSegment = {
  /** 在输出文本里的位置 */
  outStart: number;
  outEnd: number;
  /** 在输入文本里的位置 */
  inStart: number;
  inEnd: number;
  replacement: string;
  matched: string;
};

export type ApplyOutcome = {
  output: string;
  matches: AppliedSegment[];
  /** 编译失败（脚本按「本次跳过」降级，output = 原文），对齐 App compileOrNull → return raw */
  compileError: FindCompileOutcome | null;
};

export function applyScriptSync(script: StRegexScript, text: string, state: RegexVarState): ApplyOutcome {
  const compiled = compileFind(script.find);
  if (!compiled.ok) return { output: text, matches: [], compileError: compiled };
  const infos = collectMatches(compiled.re, text);
  if (infos.length === 0) return { output: text, matches: [], compileError: null };
  let out = "";
  let cursor = 0;
  const applied: AppliedSegment[] = [];
  for (const m of infos) {
    out += text.slice(cursor, m.index);
    const replacement = buildReplacement(script, m, state);
    applied.push({
      outStart: out.length,
      outEnd: out.length + replacement.length,
      inStart: m.index,
      inEnd: m.index + m.match.length,
      replacement,
      matched: m.match,
    });
    out += replacement;
    cursor = m.index + m.match.length;
  }
  out += text.slice(cursor);
  return { output: out, matches: applied, compileError: null };
}

/**
 * 多脚本顺序执行（对齐 StRegexEngine.runInternal：enabled → placement → depth 过滤，按列表顺序依次跑，
 * 变量状态贯穿整个脚本列表）。
 */
export function runScriptsSync(
  raw: string,
  placement: RegexPlacement,
  scripts: StRegexScript[],
  depth = -1,
  state: RegexVarState = newVarState(),
): string {
  if (raw === "" || scripts.length === 0) return raw;
  let current = raw;
  for (const s of scripts) {
    if (!s.enabled) continue;
    if (!s.placement.includes(placement)) continue;
    if (depth >= 0) {
      if (s.minDepth !== null && depth < s.minDepth) continue;
      if (s.maxDepth !== null && depth > s.maxDepth) continue;
    }
    current = applyScriptSync(s, current, state).output;
  }
  return current;
}
