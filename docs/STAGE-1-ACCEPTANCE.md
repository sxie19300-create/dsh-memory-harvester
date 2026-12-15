# DME Hybrid Memory V1 — Stage 1 验收报告

- **阶段判定：CONDITIONAL-GO**
- 判定时间：2026-12-11（Asia/Shanghai）
- 判定对象：`@restregular/dsh-memory@0.60.2` 在 DSH 0.2.2-rc.5 隔离环境（`dme-test`）中的加载/卸载/面板/资源/零出站/候选隔离/`ctx.memory` 能力
- **授权范围声明**：本文件只覆盖 Stage 1。完成本报告后立即停止，等待人工审批。
  未开发 Harvester 业务代码、未进入 Stage 2A、未改动生产 profile / 旧记忆插件 / DSH 宿主源码。

---

## 1. 判定摘要

| 验收项 | 结果 | 结论 |
|---|---|---|
| 精确版本锁定与来源一致性 | PASS | 0.60.2 精确锁定；npm integrity = tarball 实测哈希；npm gitHead = GitHub tag `v0.60.2` commit；源码与 npm 包 **61/61 文件逐字节一致** |
| 加载 / 卸载 / 重启持久 / 无重复 Loader 源 | PASS | 见 §3 |
| 5 标签面板与「记忆范围」 | **PASS（但实际为 6 个标签页）** | 见 §4，标签数偏差需人工确认 |
| 60s 稳态资源增量 | PASS | RSS +3.21 MiB（≤30）、CPU +0.0019%/核（≤0.5）、熔断未触发（峰值 +3.71 MiB ≤150） |
| 零额外出站（含 session-title） | PASS | 测试宿主 guard 拦截 0；非 loopback 连接 0；session-title 请求到达本地 mock（真实额度过户为 0） |
| `ctx.memory` 真实方法面 | PASS | 运行时抓取 109 个方法/属性（见 §5） |
| candidate_key 可靠持久化与精确查询（D8.2） | **CONDITIONAL** | 记录 id/tags 可跨进程持久化、按完整 id 精确查询；但 **tag 不是查询维度、无 candidate_key 字段**，且归档作用域对 `getByIds` 不可见 → 见 §6 |
| 候选双层隔离（注入/读取/升级/绑定/面板） | **CONDITIONAL** | 默认注入通道全部排除候选；绝对限制下读取/写入/迁移/申请全被拒；但 dsh-memory 的权威模型不是硬沙箱（见 §7、§9） |
| 面板审核/编辑/迁移与标签/来源保留 | PASS（含限制） | 面板可见候选、可编辑为修正版；标签保留；来源被重置；面板不能迁移作用域 |

**综合：CONDITIONAL-GO** —— 安全/隔离/零出站与核心面板功能通过；候选权威隔离与 candidate_key 持久化存在已披露的实现级限制，需用户逐项接受后方可进入 Stage 2A。

---

## 2. 精确版本锁定与来源一致性（PASS）

受控联网准备仅发生在 `dme-test/prep`，此后全部实测在 Stage 0 隔离边界内离线执行。

| 项 | 实测值 |
|---|---|
| npm 包 | `@restregular/dsh-memory@0.60.2`（`dist-tags.latest` = 0.60.2，无 ^ / ~ / latest） |
| tarball SHA-1 | `2dd50e6540356e9638a4ba6822ccd8a110145d3a` |
| tarball SHA-512 | `sha512-d5BjwjzlxCv5We1DzCgL0BIrCU35UGWo3T6v59eZJ+p0JGb7tMIAmNZ4E7dH6Gh5cMK/2Pwq/8ef7huLeMlI/A==` |
| npm `dist.integrity` | 与上式**完全一致** |
| npm `gitHead` | `f95bb06d8bb157b5dba5ac096aae4a8f5f370120` |
| GitHub tag | `v0.60.2` → commit `f95bb06d8bb157b5dba5ac096aae4a8f5f370120`（与 gitHead 一致） |
| GitHub release | `v0.60.2`，发布时间 2026-12-09T23:55:15Z |
| 源码 vs npm 包 | GitHub `packages/dsh-memory`@gitHead 与 npm tarball 解包：**61/61 文件 hash 完全一致，0 差异，无单边文件**；`version` 一致 |
| lockfile | `dme-test/prep/pin/package-lock.json`（精确 0.60.2 + registry integrity） |
| 安装 | 从本地 tarball 离线安装进 profile `node_modules`，profile 依赖精确写死 `"0.60.2"`；未使用全局安装 |

证据：`dme-test/evidence/stage-1-provenance.json`、`dme-test/prep/`（tarball、`pin/`、`source-<sha>/`）。

**结论：PASS**。npm 包与对应源码一致，未发现“包与源码不一致”的停止条件。

---

## 3. 加载 / 卸载 / 重启持久化 / 无重复 Loader 源（PASS）

| 项 | 实测 |
|---|---|
| 组合树（加载） | `--dump-config` exit 0；203 个 entry，其中 `dsh-memory` entry **恰好 1 个**，无重复 id；没有任何 `file://` 外部来源 |
| 组合树（基线） | `dme-test-base`（base + web-app）：202 个 entry，`dsh-memory` entry **0 个** |
| 运行时加载 | `dsh web` stdout 出现 `[dsh-memory-panel] 路由已注册 /memory/api`；插件管理器列出「记忆系统 v0.60.2 @restregular/dsh-memory」 |
| 卸载（禁用） | 补丁 `{id: dsh-memory, disabled: true}` 启动：无面板路由日志；无 memory entry |
| 卸载（基线 profile） | `dme-test-base` 启动：无面板路由日志；无 memory entry |
| Loader 解析源 | 每个 profile 的 `node_modules/@restregular/dsh-memory` 只有 1 份；宿主进程内 entry 只有 1 个；无第二解析源 |
| 重启持久化 | 记录/会话在多个独立宿主进程间保留：16:22–16:40 写入的候选与对照记录，在 16:47+ 的新进程面板与 `/memory/api/status` 中仍可见（6 条记忆、3 个作用域） |

证据：`stage-1-dump-dme-test.yml` / `stage-1-dump-dme-test-base.yml`、`stage-1-web-boot-{loaded,disabled,base}.json`、`stage-1-panelapi2.json`、`stage-1-pv1.json`。

---

## 4. 面板与「记忆范围」（PASS，标签数偏差需确认）

按用户批准的方案 (a)：`dsh web` 启动隔离 `dme-test` profile；**独立 Chrome headless profile**（`--user-data-dir` 在 `dme-test\browser` 下、`--proxy-server` 指向本地拒绝代理、`--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"`）验收。**未启动生产 Electron Desktop GUI shell**。

### 4.1 实际渲染结果

- 侧栏入口「记忆系统」正常（需设置 `sidebar.enabled=true`，默认关闭；本阶段通过原生 `/memory/api/settings` 开启）。
- 面板实际标签页：**服务 / 记录 / 记忆图 / 规则代码 / 设置 / 审计（6 个）**；记录页子标签：**记忆 / 作用域**。
  - ⚠ 与需求描述及 README 的「5 标签（服务/记录/记忆树/设置/审计）」不一致：代码与运行时实际为 **6 个标签**（README 文案陈旧，且「记忆树」实际名为「记忆图」）。本报告按**实际 UI** 记录，需用户确认按 6 标签验收。
- 「记忆范围」按钮在会话输入框右侧正常出现（标题「记忆权限」，默认徽标「已选 3」）；点击后浮窗显示：
  - 限制等级：绝对限制 / 普通限制 / 无限制；
  - 作用域行：`global:全局(1)`、`project:<workspace>\dme-test\work(0)`、`session:当前会话(0)`、`custom:harvest-inbox(4)`，每行带【绑定】【可读】【可写】；
  - 「恢复默认 / 保存」按钮；
  - **harvest-inbox 未被自动勾选、未被绑定**（默认 3 = session/project/global）。
- 面板（用户本人权限）可查看候选：记录页可见 `custom:harvest-inbox` 下 4 条记录与正文；作用域页可见该作用域 4 条记忆及「查看记忆/编辑」操作。
- 设置页渲染完整注入设置（每轮召回/印象/会话摘要/记忆使用策略/状态 TTL/…）；服务页显示向量未启用（纯词法）、记忆图/规则代码/审计页均正常渲染。

### 4.2 证据

- 截图（10 张）：`dme-test/browser/stage1-panel-verify-pv1/01..10-*.png`
- 记忆权限浮窗截图：`dme-test/browser/stage1-session-s5/04-permissions-popup.png`
- 运行证据：`stage-1-pv1.json`、`stage-1-s5.json`、`stage-1-panelapi2.json`
- 会话/标题/记录均来自隔离 DSH_HOME；浏览器 profile 与临时目录都在 `dme-test` 内。

**限制**：面板“编辑候选”的 UI 表单逐点击链路未逐步录制；编辑语义通过面板同一原生 HTTP 接口 `POST /memory/api/update` 验证（见 §8）。Chrome 在验收中向 google/gstatic 等发出后台探测，均被本地拒绝代理 403，**非 loopback 连接 0**（详见 §9）。

---

## 5. `ctx.memory` 真实方法面（PASS）

运行时（隔离宿主 + 只读探针插件）实测：

- 服务实现：`ScopedMemoryService extends CordisMemoryService extends Service`，注册为 `ctx.memory`；
- 可枚举方法/属性：**109 个**；核心写读：`save`、`search`、`searchForPanel`、`forget`、`list`、`listSync`、`getByIds(ids, agent?)`、`moveRecords`、`createRecord`、`reviseRecord`、`exportAll`、`importRecords`、`correctedByMap`、`contradictsMap`；
- 授权族：`visibilityPolicy`、`visibleScopes`、`visibleKinds`、`resolveReadScopes`、`defaultScopes`、`authorize`、`isScopeReadable/Writable/Operable`、`isRecordVisible`、`sessionVisibility`、`setSessionVisibility`、`sessionGrants`、`requestOutOfScope`、`requestScopeGrants`、`grantList`、`revokeGrant`、`approvalAuditList`；
- 作用域/元数据族：`scopeName`、`scopeMeta`、`describeScope`、`renameScope`、`scopeCatalog`、`scopeStats`、`scopeInventory`、`discoverScopes`、`knownScopes`；
- 归档/屏蔽族：`archiveScope`（仅 project:）、`restoreScope`、`blocksFor`、`unblock`、`requestBlock`、`wipeAllRecords`、`reindexAll` 等。

**对 D3 的直接含义（重要）**：`createRecord`/`reviseRecord` 不做任何权限校验（面板用户路径）；`moveRecords` 在 **provider 层无权限检查**，护栏只在工具层（`memory_move` 先校验源记录可见、目标可写）。Stage 2B 的 CandidateWriter 只能使用经过运行时校验的路径，不得直接把 provider 方法暴露给 Harvester。

证据：`stage-1-introspect.json`、`stage-1-memory-api.json`、`dme-test/evidence/notes/dsh-memory-api-notes.md`。

---

## 6. candidate_key 的可靠持久化与精确查询（CONDITIONAL，D8.2）

实测（隔离 store，`dme-test\home\memory-store`）：

| 能力 | 结果 |
|---|---|
| 记录 id 持久化 | 完整 UUID（36 位）跨进程存活；`getByIds([完整 id])` 精确命中 1 条，重启后仍命中 |
| 8 位前缀查询 | `getByIds(['5185acb8'])` 命中同一条（实现为前缀匹配） |
| candidate_key 存入 tags | 3 个 tag（含 `ck-9c1d2e3f4a5b6c7d`）随记录持久化，跨进程读回一致 |
| 按 candidate_key 查询 | `getByIds(['ck-9c1d2e3f4a5b6c7d'])` → **0 命中**；tags **不是查询维度**（仅并入词法文本） |
| 任意自定义元数据 | **不支持**：`createRecord({source:{...}})` 被忽略，落盘 `source` 恒为 `{origin:'explicit'}`（逐字段构造） |
| 按 tag 枚举 | 无 tag 过滤 API；只能按 scope 全量 `list`/`getByIds` 后在客户端过滤 |
| 归档作用域可见性 | 归档 project scope 后，`getByIds` 对其记录返回 **0**（记录仍在磁盘，见 §10） |

**结论（CONDITIONAL）**：`candidate_key` 无法作为 dsh-memory 内的持久化查询键；可靠做法是 Harvester 自持 SQLite 维护 `candidate_key ↔ memory_record_id` 映射，提交幂等键放自有库，dsh-memory 内只把 record id 作为权威句柄。该结论与 D8.2「prepared → save → submitted 跨存储恢复」直接相关：恢复时**不能**靠 tag/内容反查候选。

---

## 7. 候选双层隔离验收（CONDITIONAL）

### 7.1 默认注入通道（摘要 / 召回 / 规则段 / 状态）——候选被完整排除（PASS）

场景：候选记录（note/rule/state）写入 `custom:harvest-inbox`（tags: `harvested`、`pending-review`、`ck-*`）；对照组写入 `global`（fact/rule）与 project。用户轮次："今天需要发布，请按记忆里的约定执行。"

| 注入通道 | 候选内容是否出现 | 对照是否出现（敏感性） |
|---|---|---|
| 会话摘要（digest） | **否**（DMECAND / DMESTATE 均不出现） | 是：DMECTRL、DMERECALL |
| 规则段（rules，system prompt） | **否**（DMERULE 不出现） | 是：DMEGRULE-ctrl77 |
| 每轮召回（recall） | **否** | 是：DMERECALL-ctrl42（与“发布”匹配） |
| 状态注入 | **否** | — |
| 记忆使用策略段（policy） | 不注入任何记录正文（仅静态策略文本） | — |
| session-title 请求 | 否（title 请求仅含用户原文） | — |

证据：`stage-1-injection4.json`（主请求 43KB：候选 marker 全 false，对照全 true；标题请求 794B 无 marker）、`stage-1-injection2.json`、`stage-1-injection3.json`。

### 7.2 工作区绑定 —— 未自动绑定（PASS）

- store 下 **不存在 `bindings/` 目录**（工作区绑定只能通过面板/`setWorkspaceBindings` 显式写入）；
- 面板「记忆范围」默认「已选 3」= session/project/global，harvest-inbox 未勾选、未绑定；
- 代码审计：绑定写入仅存在于面板 POST 与显式 service 方法，无自动路径。

### 7.3 普通 Agent 读取/升级候选 —— 默认不可行，但非硬沙箱（CONDITIONAL）

工具级实测（headless + mock 模型，真实调用 memory_* 工具）：

| 尝试 | 结果 |
|---|---|
| 绝对限制：`memory_get` 候选 id | 拒绝，仅“1 条记忆在可见域外，不会发起审批，未返回”（**无正文**） |
| 绝对限制：`memory_search` 候选内容 | 仅返回范围外条数与作用域名，**无正文/无 id** |
| 绝对限制：`memory_list(scope=harvest-inbox)` | “该作用域还没有记忆”，另报 3 条范围外，**无正文** |
| 绝对限制：`memory_save(scope=harvest-inbox)` | 硬拒绝：`SCOPE_NOT_VISIBLE` / “不在本会话可见范围内（绝对限制）” |
| 绝对限制：`memory_move(候选 → global)` | “没有记忆被迁移；未能迁移（不存在或不在可见域）” |
| 绝对限制：`memory_scopes request(harvest-inbox)` | “只读 → 不可申请（绝对限制）” |
| 普通限制：`memory_search` 候选内容 | “没有找到相关记忆。”（无正文） |
| 普通限制：`memory_get` 候选 id | 触发审批；无头环境无审批 UI，**未返回正文**（该轮未产生工具结果即中止） |

**但必须如实记录的限制**：
1. dsh-memory 的默认 `normal` 策略允许 Agent **无审批写入会话/项目/global**（在默认可见域内）；隔离依赖的是“**读不到**候选正文”，而不是“写不进去”。若未来出现内容泄露（如用户手动把候选贴进会话），Agent 可把同样内容写进 global，系统不会区分来源。
2. `inject.extraScopes` 是**免审批常驻扩权**（本阶段配置为 `[]`；Stage 2B 必须锁定不得配置 harvest-inbox）。
3. 审批路径依赖浏览器 UI；无人值守/无头环境无法完成“普通限制”下的范围外读取审批（5 分钟 TTL 或不可用），自动验收只能用 absolute/none 或 Web UI。

---

## 8. 面板审核 / 编辑 / 迁移与标签、来源保留（PASS + 限制）

- **审核路径**：面板「记录」→ 作用域筛选 `custom:harvest-inbox` → 展开记录 → 「查看记忆」/「编辑」；面板作为用户身份可读候选正文（符合设计）。
- **编辑语义**（通过面板原生 `POST /memory/api/update` 验证）：不原地改，创建修正版并把 `supersedes` 指向旧记录；旧记录保留。
  - 继承：scope、kind、tags、importance、triggers、initial、expiresAt；
  - **不继承**：`source`（修正版固定 `{origin:'explicit'}`）、`contradicts`、accessCount；
  - 实测：新记录 `418c…` `supersedes=59bac…`，tags 原样保留，importance/expiresAt 保留。
- **迁移（改 scope）**：面板没有迁移/改 scope 的路由（仅有 `/create`、`/update`、`/delete`）；迁移只能由 Agent `memory_move`（受源可见性限制）或导出/导入完成。**面板内“迁移候选”不可用**。
- **标签/来源保留**：标签保留；`source` 无法承载候选键或来源标识（见 §6），修正时被重置为 `explicit`。这对 Stage 2B 用 source 记录 candidate_key 的方案是**否定证据**。

证据：`stage-1-panelapi2.json`、`stage-1-semantics.json`、`stage-1-s5.json`（记忆权限浮窗）。

---

## 9. 零额外出站与 session-title（PASS）

机制沿用 Stage 0：`netguard.cjs`（fail-closed）+ 本地拒绝代理 + 全环境重定向；浏览器另加 `--proxy-server` / `--proxy-bypass-list=127.0.0.1;localhost` / `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"` / `--disable-quic`。

实测：

| 场景 | 非 loopback 连接 | guard 拦截 | 拒绝代理记录 |
|---|---|---|---|
| 加载/禁用/基线 web 启动 | 0 / 0 / 0 | — | 0 / 0 / 0 |
| headless 用户轮（injection4） | 0 | **0** | **0** |
| 候选工具测试（absolute） | 0 | 0 | 0 |
| 面板浏览器验收（pv1 / s5） | 0 | —（host） | 8–9 条，均来自 **Chrome 自身后台探测**（google/gstatic/accounts 等），全部被 403 拒绝且只连 loopback |

**session-title 证明**：mock 日志中同时出现两条请求：
1. 主 Agent 请求（协议 `openai-completions`，含 system/tools/messages）；
2. **session-title 请求**（`messages` 仅 2 条，最后一条为 `Generate the session title from this JSON array of human messages: [...]`）。

两者都发往 `http://127.0.0.1:18080/v1`（本地 mock，`DME_MOCK_API_KEY` 为测试值），因此：
- 宿主隐式 `session-title` 调用**确实发生了**，但请求被本地测试 Provider 捕获，**未消耗真实模型额度**；
- 全程 guard 拦截 0、非 loopback 0 → 测试宿主与子进程零额外出站。

说明：DSH 未在请求头/体中提供显式 `purpose` 字段（`purposeHeaders=[]`），session-title 通过请求体内容识别（已在证据中保留完整请求）。

---

## 10. 删除 / 归档语义（D4 预检，重要）

| 行为 | 实测 |
|---|---|
| 删除（`forget`/面板 delete） | **物理删除**：`{removed:1}` 后 `getByIds` 返回 0；无删除事件、无 tombstone、无权威状态接口 |
| 归档（project scope） | 记录**仍在磁盘**（`projects/b83f….jsonl` 保留、`archive/project.json` 记录归档），但 `getByIds`/`list` 立即返回 0 |
| 归档后查询 | 归归档 scope 对 `search`/`list`/`getByIds`/面板列表全部不可见 = **“查不到 ≠ 已删除”** |
| 作用域删空 | 记录文件会被移除（global 例外），无法区分“删过”与“从未存在” |

**对 Stage 2B 的直接含义**：`prepared → save → submitted` 恢复时，如果 `getByIds(record_id)` 查不到，无法区分「候选被删除 / 作用域被归档 / 记录被 supersede / 过期 / 从未保存」；必须按 D8.2 保守停机并要求人工，不得自动重提。这与任务预判的 CONDITIONAL-GO 一致。

证据：`stage-1-semantics.json`、store 文件清单。

---

## 11. 60s 稳态资源增量（PASS）

基线 `dme-test-base`（web，无插件） vs `dme-test`（web + 插件，纯词法、向量关闭、无浏览器连接），各 60 个采样点：

| 指标 | 基线 | 插件 | 增量 | 预算 | 结果 |
|---|---|---|---|---|---|
| 稳态 RSS | 221.79 MiB | 225.00 MiB | **+3.21 MiB** | ≤ 30 MiB | PASS |
| 稳态 CPU（每核归一） | 0.0109% | 0.0128% | **+0.0019%** | ≤ 0.5% | PASS |
| 峰值 RSS 增量（熔断） | — | — | +3.71 MiB | >150 熔断 | 未触发 |

证据：`stage-1-resource.json`。

---

## 12. 限制与 NOT-TESTED 清单

| 项 | 状态 | 说明 |
|---|---|---|
| Electron GUI shell（生产壳）启动 | 未测试（沿用 Stage 0 决定） | 其 userData 由 app 固定，无法重定向；本阶段按用户方案用 `dsh web` + 隔离浏览器 |
| 面板 UI 编辑表单逐点击 | NOT-TESTED | 用同一原生 HTTP 接口验证编辑语义；UI 按钮存在 |
| 面板内更改作用域（迁移） | 不支持 | 无该路由 |
| 面板深色/浅色主题 | NOT-TESTED | 未做主题切换 |
| 真实 Provider 额度/缓存 | NOT-TESTED（按设计 local-only） | 全部模型请求走本地 mock |
| 热卸载（不重启的 disable/unload） | NOT-TESTED | 验证了 boot 时禁用/缺失；插件管理器“卸载”按钮未点击 |
| 面板审批卡（批准/拒绝） | NOT-TESTED | 普通限制下无头无 UI；绝对限制路径已验证拒绝 |
| `inject.extraScopes` 扩权行为 | NOT-TESTED（配置为空） | 明确不配置 harvest-inbox |
| 真实删除 vs 归档的自动判定 | 不可实现（V1 限制） | 见 §10 |

---

## 13. Stage 1 判定条件（CONDITIONAL-GO，需用户逐项接受）

1. **C1 权威隔离不是硬沙箱**：候选保护依赖“可见域不可读”；dsh-memory 默认 `normal` 策略允许 Agent 无审批写会话/项目/global（不区分内容来源）；`inject.extraScopes` 为免审批扩权（本阶段为空，Stage 2B 必须锁定）。
2. **C2 candidate_key 无原生持久化/查询面**：Harvester 必须自持 SQLite 映射 `candidate_key → memory_record_id`；dsh-memory 内只能按 record id（完整或 8 位前缀）精确查询。
3. **C3 归档/删除不可区分**：`getByIds` 对归档 scope 不可见，无 tombstone/删除事件/权威状态接口；2PC 恢复必须保守停机（D8.2）。Stage 2B 预期仍为 CONDITIONAL-GO。
4. **C4 删除为物理删除**、无墓碑；导出/导入不保 id 与关系（代码事实），Stage 3 迁移需按此设计。
5. **C5 面板标签数为 6 而非 5**（服务/记录/记忆图/规则代码/设置/审计；记录页子标签 记忆/作用域），README 的“5 标签/记忆树”文案陈旧；需用户确认按实际 UI 验收。
6. **C6 审批依赖 Web UI**：普通限制下的范围外读取/写入审批无法在无头环境完成；后续自动化测试需固定 absolute/none 或驱动 Web UI 审批。
7. **C7 面板编辑不保留 source、不能迁移 scope**：修正版 source 固定 `explicit`；候选键/来源不能依赖该字段；scope 迁移只能走 Agent 工具或导入导出。

上述任一条不接受，都会改变 Stage 2A/2B 的实现边界（例如：若要求“硬沙箱”则原版 dsh-memory 无法满足，需要额外隔离层或更换方案）。

---

## 14. 证据清单

| 文件 | 内容 |
|---|---|
| `dme-test/evidence/stage-1-provenance.json` | 版本、tarball 哈希、npm integrity、GitHub tag/commit、源码 vs 包 61/61 比对 |
| `dme-test/prep/pin/package-lock.json` | 精确版本 lockfile |
| `dme-test/evidence/stage-1-dump-dme-test.yml` / `-base.yml` | 加载 / 基线组合树 |
| `dme-test/evidence/stage-1-web-boot-{loaded,disabled,base}.json` | 加载/禁用/基线启动与路由注册 |
| `dme-test/evidence/stage-1-resource.json` | 60s 资源门禁 |
| `dme-test/evidence/stage-1-introspect.json` / `stage-1-memory-api.json` | `ctx.memory` 运行时方法面 |
| `dme-test/evidence/stage-1-injection{2,3,4}.json` | 注入通道隔离与敏感性（摘要/召回/规则/状态/title） |
| `dme-test/evidence/stage-1-candtools-abs.json` | 绝对限制下读取/写入/迁移/申请全部拒绝 |
| `dme-test/evidence/stage-1-candsearch-normal.json` / `-candget-normal.json` | 普通限制下搜索/读取不泄露 |
| `dme-test/evidence/stage-1-scopereq-abs.json` | 绝对限制下权限申请被拒 |
| `dme-test/evidence/stage-1-seed2.json` / `stage-1-semantics.json` | 夹具记录、删除物理性、归档排除 |
| `dme-test/evidence/stage-1-candidatekey-{a,b}.json` | candidate_key 持久化/精确查询 |
| `dme-test/evidence/stage-1-panelapi2.json` | 面板 /status、/records、/update、/search、/audit |
| `dme-test/evidence/stage-1-pv1.json` | 面板 UI：入口、6 标签、记录/作用域、候选可见 |
| `dme-test/evidence/stage-1-s5.json` | 「记忆范围」浮窗：等级与作用域清单 |
| `dme-test/browser/stage1-panel-verify-pv1/*.png` | 面板 10 张截图 |
| `dme-test/evidence/stage-1-summary.json` | 汇总 |
| `dme-test/evidence/notes/dsh-memory-api-notes.md` | 源码级 API/配置/面板/注入/删除语义笔记 |
| `dme-test/logs/stage-1-netguard.jsonl` | 宿主 guard 审计（74 行，blocked=0） |
| `dme-test/logs/stage-1-deny-proxy.jsonl` | 拒绝代理记录（114 条，均 403，主要来自 Chrome 后台探测） |
| `dme-test/logs/stage-1-mock-*.jsonl` | 本地 mock 收到的全部模型请求（含 session-title） |

工具：`dsh-memory-harvester/tools/stage1/*`（组合/启动/探针/面板/资源/汇总脚本）、`tools/mock/*`（本地 mock LLM）、`tools/browser/*`（CDP 验收工具）、`tools/isolation/*`（Stage 0 边界）。

---

## 15. 合规声明与停止声明

1. 本阶段全程在 `dsh-memory-harvester/` 与 `dme-test/` 内进行；未修改生产 profile、真实会话、生产凭据或 DSH 宿主源码；未解包/读取 `app.asar` 源码。
2. 未全局安装、未修改用户级 npm/DSH 配置；联网仅用于受控准备（npm/registry/GitHub 校验），实测阶段全部离线并受 guard/拒绝代理约束。
3. 未启动生产 Electron Desktop GUI；浏览器使用独立 profile（`dme-test\browser`），网络被拒绝代理 + resolver 规则封闭。
4. 未按进程名杀进程；所有测试宿主/浏览器均按精确 PID 树终止；未终止生产 DSH 进程。
5. 未执行 `git push`，未改动旧记忆插件 `<workspace>\dsh-memory` 与 `dme-phase-0` 产物。
6. 本报告未把未测项记为 PASS；CONDITIONAL-GO 的条件已逐条披露，不构成生产部署授权。

**结论：Stage 1 = CONDITIONAL-GO。本文件完成后立即停止，等待人工逐项接受 §13 条件；未获批准不得进入 Stage 2A。**
