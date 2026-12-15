# DME Hybrid Memory V1 — Stage 2C 验收报告

- **阶段判定：CONDITIONAL-GO**
- 判定时间：2026-12-11（Asia/Shanghai）
- 判定范围：远程提炼的隔离调用、出站前脱敏、独立 remote 水位线、D6 预算异常契约（预留/结算/UTC/并发/崩溃/撤权）
- **授权边界**：仅 Stage 2C。未进入 Stage 3；未修改生产环境；未向任何真实收费模型发起请求；未修改/未 Fork `@restregular/dsh-memory`。
- **重要限定**：本阶段全部自动化测试使用**本地回环 Mock 适配器**；Mock 通过**仅证明本地预算机制、隔离调用与异常处理契约成立**，不能证明真实 Provider 的行为、真实 token 计量或真实网络故障语义（见 §10）。

---

## 1. 判定摘要

| 验收项 | 结果 | 说明 |
|---|---|---|
| 隔离与零真实出站 | PASS | 32 个 remote 验收 run：non-loopback **0**、denyProxy **0**；模型请求只到 `127.0.0.1` 本地 Mock；netguard 全程启用 |
| 远程默认关闭（local-only） | PASS | 默认 `remote.enabled=false`、`authorized=false`；关/未授权/缺路由三种 run 均 **0 次调用**、`skippedAll=true`、不写入 |
| 显式授权 + 显式 Provider/Model | PASS | 只有 enabled+authorized+provider+model 同时存在才调用；缺一即停，不回退 |
| 出站前脱敏 | PASS | 含 `sk-…` 的会话被 `blocked-redaction`（0 调用）；Mock 请求日志中 **无密钥**；HOME/EMAIL 替换后才可能发送 |
| 一次性隔离调用 | PASS | 请求体审计：**无 system / tools / toolHistory / sessionId / history**；每条请求恰好 1 条 user 消息、单个 text 负载；`max_completion_tokens=1300`、`stream=true` |
| 输出同格式、同一 CandidateWriter | PASS | 远端候选同样写入 `custom:harvest-inbox` / `note` / `tags=[harvested,pending-review,rule:*,origin:remote]`，importance 0.5；writer 仍只调用 `save/getByIds` |
| 独立 remote 水位线 | PASS | 只推进 `remote` lane；状态库中 `local`/`shadow` 行数 0；`localUnchanged:true`；失败/中止不推进 |
| D6 硬上限 | PASS | caps：3 次/日、24,000 入/日、4,000 出/日、8,000 入/次、1,300 出/次、并发 1；配置只能调低（三层 clamp） |
| 事务性预留/结算 | PASS | 每次调用先 `reserved` 行（input=字节上界+64，output=1300），调用后 `settled`；无新表/新列 |
| 无法估算输入上界拒发 | PASS | 上界 >8,000 时 `input-upper-bound-exceeded`，**0 预留、0 调用** |
| 崩溃保留预留 | PASS | `remote-after-reserve` 崩溃（exit=9）后 DB 留 `reserved`；重启 **0 调用**、报 `pending-reservation`、预留保留计入日配额 |
| Usage 缺失按预留结算 | PASS | Mock 省略 usage → `reserved-fallback`，结算 = 预留（input=4350、output=1300） |
| Usage 超预留钳制 | PASS（单测） | 上报超预留按预留结算（fail-closed），记 note |
| 禁止自动重试 | PASS | Provider 500：1 次尝试 → `failure`、`failure-fallback`、不推进水位、`seen_digests.status='rejected'`；同 DB 再跑该候选 `already-seen`、**0 次重复调用** |
| 跨 UTC 零点归原日 | 单测 PASS / 集成 NOT-TESTED | `budget.test` 覆盖；本地验收未跨越真实 UTC 零点 |
| SQLite 不可用禁出站 | PASS | 状态库无法打开时 **0 调用**、`failure` 记录、无写入 |
| 撤权立即 AbortSignal 取消 | PASS | 真实事件 + 测试钩子：Mock 延迟 10s，撤权后 run 在 **1.40s** 结束、无写入、无水位推进 |
| 单元测试 | PASS | **148/148**（2A 49 + 2B 44 + 2C 55） |

**综合：CONDITIONAL-GO** —— 本地预算机制、隔离调用、脱敏与异常契约全部通过；真实 Provider 语义与若干人工恢复路径未验证（见 §9/§10）。

---

## 2. 隔离与配置

| 项 | 实测 |
|---|---|
| Profile | `dme-test-hybrid`（`@restregular/dsh-memory@0.60.2` + `dsh-memory-harvester@0.1.0`），纯词法、`extraScopes: []` 保持 |
| 模型路由 | 仅本地 Mock：临时端口 `llm-pi-ai` provider `dme-mock` → `http://127.0.0.1:<free-port>/v1`（每 run 动态端口，避免残留 mock 干扰） |
| 网络 | netguard.cjs + 本地拒绝代理 + 全环境重定向；32 个 run 全部 `nonLoopback=0`、`denyProxy=0` |
| 默认状态 | `plugin --selftest`：`stage:"2A+2B+2C"`、默认 `mode:"off"`、`remote.enabled=false`、`authorized=false`、`autoScan:false` |
| 生产 | 未触碰 `C:\Users\<user>\.dsh`；未修改 dsh-memory 源码/未 fork |

---

## 3. 远程门控与隔离调用

### 3.1 门控（零调用路径）

| 场景 | 模型请求 | calls | skippedAll | 写入 |
|---|---|---|---|---|
| `remote.enabled=false` | 0 | 0 | true | 0 |
| `authorized=false` | 0 | 0 | true | 0 |
| Provider 不存在（`dme-nonexistent`） | 0 | 0 | true | 0 |
| 状态库不可打开（`Z:\…`） | 0 | 0 | — | 0（failure 记录） |

无自动回退：远程不可用即停，不落到其他 Provider/Model/local lane。

### 3.2 请求契约（Mock 日志审计，3 条请求）

| 项 | 值 |
|---|---|
| body keys | `max_completion_tokens, messages, model, store, stream, stream_options` |
| 禁止键 | **无** `system` / `tools` / `toolHistory` / `sessionId` / `history` |
| messages | 每条请求 **1 条 user**，content 为单个 text 负载 |
| max tokens | 1300（= D6 单次输出上限） |
| stream | true |
| AbortSignal | 每次调用新建 AbortController；撤权/超时触发 |

`store:false` 为 OpenAI 兼容适配器自动附加字段（非历史/非工具），审计中单独列出。

---

## 4. 脱敏与候选输出

- 敏感扫描（6 类高置信凭据：OpenAI key、GitHub token、AWS key、Bearer、私钥块、password/secret 赋值）→ **拒发**：`blocked-redaction`，0 调用、0 预留、正文不进入任何请求/证据（证据仅类别与计数）；
- PII（HOME 路径、邮箱）→ 替换为 `<HOME>`/`<EMAIL>` 后发送；
- 本阶段基础运行：`scanned=4, blocked=1`；Mock 请求日志中 **无 `sk-live-…` 密钥**；
- 远端候选写入记录（探针实证）：`scope=harvest-inbox`、`kind=note`、`tags=[harvested,pending-review,rule:<kind>,origin:remote]`、`importance=0.5`，共 4 条可复核记录；CandidateWriter 静态审计仍只调用 `save`/`getByIds`。

---

## 5. 预算与 D6 异常契约（实测）

### 5.1 正常路径（basic）

- 3 次调用（Mock 3 条请求）、3 条候选写入；
- `budget.after = { calls:3, inputTokens:66, outputTokens:36 }`（= Mock 上报 20+22+24 / 10+12+14）；
- 全部 `usageSource='reported'`；3 条 `settled` 预算行；`seen_digests.confirmed=3`；
- 只推进 `remote` lane；`localUnchanged=true`；日调用上限 3 触发后停止（第 4 条消息未发送，`budget.calls` 保持 3）。

### 5.2 上界拒发（bounds）

- 单次输入上界 = `utf8Bytes(prompt)+64`；当 >8,000 → `input-upper-bound-exceeded`，**无预留、无调用**；
- 同一 run 中下一条正常消息仍可处理（1 条 Mock 请求、1 条写入），证明拒发不破坏批量。

### 5.3 Usage 缺失（missing-usage）

- Mock 省略 usage → 客户端返回 `usage:null` → `reserved-fallback`；
- 结算值等于预留（input=4350、output=1300），候选正常写入、水位前进。

### 5.4 Provider 失败与禁止自动重试（error）

- HTTP 500 → 客户端识别 `finish.kind='error'`（修复：初版把 finish 当字符串导致漏判，见 §10 偏差）；
- 结果：1 次尝试、`provider-error`、`failure-fallback`、**0 写入、remote 水位不推进**、`seen_digests.status='rejected'`；
- 同 DB 再跑：该候选 `already-seen`（`status=rejected`），**0 次重复调用**；不影响其他新消息各自独立尝试。

### 5.5 崩溃保留预留（crash-after-reserve）

- 故障注入 `DME_HARVESTER_FAULT=remote-after-reserve`：exit=9，进程在预留提交后、调用前退出；
- DB：1 条 `status='reserved'` 预算行、0 条 seen 行；
- 重启：**0 次调用**，`outcomes.status='pending-reservation'`（暂停、报告、不重提），预留继续计入当日配额。

### 5.6 撤权（revoke）

- Mock 响应延迟 10,000ms；撤权事件在 1.5s 触发；
- 结果：`remoteMs=1401.85`（远小于 10s/60s 超时）、`calls=1`、`failure='revoked'`、0 写入、remote 水位不推进、`failure-fallback` 结算；
- 证明 AbortSignal 立即取消了在途请求，而不是等待响应或超时。

### 5.7 其他

| 异常 | 结果 |
|---|---|
| 输出非 JSON | `parse-failed`、0 写入、按上报 usage 结算（不重试） |
| 上报 usage 超预留 | 按预留钳制（fail-closed，单测） |
| 日调用上限 | 达到 3 后停止，剩余消息不再调用 |
| 日输入/输出上限 | 单测覆盖（集成未构造到 24,000） |
| 并发 >1 | 单测覆盖（单进程串行 pass，集成未构造并发） |
| 跨 UTC 零点 | 单测覆盖（结算归预留日） |

---

## 6. 单元测试与自检

```
node --test test/  →  148 tests / 148 pass / 0 fail
  redact 8 / budget 17 / remote 30  （新增 55）
  既有 2A 49 + 2B 44 全部保持通过
node src/plugin.mjs --selftest → exit 0（默认 off / remote 关闭 / autoScan false）
```

覆盖要点：门控零调用、脱敏 6 类凭据、上界拒发、单次 options 精确 5 键、writer 复用与标签、remote 只推进自身 lane、3/日与 24k/4k/8k/1.3k/并发 1、UTC 日桶与跨午夜、预留结算与钳制、缺 usage 回退、失败不重试、崩溃遗留暂停、SQLite 不可用、撤权 abort、证据形状。

---

## 7. 证据清单

| 文件 | 内容 |
|---|---|
| `stage-2c-basic5.plugin.json` / `-run.json` | 3 调用、3 写入、脱敏阻断、预算 66/36、remote only |
| `stage-2c-bounds3.*` | 上界拒发 + 正常候选 |
| `stage-2c-missing2.*` | 缺 usage → reserved-fallback |
| `stage-2c-badjson.*` | 非法 JSON → parse-failed |
| `stage-2c-error7.*` / `error7c.*` | Provider 500 单次失败；同 DB 不自动重试 |
| `stage-2c-crashR1-run.json` / `crashR2.*` | 崩溃保留预留、重启暂停不重提 |
| `stage-2c-revoke6.*` | 撤权 1.4s 中止在途请求 |
| `stage-2c-dbdown.*` | SQLite 不可用禁出站 |
| `stage-2c-disabled1/unauth1/noroute1.*` | 远程门控零调用 |
| `stage-2c-verify-*.json` | 13 个阶段的独立校验（全部 PASS） |
| `stage-2c-request-audit.json` | Mock 请求契约审计（无 system/tools/history/session） |
| `stage-2c-source-guard.json` | 源码能力审计（0 硬违规；llm 调用仅 client.mjs） |
| `stage-2c-*-state.json` | 预算/seen/水位状态（budget_ledger、seen_digests、scan_watermarks） |
| `stage-2c-selftest.json` | 默认配置（remote 关闭、mode off、autoScan false） |
| `stage-2b-remote-records.probe.json` | 远端候选落库记录（tags 含 origin:remote） |
| `dsh-memory-harvester/test/{redact,budget,remote}.test.mjs` | 55 个新增单测 |
| `dsh-memory-harvester/tools/stage2c/*` | 夹具、Mock 场景、运行器、预算证据、校验、审计 |
| `dsh-memory-harvester/docs/STAGE-2C-IMPL-SPEC.md` | 实现规格 |

---

## 8. 与规格的显式偏差（均已写入 README §14.11）

1. **CandidateWriter 最小扩展**：为支持 `origin:remote` 标签，writer 增加可选 `origin` 字段（只接受 `'remote'`，其它抛 `INVALID_ORIGIN`）；writer 仍只调用 `save/getByIds`，仍拒绝 scope/tags 覆盖。
2. **`blocked-redaction` 推进 remote 水位**：避免一条含密消息把该会话永久卡死；消息本身不发送、不写入、零费用。
3. **`parse-failed` 推进 remote 水位**：同上，避免无意义重复付费；候选不写入。
4. **失败/中止写入 `seen_digests.status='rejected'`**：这是“禁止自动重试”的持久化实现（否则水位不推进会自然重试）。
5. **预算证据的 reserved/settled 只列本次 pass**；崩溃遗留用 `pending-reservation` 报告（`sessionId/seq=null`，不给假映射）。
6. 上报 usage 超预留按预留结算；caps 在三层（config/budget/store）重复钳制。
7. Provider 就绪用 `ctx.llm.listProviders()` 只读轮询；唯一产生模型流量的是 `ctx.llm.stream`（静态审计确认调用点仅 `client.mjs`）。
8. remote 模式不执行 reconcile/prune（本阶段未要求）。

---

## 9. Stage 2C 判定条件（CONDITIONAL-GO，需逐项接受）

1. **C1 Mock 证明边界**：本地验收只证明预算/隔离/异常契约成立；真实 Provider 的 token 计量、usage 字段、finish 语义、限流/超时行为 **NOT-TESTED**。`bytes+64` 上界假设在真实分词器下需复核；若真实 usage 超预留，本地按预留结算会**低估真实花费**（预算仍是本地硬闸，但不是账单）。
2. **C2 预留残留无自动回收**：崩溃/中止保留 `reserved` 行，计入当日配额且无 prune/退款/清理命令；需要人工 DB 处置（本阶段未提供 CLI）。
3. **C3 脱敏/解析失败永久跳过**：含密或不可解析消息会推进 remote 水位且不重试；如需重访必须人工重置对应 remote 水位。
4. **C4 失败候选需人工恢复**：失败写入 `rejected` 后不再自动重试；重新启用需人工修改状态库（无 CLI）。
5. **C5 撤权接线**：生产撤权源必须发出 `dme-harvester/remote-revoke` 事件；与权限/UI 的接线 **NOT-TESTED**（仅真实事件 + 测试钩子验证 abort）。
6. **C6 真实 Provider 兼容性**：真实 `ctx.llm` 的 chunk 形状由本地 Mock 适配器间接验证；客户端对未知 finish 采取 fail-closed（会消耗一次预留）。
7. **C7 并发 1 仅进程内**：单宿主假设；多宿主并发未验证。
8. **C8 UTC/日上限仅单测**：跨真实 UTC 零点与 24k/4k 边界的集成路径未构造。

---

## 10. 限制与 NOT-TESTED

1. 未调用任何真实收费模型；未联网（32 run 全部 0 出站）。
2. 真实 Provider 行为、真实 token 计量、真实限流/超时、真实网络故障 → NOT-TESTED。
3. 跨 UTC 零点、日输入/输出上限、并发冲突 → 仅单测；集成未构造。
4. 真实进程掉电/强制 kill（非 `process.exit(9)`）下的预留与水位一致性 → NOT-TESTED。
5. 预算/seen 的人工恢复流程（无 CLI/面板入口）→ 未实现（NOT-TESTED）。
6. 面板 UI 是否展示 remote 候选、撤权按钮如何触发 → 未验证。
7. 未配置任何 MCP；请求审计确认无 tools/mcp 相关字段。
8. 真实 Provider 的 `store` 字段、usage 缓存字段语义未验证。
9. 本阶段未重跑 60s 资源门禁；remote 默认关闭且无常驻定时器，idle 行为与 Stage 2B 相同（未单独测量）。
10. 发现并修复了一个真实缺陷：`finish.reason` 在 StreamChunk 中是对象 `{kind}`，初版按字符串处理会把 Provider 错误当成成功空输出；已修复并用 Mock 500 场景实证。

---

## 11. 合规声明与停止声明

1. 全程在 `dsh-memory-harvester/` 与 `dme-test/` 内进行；未触碰生产 `C:\Users\<user>\.dsh`、生产 profile、真实历史会话、生产凭据、Electron userData。
2. 未修改/未 Fork `@restregular/dsh-memory`；未绕过 CandidateWriter 直写记忆库；未使用面板 HTTP 或直接 JSONL 写入。
3. 自动化只使用本地回环 Mock（拒绝式/捕获式），未发起任何真实收费模型请求；未联网。
4. 所有测试宿主与 Mock 按精确 PID 清理（run 级）；未执行 `git push`。
5. 未把未测项记为 PASS；§9 条件与 §10 NOT-TESTED 已逐条披露。

**结论：Stage 2C = CONDITIONAL-GO。本文件完成后立即停止，等待人工逐项接受 §9 条件；未获批准不得进入 Stage 3，也不得接入真实 Provider。**
