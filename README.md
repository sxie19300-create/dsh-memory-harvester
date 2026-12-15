# dsh-memory-harvester（Stage 2A + 2B + 2C 核心插件 + Stage 3 迁移工具）

> 本仓库是 DSH Hybrid Memory V1 的**伴生轻量插件**：独立于 `@restregular/dsh-memory` 的离线历史会话收割器。
> 当前实现覆盖 **Stage 2A（只读扫描骨架）**、**Stage 2B（确定性提炼 + 2PC 候选写入）**、
> **Stage 2C（隔离的远程提炼：本地脱敏 + D6 硬预算 + 独立 remote 水位 + 可撤销单次调用）**
> 与 **Stage 3（只读旧记忆迁移转换器 + 手动切换 Runbook，见 §15）**。
> Stage 2B 只在显式 `mode:'harvest-once'` 下运行；Stage 2C 只在显式 `mode:'remote-once'`
> **且** `remote.enabled&&remote.authorized` 且 provider/model 都显式配置时才会产生模型调用。
> 默认 `mode:'off'`、`remote.enabled:false`，**自动扫描永久关闭、默认零模型零网络**。
> 不写任何会话、不直接读写记忆库 JSONL、不调用面板 HTTP。

- 插件名：`dsh-memory-harvester`（Loader id：`dme-harvester`）
- 版本：`0.1.0`
- 运行环境：Windows + **Node 24**，纯 ESM，**零第三方依赖**（只用 `node:*` 内置模块）
- 状态库：`<DSH_HOME>/harvester/state.sqlite3`（可用 `dbPath` 覆盖）
- 测试：`node test/run-all.mjs`（见文末；Node 24.20 下 `node --test test/` 不再支持目录入口）

---

## 1. 目的

DSH 的日常记忆写入由主记忆插件负责；历史会话里已有的大量人类消息，需要一条**离线、确定性、零模型**的补录通道。本插件就是这条通道的宿主侧实现：

```
DSH 会话事件（只读） ──sessionQuery──► 扫描 → fold（纯函数）→ preclean（确定性清洗）
                                              │
                                              ├─► 内存候选列表（证据，不落库）
                                              └─► 仅推进 shadow 水位的自己状态库
空闲门控（idle tracker）：只有「全局空闲 + 无审批 + 无进行中代理」时才允许未来 Stage 2B 的提炼任务启动。
```

Stage 2A 的目标是把**读取、判定、清洗、影子水位、空闲门控**五件事做对并验收；真正的提炼（extraction）与写记忆在 Stage 2B/2C，本阶段完全不实现。

---

## 2. Stage 2A 范围（做了什么 / 不做什么）

### 做

1. **只读扫描**：`ctx.sessionQuery.listSessions()` / `readSession(id)`，只读，不改会话。
2. **确定性 fold**：把事件流折叠为 turn/step/工具/审批/任务/未知事件状态（纯函数）。
3. **确定性预清洗**：只保留 `source.kind === 'user'` 的人类文本，去空、去 system-reminder 信封、折叠连续重复、按字符上限截断。
4. **影子水位（shadow watermark）**：仅写 `scan_watermarks` 表中 `lane='shadow'` 的行；`local`/`remote` 写入在 Stage 2A 直接抛错。
5. **空闲门控**：`unavailable | busy | waiting | idle-ready | task-running | aborted` 状态机，注册 Cordis 只读事件，支持 `AbortSignal` 打断。
6. **证据文件**：`mode=scan-once / idle-watch` 时把 §7 约定格式的 JSON 写到 `evidenceFile`（临时文件 + rename 原子写）。
7. **自检入口**：`node src/plugin.mjs --selftest` 只打印静态配置。

### 不做（Stage 2A 明确禁止）

- ❌ 任何模型调用（不 import LLM、不调 `ctx.llm`、不建 agent）
- ❌ 任何网络访问（无 fetch/http/https/socket）
- ❌ 不 import、不调用 `@restregular/dsh-memory`，不读写它的库
- ❌ 不写 `$DSH_HOME/sessions`、不 `ctx.sessions.append`、不修改任何会话
- ❌ 不往 `seen_digests` / `budget_ledger` 插入任何行（建表 + guard：默认 `allowStage2B=false`，调用即抛 `NOT_AUTHORIZED_IN_STAGE_2A`）
- ❌ 不推进 `local` / `remote` 水位（抛 `LANE_NOT_AUTHORIZED_IN_STAGE_2A`）

---

## 3. 安装（隔离 profile）

作为 bundle patch 安装到**隔离 profile**（不要在真实生产 profile 上试）：

```yaml
# profile 的 cordis patch（本包已内置 cordis.patch.yml）
- insert:
    - id: dme-harvester
      name: dsh-memory-harvester
```

把本目录作为 profile 依赖（`package.json` 里 `file:` / 链接均可），DSH 会按 `dsh.bundle.patch` 加载 `cordis.patch.yml`。

Loader 的 entry `config` 会原样传给 `apply(ctx, config)`，可覆盖下面所有配置项，例如：

```yaml
- insert:
    - id: dme-harvester
      name: dsh-memory-harvester
      config:
        mode: scan-once
        dbPath: D:\dme-test\harvester\state.sqlite3
        evidenceFile: D:\dme-test\harvester\evidence-scan.json
        exitAfterRun: true
```

---

## 4. 配置表

所有字段可选；非法值回退默认值并写入证据 `notes`（`config:invalid-*`），**不会因配置错误导致插件启动失败**。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `dbPath` | `<DSH_HOME>/harvester/state.sqlite3` | 插件自有状态库；父目录自动递归创建。相对路径按进程 cwd 解析，绝对路径原样使用 |
| `mode` | `'off'` | `'off'` / `'scan-once'` / `'idle-watch'` / `'harvest-once'` / `'remote-once'`（验收模式。`off` = 只注册空闲门控，不读写证据） |
| `evidenceFile` | `null` | 设置后在模式运行结束时原子写一份 JSON 证据 |
| `exitAfterRun` | `false` | 测试钩子：证据写完后 `process.exit(0)`（仅供根代理验收，真实 profile 不要开） |
| `idleMs` | `120000` | 全局空闲阈值（默认 120s；测试注入更小值） |
| `sessionIdleMs` | `21600000` | 单会话空闲阈值（6h，默认值） |
| `scanLimit` | `200` | 单次扫描最多处理的会话数 |
| `maxMessageChars` | `2000` | 预清洗单条消息字符上限 |
| `maxSessionChars` | `8000` | 预清洗单会话字符上限 |
| `longTaskMs` | `0` | `idle-watch` 测试钩子：模拟一个持续 N ms、必须响应 `AbortSignal` 的任务 |
| `extractorVersion` | `'stage2b-local-v1'` | 2B 标识标签，**只进证据/账本，不进候选身份**（见 §13） |
| `maxCandidatesPerScan` | `5` | 2B 单次 pass 的**写入上限**（1..50）；超出的候选记为 `deferred` 且该会话不推进 local |
| `eventLoopResolutionMs` | `20` | 2B 事件循环延迟直方图分辨率（`perf_hooks.monitorEventLoopDelay`） |
| `memoryScope` | `'custom:harvest-inbox'` | **内部常量，不可覆盖**：任何覆盖尝试都被拒绝并记为 `config:memoryScope-not-overridable` |
| `faultAfterPrepared` | `false` | **仅测试**：在 2PC `prepared` 之后注入崩溃（等价 `DME_HARVESTER_FAULT=after-prepared`） |
| `faultAfterWrite` | `false` | **仅测试**：在记忆写入之后、`submitted` 之前注入崩溃（等价 `DME_HARVESTER_FAULT=after-write`） |
| `remote.enabled` | `false` | **2C**：远程提炼总开关。默认关闭 = 永不调用模型 |
| `remote.authorized` | `false` | **2C**：显式授权位。与 `enabled` 同时为 `true` 才可能发送 |
| `remote.provider` | `''` | **2C**：显式 provider id（必须非空，不做任何推断/回退） |
| `remote.model` | `''` | **2C**：显式 model id（必须非空） |
| `remote.maxTokensPerCall` | `1300` | **2C**：单次 `maxTokens`，只能调低（>1300 被钳制并记 `config:remote-clamped-*`） |
| `remote.timeoutMs` | `60000` | **2C**：单次调用超时（1..600000ms） |
| `remote.providerWaitMs` | `8000` | **2C**：等待 provider 出现在 `llm.listProviders()` 的最长时间；超时 fail-closed |
| `remote.dailyCallLimit` | `3` | **2C**：每日调用上限，只能调低（D6 硬上限 3） |
| `remote.dailyInputTokenLimit` | `24000` | **2C**：每日输入 token 上限，只能调低（硬上限 24000） |
| `remote.dailyOutputTokenLimit` | `4000` | **2C**：每日输出 token 上限，只能调低（硬上限 4000） |
| `remote.perCallInputTokenLimit` | `8000` | **2C**：单次输入上限，只能调低（硬上限 8000） |
| `remote.perCallOutputTokenLimit` | `1300` | **2C**：单次输出上限，只能调低（硬上限 1300） |
| `remote.concurrency` | `1` | **2C**：并发，只能是 1（其它值被钳制为 1） |
| `remote.estimatedTokensPerByte` | `1` | **2C**：输入上界估算系数 `bytes*factor+64`，`factor` 下限 1（保证上界 ≥ 字节数+64） |

`DSH_HOME` 解析顺序：环境变量 `DSH_HOME` → `<USERPROFILE|HOME>/.dsh`。

---

## 5. 状态库与 Schema

- 打开：`node:sqlite` 的 `DatabaseSync`。
- 启动顺序固定：`journal_mode=WAL` → `synchronous=FULL` → `busy_timeout=5000` → `foreign_keys=ON` → `PRAGMA user_version`：
  - `0` → 执行 `schema.sql`，置 `user_version=1`；
  - `1` → 校验三张表与必需列（缺失则 `STATE_DB_INVALID_SCHEMA`）；
  - `>1` → 抛 `STATE_DB_FUTURE_VERSION`。
- 事务短小：单语句/单 UPSERT，事务内**没有 `await`**。

三张业务表（没有第四张业务表）：

| 表 | 用途 | Stage 2A | Stage 2B | Stage 2C |
|---|---|---|---|---|
| `scan_watermarks` | `(lane, session_id)` 主键；`last_seq` / `last_event_time` 单调递增 | 只写 `lane='shadow'` | 成功会话同时推进 `shadow`+`local`；`remote` 抛 `LANE_NOT_AUTHORIZED_IN_STAGE_2B` | 只推进 `lane='remote'`（独立水位）；`local`/`shadow` 一律不动 |
| `seen_digests` | 2PC 去重账本（唯一 `candidate_key` + 5 个索引） | 建表，**必须 0 行** | `prepared→submitted→confirmed`，另有终态 `orphaned` | 同一套 2PC；失败/中止额外落 `rejected` 终态（防自动重试） |
| `budget_ledger` | 硬预算账本（唯一 `request_id` + 2 个索引） | 建表，**必须 0 行** | **仍未使用（0 行）** | 唯一远程记账：`lane='remote'`，`reserved`→`settled`（不退预留） |

`advanceWatermark` 用 `ON CONFLICT ... DO UPDATE SET last_seq=MAX(...)`，水位只前进不后退。

Repository 方法：`getWatermark` / `listWatermarks` / `advanceWatermark` / `advanceLocalWatermark`(2B) / `advanceRemoteWatermark`(2C) / `insertSeenDigest`(guard) / `getSeenDigestByCandidateKey` / `getSeenDigestBySourceKey` / `getSeenDigestByContentDigest` / `insertPreparedCandidate` / `markSubmitted` / `markConfirmed` / `markOrphaned` / `listSeenDigests` / `countSeenDigestsByStatus` / `reserveBudget`(guard) / `settleBudget`(guard) / `reserveRemoteBudget`(2C) / `settleRemoteBudget`(2C) / `remoteDailyUsage`(2C) / `getReservedBudget`(2C) / `listReservedBudgets`(2C) / `markBudgetFailed`(2C) / `schemaInfo()` / `stage2aCounts()` / `timingSnapshot()` / `exec` / `prepare` / `close`。
每个公开调用都用 `performance.now()` 记录耗时，并维护滚动 `maxOpMs`（进证据 `db.maxOpMs`）。

`allowStage2B` 门禁：默认 `false`，此时所有 `seen_digests` / `budget_ledger` / `local` / `remote` 水位写读入口抛 `NOT_AUTHORIZED_IN_STAGE_2A`；
只有 `mode:'harvest-once'` 或 `mode:'remote-once'` 的插件路径显式传 `allowStage2B:true`（以及 2B/2C 单元测试的临时库）。
Stage 2C 的 D6 硬上限在 store 内**再钳制一次**（`D6_LIMITS`），调用方传入的 `caps` 只能更严，不能更松。

---

## 6. 事件折叠与扫描资格（Eligibility）

### 6.1 fold（`src/scan/fold.mjs`，纯函数）

- `turn/start` 计 `started` 并置 `openTurn`；`turn/end` 计 `closed`、清 `openTurn`、记 `lastEndReason`。
- `step/start` / `step/end`：`turn:step` 键进出 `steps.open`。
- `tool/call` 的 `callId` 进 `pendingTools`；`tool/result` 的 `message.toolCallId` 移除。
- `approval/asked` / `approval/decided`：`data.id` 进出 `pendingApprovals`。
- `job/registered` / `job/settled`：`data.jobId` 进出 `pendingJobs`。
- 任何不在已知集合、且没有 `ignorable === true` 的事件类型进 `unknownCritical`（保守：未知即跳过该会话）。
- 人类消息：仅 `user/message` + `data.source.kind === 'user'`，从 `content` 中 `type === 'text'` 的块提取并以 `\n` 连接。

已知事件集合：`turn/start`、`turn/end`、`step/start`、`step/end`、`user/message`、`system/message`、`developer/message`、`assistant/message`、`assistant/attempt`、`tool/call`、`tool/result`、`request/header`、`request/context`、`session/compacted`、`approval/asked`、`approval/decided`、`job/registered`、`job/settled`。
（`approval/*`、`job/*` 被列入已知集合是必要的：fold 对它们有显式规则，资格判定也要能看到「待审批 / 待任务」，否则这些分支永远不可达。详见 §11 偏差说明。）

### 6.2 资格判定（`src/scan/scanner.mjs`，首个失败即记录）

按顺序，命中即跳过并在证据 `skipped` 中记录 `{sessionId, reason, detail}`（`reason` 不含 `skip:` 前缀）：

| 顺序 | 条件 | reason |
|---|---|---|
| 1 | `header.origin === 'subagent'` | `subagent` |
| 2 | `live === true` | `live` |
| 3 | `persisted !== true` | `not-persisted` |
| 4 | `readSession(id)` 抛错 | `read-failed` |
| 5 | `unknownCritical.length > 0` | `unknown-event` |
| 6 | `pendingApprovals.length > 0` | `pending-approval` |
| 7 | `pendingTools.length > 0` | `pending-tool` |
| 8 | `pendingJobs.length > 0` | `pending-job` |
| 9 | `openTurn !== null` | `open-turn` |
| 10 | `lastEndReason ∈ {interrupted, forked}` | `unconfirmed-end`（冷读会合成 interrupted，视为未确认） |
| 11 | `steps.open.length > 0` | `open-step` |
| 12 | `now - lastEventTime < sessionIdleMs` | `not-idle-6h` |

单条会话的任何异常都不会中断整轮扫描（`fold-failed` 兜底 reason）。

### 6.3 eligible 会话处理

按 `lastEventTime` 升序、最多 `scanLimit` 个：

1. 读 shadow 水位，`startSeq = lastSeq + 1`；没有新事件 → `stats.watermarkStable++`，**不写库**（幂等）。
2. 预清洗人类消息，在**内存**中生成候选记录（不落库）：
   `{ sessionId, seq, sourceKey: sha256('session:<id>:seq:<seq>'), contentDigest: sha256(text), textPreview: text 前 120 字符, textLength, eventTime, extractorVersion: 'stage2a-shadow-v1' }`
3. `advanceWatermark({lane:'shadow', ...})` 单条短事务 → `stats.watermarkAdvanced++`。

---

## 7. 空闲门控（`src/idle/tracker.mjs`）

- 状态机：`unavailable | busy | waiting | idle-ready | task-running | aborted`。
- **必须同时有** `ctx.sessionQuery`（扫描用）与 `ctx.agents`（可靠全局忙闲）；缺任一 → `unavailable`，永不启动任务，并记录原因。
- 初始忙闲取自 `ctx.agents.list()` 当前状态（不猜：`list()` 抛错也判 `unavailable`）。
- 订阅（只读）：`session/event`、`agent/status`、`agent/disposed`、`session/created`、`session/disposed`。
- `canStart()`：服务齐备 + 无忙碌 agent + 无 pending approval + `now - lastInteractionAt >= idleMs`。
- 等待期间任何交互 → 清定时器、重置静默窗口；任务运行期间任何交互 → `AbortController.abort('interaction')`，任务收到 `AbortSignal`，证据记 `abort`。
- `snapshot()`：`{ state, lastInteractionAt, busyAgents, pendingApprovals, idleMs, canStart, reliability }`。
- 证据日志条目：`{ at, kind: 'state'|'interaction'|'start'|'abort'|'finish'|'skip', state, detail }`。

> 说明：只有**已排队任务**时才会设置静默定时器，且定时器**不 unref**——保证 `idle-watch` 验收任务不会因进程提前退出而丢失；`ctx dispose` / `dispose()` 会清理定时器与监听。

---

## 8. 证据格式（验收契约，对应规格 §7）

`mode=scan-once`：

```json
{
  "ok": true, "mode": "scan-once", "at": "<ISO>", "plugin": "dme-harvester", "version": "0.1.0",
  "config": { "mode": "scan-once", "idleMs": 120000, "sessionIdleMs": 21600000, "scanLimit": 200,
              "maxMessageChars": 2000, "maxSessionChars": 8000, "longTaskMs": 0, "exitAfterRun": true },
  "db": { "path": "...state.sqlite3", "schemaVersion": 1, "journalMode": "wal", "synchronous": 2,
          "busyTimeout": 5000, "foreignKeys": true,
          "tables": ["scan_watermarks","seen_digests","budget_ledger"], "maxOpMs": 15.07 },
  "services": { "sessionQuery": true, "agents": true },
  "stats": { "listed": 18, "eligible": 1, "candidates": 1, "watermarkAdvanced": 1, "watermarkStable": 0,
             "skippedByReason": { "subagent": 2, "live": 2, "not-persisted": 1, "read-failed": 1,
               "unknown-event": 1, "pending-approval": 2, "pending-tool": 1, "pending-job": 1,
               "open-turn": 2, "unconfirmed-end": 2, "open-step": 1, "not-idle-6h": 1 } },
  "skipped": [ { "sessionId": "...", "reason": "pending-tool", "detail": "callIds=call-dme2a-1" } ],
  "candidates": [ { "sessionId": "...", "seq": 6, "sourceKey": "sha256:...", "contentDigest": "sha256:...",
                    "textPreview": "...", "textLength": 56, "eventTime": 1796960419458,
                    "extractorVersion": "stage2a-shadow-v1" } ],
  "watermarks": { "shadow": [ { "sessionId": "...", "lastSeq": 6, "lastEventTime": 1796960419458 } ],
                  "local": [], "remote": [] },
  "stage2a": { "seenDigestsRows": 0, "budgetLedgerRows": 0, "localAdvanced": 0, "remoteAdvanced": 0 },
  "timing": { "scanMs": 3.91 },
  "notes": []
}
```

`mode=idle-watch`：

```json
{
  "ok": true, "mode": "idle-watch", "at": "<ISO>", "plugin": "dme-harvester", "version": "0.1.0",
  "events": [ { "at": "<ISO>", "kind": "start", "state": "task-running", "detail": "task started" },
              { "at": "<ISO>", "kind": "abort", "state": "aborted", "detail": "interaction while task-running" } ],
  "final": { "state": "aborted", "lastInteractionAt": 1796982133465, "busyAgents": [], "pendingApprovals": [],
             "idleMs": 50, "canStart": false, "reliability": { "...": "..." } },
  "stats": { "starts": 1, "aborts": 1, "interactions": 1, "events": 1 },
  "notes": []
}
```

- 证据写入为**原子**（同目录临时文件 + `rename`）。
- `exitAfterRun: true` 时：`scan-once` 写完即 `exit(0)`；`idle-watch` 等任务 settle（`finish` 或 `abort`）写完再 `exit(0)`。

---

## 9. 安全边界（红线）

> 第 1–5、7 条中的“零模型 / 零网络 / 不依赖记忆插件”约束适用于 Stage 2A/2B。
> Stage 2C 仅在显式 `remote-once` 且四项门禁全满足时，通过 `ctx.llm.stream` 发出一次隔离调用（见 §14）；默认仍然零模型、零网络。

1. **只读会话**：只调用 `ctx.sessionQuery.listSessions/readSession`，绝不 `ctx.sessions.*`、绝不改会话文件。
2. **零模型**：不 import/create 任何 LLM、不调 `ctx.llm`、不建 agent。
3. **零网络**：无 fetch/http/https/socket 代码。
4. **与主记忆插件完全解耦**：不 import `@restregular/dsh-memory`、不读写其库。
5. **自有状态库之外不写**：SQLite 只写 `<DSH_HOME>/harvester/state.sqlite3`（或 `dbPath`）。
6. **Stage 2A 写权限**：只有 `scan_watermarks(lane='shadow')`；`local`/`remote` 抛 `LANE_NOT_AUTHORIZED_IN_STAGE_2A`；`seen_digests`/`budget_ledger` 的写/读入口默认抛 `NOT_AUTHORIZED_IN_STAGE_2A`（`allowStage2B` 默认 `false`，仅 `harvest-once` 与单元测试显式开启）。
7. **启动永不抛**：`apply()` 捕获自身异常；`inject = ['sessionQuery','agents']` 由 Cordis 在激活前等待，真实宿主缺服务时插件不会激活（也不会产出 `services.*:false` 证据）；“证据带 services.*:false” 分支只在直接调用 run/单测中可达。
8. **Stage 2B 写权限（硬锁）**：只允许经 `CandidateWriter` 写 `custom:harvest-inbox` / `note` / `['harvested','pending-review']` / `importance 0.5`；不提供任何删除、移动、导入、导出、清空、面板 HTTP、JSONL 直写路径；`remote` 水位永远禁止。
9. **2B 默认关闭**：`mode` 默认 `off`；只有显式配置 `harvest-once` 才会读记忆服务与写候选。`--selftest` 输出 `autoScan:false`。
10. **2C 默认零模型**：`remote.enabled=false`、`remote.authorized=false`、provider/model 为空。远程调用要求四者同时满足（`enabled&&authorized&&provider&&model`），缺任一项 → `skippedAll:true` + 零 `ctx.llm` 调用，**没有本地/其它 provider 回退**。
11. **2C 单次调用隔离**：每次调用选项**恰好** `provider/model/messages(单条 user)/maxTokens(≤1300)/signal`；禁止 `system`、`tools`、`toolHistory`、`sessionId`、历史消息等任何其它字段；每次调用新建 `AbortController`。
12. **2C 先脱敏后发送**：高置信凭据（sk-*、经典 ghp_* 与 github_pat_*、AKIA/ASIA、Bearer、PEM/PGP 私钥块、password/api_key/token 等赋值，含 DB_PASSWORD/GITHUB_TOKEN 形式）→ 整条消息**拒发**（不预留、不调用、不落正文，只报类别与计数）；主页路径/邮箱 → 替换为 `<HOME>`/`<EMAIL>` 后再发。
13. **2C 预算只增不减**：D6 上限（3/日、24000 入/日、4000 出/日、8000 入/次、1300 出/次、并发 1）是硬常量，配置只能调低；失败不退预留、不推进 remote 水位、不自动重试。
14. **2C 水位独立**：remote 模式只推进 `scan_watermarks(lane='remote')`，**绝不推进** `local`/`shadow`；失败/中止/暂停一律不推进。

---

## 10. 测试与自检

```bash
# 统一入口（Node 24.20 实测：node --test test/ 不再展开目录，会报 ERR_UNSUPPORTED_DIR_IMPORT）
node test/run-all.mjs

# 单文件调试
node --test test/remote.test.mjs
```

单元测试（无 DSH 宿主、无网络、无模型、无真实会话；SQLite 只开 `os.tmpdir()` 临时库）：
当前共 **238** 个（Stage 2A 54 + Stage 2B 48 + Stage 2C 68 + Stage 3 68），`node test/run-all.mjs` 全通过。

- `test/fold.test.mjs`：turn/step/tool/approval/job 折叠、未知事件（含 `ignorable`）、interrupted/forked、`lastEventTime/lastSeq` 单调、人类消息提取、自定义 knownTypes。
- `test/store.test.mjs`：WAL/FULL/busy_timeout/foreign_keys/user_version=1、三表 + 全部索引、shadow 水位幂等前进、非 shadow 抛错、2B guard、唯一键、重开保留水位、耗时记录、未来版本/坏 schema 拒绝、关闭后调用报错。
- `test/scanner.test.mjs`：18 个合成会话覆盖全部 12 种跳过原因 + 优先级组合 + 1 个 eligible；证据形状/字段；二扫幂等（`watermarkStable`、DB 不变）；追加事件后只推进 shadow；`scanLimit` 上限；`sessionQuery` 缺失时不抛错；预清洗各分支（来源过滤、空、system-reminder、连续重复、双上限）。
- `test/idle.test.mjs`：缺 agents/sessionQuery → `unavailable`；`agents.list()` 抛错不猜测；119s 不启动 / 120s 启动；交互重置静默窗口；审批阻塞；`agents.list()` 初始忙闲；任务中交互 → `AbortSignal` 打断；正常完成 start+finish；evidence 落盘字段；dispose 清理监听并拒绝排队任务。
- `test/writer.test.mjs`（Stage 2B，9 个）：强制 payload 形状（scope/kind/tags/importance）、`scope/tags/supersedes/contradicts/initial/id/kind/超长内容/非对象` 全部拒绝、拒绝发生在任何 memory 调用之前、writer 冻结且无修改/删除面、`getByIds` 精确 + 前缀读取、写后 scope/kind/tags 不匹配抛 `WRITER_RESPONSE_MISMATCH`、保存失败包装、**静态 grep 审计**（`writer.mjs` 只出现 `memory.save`/`memory.getByIds`，无 `fs/http/fetch`、无被禁 API 名）。
- `test/rules.test.mjs`（Stage 2B，16 个）：中英文 remember、preference/decision 全部标记、短内容/无标记/非 user 信封被忽略、跨消息去重、`maxCandidates` 上限、480 字符截断 + `…`、一条消息只产一个候选、空白折叠/列表符号剥离、无 seq 消息跳过、`sourceKey/candidateKey/contentDigest` 的 sha256 公式与「内容改写 + extractorVersion 变更后身份不变」。
- `test/harvest.test.mjs`（Stage 2B，19 个）：首轮写入并只推进 local（+shadow）、证据形状/字段、二轮幂等 0 写入、同会话新内容、写失败不推进且 orphaned、崩溃遗留 `prepared` 暂停且永不重提、确认记录被删 → reconcile 标 orphaned 且不重写、extractorVersion+内容改写不产生新写入、`maxCandidatesPerScan` 延迟到排空、会话字符上限只推进到已消费消息、跨会话同内容 `duplicate-content`、remote 永久禁止 / 非 2B 库的 guard、memory 缺失、写后校验不匹配、事件循环延迟测量、reconcile 只读、config 2B 字段、故障注入钩子、`after-prepared` 与 `after-write` 崩溃注入。
- `test/fixtures/fake-memory.mjs`：假 `ctx.memory`（`save`/`getByIds`/测试用 `forget`），模拟宿主 scope 归一化与故障开关。
- `test/redact.test.mjs`（Stage 2C，8 个）：`sk-*`/`ghp_*`/`AKIA*`/`Bearer`/私钥块/密码赋值 → 拒发且只输出类别与计数；Windows/macOS/Linux 主页路径 → `<HOME>`；邮箱 → `<EMAIL>`；干净中英文文本原样通过；非字符串输入；`buildPrompt` 结果不含原始凭据/PII。
- `test/budget.test.mjs`（Stage 2C，17 个）：D6 常量与「只能调低」钳制；UTF-8 字节 + 64 输入上界；按 UTC 日的调用/输入/输出上限；单次输入/输出上限；唯一 `request_id`；并发 1；预留计入用量；跨 UTC 午夜结算仍归预留日；`reserved→settled` 单向（不可重复结算）；缺 usage 回落预留；上报值超预留被钳制；失败保留预留（不退）；`markBudgetFailed`；非 2C 库的 Stage 2A guard；**无 schema 变更**（仍 3 表 + 原列）。
- `test/remote.test.mjs`（Stage 2C，30 个）：关闭/未授权/缺路由 → 零调用；provider 不可用 → 零调用；缺 memory/llm → 零调用；凭据命中 → 零预留零调用且证据不含密文；PII 替换后才发送；输入上界超 8000 拒发；**成功单次调用的精确选项断言**（键集合恰好 5 个、无 system/tools/toolHistory/sessionId）+ writer 落盘 + `origin:remote` 标签 + remote 水位推进 + local/shadow 不变；身份公式 `dme2c:*`；缺 usage → `reserved-fallback`；流异常 → `failure-fallback` + `rejected` 且二扫不重试；非法 finish；解析失败仍推进；无候选仍推进；崩溃遗留预留 → 暂停零调用；`remote-after-reserve` 故障钩子（含 `exit(9)` 与模式隔离）；状态库不可用；**撤权立即 abort**（无写入/无推进）；日调用上限；writer 失败 → orphaned 不推进；parser 严格性；prepared 竞争；blocked-redaction 的确定性推进；caps 只能调低；`maxTokens` 不得超过单次输出预留；plugin 级 `remote-once` 证据 + 事件监听 + `DME_HARVESTER_REVOKE_AFTER_MS` 测试钩子。
- `test/fixtures/fake-llm.mjs`：假 `ctx.llm`（异步生成器；记录收到的**精确** options；可省略 usage / 抛错 / 非法 finish / 挂起至 abort；`listProviders()`）。零真实模型。
- `migration/test/convert.test.mjs`（Stage 3，68 个）：契约驱动的只读转换器；每种处置的精确计数、作用域隔离、去重、PEM/Slack/裸 token 整块脱敏与产物无泄露、确认/待审路由、系统性刻度/词表不匹配 → exit 2、`--report-json` 不得覆盖源、源哈希不变、标签预算、空 bundle、`DSH_HOME` 受保护根；只使用 `os.tmpdir()` 与合成夹具。

自检入口（只打印静态配置，不开库、不连宿主、不写文件）：

```bash
node src/plugin.mjs --selftest
```

退出码约定：`--selftest` / 未知命令均 `exit(0)`（不会崩溃）；`exitAfterRun` 的 `scan-once` / `idle-watch` / `harvest-once` 写完证据后 `exit(0)`。故障注入命中时 `exit(9)`（仅测试）。

---

## 11. 与规格的偏差 / 实现说明（Stage 2A）

1. **已知事件集合包含 `approval/asked`、`approval/decided`、`job/registered`、`job/settled`**：规格 §3 的已知集合列表未列这四类，但 §3 的 fold 规则、§5 的 `pending-approval`/`pending-job` 资格判定都依赖它们；若不列入，这些分支会被 `unknown-event` 抢先吞掉而永远不可达。属解释性补全，已同步在 `src/scan/fold.mjs` 注释与本 README。
2. **Node 24 测试入口**：Node 24.20 把 `--test` 的位置参数当作文件/glob，**不再展开目录**（实测 `node --test test/` 报 ERR_UNSUPPORTED_DIR_IMPORT）。根 `package.json` 的 `test` 脚本统一为 `node test/run-all.mjs`，由它 import 全部测试文件并在同一 runner 进程执行（失败仍正确传播退出码）；也可以 `node --test test/remote.test.mjs` 单文件运行。
3. **证据字段为规格 §7 的超集（不缺失任何必需字段）**：`config` 含全部生效字段；`candidates[]` 额外含 §5 要求的 `extractorVersion`；`watermarks.shadow[]` 额外含 `lastEventTime`；`idle-watch` 证据额外含 `at/plugin/version`；`final` 为完整 snapshot（含 `state`）。
4. **预清洗 `stats.truncatedMessages`** 也统计「因会话总上限被截掉的整条消息」（只有 6 个规格字段，不新增 key）。
5. **空闲调度定时器只在有排队任务时创建且不 `unref`**：保证验收模式下 `idle-watch` 任务不会因 Node 提前退出而丢失；dispose 会清理。
6. **`scan-once` 在服务等待 5s 后仍继续**：若 `sessionQuery` 缺失则证据 `ok:false` 并带 `sessionQuery-unavailable` note；若仅 `agents` 缺失则扫描照常执行并在 `services.agents=false` + `services-partial` note 中如实反映（不会因此挂起进程）。注：真实 Cordis 作用域下这两个服务是 `inject` 前置条件，本分支仅在直接调用/单测中可达。

---

## 12. 目录结构

```
dsh-memory-harvester/
  package.json               # ESM，零依赖，scripts.test = node test/run-all.mjs
  cordis.patch.yml           # 独立 Loader entry: id=dme-harvester
  README.md
  src/
    plugin.mjs               # apply(ctx, config)、模式调度、证据落盘、--selftest
    config.mjs               # 默认值 / DSH_HOME / 宽松归一化
    host/types.ts            # 宿主契约类型（仅文档/编辑器支持，运行时不 import）
    host/contract.mjs        # 错误码、Stage 2A/2B guard、原子写、小工具
    store/schema.sql         # user_version=1 的 3 张业务表 + 索引
    store/store.mjs          # node:sqlite 状态库 + repository + 计时
    scan/fold.mjs            # 纯事件折叠
    scan/preclean.mjs        # 确定性预清洗
    scan/scanner.mjs         # 只读扫描、资格判定、shadow 水位、候选中转
    idle/tracker.mjs         # 空闲门控状态机 + AbortSignal + 证据日志
    candidate/writer.mjs     # 2B：CandidateWriter（D3 运行时硬锁，唯一候选写入口）
    extract/rules.mjs        # 2B：确定性 remember/preference/decision 提取 + 身份派生
    harvest/harvester.mjs    # 2B：reconcile -> extract -> 2PC -> local 水位 + 证据
    harvest/reconcile.mjs    # 2B：getByIds 对账 + prepared/orphaned 保守暂停
    harvest/fault.mjs        # 2B/2C：仅测试的故障注入钩子（默认 inert）
    remote/redact.mjs        # 2C：凭据扫描 + PII 替换（纯函数，先于预算/网络）
    remote/prompt.mjs        # 2C：确定性 prompt + 严格 JSON 解析器
    remote/budget.mjs        # 2C：D6 硬上限、UTC 日桶、估算、reserve/settle 门面
    remote/client.mjs        # 2C：单次隔离 ctx.llm.stream 客户端 + provider 就绪 + 撤销
    remote/remote-extract.mjs# 2C：脱敏 -> 预留 -> 单次调用 -> 结算 -> 独立 remote 水位
  migration/                 # Stage 3：只读迁移转换器（模板模式，见 §15）
    convert-legacy.mjs       # 契约驱动；默认干跑；拒绝生产 profile 路径；零网络
    legacy-contract.v1.json  # 未验证的旧格式契约（verified:false）
    MISSING-FIELDS.md        # 脱敏样本必须确认的字段/语义清单
    README.md                # 用法、保证、目标端导入损失
    fixtures/synthetic-legacy.v1.json
    test/convert.test.mjs    # 68 个 Stage 3 测试
  test/
    fold.test.mjs
    store.test.mjs
    scanner.test.mjs
    idle.test.mjs
    writer.test.mjs          # 2B
    rules.test.mjs           # 2B
    harvest.test.mjs         # 2B
    redact.test.mjs          # 2C
    budget.test.mjs          # 2C
    remote.test.mjs          # 2C
    fixtures/synthetic-sessions.mjs
    fixtures/fake-memory.mjs # 2B：假 ctx.memory
    fixtures/fake-llm.mjs    # 2C：假 ctx.llm（异步生成器，零真实模型）
    run-all.mjs              # npm test 统一入口（import 全部测试）
    package.json             # 让 test/ 目录可作为入口解析（见 §11）
```

---

## 13. Stage 2B：确定性提炼 + 2PC 候选写入

> Stage 2B 只在 `mode:'harvest-once'` 下运行，且必须显式配置。**默认 `mode:'off'`，自动扫描永久关闭（D8.4）**。
> 它仍然不调用模型、不联网、不写会话、不 import `@restregular/dsh-memory` 源码。

### 13.1 写什么（硬锁，不可通过配置放宽）

每个候选都通过 `src/candidate/writer.mjs` 的冻结 writer 写成一条隔离记录：

```json
{
  "content": "<确定性提取的正文>",
  "scope": "custom:harvest-inbox",
  "kind": "note",
  "tags": ["harvested", "pending-review", "rule:preference"],
  "importance": 0.5
}
```

- 宿主会把返回的 `scope` 归一化为裸名 `harvest-inbox`；写后校验同时接受 `harvest-inbox` 与 `custom:harvest-inbox`。
- `rule:<ruleKind>` 是附加标签（`remember|preference|decision`），两个必选标签永远存在。
- writer 在**任何 memory 调用之前**拒绝：`scope`（`FORMAL_SCOPE`）、`supersedes/contradicts/initial/id`（`FORBIDDEN_FIELD`）、`tags`（`INVALID_TAGS`）、非 `note` 的 `kind`（`INVALID_KIND`）、空/超长内容（`INVALID_CONTENT`）、未知字段（`FORBIDDEN_FIELD`）。
- writer 只调用 `memory.save` 与 `memory.getByIds`，对象 `Object.freeze`，**不存在**任何按 id 修改/删除/移动/导出/清空的方法（由 `test/writer.test.mjs` 的静态 grep 审计守护）。
- 写后校验 `scope/kind/必选 tags`（以及 id 必须存在）；不匹配抛 `WRITER_RESPONSE_MISMATCH`，**不删除、不重试**；该候选被标 `orphaned` 并进入报告。

### 13.2 身份模型（与内容、版本解耦）

```
sourceKey     = "sha256:" + sha256("dme2b:source:"    + sessionId + ":seq:" + messageSeq + ":rule:" + ruleKind)
candidateKey  = "sha256:" + sha256("dme2b:candidate:" + sourceKey)
contentDigest = "sha256:" + sha256(规范化正文)
```

- `sourceKey`/`candidateKey` **只**由 `sessionId + messageSeq + ruleKind` 派生，**绝不含** `extractorVersion`、时间戳或正文。
- 因此：同一消息在**正文改写**或**提升 extractorVersion** 之后仍映射到同一个候选，2B 不会重复写入，也不会因为版本升级而复活旧账。
- `contentDigest` 只对正文敏感，用于跨会话去重（`duplicate-content`）。

### 13.3 2PC 状态机（`seen_digests.status`）

```
insertPreparedCandidate ──► prepared ──markSubmitted──► submitted ──markConfirmed──► confirmed
                                 │                          │
                                 └──── markOrphaned ────────┴──► orphaned   （终态，永不重写）
```

一轮 pass 的固定顺序：`reconcile`（先跑）→ 逐会话 `pre-clean → extract` → 逐候选
`already-seen? → duplicate-content? → prepared → save → submitted → getById 校验 → confirmed`。

水位推进规则（local 是唯一被推进的写水位）：

1. 只有该会话**全部候选都已持久化**（无写失败、无 deferral、无暂停/orphaned 行）才 `advanceLocalWatermark`；
2. `local` 与 `shadow` 在成功时一起前进（shadow 仍是只读扫描水位），`remote` 永远禁止（抛 `LANE_NOT_AUTHORIZED_IN_STAGE_2B`）；
3. 写失败 → 不推进，候选标 `orphaned` 并报告，继续下一个会话；
4. 崩溃遗留 `prepared` → 一律暂停并报告，**严禁自动重提**；该会话 local 水位不推进；
5. 查不到记录（被删除或归档，无法区分）→ 一律 `orphaned` 并报告，**严禁重写**。

### 13.4 对账（`reconcile.mjs`）

- 每轮 pass 开始先对 `submitted/confirmed` 行做 `memory.getByIds([memory_record_id])`：
  找到 → `markConfirmed`（幂等）；找不到 → `markOrphaned` + 报告 `record-not-found (deleted or archived)`。
- `prepared` 行：只报告 `{status:'paused', reason:'crash-leftover prepared state; manual review required'}`，不重试。
- `submitted/confirmed` 但缺 `memory_record_id` 的行：同样 `paused` 报告（无法验证）。
- 读取异常 ≠ 记录不存在：读取失败只记 error 并保持原状态，**绝不**因此标 orphaned。
- reconcile **只读 memory**，不做任何 forget/delete/写操作；证据里给出 `{checked, confirmed, orphaned, paused}`。

### 13.5 提取规则（确定性，零模型）

`src/extract/rules.mjs` 对每条已预清洗的 user 消息按顺序匹配、每条消息**最多一个**候选：

1. **remember**：`(?:请)?记住[：:\s]*(.+)$` 或 `\bremember(?: that)?[:,]?\s*(.+)$/i`，正文取捕获组，`< 4` 字符则该规则不产出；
2. **preference**：`我习惯/我偏好/我更喜欢/我一般用/我通常用/以后都用/请统一用/请优先用/优先使用/不要用/以后不要/我要求用/统一用`，取**包含标记的第一句**，要求 `>= 8` 字符；
3. **decision**：`我们决定/决定：/最后决定/方案定为/结论是/约定：/以后统一/拍板/最终选择`，同样取第一句，要求 `>= 8` 字符。

正文归一化：折叠空白/换行、去首尾空白、剥离前导列表符号（`-`/`*`/`1.`）；单条上限 480 字符（超长截断并加 `…`，`truncated:true`）；同会话内相同正文只保留第一条；非 `user` 来源的消息（防御性二次检查）与无有效 `seq` 的消息直接跳过（无法建立稳定身份）。

### 13.6 批量控制 + 事件循环延迟

- 每轮 pass 的**写入数**受 `maxCandidatesPerScan`（默认 5，1..50）限制；超出的候选记为 `deferred`，该会话不推进 local 水位（下一轮继续，幂等）。
- **窗口式预清洗**：只对新窗口（`seq >= local.lastSeq + 1`）做预清洗，避免 `maxSessionChars` 每次都截断同一段头部导致尾部永远无法被收割。若窗口尾部因字符上限被丢弃，本轮水位只推进到**已消费的最后一条**消息（note `session-partial-window`），下一轮继续排空，绝不静默跳过。
- 每个候选之间 `await setImmediate(...)` 让出事件循环；整轮 pass 用 `perf_hooks.monitorEventLoopDelay({resolution: eventLoopResolutionMs})` 测量，证据给出 `{maxMs, meanMs, p99Ms, samples, resolutionMs}`。

### 13.7 证据（`mode:'harvest-once'`）

```json
{
  "ok": true, "mode": "harvest-once", "at": "<ISO>", "plugin": "dme-harvester", "version": "0.1.0",
  "config": { "extractorVersion": "stage2b-local-v1", "maxCandidatesPerScan": 5, "autoScan": false, "...": "..." },
  "services": { "sessionQuery": true, "agents": true, "memory": true },
  "reconcile": { "checked": 2, "confirmed": 2, "orphaned": 0, "paused": [] },
  "extraction": { "eligibleSessions": 1, "candidates": 2, "written": 2, "deferred": 0,
                  "skipped": [], "writtenRecords": [ { "candidateKey": "sha256:...", "memoryRecordId": "...", "ruleKind": "preference" } ] },
  "watermarks": { "shadow": [ { "sessionId": "...", "lastSeq": 4, "lastEventTime": 123 } ],
                  "local":  [ { "sessionId": "...", "lastSeq": 4, "lastEventTime": 123 } ], "remote": [] },
  "seen": { "prepared": 0, "submitted": 0, "confirmed": 2, "orphaned": 0 },
  "stage2b": { "remoteAdvanced": 0, "formalScopeWrites": 0, "autoScanEnabled": false },
  "eventLoop": { "maxMs": 12.3, "meanMs": 1.1, "p99Ms": 8.2, "samples": 120, "resolutionMs": 20 },
  "db": { "path": "...", "schemaVersion": 1, "journalMode": "wal", "...": "..." },
  "timing": { "harvestMs": 512, "maxOpMs": 9 },
  "notes": []
}
```

证据同样以「临时文件 + rename」原子写入 `evidenceFile`；`exitAfterRun` 时写完后 `exit(0)`。

### 13.8 故障注入（仅测试）

`DME_HARVESTER_FAULT=after-prepared|after-write`（或配置 `faultAfterPrepared/faultAfterWrite`）在
`mode:'harvest-once'` 下于对应 2PC 钩子执行 `process.exit(9)`，用于验收「崩溃后恢复」：

| 注入点 | 崩溃瞬间的账本状态 | 恢复后的预期 |
|---|---|---|
| `after-prepared` | `seen_digests` 有 `prepared` 行、memory 无记录 | 下一轮 reconcile 报告 `paused`；**不重提、不写、不推进 local** |
| `after-write` | memory 有记录、`seen_digests` 仍是 `prepared` | 同上：暂停并报告，孤立记录留在 inbox 等人工处理 |

在 `mode` 不是 `harvest-once` 时，env/配置钩子一律 inert 并在 `notes` 中记录忽略原因。

### 13.9 已知残余边界（D4 / 防复活）

- `memory.getByIds` 返回空**无法区分**「已被删除」与「被归档/暂不可见」；2B 一律按「不可用」处理：标 `orphaned`、报告、**永不重写**。
- 因此 2B 承诺的是「不复活已删除记录」，代价是**可能长期保留孤立的 inbox 行**（`orphaned`/`paused`）。清理必须由人工在面板侧处理，本插件不提供删除路径。
- 崩溃遗留 `prepared` 行会让对应会话的 local 水位**永久停在原地**（每次 pass 都报告），这是有意的安全失败模式：宁可停滞并报警，不可自动重写。

### 13.10 Stage 2B 的偏差 / 实现说明

1. **提取阶段上限**：`extractCandidates` 的 `maxCandidates` 由 harvester 固定为每会话每轮 200（`MAX_EXTRACTED_PER_SESSION`），与写入预算 `maxCandidatesPerScan` 解耦。若单窗口内候选超过 200，水位只推进到最后一条已处理消息（`extraction-capped` note），下一轮继续；若同时被写入预算阻塞则不推进，由下一轮重提。已有回归测试覆盖 201 条候选跨轮耗尽。
2. **shadow 与 local 同步推进**：规格允许「shadow 仍可由只读扫描推进」；2B 在**同一会话成功分支**中按同一 `watermarkSeq` 推进 shadow+local，失败/延迟/暂停时两者都不动。两次 UPSERT 目前是独立事务：若进程恰在两次写入之间崩溃，local 可能领先 shadow（只影响只读影子扫描的幂等性，不影响候选防重与已写数据）。
3. **暂停行按会话定位**：`seen_digests` 没有 `session_id` 列，且不允许加表/加列。harvester 用 `sourceKey → sessionId` 映射（本轮重新提取得到的候选）把 reconcile 的 `paused` 行归位到具体会话；无法映射的暂停行只在证据中报告（其候选键仍会通过 `already-seen` 阻止重提，安全边界不依赖该映射）。
4. **`orphaned` 行同样阻塞该会话 local 水位**：写失败后如果不阻塞，下一轮 `already-seen` 会静默跳过并推进水位，等于永久丢弃该消息且无告警；阻塞后该会话停留在「需人工复核」状态。属保守强化。
5. **`decision` 额外接受 ASCII 冒号**（`决定:`、`约定:`）以及 `preference` 的标记子串匹配：规格列出的是中文全角形式，这里按确定性字符串包含处理，不引入模糊匹配。
6. **故障注入除 env 外也接受配置开关**：规格只写 env，但 §2 又要求 config 有 `faultAfterPrepared/faultAfterWrite` 字段；实现为「env 优先，配置次之，都只在 harvest-once 下生效」。
7. **`WRITER_UNAVAILABLE/WRITER_SAVE_FAILED/WRITER_READ_FAILED/INVALID_IMPORTANCE` 为规格错误码列表的超集**：规格给出的 6 个错误码全部实现且可触发，其余用于把宿主异常包装成可判定错误（不回退为静默行为）。
8. **`config.memoryScope` 不可覆盖**：任何覆盖尝试被拒绝（`config:memoryScope-not-overridable`）且常量生效；writer 内部另有硬编码，双保险。
9. **证据 `config` 是 Stage 2A 字段的超集**（新增 `extractorVersion/maxCandidatesPerScan/autoScan`），不删除任何既有字段；`autoScan` 恒为 `false`。

---

## 14. Stage 2C：隔离的远程提炼（本地脱敏 + D6 硬预算）

> Stage 2C 只在 `mode:'remote-once'` **且** `remote.enabled===true && remote.authorized===true`
> **且** provider 与 model 都显式非空时，才可能产生**一次**模型调用。默认全部关闭，**零自动调用、零回退**。
> 其余模式（含默认 `off`）永远不会调用 `ctx.llm`。

### 14.1 本地优先：为什么默认永远不会发请求

远程调用需要**同时**满足四个条件：

```
remote.enabled === true && remote.authorized === true
&& remote.provider 非空 && remote.model 非空
```

缺任一项 → 证据 `remote.skippedAll:true`、`remote.calls:0`，并在 `notes` 里给出
`skip:remote-disabled` / `skip:remote-not-authorized` / `skip:remote-missing-route`。
**没有**任何「本地兜底 / 换 provider / 换 model / 走 shadow」的回退路径：缺条件就是不发。
`ctx.llm` 也**不**在 `inject` 列表里（它只在 `remote-once` 被读取），因此默认 `off` 的插件激活不依赖 llm 服务。

### 14.2 先脱敏，再预算，最后才可能联网

每条候选消息（`source.kind==='user'`、`seq >= remote 水位+1`、已预清洗）的执行顺序是固定的：

1. **凭据扫描**（纯本地、纯函数）：`sk-*`、`ghp_*/gho_*/ghu_*/ghs_*/ghr_*`、`AKIA*`、`Authorization: Bearer <token>`、
   PEM 私钥块、`password/api_key/secret/token = ...` 赋值 → **整条消息拒发**：
   不预留预算、不调用模型、不写候选、**原始文本也不会出现在 prompt/日志/证据里**（
   内部 `text` 直接置 `null`，证据只含类别与命中计数）。该消息记 `blocked-redaction` 并确定性跳过
   （它永远不可能被发送，因此 remote 水位可以越过它；这条消息不会被写入任何地方）。
2. **PII 替换**：Windows `C:\Users\<x>`、macOS `/Users/<x>`、Linux `/home/<x>` → `<HOME>`；
   邮箱 → `<EMAIL>`。发送的是替换后的文本，原始 PII 不落 prompt。
3. **输入上界估算**：`upperBound = utf8ByteLength(prompt) * estimatedTokensPerByte + 64`
   （系数下限 1，因此上界恒 ≥ 字节数+64）。`upperBound > 8000` → `input-upper-bound-exceeded`，**不预留、不调用**。
4. 只有以上都通过，才进入预算事务 → 才可能出现网络动作。

### 14.3 单次调用契约（隔离硬约束）

每个消息**恰好一次**调用，传入的 options **只有**这五个键：

```js
{
  provider,          // 来自 config.remote.provider（显式配置，不推断）
  model,             // 来自 config.remote.model（显式配置，不推断）
  messages: [ { role: 'user', content: [ { type: 'text', text: <已脱敏 prompt> } ] } ],
  maxTokens: 1300,   // ≤ perCallOutputTokenLimit（硬上限 1300）
  signal,            // 每次调用新建 AbortController；超时/撤权即 abort
}
```

**禁止**出现：`system`、`tools`、`toolHistory`、`sessionId`、任何历史消息、`stop`/`temperature` 等。
`test/remote.test.mjs` 直接断言键集合恰好为 `['maxTokens','messages','model','provider','signal']`。
调用前先轮询 `ctx.llm.listProviders()`（只读就绪探测，不产生模型流量）最多 `providerWaitMs`；
provider 不在列表 → `provider-unavailable` fail-closed，**不发**。

> 说明：`listProviders` 是宿主服务表查询，不是模型流量；本插件唯一产生模型流量的调用是 `ctx.llm.stream`。

### 14.4 D6 预算（硬常量，配置只能调低）

| 上限 | 值 | 说明 |
|---|---|---|
| 调用/日 | 3 | 预留时校验 |
| 输入 token/日 | 24000 | 预留（上界）计入 |
| 输出 token/日 | 4000 | 预留 1300/次 计入 |
| 输入 token/次 | 8000 | 上界 > 8000 直接拒发（连预留都不做） |
| 输出 token/次 | 1300 | 同时是 `maxTokens` |
| 并发 | 1 | 存在未结算 `reserved` 行时无法再预留 |

- 日桶按**预留时刻的 UTC 日历日**（`YYYY-MM-DD`）划分；结算不改 `utc_date`，因此**跨 UTC 午夜结算仍归预留日**。
- 配置只可**调低**：`remote.dailyCallLimit` 等超上限会被钳制并记 `config:remote-clamped-*`；
  store 内 `D6_LIMITS` 再独立钳制一次（双保险，调用方传 `caps` 也无法放宽）。
- 记账只用既有 `budget_ledger` 表（**无新表、无新列、`user_version` 仍为 1**）：
  `request_id = candidateKey`（唯一）、`lane='remote'`、`utc_date`、`reserved_input`、`reserved_output=1300`。

### 14.5 预留 / 结算语义（fail-closed，不退不重试）

```
reserveRemoteBudget → status='reserved'
      │
      ├─ 正常返回且有 usage      → settled = 实际 usage（超过预留则钳制到预留）   usageSource='reported'
      ├─ 正常返回但缺 usage 块   → settled = 预留值                              usageSource='reserved-fallback'
      └─ 流异常/超时/撤权/非法 finish → settled = 预留值（不退预留）              usageSource='failure-fallback'
```

- **不退预留**：失败也按预留消耗记账（宁可多算，不可少算）。
- **不自动重试**：失败/中止时该消息同时落一条 `seen_digests(status='rejected')` 终态，
  下一轮以 `already-seen(status=rejected)` 跳过（预留已花掉，重试等于二次计费）。
- **崩溃保留预留**：`DME_HARVESTER_FAULT=remote-after-reserve` 在预留提交后 `process.exit(9)`；
  下一轮看到 `status='reserved'` 的遗留行 → 整个 pass **暂停**（`pending-reservation`，
  并发 1 意味着无法再预留），只报告、不重试、不退款；需人工复核。
- `remoteDailyUsage(utc_date)` = 已结算 + 未结算预留（`calls/inputTokens/outputTokens` 与 `reserved*`）。

### 14.6 候选身份与写入（沿用 2B 的冻结 writer）

```
sourceKey    = "sha256:" + sha256("dme2c:source:"    + sessionId + ":seq:" + messageSeq + ":remote")
candidateKey = "sha256:" + sha256("dme2c:candidate:" + sourceKey)
```

- 身份**不含**版本/正文/时间；一条消息**最多一个**候选（每消息一次调用）。
- 输出解析极严：只取第一个平衡 JSON 对象，`candidates` 数组**最多 1 项**，
  `content` 1..480 字符，`ruleKind ∈ {preference,remember,decision}`；scope/tags/id 一律不信模型。
- 写入仍走 `CandidateWriter`（只 `memory.save` / `memory.getByIds`）：
  `scope='custom:harvest-inbox'`、`kind='note'`、`tags=['harvested','pending-review','rule:<kind>','origin:remote']`、`importance=0.5`。
  （`origin:'remote'` 是 writer 唯一允许的可选标签来源；其它 origin 值抛 `INVALID_ORIGIN`。）
- 流程：`insertPreparedCandidate → write → markSubmitted → markConfirmed`；
  写失败 → `markOrphaned` + 不推进水位。**不执行 reconcile**（2C 不做复活/对账扫描）。

### 14.7 独立 remote 水位

- 只推进 `scan_watermarks(lane='remote')`，`local`/`shadow` 在远程模式下**一个字节都不写**
  （证据 `watermarks.localUnchanged` 由前后快照比对给出）。
- 何时推进：该消息得到**确定结论**之后（`written` / `no-candidate` / `parse-failed` /
  `already-seen` / `blocked-redaction` / `input-upper-bound-exceeded`）。
- 何时**不**推进：`failure`（流异常/超时/撤权/非法 finish）、`pending-reservation`、预算耗尽；
  这些情况直接结束本会话/本 pass，绝不跳过消息静默前进。

### 14.8 撤权（revocation）

- 插件监听 `ctx.on('dme-harvester/remote-revoke', reason => ...)`；事件到达时对**进行中**的调用
  `controller.abort('revoked')`，`runIsolatedCall` 立即结束（测试断言 <2s、实际 ~30ms），
  该消息按失败结算（`failure-fallback`）且不写候选、不推进水位。
- 仅测试钩子：`DME_HARVESTER_REVOKE_AFTER_MS=<ms>` 在 `remote-once` 下延时 N ms 后
  **通过真实事件路径** `ctx.emit('dme-harvester/remote-revoke','test-hook')` 触发撤权（其它模式 inert 并记 note）。
  该钩子只用于验收「撤权立即生效」，生产不要设置。

### 14.9 证据（`mode:'remote-once'`）

```json
{
  "ok": true, "mode": "remote-once", "plugin": "dme-harvester", "version": "0.1.0",
  "remote": { "enabled": true, "authorized": true, "provider": "dme-mock", "model": "dme-mock-model",
              "calls": 1, "skippedAll": false },
  "caps": { "dailyCalls": 3, "dailyInputTokens": 24000, "dailyOutputTokens": 4000,
            "perCallInputTokens": 8000, "perCallOutputTokens": 1300, "concurrency": 1 },
  "budget": { "date": "2026-12-11", "before": {...}, "after": {...},
              "reserved": [ { "requestId": "sha256:...", "reservedInput": 120, "reservedOutput": 1300 } ],
              "settled": [ { "requestId": "sha256:...", "input": 14, "output": 8, "usageSource": "reported" } ] },
  "redaction": { "scanned": 1, "blocked": 0, "redacted": 0 },
  "outcomes": [ { "sessionId": "...", "seq": 2, "candidateKey": "sha256:...", "status": "written",
                  "detail": "memoryRecordId=..." } ],
  "written": [ { "candidateKey": "sha256:...", "memoryRecordId": "...", "ruleKind": "preference" } ],
  "watermarks": { "remote": [ { "sessionId": "...", "lastSeq": 2 } ], "localUnchanged": true },
  "seen": { "prepared": 0, "submitted": 0, "confirmed": 1, "orphaned": 0 },
  "failure": null,
  "eventLoop": { "maxMs": 1, "meanMs": 1, "p99Ms": 1, "samples": 10, "resolutionMs": 20 },
  "db": { "path": "...", "schemaVersion": 1, "journalMode": "wal", "...": "..." },
  "timing": { "remoteMs": 100, "maxOpMs": 5 },
  "notes": []
}
```

- `outcomes[].status ∈ {written, already-seen, pending-reservation, blocked-redaction,
  input-upper-bound-exceeded, parse-failed, failure, no-candidate}`。
- 证据只含**类别/计数/ID**，绝不含原始消息文本、凭据或 PII。
- 原子写入 `evidenceFile`；`exitAfterRun` 时与 `harvest-once` 一致：**1500ms** 后再 `exit(0)`
  （`dsh-memory` 有界写回窗口，立即退出可能丢候选）。
- 事件循环延迟与 2B 同一实现（`perf_hooks.monitorEventLoopDelay`）。

### 14.10 需要真实 DSH 宿主才能验证的项（NOT-TESTED）

以下全部只是**本地 mock/假实现**验证过的管线，尚未在真实宿主、真实 provider 上验证：

1. `ctx.llm.stream` 的真实 chunk 形状（`text-delta`/`usage`/`finish` 的字段与 finish 取值集合）与真实 usage 语义 —— NOT-TESTED。
2. `ctx.llm.listProviders()` 的真实返回结构（本实现接受字符串或 `{id}`/`{provider}` 对象）与真实就绪时序 —— NOT-TESTED。
3. 真实 provider 的 token 计数与 `estimatedTokensPerByte=1` 上界的关系（本地只验证上界计算与拒发逻辑，未验证真实计费一致性） —— NOT-TESTED。
4. 真实 `ctx.memory.save` 对新增 `origin:remote` 标签的保留行为（2B 已验证 2 个必选标签） —— NOT-TESTED。
5. `ctx.emit('dme-harvester/remote-revoke')` 在真实 Cordis 事件总线上的派发 —— NOT-TESTED（本地用等价 fake bus）。
6. `dsh-memory` 的真实写回延迟是否 ≤1500ms —— NOT-TESTED（2B 同样边界）。

### 14.11 Stage 2C 的偏差 / 实现说明

1. **`blocked-redaction` 允许越过水位**：规格只写「skip，继续下一条消息」。若不允许越过，
   含凭据的消息会让整个会话永久卡死（后面所有消息都处理不到）；因此把「确定性拒发」当作
   已处理的结论并推进 remote 水位。消息本身不写入任何地方，也不产生任何费用。
2. **失败落 `rejected` 终态**：规格要求「不推进水位、不自动重试」，但仅不推进水位会让**下一次**
   pass 重新为同一消息付费（等于自动重试）。实现用既有 `seen_digests.status='rejected'`（schema 已允许）
   记录失败身份，使下一轮 `already-seen` 跳过；`seen` 证据仍只有规格的 4 个计数键，
   失败原因只出现在 `outcomes[].detail` / `notes`（不新增列）。
3. **`budget.reserved/settled` 只报告本 pass 的条目**；崩溃遗留的 `reserved` 行通过
   `outcomes[].status='pending-reservation'` + `notes:paused:pending-reservation` 报告（`sessionId/seq` 为 `null`，
   因为 `seen_digests/budget_ledger` 都不存 session 映射，不伪造）。
4. **上报 usage 超过预留时钳制**：`reported` 值 > 预留上界时按预留结算并记 note/`usageSource='reported'`，
   以保证 D6 日上限不可能被伪造的 usage 撑破（保守方向，不会少记）。
5. **`markBudgetFailed` 只做「保留预结算为 settled」**，失败原因仅进证据（无新列），符合规格 §2 的说明。
6. **不做 reconcile、不 prune**：2C 规格未要求对账与清理；`budget_ledger`/`seen_digests` 在 2C 只增不删。
7. **`remote.listProviders` 就绪探测**：见 §14.3 说明（只读服务表查询，非模型流量）。
8. **`store` 侧新增 `D6_LIMITS` 常量与 `assertRemoteLane` guard**：与 `budget.mjs` 的 `D6_CAPS` 双处定义，
   是刻意的「双保险」（配置层 → 门面层 → store 层三次钳制）；`local`/`shadow` 无法经
   `advanceRemoteWatermark` 推进（抛 `LANE_NOT_AUTHORIZED_IN_STAGE_2C`）。
9. **`remote.maxTokensPerCall` 只影响 `maxTokens`**，`perCallOutputTokenLimit` 只影响预留/日上限；
   两者默认都 1300，且都不能超过 1300。
10. **`origin:'remote'` 是对冻结 writer 的唯一扩展**：writer 仍只调用 `memory.save`/`memory.getByIds`、
    仍强制 scope/kind/tags/importance，且 `tags` 入参依旧被拒绝；`origin` 只允许 `'remote'`。
11. **`watermarks.remote[]` 额外含 `lastEventTime`**（与 2B 证据一致），是规格字段的超集，不缺失任何规格字段。
12. **`timestamp`（`at`）不在 2C 证据里**：严格按规格 §5 的键集合输出（17 个键），不自行增加 `at`；
    时间信息体现在 `budget.date` 与 `timing` 中。

---

## 15. Stage 3：只读旧记忆迁移转换器 + 手动切换 Runbook

> 只交付**只读转换器模板**与**供用户手动执行**的切换手册；不读取生产真实旧记忆、不修改日常
> profile、不自动导入、不自动回滚、不执行 `git push`。

### 15.1 交付件

| 文件 | 作用 |
|---|---|
| `docs/MIGRATION-RUNBOOK.md` | 手动备份 → 锁定版安装/挂载 → 旧记忆导入（如适用）→ 停用旧插件 → 6 标签面板审阅 → 纯手动回滚 |
| `docs/STAGE-3-DELIVERABLES.md` | Stage 3 交付清单、验收声明、证据与 NOT-TESTED |
| `docs/STAGE-3-IMPL-SPEC.md` | 转换器实现规格（内部） |
| `migration/convert-legacy.mjs` | 只读转换器（默认干跑；契约驱动；失败关闭；零网络；拒绝生产 profile 路径） |
| `migration/legacy-contract.v1.json` | 旧格式契约（`verified:false`，需脱敏样本确认） |
| `migration/MISSING-FIELDS.md` | 缺少样本时必须确认的 33 项字段/语义（A–H 编号项，含 F6 目标 denylist），另含 I/J 行动表 |
| `migration/fixtures/synthetic-legacy.v1.json` | 合成样本（非真实数据） |
| `migration/test/convert.test.mjs` | 68 个测试（全量 216/216 通过） |
| `tools/stage3/*` | 干跑、产物独立校验、静态审计、目录指纹 |

### 15.2 关键语义

- **正文脱敏后保留**：凭据 → `<REDACTED:SECRET>`（记录转 `harvest-inbox` 待审）；主页路径/邮箱
  → `<HOME>`/`<EMAIL>`；超 4000 字符的正文拒绝而非截断。
- **不擅自提升确认状态**：只有 `confidence >= 1` 且 kind ∈ `{fact,decision,preference,procedure}`
  且未被凭据脱敏的记录才进原作用域；其余进 `custom:harvest-inbox`（`pending-review`）。
- **保持作用域隔离**：`global`→`global`，`workspace`→`project:<规范化绝对路径>`；不跨作用域合并。
- **排除非当前记录**：`superseded`/`retired`/`expired`/`deleted`（含墓碑标记）全部排除并计数。
- **时间/来源**：目标 `importRecords` 会重置 `createdAt/updatedAt`（0.60.2 源码事实），来源无字段
  可承载；转换器用 `legacy-created-YYYYMMDD`、`legacy-id-<id>` 标签补偿并报告损失。

### 15.3 边界与已知损失

1. 没有脱敏样本时只交付模板：干跑只使用合成夹具，真实旧格式**未验证**。
2. 目标导入不保留 id、`supersedes/contradicts`、`source/provenance`、原始时间戳；重复导入按
   “作用域 + 内容”去重。
3. `project:<路径>` 会保留工作区字面路径；home 下路径会在 bundle 中出现（不可避免，已告警）。
4. 远程提炼保持关闭；本阶段不启用向量/LLM 重排、不安装 llama.cpp、不下载模型。

---

## 16. Review 修复与效率加固（2026-12-15）

本次审查修复了扫描配额饥饿、>200 候选截断漏采、远程 usage 单边少记、遗留 `prepared` 越水位、跨 UTC 午夜预算日、脱敏遗漏、空闲门控异步失败与证据日志 O(n) 搬运等问题；细节、测试与微基准见 [CHANGELOG.md](./CHANGELOG.md)。全量测试共 **238** 项。

## License

MIT © 2026 sxie19300-create. See [LICENSE](./LICENSE).


