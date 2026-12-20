# 渠道升级实施状态

基于 `docs/channel-upgrade-plan.md` 与当前 `v0.5.0` 重构代码核对。

## 已完成

- P0 核心字段槽位和白名单透传，包含方案号、健康受试者、中心、摘要、分组说明、入排标准和别名。
- NCT 连续游标、`LastUpdatePostDate`、轻量/筛选字段集、三路篮子召回、大中华设点和官网别名。
- CDE 详情字段映射、瞬态 404 重试、候选预筛和状态语义。
- ChiCTR WAF 结构识别、原始注册字段优先和离线归档。
- CenterWatch 独立适配器和 Python JSON 协议。
- Veeva CTV 常驻 MCP 进程、空闲退出、超时重建、一次重试、ABI 检测和 `updated_since` 透传。

## 本轮完成

CTV 的进程生命周期已经从 `ctv.ts` 拆到 `ctv-runtime.ts`。检索和详情统一走可复用进程，维护操作仍使用独立的一次性进程，避免索引导入阻塞前台查询。通过 `UNIFIED_TRIAL_CTV_PERSISTENT=0` 可以回退到一次性进程。

## 仍未完成

- P2 持久化同步事件、内容哈希版本、来源/病种水位、`baseline_complete` 门禁和可恢复队列尚未成为统一核心能力。
- CDE/ChiCTR 的在线维护结果仍以批次结果为主，尚未做到跨运行的幂等事件去重。
- P3 的主试验实体、人工复核队列、拒绝关系和可撤销归并尚未落地。
- CTV 的 `updated_since` 已能传给上游，但上游索引导入的变化事件尚未在 Unified 内持久化。

## 验证结果

`npm run build` 通过，`npm test` 通过。当前测试为 89 项，其中 88 项通过，1 项按环境条件跳过。原计划中的性能数字仍是冻结样本测量，不代表生产 SLA。
