# DME Hybrid Memory V1 — Stage 2B 验收报告

- **阶段判定：CONDITIONAL-GO**
- 判定时间：2026-12-11（Asia/Shanghai）
- 判定范围：CandidateWriter（D3）运行时受控写入、本地确定性提炼、双层标识（D4/D8.2）、保守 2PC 与防删除复活、性能/资源门禁
- **授权边界**：仅 Stage 2B。未进入 Stage 2C / Stage 3；未修改生产环境；未 Fork 或修改 `@restregular/dsh-memory`。

---

## 1. 判定摘要

| 验收项 | 结果 | 说明 |
|---|---|---|
| 双插件隔离 profile（memory 0.60.2 + harvester 0.1.0） | PASS | `dme-test-hybrid`；组合树 204 entry，memory=1、harvester=1、无重复、无 file://；纯词法（`vector-disabled`）、`extraScopes: []` |
| CandidateWriter（D3）运行时硬锁 | PASS | 仅经 `ctx.memory.save` / `getByIds`；scope=`custom:harvest-inbox`、kind=`note`、tags 含 `harvested`/`pending-review`；越权字段运行时拒绝（9 个单测） |
| 本地确定性提炼（0 模型） | PASS | 7 个合格会话 → 6 候选 → 5 写入；preference/remember/decision；注入消息/未完成/子代理/待审批全部跳过 |
| 双层标识与映射 | PASS | `candidate_key`（幂等）+ 独立 `source_key`（session+seq+rule，不含版本/正文）+ `content_digest`；`memory_record_id` 写回 SQLite |
| 轻量 2PC | PASS | `prepared → save → submitted → confirmed`；5 条 confirmed；崩溃注入后 prepared 保留、暂停报告、不重提 |
| 每次扫描前 getByIds 对账 | PASS | 二扫/删除后/版本升级均 reconcile；删除后 orphaned=1 且不重写 |
| 重复扫描 0 重复候选 | PASS | 第二轮 written=0（本地水位门控）+ 记录数不变（5） |
| 删除后升级 extractor_version / 改写正文同一 source_key 不复活 | PASS | 模拟水位丢失后重提 → already-seen 跳过；删除后 reconcile orphaned；memory 无 RESURRECT 内容 |
| 崩溃与重启状态一致 | PASS | 两种崩溃注入（prepared 后 / 写入后）重启后 prepared=1、paused=1、无重复记录 |
| 0 正式作用域写入 | PASS | scopeStats 仅 `harvest-inbox`；`global` 记录数 0；writer 静态审计仅 save/getByIds |
| 默认安装态关闭自动扫描（D8.4） | PASS | 默认 `mode:'off'`；selftest `autoScan:false`；证据 `stage2b.autoScanEnabled=false` |
| 事件循环延迟测量（对应 2A C4） | **部分** | 已测量：max **≈200–230ms**、mean≈34ms（harvest 首轮，含旧会话读取）；需在 Stage 2C 前决定分片/worker |
| 60s 资源增量 | PASS | RSS **−1.57 MiB**（≤30）、CPU −0.0007%/核（≤0.5）、峰值 −0.26 MiB（未触发熔断） |
| 单元测试 | PASS | **93/93**（原有 49 + 新增 44） |
| 零出站 | PASS | 全部 run：non-loopback **0**、拒绝代理记录 **0**、guard blocked **0** |

**综合：CONDITIONAL-GO** —— Stage 2B 的写入控制、身份、2PC、防复活与默认关闭均通过；防复活残留边界（D4）与事件循环延迟为已披露的条件项。

---

## 2. 隔离与配置（全部保持）

| 项 | 实测 |
|---|---|
| Profile | `dme-test-hybrid`：`@deepseek-ai/dsh-base` + web-app + `@restregular/dsh-memory@0.60.2` + `dsh-memory-harvester@0.1.0` |
| 组合树 | 204 entries；`dsh-memory` 恰 1、`dme-harvester` 恰 1、无重复 id、无 `file://` 解析源 |
| 纯词法 | patch：`retrieval.vector.enabled:false`、`retrieval.llm.enabled:false`；运行时 `searchForPanel.mode='lexical'`、`reason='vector-disabled'` |
| 授权扩权 | `inject.extraScopes: []`（静态核对） |
| 记忆库 | `dme-test\home\memory-store-hybrid`（与 Stage 1 的 `memory-store` 分离；后者未被写入） |
| 状态库 | `dme-test\home\harvester\stage2b\state-*.sqlite3`（WAL / FULL / busy_timeout=5000 / FK=ON / user_version=1） |
| 网络边界 | netguard + 本地拒绝代理 + 全环境重定向；全部 run `nonLoopback=0`、`denyProxy=0` |
| 生产环境 | 未触碰 `C:\Users\<user>\.dsh`（`harvester` 目录不存在、profile 不存在）；未修改 dsh-memory 源码/未 fork |

---

## 3. CandidateWriter（D3）运行时受控写入

实现：`src/candidate/writer.mjs`（冻结对象）。

- 唯一允许的 memory 调用：`memory.save` 与 `memory.getByIds`（静态审计 `writerMemoryCalls=["save","getByIds"]`）；
- 强制 payload：`scope:'custom:harvest-inbox'`、`kind:'note'`、`tags:['harvested','pending-review',(rule:<kind>)]`、`importance:0.5`，不存在 `supersedes/contradicts/initial/expiresAt`；
- 运行时拒绝：显式 scope、supersedes、contradicts、initial、id、tags 覆盖、非 note 的 kind、空/超长内容、未知字段；写后校验返回记录的 scope/kind/tags，不符合抛 `WRITER_RESPONSE_MISMATCH`（不删除、不重试，候选标记 orphaned 并报告）；
- 单测 `test/writer.test.mjs` 9/9 覆盖上述越权调用均被运行时拒绝，并含源码静态 grep 审计；
- 真实运行证据：5 条记录 `scope=harvest-inbox`、`kind=note`、`tags=[harvested,pending-review,rule:*]`、`source={origin:'explicit'}`；无正式作用域记录（`global` 0）。

---

## 4. 本地确定性提炼（0 模型调用）

链路复用 Stage 2A：已确认结束 + 6h 闲置 + 排除子代理 + 无待审批/工具/后台任务 + `source.kind==='user'` 预清洗，然后按确定性规则提取：

| 规则 | 标记（节选） | 本阶段结果 |
|---|---|---|
| remember | `记住：` / `请记住` / `remember:` | 3 条（含删除目标） |
| preference | `我习惯` / `以后都用` / `优先使用` / `不要用` … | 1 条 |
| decision | `我们决定` / `决定：` / `结论是` / `方案定为` … | 1 条 |

- 首次 Pass：`eligibleSessions=7`、`candidates=6`、`written=5`、`duplicate-content=1`；
- 注入消息（source.kind=dme-plugin）未被提取；recent/subagent/pending 会话被跳过；旧 Stage 1 会话因未知事件被保守跳过；
- 无模型调用（无 provider 配置、源码无 model 路径、全部 run 0 出站）。

---

## 5. 双层标识、2PC 与防复活（D4 / D8.2）

### 5.1 身份

- `source_key = sha256('dme2b:source:'+sessionId+':seq:'+messageSeq+':rule:'+ruleKind)`（不含 extractor_version / 正文 / 时间）；
- `candidate_key = sha256('dme2b:candidate:'+source_key)`（提交幂等键）；
- `content_digest = sha256(归一化正文)`（辅助去重）；
- `seen_digests.memory_record_id` 保存映射，状态 `prepared → submitted → confirmed | orphaned`。

### 5.2 实测序列（同一状态库跨独立宿主进程）

| Pass | 场景 | candidates | written | seen(confirmed/orphaned/prepared) | 记忆库记录数 |
|---|---|---|---|---|---|
| A（v1，首扫） | 正常提炼 | 6 | 5 | 5 / 0 / 0 | 5 |
| B（v1，重扫） | 幂等 | 0（本地水位门控） | 0 | 5 / 0 / 0 | 5 |
| C（v2 + 正文改写 + 模拟水位丢失） | 重提同一 source | 1（re-extracted） | 0（already-seen） | 5 / 0 / 0 | 5 |
| D（v2，持久删除目标记录后） | 删除/归档不可区分 | 0 | 0（重复 skipped） | 4 / **1** | 4（无 RESURRECT 内容） |
| E（v3，仅升版本） | 版本升级 | 0 | 0 | 4 / 0 / 0 | 4 |

- 每轮扫描前均执行 reconcile（B/D/E `checked>0`，D 检出 `orphaned=1`，日志：`record ... not found`）；
- `local` 水位只在该会话所有候选持久化后推进；`remote` 行数恒为 0；`stage2b.remoteAdvanced=0`；
- 删除使用 `ctx.memory.forget`（面板等价的物理删除）并等待持久化后验证。

### 5.3 崩溃注入（测试专用，`DME_HARVESTER_FAULT=after-prepared|after-write`）

| 场景 | 首次 run | 重启 run |
|---|---|---|
| prepared 后崩溃 | exit=9，无证据文件，DB 留 prepared | paused=1、prepared=1、candidates 中该候选不重提；无重复内容 |
| 写入后崩溃（未 submitted） | exit=9，记忆库已有 1 条记录 | paused=1、prepared=1、无第二次写入（save 对相同内容返回既有记录）；记录数不变 |

结论：崩溃遗留的 prepared 一律暂停并报告，不自动重提；磁盘状态在重启后一致。

---

## 6. 性能与资源

### 6.1 事件循环延迟（对应 Stage 2A C4）

`monitorEventLoopDelay({resolutionMs:20})` 在 harvest pass 期间采样：

| 指标 | 实测 |
|---|---|
| max | **≈200–230ms**（首轮含 20 个会话读取/JSON 解析；旧会话较大） |
| mean | ≈34–37ms |
| p99 | ≈max（样本 12–20 个） |
| 批量控制 | `maxCandidatesPerScan=5`（崩溃测试中 deferred=4 已观测） |

**如实披露**：harvest 首轮存在 >200ms 的事件循环阻塞窗口，**不满足 16ms 帧预算**；当前设计依赖 Stage 2A 的“全局 120s 空闲窗口”运行、且候选间 `setImmediate` 让出。该数值作为 Stage 2C 的前置条件（见 §9 C3）。

### 6.2 60s 稳态资源（memory-only `dme-test` vs hybrid `dme-test-hybrid`，均 idle、mode=off）

| 指标 | 基线 | 加载 | 增量 | 预算 | 结果 |
|---|---|---|---|---|---|
| 稳态 RSS | 235.81 MiB | 234.24 MiB | **−1.57 MiB** | ≤30 MiB | PASS |
| 稳态 CPU/核 | 0.0089% | 0.0082% | **−0.0007%** | ≤0.5% | PASS |
| 峰值 RSS 增量（熔断） | — | — | **−0.26 MiB** | >150 熔断 | 未触发 |

### 6.3 SQLite 工程事实

- 3 张业务表、`user_version=1`、WAL、synchronous=FULL、busy_timeout=5000、foreign_keys=ON、`quick_check=ok`；
- seen_digests 生命周期与索引使用既有 schema（无新表/列）；`budget_ledger` 仍为 0 行；
- 单条同步操作最大 ≈13ms（状态库），harvest 证据含 `maxOpMs`。

---

## 7. 默认安装态与红线自证

- 插件默认 `mode:'off'`，`autoScan:false`（selftest 输出 `stage:"2A+2B"`, `defaultConfig.mode:"off"`）；自动扫描只能由显式配置开启（D8.4）；
- 静态审计 0 代码违规：无网络（http/https/net/fetch/WebSocket）、无模型调用、无 `memory-store`/JSONL 直接读写、无面板 HTTP、无 createRecord/reviseRecord/forget/importRecords/wipeAllRecords/store/moveRecords/exportAll；
- 0 正式作用域写入：`scopeStats` 仅 `harvest-inbox`，`global`/`all` 列表为 0；
- 0 远程出站：全部 run `nonLoopback=0`、`denyProxy=0`；
- 未触碰生产环境：`C:\Users\<user>\.dsh\harvester` 不存在、生产 profile 未创建；Stage 1 的 `memory-store` 最新写入时间停留在 Stage 1 结束；
- 所有宿主按精确 PID 树清理，无遗留测试进程；生产 DSH 进程数保持 10。

---

## 8. 证据清单

| 文件 | 内容 |
|---|---|
| `dme-test/evidence/stage-2b-harvestA3.plugin.json` / `-run.json` | 首扫：6 候选、5 写入、seen confirmed=5、local/shadow 推进、remote=0 |
| `stage-2b-harvestB.*` | 幂等重扫：written=0、confirmed=5 |
| `stage-2b-harvestC.*` | 模拟水位丢失 + 正文改写 + v2：重提 1 条 → already-seen，written=0 |
| `stage-2b-harvestD.*` | 持久删除后：reconcile orphaned=1，written=0，记录 4 |
| `stage-2b-harvestE.*` | 仅升 extractor_version v3：written=0，记录 4 |
| `stage-2b-crashP1/crashP2.*` | after-prepared 崩溃（exit=9）→ 重启 paused=1/prepared=1 |
| `stage-2b-crashW1/crashW2.*` | after-write 崩溃（exit=9）→ 重启 paused=1/prepared=1，无重复 |
| `stage-2b-verify-*.json` / `stage-2b-verify-summary.json` | 6 个阶段的独立校验（全部 PASS） |
| `stage-2b-*.probe.json` | 记忆库状态探针（记录数/scope/kind/tags/内容；删除前后） |
| `stage-2b-hybrid-config.probe.json` | 运行时词法模式（vector-disabled）、scopeStats |
| `stage-2b-source-guard.json` | 源码静态审计 + writer 调用面 + hybrid 配置 |
| `stage-2b-resource.json` | 60s 资源预算 |
| `stage-2b-watermark-loss.json` | 模拟水位丢失（仅本地状态库） |
| `stage-1-dump-dme-test-hybrid.yml` / `stage-2b-dump-summary.json` | 组合树：204 entry、memory=1、harvester=1、无重复 |
| `dme-test/home/<user>/projects/*.jsonl` | 4 条 harvest-inbox 记录（可复核 scope/kind/tags） |
| `dme-test/home/<user>/stage2b/state-*.sqlite3` | 真实状态库（seen/水位/2PC 状态） |
| `dsh-memory-harvester/test/{writer,rules,harvest}.test.mjs` | 44 个新增单测（总计 93） |
| `dsh-memory-harvester/tools/stage2b/*` | 夹具、运行器、探针、校验、资源、静态守卫 |
| `dsh-memory-harvester/docs/STAGE-2B-IMPL-SPEC.md` | 实现规格 |

---

## 9. 限制与 NOT-TESTED

1. **D4 防复活残留边界**：`getByIds` 查不到时无法区分“删除/归档/损坏”；本实现一律 `orphaned` 并永久阻止重写（不复活），但 orphaned 行会长期保留、无自动清理/墓碑；需要人工复核（条件 C1）。
2. **save 去重副作用**：实测 `ctx.memory.save` 对相同内容返回既有记录 id（去重），因此 2PC 的 `memory_record_id` 可能指向面板或其他路径已存在的同内容记录；这不造成复活，但“候选→记录”的归属可能复用既有记录（条件 C2）。
3. **事件循环阻塞**：harvest 首轮 max ≈200–230ms，超过帧预算；当前仅靠全局空闲窗口与批量上限缓解（条件 C3）。真实 UI 交互期间的阻塞未测。
4. **崩溃注入为进程级模拟**（`process.exit(9)`），非真实断电/kill -9；SQLite FULL 与 dsh-memory write-behind 在真实掉电下的落盘顺序 **NOT-TESTED**。
5. **面板 UI 删除/审阅未逐步操作**：删除使用 `ctx.memory.forget`（面板等价 API）；面板中 `harvest-inbox` 待审记录的可见/审核流在 2B 未点击验证（Stage 1 已验证面板整体）。
6. **提取规则是确定性模式匹配**：只验证了夹具；真实历史的中文/英文表达覆盖率、误报/漏报未测；规则变更不会自动回溯已推进 local 水位的会话（需要人工重置水位）。
7. **跨会话同内容**：第二条相同内容被 `duplicate-content` 跳过；若第一条被删除，第二条的 local 水位已推进 → 不会自动补写（防复活设计的副作用）。
8. **0 模型调用为间接证明**：未配置 provider、源码无 model 路径、全部 run 0 出站；未在 provider 层做调用计数插桩。
9. **并发**：状态库仅单宿主访问；Windows 下多宿主并发 WAL 行为未测。
10. **无自动清理 orphaned/paused**：本阶段只报告，不提供清理命令（按 D8.2 保守）。

---

## 10. Stage 2B 判定条件（CONDITIONAL-GO，需逐项接受）

1. **C1 防复活 = 不重写 + 长期孤立元数据**：删除/归档不可区分时，候选永久 orphaned 并阻止重写；不提供自动清理，需人工复核。接受“不复活优先于自动恢复”的语义。
2. **C2 save 去重归属边界**：同内容已存在时 `save` 返回既有记录，候选会映射到该记录；不构成复活，但归属/来源可能复用（`source` 仍为 explicit）。
3. **C3 事件循环阻塞**：harvest 首轮 max ≈200–230ms；在进入 Stage 2C 自动调度前，必须决定（a）仅限全局空闲窗口运行并接受长阻塞，或（b）改为分片扫描/worker，或（c）进一步限制会话规模。
4. **C4 崩溃语义为进程级模拟**：真实掉电下的 SQLite/dsh-memory 落盘顺序未验证；生产切换前需真实故障演练。
5. **C5 提取规则与水位回溯**：规则为模式匹配；规则升级不会回溯已消费会话；如需重新提炼需人工重置对应 local 水位（测试中已用模拟水位丢失验证该路径）。
6. **C6 面板审阅流未在本阶段点击验证**：`harvest-inbox` 待审记录的面板展示/删除/审核需在 Stage 2C 或生产前补验；本阶段以 `forget` API 验证删除语义。

---

## 11. 合规声明与停止声明

1. 全程在 `dsh-memory-harvester/` 与 `dme-test/` 内进行；未触碰生产 `C:\Users\<user>\.dsh`、生产 profile、真实历史会话、生产凭据或 Electron userData。
2. 未修改/未 Fork `@restregular/dsh-memory`（仅按其公开 `save`/`getByIds`/`forget` API 使用）；未以任何方式绕过 CandidateWriter 直写记忆库。
3. 未执行 `git push`；未修改旧记忆插件与 Stage 1/2A 验收产物（仅归档了 Stage 2A 的合成会话夹具到 `dme-test/stage2a/fixtures-archive`，原证据文件未改）。
4. 所有测试宿主按精确 PID 树清理，无遗留测试进程。
5. 未把未测项记为 PASS；§9 已逐条披露 NOT-TESTED，§10 条件需人工接受。

**结论：Stage 2B = CONDITIONAL-GO。本文件完成后立即停止，等待人工逐项接受 §10 条件；未获批准不得进入 Stage 2C / Stage 3，不得修改生产环境。**
