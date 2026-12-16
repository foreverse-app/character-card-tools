/**
 * 角色卡浏览器本地解析 + 体检规则引擎（纯逻辑：无 React、无网络、无落盘）。
 *
 * 行为面与 App 导入链对齐（依据 = M18 广度实测 34 个真实社区文件 + SillyTavern 1.18 源码核定）：
 * - PNG 文本 chunk：tEXt / iTXt / zTXt 三种都认；ccv3 优先于 chara（与酒馆读侧同序）。
 * - JSON：有 `data` 对象即按 V2/V3 读（社区常见「有 data 无 spec」的半规范卡，
 *   按「缺 spec 即 V1」处理会把整卡内容丢成空卡）；否则按 V1 平铺提升。
 * - 独立世界书 JSON（顶层 entries、无 spec/data/first_mes/members）识别为「不是角色卡」并给指引。
 * - 群聊导出 JSON（members 数组）同样单独识别。
 * - .charx：zip 容器，只读包内 card.json（deflate 用浏览器 DecompressionStream 解，零依赖）。
 *
 * token 估算是字符占比近似（CJK ≈ 1.6 字/token、其它 ≈ 4 字符/token），不是真分词器。
 */

/* ============================================================
 * 类型
 * ============================================================ */

export type SniffedFormat = "png" | "json" | "charx" | "unknown";
export type SpecVersion = "v1" | "v2" | "v3";

export type BookEntry = {
  name: string;
  keys: string[];
  secondaryKeys: string[];
  content: string;
  constant: boolean;
  enabled: boolean;
};

export type CharacterBook = {
  name: string;
  entries: BookEntry[];
};

export type CardData = {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMes: string;
  mesExample: string;
  creatorNotes: string;
  systemPrompt: string;
  postHistoryInstructions: string;
  alternateGreetings: string[];
  tags: string[];
  creator: string;
  characterVersion: string;
  nickname: string;
  assetsCount: number;
  groupOnlyGreetingsCount: number;
  regexScriptsCount: number;
  book: CharacterBook | null;
};

export type ParsedCard = {
  format: SniffedFormat;
  spec: SpecVersion;
  /** 原始 spec 字段（"chara_card_v3" 等）；V1 / 半规范卡为 null */
  specString: string | null;
  specVersionString: string | null;
  /** PNG 专属：实际读取的 chunk 与双 chunk 并存标记 */
  pngChunkUsed: "ccv3" | "chara" | null;
  pngHasBothChunks: boolean;
  data: CardData;
};

export type ParseFailureKind =
  | "empty-file"
  | "too-large"
  | "unsupported-file"
  | "jsonl-file"
  | "png-no-card"
  | "bad-base64"
  | "bad-json"
  | "json-not-object"
  | "worldbook-json"
  | "group-json"
  | "zip-broken"
  | "charx-no-cardjson"
  | "charx-unsupported";

export type ParseFailure = { kind: ParseFailureKind; detail?: string };

export type ParseOutcome =
  | { ok: true; format: SniffedFormat; card: ParsedCard }
  | { ok: false; format: SniffedFormat; failure: ParseFailure };

/** 单文件体积上限：超大文件直接拒绝（真实社区卡最大也就几十 MB 级 PNG） */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** 解压输出上限（zip 炸弹 / 损坏 chunk 防护，与 App 侧同量级） */
const MAX_INFLATED_BYTES = 32 * 1024 * 1024;

/* ============================================================
 * 工具
 * ============================================================ */

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/** 数组字段容错：字符串值包成单元素列表、数组内非字符串逐个跳过（对齐 App 导入器 P3-3 决议） */
function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((e): e is string => typeof e === "string");
  if (typeof v === "string" && v.trim() !== "") return [v];
  return [];
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

async function decompress(data: Uint8Array, format: "deflate" | "deflate-raw"): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  if (buf.byteLength > MAX_INFLATED_BYTES) throw new Error("inflated payload too large");
  return new Uint8Array(buf);
}

function hasDecompressionStream(): boolean {
  return typeof DecompressionStream !== "undefined";
}

/* ============================================================
 * token 估算（字符占比近似，非真分词器）
 * CJK ≈ 1.6 字/token；其它（英文/数字/标点）≈ 4 字符/token。
 * 口径注：DeepSeek 官方口径中文 ≈ 0.6 token/字 = 1.67 字/token；
 * OpenAI 系英文经验值 ≈ 4 chars/token。混合文本按两类字符分别计。
 * ============================================================ */

const CJK_RANGES: Array<[number, number]> = [
  [0x2e80, 0x9fff], // 部首/康熙/CJK 符号标点/假名/注音/统一表意
  [0xac00, 0xd7af], // 谚文音节
  [0xf900, 0xfaff], // 兼容表意
  [0xfe30, 0xfe4f], // 竖排形式
  [0xff00, 0xffef], // 全角形式
  [0x20000, 0x3ffff], // 扩展 B+
];

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    let isCjk = false;
    for (const [lo, hi] of CJK_RANGES) {
      if (cp >= lo && cp <= hi) {
        isCjk = true;
        break;
      }
    }
    if (isCjk) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk / 1.6 + other / 4);
}

/* ============================================================
 * 格式嗅探（magic bytes 优先，扩展名兜底）
 * ============================================================ */

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ZIP_SIG = [0x50, 0x4b, 0x03, 0x04];

export function sniffFormat(bytes: Uint8Array, fileName: string): SniffedFormat {
  if (bytes.length >= 8 && PNG_SIG.every((b, i) => bytes[i] === b)) return "png";
  if (bytes.length >= 4 && ZIP_SIG.every((b, i) => bytes[i] === b)) return "charx";
  const lower = fileName.toLowerCase().split("?")[0].split("#")[0];
  if (lower.endsWith(".charx")) return "charx";
  // JSON：跳过 BOM / 空白后以 { 或 [ 开头
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i += 1;
  if (i < bytes.length && (bytes[i] === 0x7b || bytes[i] === 0x5b)) return "json";
  if (lower.endsWith(".json")) return "json";
  return "unknown";
}

/* ============================================================
 * PNG：tEXt / iTXt / zTXt chunk 遍历（DataView 手写）
 * ============================================================ */

type TextChunk = { keyword: string; text: Uint8Array };

async function readPngTextChunks(bytes: Uint8Array): Promise<TextChunk[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: TextChunk[] = [];
  let pos = 8; // signature 已在嗅探时校验
  while (pos + 12 <= bytes.length) {
    const length = view.getUint32(pos, false);
    const dataPos = pos + 8;
    if (length < 0 || dataPos + length + 4 > bytes.length) break; // chunk 越界：按截断文件容错，能读多少读多少
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (type === "tEXt" || type === "iTXt" || type === "zTXt") {
      const data = bytes.subarray(dataPos, dataPos + length);
      const chunk = await parseTextChunk(type, data);
      if (chunk) out.push(chunk);
    }
    if (type === "IEND") break;
    pos = dataPos + length + 4;
  }
  return out;
}

async function parseTextChunk(type: string, data: Uint8Array): Promise<TextChunk | null> {
  const sep = data.indexOf(0);
  if (sep <= 0) return null;
  let keyword = "";
  for (let i = 0; i < sep; i++) keyword += String.fromCharCode(data[i]);
  try {
    if (type === "tEXt") {
      return { keyword, text: data.subarray(sep + 1) };
    }
    if (type === "zTXt") {
      // keyword \0 method(1) zlib-data；method 只定义了 0 = deflate
      if (sep + 2 >= data.length || data[sep + 1] !== 0) return null;
      if (!hasDecompressionStream()) return null;
      return { keyword, text: await decompress(data.subarray(sep + 2), "deflate") };
    }
    // iTXt: keyword \0 compFlag(1) compMethod(1) lang \0 translated \0 payload
    if (sep + 3 > data.length) return null;
    const compFlag = data[sep + 1];
    const compMethod = data[sep + 2];
    let p = sep + 3;
    const langEnd = data.indexOf(0, p);
    if (langEnd < 0) return null;
    p = langEnd + 1;
    const transEnd = data.indexOf(0, p);
    if (transEnd < 0) return null;
    p = transEnd + 1;
    if (p > data.length) return null;
    const payload = data.subarray(p);
    if (compFlag === 0) return { keyword, text: payload };
    if (compFlag === 1 && compMethod === 0) {
      if (!hasDecompressionStream()) return null;
      return { keyword, text: await decompress(payload, "deflate") };
    }
    return null;
  } catch {
    return null; // 损坏 chunk：silent skip（与酒馆 / App 容错哲学一致）
  }
}

/** base64 → UTF-8 字符串（chunk 里是 base64(JSON)） */
function decodeBase64Utf8(payload: Uint8Array): string {
  let ascii = "";
  for (let i = 0; i < payload.length; i++) {
    const c = payload[i];
    // 剔除空白（部分导出器给 base64 换行）
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
    ascii += String.fromCharCode(c);
  }
  const bin = atob(ascii); // 非法 base64 会抛 → 上层归为 bad-base64
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return utf8Decode(bytes);
}

/* ============================================================
 * charx：zip 目录解析（EOCD → central directory → card.json）
 * ============================================================ */

async function extractCharxCardJson(bytes: Uint8Array): Promise<{ json: string } | { failure: ParseFailure }> {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // 1) 从尾部找 EOCD（End of Central Directory，签名 PK\x05\x06；注释区最长 65535）
    let eocd = -1;
    const scanFloor = Math.max(0, bytes.length - 22 - 65535);
    for (let i = bytes.length - 22; i >= scanFloor; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return { failure: { kind: "zip-broken", detail: "no end-of-central-directory record" } };
    const entryCount = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffsetStated = view.getUint32(eocd + 16, true);
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffsetStated === 0xffffffff) {
      return { failure: { kind: "charx-unsupported", detail: "zip64" } };
    }
    const cdStart = eocd - cdSize;
    if (cdStart < 0) return { failure: { kind: "zip-broken", detail: "central directory out of range" } };
    // 自解压/前缀容错：目录内偏移按「实际目录位置 − 声明偏移」平移
    const base = cdStart - cdOffsetStated;

    // 2) 遍历 central directory 找 card.json
    let p = cdStart;
    let found: { method: number; compSize: number; uncompSize: number; localOffset: number } | null = null;
    for (let i = 0; i < entryCount; i++) {
      if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) break;
      const method = view.getUint16(p + 10, true);
      const compSize = view.getUint32(p + 20, true);
      const uncompSize = view.getUint32(p + 24, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const localOffset = view.getUint32(p + 42, true);
      const name = utf8Decode(bytes.subarray(p + 46, p + 46 + nameLen));
      if (name.replace(/^\/+/, "") === "card.json") {
        found = { method, compSize, uncompSize, localOffset };
        break;
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (!found) return { failure: { kind: "charx-no-cardjson" } };
    if (found.uncompSize > MAX_INFLATED_BYTES) {
      return { failure: { kind: "zip-broken", detail: "card.json too large" } };
    }

    // 3) 定位 local file header，取压缩数据
    const lh = base + found.localOffset;
    if (lh < 0 || lh + 30 > bytes.length || view.getUint32(lh, true) !== 0x04034b50) {
      return { failure: { kind: "zip-broken", detail: "bad local header" } };
    }
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    if (dataStart + found.compSize > bytes.length) {
      return { failure: { kind: "zip-broken", detail: "entry data out of range" } };
    }
    const comp = bytes.subarray(dataStart, dataStart + found.compSize);

    if (found.method === 0) return { json: utf8Decode(comp) };
    if (found.method === 8) {
      if (!hasDecompressionStream()) return { failure: { kind: "charx-unsupported", detail: "no DecompressionStream" } };
      const inflated = await decompress(comp, "deflate-raw");
      return { json: utf8Decode(inflated) };
    }
    return { failure: { kind: "charx-unsupported", detail: `compression method ${found.method}` } };
  } catch (e) {
    return { failure: { kind: "zip-broken", detail: e instanceof Error ? e.message : undefined } };
  }
}

/* ============================================================
 * JSON → 规范化卡（V1 平铺提升 / V2 / V3）
 * ============================================================ */

function normalizeBook(raw: unknown): CharacterBook | null {
  if (!isObj(raw)) return null;
  const entriesRaw = raw.entries;
  let list: unknown[] = [];
  if (Array.isArray(entriesRaw)) list = entriesRaw;
  else if (isObj(entriesRaw)) list = Object.values(entriesRaw);
  const entries: BookEntry[] = [];
  for (const e of list) {
    if (!isObj(e)) continue;
    entries.push({
      name: str(e.name) || str(e.comment),
      keys: strList(e.keys ?? e.key),
      secondaryKeys: strList(e.secondary_keys ?? e.keysecondary),
      content: str(e.content),
      constant: e.constant === true,
      // character_book 规范用 enabled；酒馆原生 World Info 导出用 disable（语义相反）
      enabled: e.enabled !== false && e.disable !== true,
    });
  }
  return { name: str(raw.name), entries };
}

function countRegexScripts(extensions: unknown): number {
  if (!isObj(extensions)) return 0;
  const scripts = extensions.regex_scripts;
  return Array.isArray(scripts) ? scripts.length : 0;
}

function normalizeData(d: Record<string, unknown>): CardData {
  const assets = d.assets;
  const gog = d.group_only_greetings;
  return {
    name: str(d.name),
    description: str(d.description),
    personality: str(d.personality),
    scenario: str(d.scenario),
    firstMes: str(d.first_mes),
    mesExample: str(d.mes_example),
    creatorNotes: str(d.creator_notes),
    systemPrompt: str(d.system_prompt),
    postHistoryInstructions: str(d.post_history_instructions),
    alternateGreetings: strList(d.alternate_greetings),
    tags: strList(d.tags),
    creator: str(d.creator),
    characterVersion: str(d.character_version),
    nickname: str(d.nickname),
    assetsCount: Array.isArray(assets) ? assets.length : 0,
    groupOnlyGreetingsCount: Array.isArray(gog) ? gog.length : 0,
    regexScriptsCount: countRegexScripts(d.extensions),
    book: normalizeBook(d.character_book),
  };
}

function parseCardJson(
  text: string,
  format: SniffedFormat,
  pngChunkUsed: "ccv3" | "chara" | null = null,
  pngHasBothChunks = false,
): ParseOutcome {
  let root: unknown;
  try {
    root = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    return { ok: false, format, failure: { kind: "bad-json", detail: e instanceof Error ? e.message : undefined } };
  }
  if (!isObj(root)) {
    return { ok: false, format, failure: { kind: "json-not-object" } };
  }

  const hasSpec = typeof root.spec === "string";
  const hasDataObj = isObj(root.data);

  // 独立世界书 / 群聊导出识别（只对裸 JSON 有意义，PNG/charx 里不会出现）
  if (!hasSpec && !hasDataObj) {
    if (root.entries !== undefined && root.first_mes === undefined && root.members === undefined) {
      return { ok: false, format, failure: { kind: "worldbook-json" } };
    }
    if (Array.isArray(root.members)) {
      return { ok: false, format, failure: { kind: "group-json" } };
    }
  }

  if (hasDataObj) {
    const specString = hasSpec ? (root.spec as string) : null;
    const spec: SpecVersion = specString === "chara_card_v3" ? "v3" : "v2";
    return {
      ok: true,
      format,
      card: {
        format,
        spec,
        specString,
        specVersionString: typeof root.spec_version === "string" ? root.spec_version : null,
        pngChunkUsed,
        pngHasBothChunks,
        data: normalizeData(root.data as Record<string, unknown>),
      },
    };
  }

  // V1 平铺老卡：字段在顶层
  return {
    ok: true,
    format,
    card: {
      format,
      spec: "v1",
      specString: null,
      specVersionString: null,
      pngChunkUsed,
      pngHasBothChunks,
      data: normalizeData(root),
    },
  };
}

/* ============================================================
 * 总入口
 * ============================================================ */

export async function parseCardFile(bytes: Uint8Array, fileName: string): Promise<ParseOutcome> {
  if (bytes.length === 0) return { ok: false, format: "unknown", failure: { kind: "empty-file" } };
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".jsonl")) {
    return { ok: false, format: "unknown", failure: { kind: "jsonl-file" } };
  }
  const format = sniffFormat(bytes, fileName);

  if (format === "png") {
    const chunks = await readPngTextChunks(bytes);
    const ccv3 = chunks.find((c) => c.keyword.toLowerCase() === "ccv3");
    const chara = chunks.find((c) => c.keyword.toLowerCase() === "chara");
    if (!ccv3 && !chara) {
      const seen = chunks.map((c) => c.keyword).filter(Boolean);
      return {
        ok: false,
        format,
        failure: { kind: "png-no-card", detail: seen.length ? seen.slice(0, 6).join(", ") : undefined },
      };
    }
    const used = ccv3 ?? chara!;
    let json: string;
    try {
      json = decodeBase64Utf8(used.text);
    } catch {
      return { ok: false, format, failure: { kind: "bad-base64" } };
    }
    return parseCardJson(json, format, ccv3 ? "ccv3" : "chara", Boolean(ccv3 && chara));
  }

  if (format === "charx") {
    const extracted = await extractCharxCardJson(bytes);
    if ("failure" in extracted) return { ok: false, format, failure: extracted.failure };
    return parseCardJson(extracted.json, format);
  }

  if (format === "json") {
    return parseCardJson(utf8Decode(bytes), format);
  }

  return { ok: false, format: "unknown", failure: { kind: "unsupported-file" } };
}

/* ============================================================
 * 体检规则引擎
 * 每条 finding 由组件按 locale 渲染成「是什么 / 为什么要紧 / 怎么修」三段。
 * ============================================================ */

export type FindingLevel = "ok" | "warn" | "bad";
export type FindingGroup = "required" | "tokens" | "book" | "pitfalls";

export type Finding = {
  id: string;
  level: FindingLevel;
  group: FindingGroup;
  params: Record<string, string | number>;
};

export type TokenRow = {
  field: "description" | "personality" | "scenario" | "first_mes" | "mes_example";
  tokens: number;
  permanent: boolean;
};

export type Checkup = {
  findings: Finding[];
  tokenRows: TokenRow[];
  /** description + personality + scenario：每轮请求都进上下文的合计 */
  permanentTokens: number;
  /** 世界书 constant 且 enabled 条目的内容 token 合计（同样每轮都进） */
  constantBookTokens: number;
  counts: { ok: number; warn: number; bad: number };
};

/** 宏空格变体：{{ user }} / {{user }} / {{ char}} 这类不会被酒馆系展开，会原样漏进聊天 */
const BROKEN_MACRO_RE = /\{\{\s+(?:user|char)\s*\}\}|\{\{(?:user|char)\s+\}\}/gi;

export function runCheckup(card: ParsedCard): Checkup {
  const d = card.data;
  const findings: Finding[] = [];
  const push = (id: string, level: FindingLevel, group: FindingGroup, params: Record<string, string | number> = {}) =>
    findings.push({ id, level, group, params });

  /* —— 必填字段 —— */
  if (d.name.trim() === "") push("req-name", "bad", "required");
  else push("req-name", "ok", "required", { name: d.name.trim() });

  if (d.description.trim() === "") push("req-desc", "bad", "required");
  else push("req-desc", "ok", "required");

  if (d.firstMes.trim() === "") {
    if (d.alternateGreetings.length > 0) {
      push("req-first-mes-alt", "warn", "required", { alt: d.alternateGreetings.length });
    } else {
      push("req-first-mes", "bad", "required");
    }
  } else {
    push("req-first-mes", "ok", "required");
  }

  /* —— token 占用 —— */
  const tokenRows: TokenRow[] = [
    { field: "description", tokens: estimateTokens(d.description), permanent: true },
    { field: "personality", tokens: estimateTokens(d.personality), permanent: true },
    { field: "scenario", tokens: estimateTokens(d.scenario), permanent: true },
    { field: "first_mes", tokens: estimateTokens(d.firstMes), permanent: false },
    { field: "mes_example", tokens: estimateTokens(d.mesExample), permanent: false },
  ];
  const permanentTokens = tokenRows.filter((r) => r.permanent).reduce((s, r) => s + r.tokens, 0);

  const constantBookTokens = (d.book?.entries ?? [])
    .filter((e) => e.constant && e.enabled)
    .reduce((s, e) => s + estimateTokens(e.content), 0);

  if (permanentTokens > 4000) push("tok-permanent", "bad", "tokens", { tokens: permanentTokens });
  else if (permanentTokens > 2000) push("tok-permanent", "warn", "tokens", { tokens: permanentTokens });
  else push("tok-permanent", "ok", "tokens", { tokens: permanentTokens });

  const fmTokens = tokenRows[3].tokens;
  if (fmTokens > 3000) push("tok-first-mes-huge", "warn", "tokens", { tokens: fmTokens });

  const exTokens = tokenRows[4].tokens;
  if (exTokens > 2000) push("tok-mes-example-large", "warn", "tokens", { tokens: exTokens });

  if (constantBookTokens > 1500) push("tok-book-constant", "warn", "tokens", { tokens: constantBookTokens });

  /* —— 世界书 —— */
  if (d.book) {
    const entries = d.book.entries;
    const constant = entries.filter((e) => e.constant && e.enabled).length;
    const disabled = entries.filter((e) => !e.enabled).length;
    push("book-stats", "ok", "book", { entries: entries.length, constant, disabled });

    const dead = entries.filter((e) => e.enabled && !e.constant && e.keys.length === 0);
    if (dead.length > 0) {
      const names = dead
        .map((e, i) => e.name.trim() || e.content.trim().slice(0, 16) || `#${i + 1}`)
        .slice(0, 5)
        .join(" / ");
      push("book-dead", "bad", "book", { count: dead.length, names });
    } else if (entries.length > 0) {
      push("book-dead-none", "ok", "book");
    }
  } else {
    push("book-none", "ok", "book");
  }

  /* —— 常见坑 —— */
  const macroFields: Array<[string, string]> = [
    ["first_mes", d.firstMes],
    ["description", d.description],
    ["personality", d.personality],
    ["scenario", d.scenario],
    ["mes_example", d.mesExample],
    ["alternate_greetings", d.alternateGreetings.join("\n")],
  ];
  let brokenMacroCount = 0;
  let brokenSample = "";
  const brokenIn: string[] = [];
  for (const [field, text] of macroFields) {
    const matches = text.match(BROKEN_MACRO_RE);
    if (matches && matches.length > 0) {
      brokenMacroCount += matches.length;
      if (!brokenSample) brokenSample = matches[0];
      brokenIn.push(field);
    }
  }
  if (brokenMacroCount > 0) {
    push("pit-macro", "warn", "pitfalls", { count: brokenMacroCount, sample: brokenSample, fields: brokenIn.join(", ") });
  } else {
    push("pit-macro", "ok", "pitfalls");
  }

  push("pit-alt", "ok", "pitfalls", { count: d.alternateGreetings.length });

  if (d.mesExample.trim() !== "") {
    if (d.mesExample.includes("<START>")) push("pit-start", "ok", "pitfalls");
    else push("pit-start", "warn", "pitfalls");
  }

  if (card.spec === "v1") push("pit-v1", "ok", "pitfalls");
  if (card.spec !== "v1" && card.specString === null) push("pit-no-spec", "ok", "pitfalls");
  if (card.pngHasBothChunks) push("pit-both-chunks", "ok", "pitfalls");
  if (d.nickname.trim() !== "") push("pit-nickname", "ok", "pitfalls", { nickname: d.nickname.trim() });
  if (d.assetsCount > 0) push("pit-assets", "ok", "pitfalls", { count: d.assetsCount, container: card.format });
  if (d.regexScriptsCount > 0) push("pit-regex", "ok", "pitfalls", { count: d.regexScriptsCount });

  const counts = {
    ok: findings.filter((f) => f.level === "ok").length,
    warn: findings.filter((f) => f.level === "warn").length,
    bad: findings.filter((f) => f.level === "bad").length,
  };

  return { findings, tokenRows, permanentTokens, constantBookTokens, counts };
}
