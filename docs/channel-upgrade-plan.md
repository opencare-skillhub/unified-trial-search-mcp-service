# Unified Trial Search 渠道升级计划

2026-12-19（修订版）· 技术评估与实施建议 · 基线 Unified 0.4.0（4dfb92f） / Monitor 1.10.0（公开源码 62f25aa）· 融合全胰腺癌三渠道回补与第三方快照对账实证

**优先让检索与同步分开运行。** 用户查看已收录记录时，直接查索引。新记录发现、补详情、发现旧记录变更各有独立进度。保留 Unified 的 MCP 入口与来源状态，允许单机独立运行，也允许已有 Monitor 用户把它接为只读数据源。

> 第一批交付同时解决三个问题。NCT 支持连续取页，CDE 和 ChiCTR 的列表能保存并按需补全，Veeva 的查询进程可复用。去重先收集证据，再开放自动归并。CenterWatch 从第一批起按独立模块接入，不与 Veeva 共用一套抓取逻辑。

## 01　先确认快在哪里

### 用户查询已有数据

对已部署的 Monitor 执行 9 次只读 GET。胰腺癌专题 pc，每页 20 条，按表中顺序连续访问 /api/trials。下表是从请求端观测的总时间，含网络。只读健康检查返回 1.10.0、schema 20。没有清缓存、重启服务或发起同步。

| 来源 | 第一次 | 第二次 | 第三次 | 接口匹配条数 |
|---|---:|---:|---:|---:|
| CDE / CTR | 1,514 ms | 78 ms | 62 ms | 10 |
| ChiCTR | 65 ms | 220 ms | 95 ms | 8 |
| NCT | 90 ms | 83 ms | 269 ms | 1,195 |

默认查询按疾病专题缓存整理过的记录，再按来源筛选。首个 CTR 请求有可能为后续两个库准备了缓存，不能据此断定 CTR 的网络采集更慢。自定义关键词走另一路径。/api/search 还会缓存已排序的完整匹配集，翻页时切片。CTR、ChiCTR 单独的在线适配接口有 300 秒缓存及串行访问限制，和上表的本地查询是两条路径。[查询实现](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/server/app.py#L1904-L2120)

### 同步和补全

| 渠道 | 现场证据 | 解释 |
|---|---|---|
| NCT | 12 月 18 日会话报告，6 月以来 1,030 条约 19 秒；从 1 月起另一轮 28.25 秒，对应库存 1,495 条 | 两个窗口重叠。后者未在 runs 中找到等价的逐批计数，不能作为净新增速度或全库下载速度。 |
| CDE | 会话中 26 页与 10 个详情的单批耗时 73.83 秒。另查到独立的 run 6，10:27:35 至 10:38:25 | 后者 650 秒，200 条中 199 未变、1 更新、0 新增。少抓无变化详情比单纯提高并发更有价值。 |
| ChiCTR | 会话记录约 160 秒发现 392 条后中止。当时队列尚未补正文。本次 runs 接口未列出该次运行 | 发现量、详情成功量和可检索量分别报告。不得据此推算全量详情耗时。 |
| 国内两库 | 12 月 18 日最终会话汇报按胰腺癌关键词补齐 14 条，CDE 6、ChiCTR 8 | 早期队列估计为 7+7，优先采用最终汇报并保留差异。今天接口的 10+8 是当前专题口径。 |

NCT 的优势来自上游筛选、列表直接包含丰富字段、沿 nextPageToken 顺序取页，默认每页 100、页间等待 0.3 秒。Monitor 将页结果汇集后逐条本地处理。其国内库走最近登记列表、已见 ID 水位、详情队列和单独复查。两个 discover_new 中的 since 仅记录日志，无法证明国内库覆盖了指定日期区间。[NCT](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/collectors/clinicaltrials.py#L137-L222) · [CDE](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/collectors/chinadrugtrials.py#L882-L1039) · [ChiCTR](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/collectors/chictr.py#L907-L1060)

## 02　针对 Unified 的对照实测

### NCT　优先减少每页字段

同一组乳腺癌干预研究条件，最后更新日 2026-09-19 至 12-19，每页 200，页间等待 0.3 秒，按游标取 200 + 200 + 129 条。两次成功运行均与此前官方 API 快照逐一比对，NCT 编号集合差异为零。耗时包括请求、解析、页间等待，不含详情补查、归并和入库。

| 响应 | 解析前正文合计 | 墙钟时间 | 覆盖 |
|---|---:|---:|---:|
| 完整字段，客户端允许压缩 | 24,155,190 字节 | 26.96 秒 | 529 / 529 |
| 列表必要字段 | 1,393,171 字节 | 6.94 秒 | 529 / 529 |

两者均为客户端收到并解码后的正文大小。精简后正文约减少 94%，本次耗时减少约 74%。完整响应另一次尝试遇到 24 秒单页超时。两次成功请求的压缩配置和网络时刻不同，不能把全部差异归因于字段裁剪。原先分 8 个日期段的适配器耗时之和 14.365 秒，存在并行，不能当作端到端耗时。

实测列表字段为 NCTId、BriefTitle、Condition、InterventionName、OverallStatus、Phase、LastUpdatePostDate、StudyFirstPostDate、OrgStudyId、LocationCountry。生产版需按任务追加 InterventionType、LeadSponsorName、SecondaryId 等字段并重测。**检索编号一致只证明候选覆盖一致**，临床筛选、联系中心和入排标准仍须详情。

#### NCT 篮子试验召回、字段分层与大中华设点实测（全胰腺癌 6 个月窗口）

在 2026-06-19 至 2026-12-19 的胰腺癌全分型回补及与第三方 5,355 条快照对账中，确认单靠 `query.cond` 与精简列表字段存在四处系统性缺口：

| 维度 | 仅按原设计（单路 `query.cond` / 列表字段） | 实测修正方案 | 实证结果 |
|---|---|---|---|
| 篮子试验召回 | 965 条候选，漏收疾病字段写为 `Solid Tumor` 的多瘤种篮子试验 | 合并三路：`query.cond`（965）∪ `query.term`（1,020）∪ `AREA[EligibilityCriteria / ArmGroupDescription / BriefSummary]`（1,013） | 并集 **1,230 条**；其中 `NCT07070232`、`NCT06384352` 连 `query.term` 都搜不到，仅靠 `AREA[EligibilityCriteria]` 才召回 |
| 分组/摘要队列判定 | 列表字段未抓 `ArmGroupDescription / BriefSummary / EligibilityCriteria`，漏收仅在分组说明写明 PDAC 的 **ASP3082（`NCT05382559`）** | 区分“轻量列表字段集”与“筛选字段集（含分组说明、简要/详细摘要、入排标准）”，缓存记录带 `schema_ver`，字段升级自动触发全窗回补 | 最终收录 1,066 条；同索引二次复跑增量差异为 **0** |
| 时间过滤与别名 | 当前 `ctgov.ts` 仅支持 `AREA[StartDate]`，不支持 `LastUpdatePostDate`；未处理重定向别名 | 补齐 `AREA[LastUpdatePostDate]` 增量窗，并在解析层记录 `orgStudyId` 与别名重定向（实测 `NCT07705919` 在官网重定向至 `NCT06173310`） | 消除同试验异号假漏报 |
| 中国设点（`isChina`） | 当前 `ctgov.ts` 将 `isChina: true` 硬编码为 `query.locn=China`，漏掉港澳台 | `isChina` 统一采用**大中华口径**（`China` / `Hong Kong` / `Macau` / `Macao` / `Taiwan`）；`ctgov.ts` 改用 `filter.advanced` 的 `AREA[LocationCountry]("China" OR "Hong Kong" OR "Taiwan" OR "Macau" OR "Macao")`（与日期条件 `AND` 组合），并在 `normalizer.ts` 统一国家归一化口径 | 近 6 个月胰腺癌 NCT 中补回 **35 条**仅列港澳台的中国设点研究 |

此外，资格与摘要全文匹配必须先在 `Exclusion Criteria / 排除标准` 处切分，并对匹配行做否定语义过滤（如 `excluding / no history of / 排除`），同时容错英文变体（如 `pancreatic duct adenocarcinoma` 与 `ductal` 并存，修复 `NCT07296341` 漏收）。

#### 国内两库基线回补、预筛与 WAF 节奏实测

对比 Monitor 胰腺癌专题本地库（CDE 10 条、ChiCTR 8 条，其中 ChiCTR 9–12 月中旬完全空白）与全窗口官网逐条核验回补，得出四条工程结论：

1. **Monitor 本地国内库不可直接充当增量基线**：其国内采集受 WAF 与单批预算（`enrich_batch_size=200`）约束，未完成某病种历史全量回补前，不能以“已存在不重拉”跳过历史区间。
2. **列表/种子阶段前置过滤收益显著**：利用列表页标题、适应症和健康受试者/生物等效性信号，在拉取详情前剔除明显良性胰腺炎、糖尿病、健康人 BE 及非目标瘤种，使 CDE 详情请求从 237 条降至 **78 条**（耗时 ~6.7 分钟），ChiCTR 从 226 条降至 **126 条**（耗时 ~19 分钟），两库并行全程 **0 次 WAF 熔断、0 失败**，最终官网核验产出 **CDE 27 条、ChiCTR 81 条**，国内招募状态“待核”清零。
3. **瞬态 404 需区分重试与双路径回退**：CDE 详情存在偶发会话/索引 404（如 `CTR20263604` 重试即 200；`CTR20262872` 在 Monitor 实时详情接口 404，但经 Unified `get_trial_detail` POST 取回完整 8.6 KB 详情）。
4. **CDE 详情字段与核心契约需同步补齐**：当前 `chinadrugtrials.ts` 的在线 `getDetail()` 把 `publicTitle / conditionOrDisease / interventions / recruitmentStatus` 全部包裹在 `if (detail.fields['试验专业题目'])` 内，且尚未映射 `首次公示信息日期`（`dates.registered`）、`试验分期`（`phase`）以及 `试验方案编号`、`健康受试者`、`研究中心`、`入选标准`。同时需先扩展 `src/core/types.ts`（`CanonicalTrialRecord` / `RawSourceRecord` 补充 `protocolNumbers`、`acceptsHealthyVolunteers`、`sites`、`eligibilitySummary`、`armGroupDescriptions`、`briefSummary`、`aliases`；`CanonicalQuery` 补充 `updatedFrom / updatedTo / pageToken / fieldSet`）与 `src/core/normalizer.ts` 的白名单透传，否则新增字段会在规范化阶段被静默丢弃。

[官方 API](https://clinicaltrials.gov/data-api/api) · [字段说明](https://clinicaltrials.gov/data-api/about-api/study-data-structure) · [Unified ctgov.ts](https://github.com/opencare-skillhub/unified-trial-search-mcp-service/blob/4dfb92fde0d2c0cab6a78a23ba695251489d6192/src/adapters/ctgov.ts#L190-L266)

### Veeva CTV　最值得先做的性能改造

对本地 SQLite 索引建立隔离副本。1,435 个 UTN 对应 1,435 个不同的非空 NCT，最大记录更新日 2026-12-11。日期仅表示样本内最大值。索引是子集，不能推断全平台覆盖率。

| 检验 | 结果 |
|---|---|
| Node 24 / Node 22，同一原生模块 | 24 加载 SQLite 失败，ABI 137 与已编译的 127 不符。22 可运行。外层错误曾被压缩成 UNKNOWN。 |
| Node 22，condition 为 Breast Cancer | 经 Unified 返回 147 条匹配，取前 20 条，2,891 ms。 |
| keyword 为 breast cancer | 全文查询 396 条，范围更宽。与疾病字段不能直接互换。 |
| 中文 keyword 乳腺癌，同时传英文 condition | 当前副本 0 条。上游将两个条件相交。调用方同义词扩展需要区分用户指定的 AND 与自动扩展的 OR。 |
| 常驻上游进程，重复同一英文 condition | 初始化 154 ms。首次工具调用 2,743 ms，后五次 3、3、2、3、2 ms，均匹配 147 条。 |

Unified 每次上游调用都会新建并关闭 stdio 子进程。CTV 首次访问会打开库、检查迁移、全文索引和中国站点字段。测量定位到首次访问路径，尚未分离每个 SQL 的耗时。2–3 ms 是常驻上游工具耗时，不是整个 Unified 请求的承诺。[传输实现](https://github.com/opencare-skillhub/unified-trial-search-mcp-service/blob/4dfb92fde0d2c0cab6a78a23ba695251489d6192/src/core/mcp-transport.ts#L25-L50) · [CTV 适配器](https://github.com/opencare-skillhub/unified-trial-search-mcp-service/blob/4dfb92fde0d2c0cab6a78a23ba695251489d6192/src/adapters/ctv.ts#L113-L216)

### CenterWatch　独立提供研究中心查询

用随仓库提供的 Python 客户端按 breast cancer 在线查一页，2.31 秒，上游报告 14,706 条，返回 20 条，20 个不同 NCT，truncated=true。这是单次首页样本，不能外推全站比例。当前客户端每页最多 50、每次最多 5 页。保留该边界，把距离、中心坐标、远程参与及拆分的入排条件作为补充字段，保持独立 CTLS ID 和来源时间。[客户端](https://github.com/opencare-skillhub/unified-trial-search-mcp-service/blob/4dfb92fde0d2c0cab6a78a23ba695251489d6192/tools/centerwatch-cli/centerwatch_cli/client.py#L340-L390)

## 03　模块怎么拆

```mermaid
flowchart TB
    subgraph A["独立渠道组件"]
        N["NCT (API v2)"]
        C["CDE"]
        H["ChiCTR"]
        V["Veeva CTV"]
        W["CenterWatch"]
        E["CTIS / ISRCTN"]
        I["WHO ICTRP"]
    end

    A --> B["统一渠道调度器"]

    B --> R["实时查询"]
    B --> S["后台增量同步 / 种子回补"]
    B --> D["按需详情补全"]

    R --> F["标准化与证据管理 (types / normalizer)"]
    S --> F
    D --> F

    F --> G["跨库实体归并"]
    G --> Q["疑似重复复核队列"]
    G --> DB[("统一试验数据库")]

    DB --> P["可选上层：病种专题与分类器"]
    DB --> MCP["Unified MCP"]
    DB --> API["REST API"]
    DB --> SK["Agent Skill"]
    P --> WEB["静态报告与监测看板"]
```

沿用现有 TrialSourceAdapter 的 search、getDetail、getEvidence、getStatus、maintain。保持原工具和 sourceId 兼容，新增能力逐项声明。MCP 请求只负责返回结果或创建用户明确请求的同步任务，后台任务有独立预算、断点和取消机制。

| 部件 | 职责 | 隔离要求 |
|---|---|---|
| 来源适配器 | 查询翻译、游标、详情解析、稳定 ID、允许的维护操作 | 每个来源独立依赖、限速、缓存和可用性检查。单源缺失只影响该源。 |
| 检索协调器 | local 查快照，live 查指定源，hybrid 优先返回快照并列出更新状态 | 先作为可选模式，保留原调用默认语义。不静默扩大查询、不隐式触发全量同步。 |
| 同步与索引 | 每来源、每病种、每版查询保存水位、`schema_ver` 与 `baseline_complete / coverage_window`。列表、详情、重查三个任务分开，支持外部种子定向回补（Seeded Backfill） | 幂等键为来源和规范登记号，更新按标准化内容哈希生成版本。成功写入后才推进进度；未通过基线完整度门禁或字段集升级时不得跳过历史回补。 |
| 实体与证据 | 原始登记、版本、标识符、关联证据、稳定主试验 ID 和人工裁决分开 | 来源记录可追溯、允许拆分。实体关联不传播招募状态、日期和中心开放状态。 |
| 外部 Monitor | 可选只读连接器，复用已有索引、详情、事件和已确认关联 | 配置服务地址，禁止硬编码 mini。保留原注册库身份。接入前须核验 `coverage_window`，不得把未回补完成的国内库视为全量基线；同一源与病种只指定一个同步写入方。 |
| 病种专题与分类器（可选上层） | 疾病分型（如 PDAC / pNET / 腺泡囊性 / 实体瘤含目标队列）与多标签治疗方式（靶向 / 免疫 / 化疗 / 放疗核素 / 围术期 / 诊断观察） | 与通用适配器解耦。核心层只负责提供干净完整的规范源字段（含分组说明、入选段、方案号、健康受试者标记、大中华 `isChina`、原站状态）；分类规则内置作用域与否定词防护（如排除 `unresectable / 不可切除` 误标手术、背景摘要“既往化疗”误标化疗）。 |

### 两个补充渠道的独立交付

- **Veeva**：继续使用 ctv。分离本地只读搜索、获准的数据导入、按 UTN 补详情。选用每个索引一个可复用进程，按运行时、数据路径与权限隔离，空闲退出、超时重建、重启一次后降级。先验证相同查询结果，再迁移索引检查到维护阶段。回传 indexedStudies、详情覆盖、入排覆盖、最后同步时间。未命中只说明索引未命中。
- **CenterWatch**：新增 centerwatch 适配器，复用 tools/centerwatch-cli 内 Python 库，固定参数与 JSON 协议，避免解析终端展示文本。先支持 query、condition_id、phase、geo、remote、getDetail。坐标只在明确的距离查询中传给该源，不写日志。CTLS ID 为源键，NCT 为关联键。保留无 NCT 的记录。默认不参加全量同步。渠道关闭后，无需 Python 也能启动其他来源。
- **共同规则**：来源按需启用。缓存键带来源、规范化查询、字段集、语言、分页和索引版本。默认仅传递必要环境变量。搜索结果输出返回量、上游总数、覆盖范围、数据截止日、是否截断、下一游标和失败原因。总数未知保持空值，不能拿返回条数替代总数。

## 04　各渠道工作清单

| 渠道 | 保留和增强 | 可验证的完成条件 |
|---|---|---|
| NCT | 保留 API v2。增加轻量/筛选双字段集（含 `ArmGroupDescription / BriefSummary / EligibilityCriteria`）、`schema_ver`、pageToken、`LastUpdatePostDate` 增量、三路篮子召回（`query.cond` + `query.term` + `AREA[...]`）、大中华口径 `isChina` 与别名处理。默认 limit 仍约束前台返回量，后台可续取。 | 529 条乳腺癌与 1,230 条胰腺癌候选样本均不漏不重（含 ASP3082 与 5 条实体瘤篮子试验、35 条港澳台设点）。第二页无 totalCount 仍可续页；同索引增量复跑差异为 0；游标过期按重叠窗口重跑，失败不推进水位。 |
| CDE | 保留按关键词 20 条一页列表，补齐 `indication` + `keywords` 双字段及靶点/篮子词发现与种子回补。按 CTR 号建队列，入队前按健康受试者/生物等效性/非目标瘤种预筛以节省 WAF 预算。详情层将首次公示日、方案号、分期、状态、健康受试者、中心与入选标准正式映射到标准字段，并对瞬态 404 做重试与双路径回退。 | 报告约 842、返回 200 时显示部分覆盖。首次公示不能填入 updated；健康人/BE 可直接识别过滤。已入库未变记录不重复生成事件；全胰腺癌 6 个月基线回补（78 详情→27 有效）0 熔断、无“招募待核”。 |
| ChiCTR | 分开保存数字 project_id、登记号和原始链接。先查本地；在线列表串行访问并支持多关键词 + 种子回补，入队前剔除明显良性/非目标标题；详情严格校验身份、有效正文和站点状态，以官网原字段（分期、招募状态、注册日）为准。 | 真实回归样本中 3 份正文含 405 阻断且结构体不报错，应全部识别为受阻并保留旧数据。全胰腺癌 6 个月回补（126 详情→81 有效）填平 9–12 月空白、按月连续覆盖；原站字段不被第三方聚合覆盖（如 `ChiCTR2600139057` 保持 Phase 1）。 |
| Veeva CTV | 复用进程、区分中英文检索、独立更新索引。将上游已有的 updated_since 声明为支持项并透传。 | 单独启停；副本上疾病字段匹配 147，自动翻译不会把它压成 0。记录冷启动与常驻查询两套数据。 |
| CenterWatch | 独立、按需在线。按 NCT 或 CTLS 查询详情，补中心及资格字段。 | 单页、跨页、空页、无 NCT、重复 NCT、429 和超时均有测试。翻页到末页不能仅凭当页条数小于总数判断是否还有下一页。 |
| WHO ICTRP | 保留在线聚合下限提示。补可选 XML 快照和原始注册号回链。 | 强制报告快照日期、下限属性，已关联镜像不增加独立试验数。 |
| CTIS / ISRCTN / EUCTR | 实现相互独立的来源插件。优先 CTIS / ISRCTN，EUCTR 仅在历史回溯开启。 | 先完成一页、续页、详情、标准编号和日期契约测试，再决定是否默认启用。 |
| 专题离线包 | 保留只读挂载、病种范围和来源时间。 | 过期或病种不匹配显式标识，绝不把无命中解释成当前无试验。 |

CDE 和 ChiCTR 的候选发现以已见 ID、重叠页和周期回扫合用。连续已见页只能作为停止信号，不能证明时间覆盖。记录三个独立日期维度：原站首次公开或注册、原站最后更新、系统首次发现与最近核验时间。查询“最近更新”时没有更新日的记录列在“本期首次公开”或“日期待核”，不得混算。失败和访问限制触发暂停，遵守来源访问条件。

## 05　跨库去重的取舍

**保留 Unified 的保守合并，增加 Monitor 的持久化关联和复核队列。** 现有 merger.ts 使用登记号、显式映射和并查集，适合同一次请求的精确合并。Monitor 使用主试验 ID、标识符表、全文候选和人工队列。默认候选上限 200，标题相似度阈值 0.85，只推入候选。阈值不是经本项目验证的准确率。

| 去重能力 | Unified 当前 | Monitor 当前 | 升级建议 |
|---|---|---|---|
| 登记号精确匹配 | ✅ | ✅ | 保留，补齐同库别名重定向（如 `NCT07705919 -> NCT06173310`） |
| 跨库关联登记号 | 部分 | ✅ | 增强，仅信任本条权威交叉登记号 |
| 试验方案编号 | 较弱 | ✅ | 重点增强（独立提取 `orgStudyId` / CDE 方案号，去空白连字符大写且长度 ≥ 4） |
| 标题相似度 | 不自动合并 | ✅ | 仅入复核候选，绝不自动合并 |
| 永久主试验 ID | 缺少 | ✅ | 引入 |
| 人工复核队列 | 缺少 | ✅ | 引入 |
| 合并冲突与撤销 | 较弱 | 部分 | 独立增强，拒绝关系阻止后续重并 |

### 三处必须防误并

1. Monitor 会从原始正文扫描登记号，对已认识的登记号类型可自动关联。引用、既往试验、扩展试验与同一研究需要区分。仅允许本条自身的权威标识或明确的同研究跨注册字段作强证据。
2. Monitor 抽取器把申办方名称以 0.7 置信度放入 ProtocolNumber。这可能制造大量弱候选，还会影响后续方案号提取。该版本未见把 NCT 的 orgStudyIdInfo.id 作为独立优先字段处理。Unified 应单独提取该字段与 CDE 试验方案编号，机构名永远不当方案号。
3. 遇到多个自动候选，Monitor 取首项。Unified 的并查集也可能被错误的桥接记录串联。候选指向两个主试验时冻结合并，保留双方原记录、证据链和审核历史。

[Monitor 证据提取](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/core/identifier_extraction.py#L140-L253) · [Monitor 关联决策](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/core/entity_resolution.py#L75-L220) · [Unified 现有合并](https://github.com/opencare-skillhub/unified-trial-search-mcp-service/blob/4dfb92fde0d2c0cab6a78a23ba695251489d6192/src/core/merger.ts#L70-L139)

### 建议决策顺序

| 证据 | 处理 |
|---|---|
| 同来源、同规范 ID | 幂等更新，内容变化保留新版本。 |
| 权威交叉登记号或明确镜像的同一 NCT，且无冲突 | 自动关联到同一主试验，保留多个来源。 |
| 结构化方案号完全匹配（规范化：去空白/连字符/统一大写且长度 ≥ 4） | 同时核对申办方或药物与设计、分期，排除常见短码、子队列、扩展和主协议冲突。首期只生成候选，审核通过后再开放白名单。 |
| 中英文标题相似、药物相同、机构相同或缩写相同 | 解释为何相关，等待审核。标题相似度不自动合并。 |
| 两个不同的主注册号、证据矛盾或多目标 | 隔离冲突，支持确认、拒绝、撤销、拆分、重新计算。拒绝关系阻止后续自动重并。 |

### 用双病种目录回归（乳腺癌 + 全胰腺癌）

- **乳腺癌样本（310 条来源登记）**：含 9 对 CDE/NCT 结构化方案号相同，例如 CIBI354B305 对应 CTR20264348 与 NCT07977736。先用双方原始字段重建候选，预期 9 对全部进入复核集合。ChiCTR2600139253 与 NCT04862663 共享 CAPItello-292，暂留候选；ChiCTR2600139082 与 NCT07935226 设计相近、机构不同，应保留为两条。
- **全胰腺癌第二病种样本（1,174 条来源登记：NCT 1,066 / CDE 27 / ChiCTR 81）**：方案号规范化（去空白/连字符/大小写、长度 ≥ 4）后共有 **19 对**唯一匹配的 CDE/NCT（如 `RMC-6236-304` 对应 `CTR20264674` 与 `NCT07252232`），较未规范化/未回补前的 5 对显著提升，可作为独立第二病种回归基准。
- **三类新增真实负例与边界样本**：
  - 原站权威冲突例：`ChiCTR2600139057` 官网实测 `study_phase=Phase 1`，第三方汇总标为 II 期，验证第三方来源不得覆盖原站详情字段；
  - 否定语义与非目标例：`CTR20262872`（BM230）原登记及第三方说明均未明确列出 PDAC，验证不能因文本出现“未明确列出 PDAC”而误收；`ChiCTR2600127350`（非胰腺来源壶腹周围癌）与健康人 BE 试验应前置排除；
  - 同库别名重定向例：`NCT07705919 -> NCT06173310`，验证标识符层需记录别名/重定向映射，防止误报漏收或重复计数。
- 加入同申办方异试验、观察性对照干预、母子研究、引用旧登记号、A→B→C 桥接、同号跨库命名空间冲突等负例。使用独立病种盲标集评估自动合并精确率和候选召回率，给出分母与误合并清单。数据不足时只提示关联。
- 展示四种统计：来源记录、已确认实体、待审关联、仅镜像记录。保留来源状态和日期。NCT 全局招募中不代表国内中心开放。昨天的 54 条关联与 935 个主实体是历史会话汇总，缺少逐项标注和完整分母，不能推出查准率。

## 06　执行顺序与验收

以下为建议目标，未作为已上线指标。现有 7 个 MCP 工具保持兼容。新增能力通过独立开关逐项开放。

| 里程碑 | 工作包 | 验收及回退 |
|---|---|---|
| P0　先保证结果可信 | 扩展 `types.ts` + `normalizer.ts` 标准字段槽位与白名单透传；统一实际返回量与总数、日期、截断、错误语义；`isChina` 统一为大中华口径（含港澳台，CT.gov 走 `AREA[LocationCountry]`）；修复 `chinadrugtrials.ts` `getDetail()` 字段包裹并补齐标准字段映射（首次公示日、方案号、分期、状态、健康受试者、中心、入选标准）。doctor 用最小工具调用检查 ABI、浏览器和结构体。记录各阶段耗时。 | 200/842 不再显示成返回 842；港澳台 35 条样本全部识别为中国设点；CDE 详情不再落为“招募待核”，且扩展字段经 `normalizeRecord()` 无静默丢失。405、瞬态 404、缺运行时、0 命中可区分。可退回原工具响应，并保留诊断。 |
| P1　提速与模块化 | NCT 精简/筛选双字段集、游标、`LastUpdatePostDate` 与三路篮子召回；CTV 常驻进程；CenterWatch 独立适配器；CDE / ChiCTR 候选队列、列表预筛与本地查询。 | 乳腺癌（529）与全胰腺癌（1,230 候选 / 含 ASP3082 与 5 条篮子试验）冻结样本覆盖一致。可逐渠道关闭常驻、精简字段、后台同步，互不影响。人在前台查已有索引时不等待联网。 |
| P2　追踪变化 | 保存源记录、原始证据引用、内容版本、`schema_ver`、独立水位、基线完整度门禁（`baseline_complete / coverage_window`）与同步事件。支持定向/种子回补与定期回访。 | 相同批次重放无重复事件；字段集升级自动触发全窗回补；未过基线门禁不静默跳过历史区间。中断重启不漏页，0 新增与原站异常可区分。影响范围可按来源和病种审计。 |
| P3　实体与扩源 | 持久化主试验、规范化方案号候选队列、别名重定向、冲突裁决、Monitor 可选桥接、可插拔病种专题分类器，再逐步增加 CTIS / ISRCTN。 | 通过乳腺癌（9 对）+ 全胰腺癌（19 对）双病种及三类负例回归。镜像不重复计数，人工拆分可回放；发生误并即关闭自动决策，原始登记仍可查询。 |

### 性能预算和复测协议

1. 区分首次启动、进程已启动但查询未缓存、同查询缓存命中、在线同步。每渠道每组至少 30 次本地测试；在线以限额内的冻结响应回放为主，只做小样本联网校验。记录 p50、p95、首屏、总耗时、请求量、正文大小、缺页、失败和队列积压。
2. 建议目标：与本次相当的规模，20 条本地热查询端到端 p95 ≤ 300 ms；CTV 常驻上游 p95 ≤ 100 ms；NCT 固定样本 100% ID 一致且轻量正文减少至少 80%。不要把 6.94 秒当作外网服务承诺。
3. 将总耗时拆成启动、建库检查、上游等待、传输、解析、写入、归并、展示。后台分别统计列表发现、排队、尝试详情、详情成功、内容变化、入库和失败。完成条件包含覆盖率，速度再快也不允许静默缺页。
4. 试运行期间按来源双读对比，避免双写或重复采集。只有在可回退、标识符集合正确、阻断被如实报告时才切换默认路径。

### 证据范围

依据 2026-12-18 的 mini 部署会话、12-19 的只读 HTTP 测量、本地索引副本、前次乳腺癌检索快照、12-19 全胰腺癌 v2 三渠道官网回补（NCT 1,230 候选→1,066 / CDE 78 详情→27 / ChiCTR 126 详情→81）及与第三方 5,355 条快照逐条对账结果、公开 Monitor 源码和本机 Unified 源码。mini 有过局部修改，本报告未将公开提交等同于线上完整代码。Monitor 的 [README 授权说明](https://github.com/suehongt/clinical-trial-monitor-public/blob/62f25aa984417f713b5081c3088e403138287b47/README.md#license) 标注 All rights reserved。建议按产品行为独立实现，或使用获得授权的接口。此计划没有复制其实现，也没有变更运行服务。
