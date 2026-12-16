# character-card-tools · 酒馆角色卡与世界书零依赖诊断工具库（MIT）

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](package.json)

**面向 SillyTavern 生态角色卡（`chara_card` v1 / v2 / v3 — PNG、JSON、`.charx`）、世界书与正则脚本的零依赖 TypeScript 引擎与命令行工具。**

同时支持 **Node.js（≥ 22.18）** 与 **浏览器本地运行**，零第三方依赖、零网络请求。

English → [README.md](README.md) · 免安装在线网页版（浏览器本地运行，不上传文件）：[foreverse.cn/zh/labs](https://foreverse.cn/zh/labs)

---

## 内含 5 套纯逻辑引擎

| 模块 | 功能 | 对应免费网页版 |
| :--- | :--- | :--- |
| **`src/card-parse.ts`** | 解析 PNG（`tEXt`/`iTXt`/`zTXt`，按酒馆顺序优先读 `ccv3`）、JSON（v1/v2/v3 与半规范卡）与 `.charx` 压缩包；执行导入体检（`runCheckup`），检测常驻 token 预算、死世界书词条与坏宏（如 `{{ user }}`） | [角色卡体检器](https://foreverse.cn/zh/labs/card-checkup) |
| **`src/card-convert.ts`** | `chara_card` v1 ↔ v2 ↔ v3 结构转换，降级（`v3 → v2`）时逐条列出有损丢失字段 | [格式转换器](https://foreverse.cn/zh/labs/card-convert) |
| **`src/card-diff.ts`** | 字段级行+词 Myers Diff、备选开场白对照、5 轮世界书条目智能配对与逐字段 token 增量统计 | [角色卡对比器](https://foreverse.cn/zh/labs/card-diff) |
| **`src/lore-sim.ts`** | 世界书触发模拟器：蓝灯（常驻）/ 绿灯（关键词）、带 ReDoS 守卫的正则键、次要关键词、V3 `@@` 装饰器、递归层数与预算裁剪 | [世界书触发测试](https://foreverse.cn/zh/labs/lore-trigger) |
| **`src/regex-sim.ts`** | 酒馆正则脚本解析与管线执行器，支持 placement/depth 过滤、宏展开与防灾难性回溯保护 | [正则调试器](https://foreverse.cn/zh/labs/regex-tester) |

---

## 快速上手（无需 `npm install`，Node ≥ 22.18 直接跑）

```bash
git clone https://github.com/foreverse-app/character-card-tools
cd character-card-tools

# 1. 体检 PNG / JSON / .charx 角色卡
node bin/cct.ts checkup path/to/card.png

# 2. 转换 v1/v2/v3 角色卡 JSON
node bin/cct.ts convert path/to/card.json --to v3 -o card.v3.json

# 3. 对比两版角色卡差异（含世界书条目与 token 变化）
node bin/cct.ts diff card-v1.png card-v2.png

# 4. 模拟世界书触发情况
node bin/cct.ts lore-sim path/to/worldbook-or-card.json --chat "拿起黄铜提灯" --budget 2048

# 5. 测试酒馆正则脚本管线
node bin/cct.ts regex-sim path/to/regex.json --text "你好 (OOC: 测试)" --placement ai_output
```

所有命令均支持追加 `--json` 输出结构化 JSON，方便接入 CI 质检或 Agent 流水线。

---

## 运行测试

```bash
npm test
```

---

## 相关项目

本库由 [Foreverse（新梦）](https://github.com/foreverse-app/foreverse) 的免费浏览器小工具引擎抽离并以 MIT 协议独立开源，不依赖任何客户端：

- [`foreverse-app/character-card-skills`](https://github.com/foreverse-app/character-card-skills) — 中英双语角色卡创作 Agent 技能包 + 18 张原创角色卡 + AI 味检测器
- [`foreverse-app/awesome-sillytavern-mobile`](https://github.com/foreverse-app/awesome-sillytavern-mobile) — 手机端酒馆全路线中立索引（安卓 & iOS）
- [`foreverse-app/foreverse`](https://github.com/foreverse-app/foreverse) — Foreverse 官方产品主页（Android & iOS）

## 许可

[MIT](LICENSE)
