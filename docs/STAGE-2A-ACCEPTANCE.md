# DME Hybrid Memory V1 — Stage 2A 验收报告

- **阶段判定：CONDITIONAL-GO**
- 判定时间：2026-12-11（Asia/Shanghai）
- 判定范围：`dsh-memory-harvester` 独立插件骨架、内置 node:sqlite 状态库、只读历史扫描与预清洗、影子扫描水位线与幂等性、全局 120s 空闲门控、60s 资源预算
- **授权边界**：仅 Stage 2A。未进入 Stage 2B，未写入 `@restregular/dsh-memory`，未调用任何模型，未修改 DSH 宿主源码 / 生产 profile / 生产凭据 / 真实历史会话。

---

## 1. 判定摘要

| 验收项 | 结果 | 说明 |
|---|---|---|
| 独立插件骨架（独立 ID + Loader entry） | PASS | `dsh-memory-harvester@0.1.0`，entry `dme-harvester` 恰 1 个；`dsh-memory` entry 0 个；无重复 id |
| `src/host/types.ts` 最小公开类型声明 | PASS | 仅类型文件（运行时不 import），覆盖 SessionHeader/SessionEvent/UserMessage/sessionQuery 契约 |
| node:sqlite 状态库 + PRAGMA 管理 | PASS | WAL / synchronous=FULL / busy_timeout=5000 / foreign_keys=ON；`PRAGMA user_version=1`；越界版本抛错 |
| 仅 3 张业务表 | PASS | `scan_watermarks`、`seen_digests`、`budget_ledger`（+ sqlite 内部 `sqlite_sequence`）；8 个索引 |
| 三条独立水位线严格区分 | PASS | shadow 正常推进；local/remote 行数恒为 0、推进调用抛 `LANE_NOT_AUTHORIZED_IN_STAGE_2A` |
| 只读扫描：仅已确认结束 + 闲置 ≥6h | PASS | 12 类跳过原因；待审批/待执行工具/后台任务/未确认完成均为 skip |
| 子 Agent 排除 | PASS | `header.origin==='subagent'` 会话被 skip，且从不成为候选 |
| 预清洗硬锁 `source.kind==='user'` | PASS | 插件注入消息被丢弃；候选正文只含人类消息；工具/助手/系统内容不进入候选 |
| 120s 全局空闲（真实事件） | PASS | 真实交互后安静窗口 **120,007ms** 才启动；新交互 **立即 AbortSignal 取消**进行中任务 |
| 影子水位推进 + 重复扫描幂等 | PASS | 首扫 advanced=3；二扫 advanced=0/stable=3/candidates=0；会话增长后仅该会话 advanced=1 |
| SQLite 操作短小 | PASS（有测量边界） | 单条同步操作最大 **16.23ms**；扫描总时长 329–370ms/20 会话（操作间有 await） |
| 60s 资源增量 | PASS | RSS **+1.72 MiB**（≤30）、CPU **+0.0068%/核**（≤0.5）、熔断未触发（峰值 −1.87 MiB） |
| 零模型调用 / 零出站 / 零 dsh-memory 写入 | PASS | 无 provider、无网络代码；所有 run nonLoopback=0、denyProxy=0；memory-store 未被触碰 |

**综合：CONDITIONAL-GO** —— Stage 2A 的核心要求全部通过；存在 6 项已披露的实现/测量边界（主要与“冷读修复会掩盖 pending-tool 状态”“缺服务时插件不激活”“事件循环阻塞未做专门探针”有关），需用户逐项接受后方可进入 Stage 2B。

---

## 2. 交付物

```
dsh-memory-harvester/
  package.json              name=dsh-memory-harvester, version=0.1.0, dsh.bundle.patch
  cordis.patch.yml          独立 entry: id=dme-harvester / name=dsh-memory-harvester
  README.md                 中文实现说明、配置表、schema、规则、限制
  src/plugin.mjs            apply(ctx,config)；off / scan-once / idle-watch；证据原子写
  src/config.mjs            默认值 + 宽松归一化（非法值回退 warning，不抛）
  src/host/types.ts         最小公开宿主类型声明（仅类型）
  src/host/contract.mjs     错误码、Stage 2A 写入守卫、原子 JSON 写
  src/store/schema.sql      3 张业务表 + 索引
  src/store/store.mjs       DatabaseSync + PRAGMA + user_version + shadow-only 写入 + 计时
  src/scan/fold.mjs         纯函数 fold（turn/step/tool/approval/job/unknownCritical/userMessages）
  src/scan/preclean.mjs     来源硬锁、normalize、去重、双上限、stats
  src/scan/scanner.mjs      只读扫描、跳过分类、内存候选、只推进 shadow、§7 证据
  src/idle/tracker.mjs      6 态状态机、真实事件、AbortSignal、证据日志
  test/*.test.mjs           49 个测试
```

工具与夹具（均为 Stage 2A 测试资产，位于 `dsh-memory-harvester/tools/stage2a/` 与 `dme-test/`）：
`lib2a.mjs`、`run-scan.mjs`、`run-idle.mjs`、`run-disable.mjs`、`resource-60s.mjs`、`verify-scan.mjs`、`verify-idle.mjs`、`schema-evidence.mjs`、`source-guard.mjs`、`write-fixtures.mjs`、`probe-driver.mjs`、`probes/*`、`zstd-frames.mjs`。

---

## 3. 隔离边界与安全红线（全部保持）

| 要求 | 实测 |
|---|---|
| DSH 0.2.2-rc.5 + 锁定 `@restregular/dsh-memory@0.60.2` | dme-test profile 仍精确锁定 0.60.2，Stage 2A 未改其配置；harvester profile 不加载 dsh-memory（组合树中 entry=0，见 `stage-1-dump-dme-test-harvester.yml`） |
| 独立测试 profile | `dme-test-harvester`（base + web-app + dsh-memory-harvester 0.1.0），独立状态库 `dme-test\home\harvester\state-*.sqlite3` |
| 隔离目录 | 所有会话夹具、状态库、日志、证据都在 `dme-test\` 内；生产 `C:\Users\<user>\.dsh` 未被触碰，`C:\Users\<user>\.dsh\harvester` 不存在 |
| netguard + 本地拒绝代理 | 所有宿主启动均带 `NODE_OPTIONS=netguard.cjs` + 拒绝代理；全部 run：non-loopback TCP **0**、denyProxy 记录 **0**、guard blocked **0** |
| 0 模型调用 | 未配置任何 LLM provider；插件源码无 model/agent/llm 路径；全部 run 无模型请求 |
| 0 远程出站 | 见上；所有 6 类 run（scan A/B/C/D、idle、resource、disable）均为 0 |
| 0 写入 dsh-memory | harvester profile 未挂载 dsh-memory，插件无 `@restregular/dsh-memory` 引用（source-guard 0 代码命中）；memory-store 最新 mtime 停留在 Stage 1 结束（17:02:03），Stage 2A 未写 |
| openAt: "never" | Stage 2A 从不加载 dsh-memory 面板，不存在自动打开路径；dme-test 的 Stage 1 配置原样未改 |
| 精确 PID 清理 | 每个宿主/浏览器均按 PID 树终止；无遗留测试进程；生产 DSH 进程数保持 10 |

---

## 4. 只读扫描与预清洗验收

### 4.1 合成会话夹具（隔离、可复现）

在 `dme-test\home\sessions\<workspace>\` 写入 v4 JSONL 格式的合成会话（header 帧 + 逐事件 zstd 帧；目录名=header.id，与持久化后端校验规则一致）：

| 会话 | 场景 | 预期 |
|---|---|---|
| `session-dme2a2-clean-0001` | 2 个完整轮次、2 条人类消息 | 合格候选 |
| `session-dme2a2-injected-0002` | 注入消息（source.kind=dme-plugin）+ 人类消息 + 完整轮次 | 合格；注入消息被预清洗丢弃 |
| `session-dme2a2-open-0003` | 未闭合轮次 | skip（冷读合成 interrupted → unconfirmed-end） |
| `session-dme2a2-tool-0004` | 已开始 step、assistant 工具调用、无 tool/result | skip（冷读修复为 interrupted → unconfirmed-end；见 §10.1） |
| `session-dme2a2-approval-0005` | approval/asked 无 decided | skip: pending-approval |
| `session-dme2a2-job-0006` | job/registered 无 job/settled | skip: pending-job |
| `session-dme2a2-subagent-0007` | `origin:'subagent'` + parentSession | skip: subagent |
| `session-dme2a2-recent-0008` | 完整但最后活动 1 小时前 | skip: not-idle-6h |
| `session-dme2a2-grow-0009` | 初始 1 个完整轮次（7h 前） | 合格；用于增量水位测试 |
| `session-dme2a2-unknown-0010` | 含未声明且非 ignorable 的事件 | 拒绝（read-failed；见 §10.2） |

### 4.2 首扫结果（scanA，独立 DB）

`listed=20`（含 Stage 1 遗留的 10 个真实测试会话，均被保守跳过）、`eligible=3`、`candidates=3`、`watermarkAdvanced=3`、`watermarkStable=0`。

| 跳过原因 | 数量 | 说明 |
|---|---|---|
| `unknown-event` | 10 | Stage 1 遗留会话含本插件未声明的事件类型 → 保守跳过 |
| `not-idle-6h` | 1 | recent 夹具 |
| `pending-approval` | 1 | approval/asked 未 decided |
| `pending-job` | 1 | job/registered 未 settled |
| `unconfirmed-end` | 2 | open-turn 与 pending-tool 夹具（冷读修复为 interrupted） |
| `subagent` | 1 | origin=subagent |
| `read-failed` | 1 | unknown-0010 含未知必需事件，读取层拒绝 |

### 4.3 预清洗证据

- `session-dme2a2-injected-0002` 候选正文：仅 `DME2A2-CLEAN 第三条人类消息…`（42 字），**不含** `DME2A2-INJECTED` 注入内容；
- `session-dme2a2-clean-0001` 候选正文：两条人类消息按序拼接（58 字）；
- 工具输出、assistant 文本、system/developer 文本、非 `user` 来源消息全部不进入候选（fold 只收集 `source.kind==='user'` 的 text 块）；assistant 回复在本阶段**完全不使用**（“仅作辅助证据”的允许范围内）；
- 6 项 preclean stats 与单元测试覆盖空消息、system-reminder 信封、连续重复、双上限。

---

## 5. 影子水位线与幂等性（真实宿主跨进程）

同一状态库 `state-scanA.sqlite3`，四次独立宿主进程：

| 轮次 | 条件 | eligible | candidates | advanced | stable | scanMs |
|---|---|---|---|---|---|---|
| scanA | 首扫 | 3 | 3（clean seq5 / injected seq3 / grow seq2） | **3** | 0 | 328.86 |
| scanB | 无变化重扫 | 3 | **0** | **0** | **3** | 370.45 |
| scanC | grow 追加第 2 轮（事件时间 6.5h 前） | 3 | **1**（grow seq5，正文含“新增人类消息”） | **1** | 2 | 358.66 |
| scanD | 再次无变化重扫 | 3 | **0** | **0** | **3** | 308.71 |

- 水位行持久化：`scan_watermarks(shadow)` 在宿主重启后保留（scanB/C/D 读到 scanA 写入的 lastSeq），证明跨进程持久；
- 增量正确性：scanC 只推进 grow（lastSeq 2→5），另外两个会话保持 stable，候选只产出增长会话；
- `local`/`remote` 水位行数在所有轮次恒为 **0**；`stage2a.localAdvanced=0`、`remoteAdvanced=0`；`seen_digests`、`budget_ledger` 行数 **0**。

---

## 6. SQLite 工程约束验收

状态库 `state-scanA.sqlite3`（由插件真实创建，只读复核）：

| 项 | 值 |
|---|---|
| `PRAGMA user_version` | 1（0→1 迁移由 store 单测覆盖；未来版本抛 `STATE_DB_FUTURE_VERSION`） |
| `journal_mode` / `synchronous` | wal / 2（FULL） |
| `busy_timeout` | 5000（插件连接；只读复核连接显示 0 属 SQLite 每连接默认，见证据） |
| `foreign_keys` | 1（ON） |
| `quick_check` | ok |
| 业务表 | `scan_watermarks`、`seen_digests`、`budget_ledger`（另有 `sqlite_sequence` 内部表） |
| 索引 | 8 个：seen_digests 的 candidate_key(UNIQUE)/source_key/content_digest/memory_record_id/status + budget_ledger 的 utc_date/status/request_id(UNIQUE) |
| 行数 | scan_watermarks=3（全为 shadow）、seen_digests=0、budget_ledger=0 |
| 单条同步操作最大耗时 | **16.23ms**（扫描期间；含建表/查询/写入） |
| 扫描总时长 | 329–370ms / 20 个会话（操作之间有 await，事务内无 await） |

`seen_digests` 列：`candidate_key, source_key, content_digest, memory_record_id, status, extractor_version, created_at, updated_at`；
`budget_ledger` 列：`utc_date, request_id, lane(local/remote), reserved_input/output, settled_input/output, status, created_at, settled_at`；
`scan_watermarks` 列：`lane(shadow/local/remote), session_id, last_seq, last_event_time, updated_at`，主键 `(lane, session_id)`（WITHOUT ROWID）。

---

## 7. 全局 120s 空闲门控（真实宿主事件）

单次真实宿主运行（`idle-watch`，120s 默认阈值，15s 模拟任务）：

| 时刻（UTC） | 事件 |
|---|---|
| 09:53:14.931 | 状态 waiting（启动即判定可观察） |
| 09:53:16.781~16.784 | 真实 `session/event` 交互（turn/start、user/message、session/title）→ 重置安静窗口 |
| 09:55:16.788 | **idle-ready → start**（距最后交互 **120,007ms**） |
| 09:55:19.299 | 真实新交互（user/message）→ **abort**（`interaction while task-running`），AbortSignal 生效 |

- `stats: starts=1, aborts=1, interactions=4`；final.state=`aborted`；无未处理错误；
- 事件来自真实 Cordis 事件（`session/event`），不是伪造信号；任务取消通过 AbortSignal 传递给任务体；
- 可靠性判定：`sessionQuery` 存在、`agents` 服务可用、初始 busy agents=0、pending approvals=0；无法判断（服务缺失/agents.list 抛错）时不启动由单元测试覆盖（idle.test 15/15）；
- 未开始任务在新交互时被重置（waiting 状态重新计时），已在集成证据与单测中覆盖。

---

## 8. 60s 稳态资源增量

基线 `dme-test-base`（web，无 harvester） vs `dme-test-harvester`（同一 web + 插件 mode=off 注册空闲跟踪器），各 60 采样点：

| 指标 | 基线 | 加载 | 增量 | 预算 | 结果 |
|---|---|---|---|---|---|
| 稳态 RSS | 227.10 MiB | 228.82 MiB | **+1.72 MiB** | ≤30 MiB | PASS |
| 稳态 CPU/核 | 0.0091% | 0.0159% | **+0.0068%** | ≤0.5% | PASS |
| 峰值 RSS 增量（熔断） | — | — | **−1.87 MiB** | >150 熔断 | 未触发 |

两 profile 的 non-loopback 与 denyProxy 记录均为 0。

---

## 9. 单元测试与自检

```
node --test test/  →  49 tests / 49 pass / 0 fail
  fold.test.mjs    13/13  （轮次/步骤/工具/审批/任务/未知事件/时间水位）
  store.test.mjs   12/12  （PRAGMA、user_version、3 表 8 索引、shadow-only、2B 守卫、唯一键、重开持久、计时）
  scanner.test.mjs  9/9   （12 类 skip + 优先级、证据形状、二扫 stable 且 DB 不变、增长仅推进 shadow、limit、缺服务不抛、preclean 全分支）
  idle.test.mjs    15/15  （缺服务 unavailable、119s 不启动/120s 启动、交互重置、审批阻塞、任务中 AbortSignal、finish/abort 证据）
node src/plugin.mjs --selftest   → 退出 0，无崩溃
node src/plugin.mjs --bogus      → 退出 0，打印 usage
```

插件装载/禁用：`dump-config` 显示 entry `dme-harvester` 恰 1 个（总 203），无重复 id、无 file:// 解析源；`disabled: true` 补丁启动后无 `[dme-harvester]` 日志、无证据文件（`pluginLoaded=false, evidenceWritten=false`）。

---

## 10. 限制与 NOT-TESTED（如实披露）

1. **冷读修复掩盖 pending-tool**：`sessionQuery.readSession` 会把未闭合轮次/未完成工具调用修复为 `tool/result` + `step/end` + `turn/end(reason=interrupted)`，因此宿主集成里 pending-tool 夹具以 `unconfirmed-end` 被拒，而非 `pending-tool`；`pending-tool` 的 fold 判定仅有单元测试（fold 13/13）覆盖。安全性方向正确（一律跳过），但“待执行工具”这一具体原因未在宿主层独立观测到。
2. **未知必需事件在读取层被拒**：未知且非 `ignorable` 的事件使 `readSession` 直接失败，插件记为 `read-failed`；fold 的 `unknownCritical` 是第二道防线，仅有单元测试。两者都是保守拒绝。
3. **缺服务场景未做宿主集成**：为访问 `sessionQuery`/`agents`，Cordis 要求声明 inject，因此插件改为 `inject=['sessionQuery','agents']`（与“空 inject + 运行时探测”的初始设想不同）。缺任一服务时 Cordis 推迟激活（不扫描、不崩溃），但“缺服务仍产出 unavailable 证据”的宿主级证据 **NOT-TESTED**（仅单测）。
4. **未做事件循环阻塞探针**：未直接测量长任务期间的事件循环延迟；仅测量单条同步 SQLite 操作最大值 16.23ms 与扫描总时长。若要求严格帧预算，需在 Stage 2B 前补一次 loop-delay 采样。
5. **夹具为手写持久化日志**：由于持久化后端不为“原始 ctx.sessions.create 且从未经 agent-loop 发布”的会话落盘，合成会话采用文档化 v4 格式手工写入（header+逐事件帧、目录名=id）。这是测试夹具机制，不是产品写历史路径；Stage 2B 若要做真实宿主端到端写入测试，需要换用 agent-loop 发布路径。
6. **6 小时阈值未真实等待**：夹具时间戳设为 7h/6.5h/1h 前，未真实等待 6 小时；“≥6h”判定逻辑由单测与夹具时间覆盖。
7. **assistant 回复未使用**：本阶段预清洗完全丢弃 assistant 文本（允许范围内），Stage 2B 设计“辅助证据”时需重新定义。
8. **热卸载未测**：验证了启动时禁用（disabled patch）与不加载；插件管理器热卸载未测。
9. **openAt:never** 通过“不加载 dsh-memory”间接保持；未再打开 Stage 1 面板验证其 auto-open 行为。

---

## 11. Stage 2A 判定条件（CONDITIONAL-GO，需逐项接受）

1. **C1** 冷读修复会把 pending-tool/open-turn 折叠为 interrupted 完成态；Stage 2B 的“待执行工具不得提炼”必须依赖 `unconfirmed-end` 跳过（或读取实时会话状态），不能依赖 fold 的 `pendingTools` 在宿主冷读路径上生效。
2. **C2** 未知必需事件以 `read-failed` 形式体现（读取层拒绝），而非 fold 的 `unknown-event`；两者均保守，但日志/指标需统一口径。
3. **C3** 插件通过 Cordis `inject` 声明 `sessionQuery`/`agents`；缺服务时**不激活**（优于带着未知状态扫描），但这也意味着“缺服务仍能产出 unavailable 证据”未在宿主级验证。
4. **C4** 单条同步 SQLite 操作最大 16.23ms（接近 60fps 一帧）；若 Stage 2B 要严格保证 UI 流畅，需要限制单次扫描批量或拆分事务。
5. **C5** 会话夹具为手写 v4 日志（持久化后端的真实入口只接受 agent-loop 发布的会话）；Stage 2B 的端到端测试策略需据此选择（继续手写夹具或引入 agent-loop 测试路径）。
6. **C6** 6h 阈值当前用时间戳模拟；生产切换前建议在实际 profile 上观察一次真实 6h 边界。

以上条件均不影响 Stage 2A 结论的“隔离/只读/水位/空闲/资源”核心目标，但会影响 Stage 2B 的提取触发与测试设计。

---

## 12. 证据清单（canonical）

| 文件 | 内容 |
|---|---|
| `dme-test/evidence/stage-2a-scanA.plugin.json` / `-run.json` | 首扫：3 候选、3 水位推进、全部 skip 原因、DB 信息 |
| `stage-2a-scanB.*` | 无变化重扫：advanced=0 / stable=3 / candidates=0 |
| `stage-2a-scanC.*` | 会话增长后：仅 grow advanced=1，候选含新增正文 |
| `stage-2a-scanD.*` | 增长后再次重扫：advanced=0 / stable=3 |
| `stage-2a-verify-scan{A,B,C,D}.json` / `stage-2a-verify-idle1.json` | 上述四轮扫描与空闲门控的独立校验输出（均 PASS） |
| `stage-2a-idle1.plugin.json` / `-run.json` | 真实 120,007ms 安静窗口、start/abort、证据事件、driver 日志 |
| `stage-2a-resource.json` | 60s 资源增量与预算判定 |
| `stage-2a-schema.json` | user_version / PRAGMA / 表 / 列 / 8 索引 / 行数 / quick_check |
| `stage-2a-source-guard.json` | 源码无网络/模型/dsh-memory/会话写入；生产 harvester 目录不存在；memory-store 未触碰 |
| `stage-2a-disabled1-run.json` | 禁用启动：无加载、无证据 |
| `stage-1-dump-dme-test-harvester.yml` | 组合树：entry dme-harvester=1、dsh-memory=0、无重复、无 file:// |
| `dme-test/stage2a/patches/*.patch.yml` | 每次验收的隔离补丁（含配置与 driver 注入） |
| `dme-test/home/<user>/state-scanA.sqlite3` | 真实状态库（可复核） |
| `dsh-memory-harvester/test/*.test.mjs` | 49 个单元测试 |
| `dsh-memory-harvester/tools/stage2a/*` | 夹具、扫描/空闲/资源/禁用/校验/守卫工具 |
| `dsh-memory-harvester/docs/STAGE-2A-IMPL-SPEC.md` | 实现规格（契约） |

---

## 13. 合规声明与停止声明

1. 全程在 `dsh-memory-harvester/` 与 `dme-test/` 内进行；未触碰生产 `C:\Users\<user>\.dsh`、生产 profile、真实历史会话、生产凭据或 Electron userData。
2. 插件无第三方依赖、无网络代码、无模型调用、无 dsh-memory 依赖（source-guard 代码命中 0）；Stage 2A 只写自有状态库的 shadow 水位行。
3. 未启动生产 Desktop GUI；检查器/宿主均为隔离 profile；所有测试宿主按精确 PID 树清理，无遗留进程。
4. 未执行 `git push`，未修改旧记忆插件与 Stage 1 验收产物。
5. 未把未测项记为 PASS；§10 已逐条披露 NOT-TESTED，§11 条件需人工接受。

**结论：Stage 2A = CONDITIONAL-GO。本文件完成后立即停止，等待人工逐项接受 §11 条件；未获批准不得进入 Stage 2B，亦不得向 dsh-memory 写入。**
