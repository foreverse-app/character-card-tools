/**
 * 角色卡 v1 / v2 / v3 格式转换（纯逻辑：无 React、无网络）。
 *
 * 在「原始 JSON 对象」层做结构转换——不走 card-parse 的规范化子集（那会丢字段），
 * 纪律 = 转换只改结构不改内容：
 * - v1 → v2：顶层平铺字段提升进 data 包裹（规范字段逐个提；talkativeness 收进
 *   extensions 并 clamp 0..1；alternate_greetings / tags 的字符串形态包成单元素列表）。
 *   语义对齐 App 导入链的 V1 提升行为（含「name 空兜 Unknown」）。未识别的顶层字段
 *   不静默吞——列进 ignoredTopLevel 让用户知情。
 * - v2 → v3：spec / spec_version 改写，data 全量保留（含非规范字段原样透传）；
 *   报告哪些 v3 新字段是空的（提示位，不造数据）。
 * - v3 → v2：剥除 v3 专属字段，**有内容的逐条记进 lostFields**（降级有损项），
 *   由 UI 要求用户确认后才给下载；世界书条目内容里的 V3 装饰语法（@@ 行）不动文本、
 *   只提示 v2 前端会把它当普通文字。
 *
 * 版本判定与 lib/card-parse.ts 同语义：有 data 对象 → v2/v3（spec === "chara_card_v3"
 * 才是 v3；缺 spec 的半规范卡按 v2）；否则按 v1 平铺读。
 */

export type CardSpecVersion = "v1" | "v2" | "v3";

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((e): e is string => typeof e === "string");
  if (typeof v === "string" && v.trim() !== "") return [v];
  return [];
}

/* ============================================================
 * 版本判定
 * ============================================================ */

export type DetectedCard = {
  spec: CardSpecVersion;
  /** 原始 spec 字段值（半规范卡 / v1 为 null） */
  specString: string | null;
  root: Record<string, unknown>;
};

/** V1 判定的最低证据：至少带一个 V1 规范字段（key 在场即可——`{"name":""}` 仍是卡）。
 *  没有这道门，任意 JSON 对象都会被当成「全空 V1 卡」收进转换器（错误态实测抓出）。 */
const V1_EVIDENCE_FIELDS = ["name", "description", "personality", "scenario", "first_mes", "mes_example"] as const;

export function detectCardVersion(root: unknown): DetectedCard | null {
  if (!isObj(root)) return null;
  if (isObj(root.data)) {
    const specString = typeof root.spec === "string" ? root.spec : null;
    return { spec: specString === "chara_card_v3" ? "v3" : "v2", specString, root };
  }
  if (!V1_EVIDENCE_FIELDS.some((f) => f in root)) return null;
  return { spec: "v1", specString: null, root };
}

/* ============================================================
 * 转换结果模型（结构化 machine data，双语文案由组件渲染）
 * ============================================================ */

/** v3 → v2 降级会丢的字段（有内容才列） */
export type LostField = {
  field: string;
  /** 数量型字段（assets / group_only_greetings / multilingual 语言数） */
  count?: number;
  /** 字符串型字段的内容预览（≤80 字符） */
  preview?: string;
};

export type ConvertResult = {
  sourceSpec: CardSpecVersion;
  targetSpec: CardSpecVersion;
  /** 转换后的卡对象（调用方 JSON.stringify 下载） */
  card: Record<string, unknown>;
  /** 降级丢失项（仅 v3 → v2 会非空） */
  lostFields: LostField[];
  /** 升级到 v3 后仍为空的 v3 新字段（提示位） */
  emptyV3Fields: string[];
  /** v1 提升时被忽略的顶层字段名（avatar / chat / create_date 等 ST 私有字段） */
  ignoredTopLevel: string[];
  /** 结构性提示 key（组件按 key 渲染双语文案） */
  notes: ConvertNoteKey[];
};

export type ConvertNoteKey =
  | "v1-name-defaulted" // v1 卡 name 为空，按导入惯例兜成 Unknown
  | "v1-talkativeness-moved" // talkativeness 收进 extensions
  | "book-decorators-in-v2" // v3→v2：世界书条目含 @@ 装饰语法，v2 前端当普通文本
  | "target-same-as-source"; // 目标版本与源相同（结构照样重整）

/* ============================================================
 * v1 → v2 提升
 * ============================================================ */

/** v1 提升会带走的顶层字段（对齐 App 导入链 + v1 时代真实生态） */
const V1_PROMOTED_FIELDS = new Set([
  "name",
  "description",
  "personality",
  "scenario",
  "first_mes",
  "mes_example",
  "creator_notes",
  "system_prompt",
  "post_history_instructions",
  "alternate_greetings",
  "tags",
  "creator",
  "character_version",
  "extensions",
  "talkativeness",
  "character_book",
]);

function promoteV1(root: Record<string, unknown>, notes: ConvertNoteKey[], ignored: string[]): Record<string, unknown> {
  const s = (k: string) => str(root[k]);

  let extensions = isObj(root.extensions) ? { ...root.extensions } : undefined;
  const talkRaw = root.talkativeness;
  const talkNum = typeof talkRaw === "number" ? talkRaw : typeof talkRaw === "string" ? Number(talkRaw) : NaN;
  if (Number.isFinite(talkNum)) {
    extensions = { ...(extensions ?? {}), talkativeness: Math.min(1, Math.max(0, talkNum)) };
    notes.push("v1-talkativeness-moved");
  }

  const name = s("name");
  if (name === "") notes.push("v1-name-defaulted");

  const data: Record<string, unknown> = {
    name: name === "" ? "Unknown" : name,
    description: s("description"),
    personality: s("personality"),
    scenario: s("scenario"),
    first_mes: s("first_mes"),
    mes_example: s("mes_example"),
    creator_notes: s("creator_notes"),
    system_prompt: s("system_prompt"),
    post_history_instructions: s("post_history_instructions"),
    alternate_greetings: strList(root.alternate_greetings),
    tags: strList(root.tags),
    creator: s("creator"),
    character_version: s("character_version"),
  };
  if (extensions !== undefined) data.extensions = extensions;
  // v1 时代少见但存在的顶层 character_book（半规范导出器产物）：结构透传不丢内容
  if (isObj(root.character_book)) data.character_book = root.character_book;

  for (const key of Object.keys(root)) {
    if (!V1_PROMOTED_FIELDS.has(key)) ignored.push(key);
  }

  return { spec: "chara_card_v2", spec_version: "2.0", data };
}

/* ============================================================
 * v3 专属字段
 * ============================================================ */

const V3_ONLY_DATA_FIELDS = [
  "nickname",
  "creator_notes_multilingual",
  "source",
  "group_only_greetings",
  "creation_date",
  "modification_date",
  "assets",
] as const;

function lostFieldOf(field: string, value: unknown): LostField | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    if (value.trim() === "") return null;
    return { field, preview: value.length > 80 ? `${value.slice(0, 80)}…` : value };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return { field, count: value.length };
  }
  if (isObj(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return null;
    return { field, count: keys.length };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { field, preview: String(value) };
  }
  return { field };
}

function hasDecoratorLines(data: Record<string, unknown>): boolean {
  const book = data.character_book;
  if (!isObj(book)) return false;
  const entriesRaw = book.entries;
  const entries: unknown[] = Array.isArray(entriesRaw) ? entriesRaw : isObj(entriesRaw) ? Object.values(entriesRaw) : [];
  for (const e of entries) {
    if (!isObj(e)) continue;
    const content = str(e.content);
    if (/^\s*@@/m.test(content)) return true;
  }
  return false;
}

/* ============================================================
 * 转换主入口
 * ============================================================ */

export function convertCard(detected: DetectedCard, target: "v2" | "v3"): ConvertResult {
  const notes: ConvertNoteKey[] = [];
  const ignoredTopLevel: string[] = [];
  const lostFields: LostField[] = [];
  let emptyV3Fields: string[] = [];

  if (detected.spec === (target as CardSpecVersion)) notes.push("target-same-as-source");

  // 第一步：拿到 v2/v3 形态的 { spec, spec_version, data, ...顶层其它 }
  let working: Record<string, unknown>;
  if (detected.spec === "v1") {
    working = promoteV1(detected.root, notes, ignoredTopLevel);
  } else {
    working = { ...detected.root };
  }

  const data: Record<string, unknown> = isObj(working.data) ? { ...(working.data as Record<string, unknown>) } : {};

  if (target === "v3") {
    working.spec = "chara_card_v3";
    working.spec_version = "3.0";
    // v3 新字段哪些还空着（提示，不造数据）
    emptyV3Fields = V3_ONLY_DATA_FIELDS.filter((f) => lostFieldOf(f, data[f]) === null);
    working.data = data;
  } else {
    // target v2：剥 v3 专属字段，有内容的记丢失
    for (const f of V3_ONLY_DATA_FIELDS) {
      if (f in data) {
        const lost = lostFieldOf(f, data[f]);
        if (lost) lostFields.push(lost);
        delete data[f];
      }
    }
    if ("metadata" in working) {
      const lost = lostFieldOf("metadata", working.metadata);
      if (lost) lostFields.push(lost);
      delete working.metadata;
    }
    if (hasDecoratorLines(data)) notes.push("book-decorators-in-v2");
    working.spec = "chara_card_v2";
    working.spec_version = "2.0";
    working.data = data;
  }

  return {
    sourceSpec: detected.spec,
    targetSpec: target,
    card: working,
    lostFields,
    emptyV3Fields,
    ignoredTopLevel,
    notes,
  };
}

/** 下载文件的 JSON 文本（2 空格缩进，与主流卡编辑器导出形态一致） */
export function convertResultJson(result: ConvertResult): string {
  return JSON.stringify(result.card, null, 2);
}
