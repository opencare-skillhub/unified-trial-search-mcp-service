# v0.5 P0 + P1 分模块测试与全量一致性验证报告

- **测试日期**：2026-12-19
- **分支**：`feat/v0.5-p0-p1-channel-upgrade`（基线 `main` `a075b46` / Unified `0.4.0`）
- **测试环境**：macOS，Node `v24.23.0`（用于 ABI 诊断回归与单测） & Node `v22.19.0`（用于 CTV 原生模块全量实测），Python `3.15.2`

---

## 一、自动化回归汇总

| 检查项 | 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `npm run typecheck` | ✅ 0 错误 |
| 编译与可执行位 | `npm run build` | ✅ 通过 |
| 封闭注册表不变量守卫 | `node scripts/check-closed-registry.mjs` | ✅ 通过（`7 tools, 9 sources`，无任何禁止字段名） |
| 全量单测（含真实 ChiCTR 语料） | `UNIFIED_TRIAL_TEST_CHICTR_CORPUS=... npm test` | ✅ **88 / 88 通过**（0 失败、0 跳过，3 轮连跑全绿） |
| CenterWatch Python CLI 单测 | `PYTHONPATH=tools/centerwatch-cli python3 -m unittest discover -s tools/centerwatch-cli/tests -v` | ✅ 5 通过、1 可选在线跳过 |
| `doctor` 诊断（Node 24） | `node dist/src/cli/main.js doctor --sources ctv` | ✅ 精准拦截 `SET / UPSTREAM_NATIVE_ABI_MISMATCH`（ABI 127 vs 137） |
| `doctor` 诊断（Node 22） | `node@22 dist/src/cli/main.js doctor` | ✅ 退出码 **0**，全部 **9 个来源 `OK`** |

---

## 二、分模块测试与实测记录

### 模块 1：P0 核心类型、规范化与大中华口径（`types.ts` / `normalizer.ts` / `orchestrator.ts` / `schemas.ts`）
- **覆盖内容**：
  - `CanonicalTrialRecord` / `RawSourceRecord` 新增并白名单透传 `protocolNumbers`、`acceptsHealthyVolunteers`、`sites`、`briefSummary`、`armGroupDescriptions`、`eligibilityCriteria`、`inclusionCriteria`、`exclusionCriteria`、`aliases`、`isChina`。
  - `CanonicalQuery` 新增 `updatedFrom`、`updatedTo`、`pageCursor`（避开 CI `token` 禁用词）、`fieldSet`、`basketRecall`、`lat`、`lon`、`distance`、`remote`。
  - `isGreaterChinaCountry()` / `hasGreaterChinaLocation()` 覆盖大陆与港澳台；`normalizeProtocolNumber()` 去除空白/连字符/大写且要求长度 ≥ 4；`splitEligibilityCriteria()` 与 `hasPositiveEligibilityMatch()` 防排除标准与否定词误收。
  - `orchestrator.ts` 统一 `completeness.rowsReturned = rows`（实际返回条数），彻底消除 `200/842` 被误报为返回 `842` 的问题。
- **单测结果**：`M1 normalizer` 2 项测试全通过。

### 模块 2：ClinicalTrials.gov 官方 API v2（`src/adapters/ctgov.ts`）
- **在线一致性对照**（`condition="Pancreatic Cancer"`，`updatedFrom=2026-11-19`，`updatedTo=2026-12-19`，`limit=40`）：

| 模式 | 返回条数 / 上游总数 | `rowsReturned` | 耗时 | 与 `full` 登记号差异 | 关键验证 |
|---|---:|---:|---:|---:|---|
| `fieldSet=full` | 40 / 221 | 40 | 1,254 ms | 基准 | — |
| `fieldSet=list` | 40 / 221 | 40 | **499 ms** | **0** | 耗时降 ~60%，返回 `nextCursor` |
| `fieldSet=screening` | 40 / 221 | 40 | **363 ms** | **0** | 40/40 均含 `briefSummary` |

- **大中华设点实测**（6 个月窗口 `2026-06-19 ~ 2026-12-19`）：
  - 仅大陆 `country="China"`：146 条
  - 大中华 `isChina=true`（`AREA[LocationCountry]("China" OR "Hong Kong" OR "Taiwan" OR "Macau" OR "Macao")`）：**157 条**（净增 **+11 条**港澳台设点试验）。
- **三路篮子召回实测**（`basketRecall=true`，1 个月窗口，`limit=60`）：
  - `cond` 60/221 ∪ `term` 60/276 ∪ `AREA[EligibilityCriteria/ArmGroupDescription/BriefSummary]` 60/147 → 去重并集 **88 条**，并自动过滤 **10 条**仅在排除/否定语境中出现目标词的记录。
- **专项实证用例**：
  - `NCT05382559`（ASP3082）：完整解析 **11 条 `armGroupDescriptions`**。
  - `NCT07705919`：在线实测发生官方别名重定向，主登记号解析为 `NCT06173310`，记录 `aliases: ["NCT07705919"]` 并附带警告。

### 模块 3：国内两库加固（`src/adapters/chinadrugtrials.ts` / `src/adapters/chictr-online.ts`）
- **CDE（`chinadrugtrials.ts`）**：
  - 修复 `rowsReturned` 误用 `totalRecords`（实测 `1/842` 返回 `rowsReturned=1, upstreamReportedTotal=842`）。
  - 拆解 `getDetail()` 中 `if (detail.fields['试验专业题目'])` 错误包裹，正式映射 `首次公示信息日期`（只入 `dates.registered`，不污染 `dates.updated`）、`试验方案编号`、`试验分期`、`试验状态`、`健康受试者`、`入选/排除标准`、`研究中心` 与 `isChina: true`。
  - 验证瞬态 HTTP 404 重试：首次命中缓存 ID 返回 404 时自动淘汰缓存、重新查列表并二次请求 200 成功。
  - 新增 `prescreenDomesticCandidate()` 列表预筛工具，准确识别健康受试者与 BE 试验。
- **ChiCTR（`chictr-online.ts`）**：
  - 修复 `rowsReturned` 语义；新增 `isChictr405Blocked()`，拦截 3 类真实 405 阻断正文并返回 `DENIED / CHICTR_WAF_405_BLOCKED`。

### 模块 4：Veeva CTV 常驻进程池 + CenterWatch 独立按需适配器
- **Veeva CTV（`mcp-transport.ts` + `ctv.ts`）**，实测本地 1,435 条索引（`condition="Breast Cancer", limit=20`）：

| 场景 | 匹配总数 / 返回条数 | 耗时 | 与一次性基线 ID 差异 |
|---|---:|---:|---:|
| 一次性子进程（`UNIFIED_TRIAL_CTV_PERSISTENT=0`） | 147 / 20 | 3,431 ms | 基准 |
| 常驻进程冷启动（第 1 次） | 147 / 20 | 3,137 ms | 0 |
| 常驻进程热查询（连续 4 次） | 147 / 20 | **4 / 3 / 3 / 4 ms** | **0** |
| 中文 `keyword="乳腺癌"` + 英文 `condition="Breast Cancer"` | **147 / 20** | 4 ms | **0**（不再压成 0 命中） |

- **CenterWatch（`src/adapters/centerwatch.ts`）**：
  - 设为独立按需源（`enabledByDefault: false`），默认全量检索自动跳过；显式传入 `sourceIds: ["centerwatch"]` 时可正常查询。
  - 在线实测：`keyword="pancreatic cancer", status=["RECRUITING"], limit=5` 耗时 **1,488 ms**，返回 `5 / 949`（`rowsReturned=5`）；`detail NCT05547074` 正常解析研究中心坐标、拆分入选标准与 `isChina=true`。
  - 跨源合并验证：与 `ctgov` 共享 `NCT` 时合并为 1 条主记录不重复计数，无 NCT 的专有 `CTLS` 记录独立保留。

---

## 三、实测中发现并当场修复的缺陷

1. **Node 24 运行 `ctv-mcp-server`（Node 22 编译）原生 ABI 报错被压成 `UNKNOWN`**：
   - **现象**：首次整体一致性测试在 Node `v24.23.0` 上触发 `AdapterError: search_studies 上游返回错误：UNKNOWN`，`doctor` 此前也误报 `OK`。
   - **根因**：上游 `ctv-mcp-server` 捕获 `better-sqlite3` 的 `ERR_DLOPEN_FAILED (NODE_MODULE_VERSION 127 vs 137)` 后只返回 `UNKNOWN_ERROR`，原 `mcp-transport.ts` 未读取子进程 `stderr`，`ctv.ts` `getStatus()` 也未做原生模块 ABI 探针。
   - **修复**：在 `src/core/mcp-transport.ts` 增加 4 KB `stderr` 环形缓冲并识别 ABI 报错；在 `src/adapters/ctv.ts` 增加轻量 `:memory:` ABI 探针，同时在 `doctor` 和检索 `UNKNOWN_ERROR` 回退路径中精准上报 `NEEDS_SETUP / UPSTREAM_NATIVE_ABI_MISMATCH` 与可复制修复命令。
2. **`URLSearchParams` 空格编码导致旧单测断言写法不匹配**：
   - **修复**：统一改用 `new URL(...).searchParams.get('filter.advanced')` 校验大中华 `AREA[LocationCountry]` 查询参数。

---

## 四、整体端到端协调器实测结果

在 Node `v22.19.0` 下执行默认 `orchestrator.search({ condition: "Pancreatic Cancer", fieldSet: "list", limit: 10 })`：
- **默认来源编排**：运行 8 个默认启用来源，**`centerwatch` 默认跳过**（不增加默认耗时）。
- **核心通道**：`ctgov` 返回 `10 / 5,170`（`1,053 ms`，`indexOrArchiveOnly: false`）、`ctv` 常驻热查询 `10 / 110`（**`10 ms`**）、`research_cancer_snapshots` `10 / 53`（`53 ms`）。
- **跨源去重**：30 条原始命中按确认登记号自动去重合并为 **29 条规范记录**（1 处跨源重叠可审计）。
- **诚实终态**：`chictr_online` 报 `NEEDS_SETUP`、`ictrp` 报 `TIMEOUT`，均未折算为 `NO_RESULTS`。
