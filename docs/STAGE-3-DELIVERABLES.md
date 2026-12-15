# DME Hybrid Memory V1 — Stage 3 交付清单与验收声明

- **交付时间**：2026-12-11（Asia/Shanghai）
- **阶段**：Stage 3（只读迁移工具 + 手动切换手册）
- **状态**：**DELIVERED — 等待用户亲自执行切换；开发方到此停止**
- **授权边界**：仅产出只读迁移工具与手动切换手册。未读取生产真实旧记忆/生产数据库，未修改日常
  desktop profile，未安装任何插件到真实 profile，未启动 DSH 宿主，未联网、未 `git push`。

---

## 1. 交付物

| # | 文件 | 状态 | 说明 |
|---|---|---|---|
| D1 | `dsh-memory-harvester/docs/MIGRATION-RUNBOOK.md` | 完成 | 手动切换手册：备份 → 锁定版安装/挂载 → 旧记忆导入（如适用）→ 停用旧插件 → 6 标签面板审阅 → 纯手动回滚 |
| D2 | `dsh-memory-harvester/migration/convert-legacy.mjs` | 完成 | 只读迁移转换器（模板模式；默认干跑；契约驱动；失败关闭；零网络；拒绝生产 profile 路径） |
| D3 | `dsh-memory-harvester/migration/legacy-contract.v1.json` | 完成 | 旧格式契约（`verified:false`）；字段/枚举/刻度全部显式化 |
| D4 | `dsh-memory-harvester/migration/MISSING-FIELDS.md` | 完成 | 缺少脱敏样本时必须确认的 **33 项**字段/语义清单（A–H 编号项，含 F6 目标 denylist；I/J 为契约修改与目标端损失的行动表） |
| D5 | `dsh-memory-harvester/migration/README.md` | 完成 | 用法、硬保证、转换语义、目标端导入损失、限制 |
| D6 | `dsh-memory-harvester/migration/fixtures/synthetic-legacy.v1.json` | 完成 | 29 条**纯合成**记录（假 id/假 token/example 域名/示例路径），覆盖全部处置分支 |
| D7 | `dsh-memory-harvester/migration/test/convert.test.mjs` | 完成 | 68 个 Stage 3 测试（全量 216/216 通过） |
| D8 | `dsh-memory-harvester/tools/stage3/{run-dryrun,verify-output,source-guard,fingerprint}.mjs` | 完成 | 干跑编排、产物独立校验、静态能力审计、锁版目录指纹 |
| D9 | `dsh-memory-harvester/docs/STAGE-3-IMPL-SPEC.md` | 完成 | 内部实现规格（转换语义/路由/契约/测试要求） |
| D10 | `dsh-memory-harvester/README.md` §15 | 完成 | Stage 3 摘要与交付索引 |
| D11 | `dme-test/evidence/stage-3-*.json` | 完成 | 干跑/校验/静态审计/指纹/CLI 冒烟/测试输出/产物泄露扫描证据 |

> 既有文件只改了两处：`dsh-memory-harvester/test/run-all.mjs`（新增一行 import）与
> `dsh-memory-harvester/README.md`（新增 §15、测试计数与目录树）；`src/**` 与 Stage 2A/2B/2C
> 测试保持 Stage 2C 验收时的状态（最新 mtime 21:40，早于本阶段开始）。

---

## 2. 转换器验收（自动、隔离、纯本地）

### 2.1 测试

```
node --test test/  →  tests 216 / pass 216 / fail 0   （Stage 2A 49 + 2B 44 + 2C 55 + Stage 3 68）
node --test migration/test/convert.test.mjs → 68/68
```

证据：`dme-test/evidence/stage-3-tests.txt`（本地临时路径已掩码为 `<TEMP>`/`<HOME>`）。

### 2.2 干跑 + 写演练（合成夹具，固定 `--now=1790000000000`）

| 指标 | 值 |
|---|---|
| 输入记录 | 29 |
| kept | **15**（confirmed 4 / pending 11） |
| excluded | **8**（superseded 2、retired 1、expired 2、empty 1、duplicate 2、deleted 0） |
| rejected | **6**（invalid-shape 4、unknown-scope 1、unknown-kind 1） |
| 分块 | 1（≤5000/份） |
| 源文件 sha256 | `02ee512c3f64d7b44b8cde77d712a4b85c02e5efa635ea8843dbb73bafda2c06`，运行前后不变 |
| 干跑幂等 | true |
| 契约 | `verified:false`，`missingFields: []`（模板与合成夹具一致；真实格式未验证） |
| 生效确认阈值 | **1.0**（只有完全确认 + fact/decision/preference/procedure + 未被凭据脱敏才进正式作用域） |
| 脱敏 | 2 条凭据命中（openai-key 1、credential-assignment 1）→ 掩码并转 inbox；1 条 PII（home 1、email 1）→ 替换 |

### 2.3 产物独立校验

`verify-output.mjs` **12/12 checks PASS**：产物齐全、manifest 形状、chunk 哈希、bundle 记录合法
（scope/kind/content ≤4000/tag 预算）、计数可加总、等于源记录数、产物中无夹具秘密/PII、
manifest/report/id-map 无正文、report 渲染策略、id-map 与处置一致、干跑与写演练一致。

### 2.4 静态能力审计

`source-guard.mjs` 扫描 `migration/**`、`tools/stage3/**` 与 `test/run-all.mjs` 共 **11** 个文件：
**0 findings / 0 import violations**；仅 `node:*` 与仓库内相对 import；无网络模块/调用、
无 DSH/`@restregular/dsh-memory` import、无 child_process、无硬编码用户路径/写入目标。

### 2.5 产物泄露扫描

`stage-3-artifact-scan.json`：对 bundle/manifest/report/id-map/dry-run JSON 做两轮扫描——
合成夹具 run 与 PEM/Slack/裸 token 预演 run；覆盖 9 个产物、9 类标签（含 `pemBody`/`pemMarker`/
`pemEnd`/`slackToken`/`bareToken`）→ **全部 0 命中**；并用目标 0.60.2 的
`lib/provider/secrets.js` `scanSecrets()` 独立扫 bundle 正文，**0 命中**；无 home 路径、无邮箱。
证据文件只写标签与计数，不写 needle 原文。

### 2.6 锁版指纹

`fingerprint.mjs`：harvester 包（`package.json` + `cordis.patch.yml` + `README.md` +
`src/**/*.mjs` + `src/**/*.sql`，22 个文件）
`treeSha256 = 599a54a8f2f0764ea824e5e3bb9d2ae0df68a55ee1400a8ba7791aa12db226c1`。
工具从自身文件位置推导包根、不硬编码机器路径，因此从冻结快照目录运行也一致；
Runbook §2 B4 要求用户安装冻结快照后复跑指纹核对。

### 2.7 CLI 冒烟

`stage-3-cli-smoke.json`：exit 0（成功）/ 2（契约未验证、系统性刻度不匹配、受保护参数）/
3（受保护 source、out 位于 source 内）/ 4（源缺失、out 不可写）路径均按设计触发；
系统级 scale 不匹配（confidence 1..5）→ exit 2 且不写任何文件。

---

## 3. Runbook 覆盖对照（对应你列出的 6 项要求）

| 你的要求 | Runbook 位置 | 内容要点 |
|---|---|---|
| 日常 Desktop 环境与旧记忆目录的手动备份 | §1 A1–A7 | 托盘退出、无进程核对、备份 profile 三文件/home patch/settings/旧 `memory` 整目录、记录旧库 sha256 基线、junction 只读清单；备份放 `<workspace>\_dme-switch-<时间戳>`，不入仓库 |
| 锁定版安装与 `cordis.patch.yml` 挂载 | §2 B1–B6 | tarball SHA-1 `2dd50e65…`、SHA-512 `779063c2…` 校验；从冻结快照安装 harvester；**先预置 patch 再装包**（避免默认配置启动）；YAML 显式锁定 `retrieval.vector.enabled:false`、`retrieval.llm.enabled:false`、`inject.extraScopes:[]`、`mode:'off'`、`remote.enabled:false`/`authorized:false`、`storeDir` 新目录、`dbPath` 显式；冷启动后逐项验证 |
| 旧记忆导入（如适用） | §3 C1–C5 | 只对副本干跑；`missingFields` 非空则停止；`--write --ack-unverified-contract`；人工审阅 report；面板「设置 → 数据 → 导入文件」；重复导入幂等；明确列出时间/来源/关系/去重/5000/4000 六项已知损失 |
| 手动停用/下线旧极简记忆插件 | §2 B1 + §4 D | 只把旧 `memory`/`memory-panel` 两行置 `disabled:true`；旧数据、源码、junction、`hmr.root` 全部保留；不执行 pnpm；不删除任何旧物 |
| 6 标签面板人工审阅/编辑/删除 `custom:harvest-inbox` | §5 E0–E4 | 6 标签逐项核对；候选 tags/查看/编辑（生成修正版）/删除（物理删除+二次确认）操作清单；候选不进入注入/不越权的真机复验；面板不能改作用域时如何提升；明确映射 Stage 2B C6 与 Stage 2C C5（remote 关闭，撤权本阶段不触发） |
| 完整纯手动一键回滚 | §7 G0–G6 | 最小回滚 = 退出 Desktop → 恢复 3 个 profile 文件 → 重启；可选清理新包目录（先核对路径/链接类型再删）；旧库哈希校验；回滚失败处置表；导出切换期新记忆 |

附加：§6 观察期门槛（旧库 24h 零写入等）、§8 禁止清单、§9 故障速查、附录 A 面板速查。

---

## 4. 旧记忆格式：模板模式（P1-3 合规）

- 本阶段**没有**读取生产旧记忆或生产数据库，也没有从真实数据反推格式。
- 你没有提供旧插件脱敏样本，因此按授权只交付**只读转换器模板 + 缺失字段清单**（D2/D3/D4）：
  干跑只使用纯合成夹具；真实旧格式的字段名、status/kind 枚举、confidence/importance 刻度、
  删除模型、scope 词表等 **33 项**均未验证。
- 若你之后提供脱敏样本：按 `MISSING-FIELDS.md` 逐项确认、更新契约，再 `--dry-run` 对照计数，
  最后才考虑 `verified:true` 与 `--write`；在此之前 `--write` 必须显式
  `--ack-unverified-contract`。这一步不需要重新开发，只需按清单核对契约。

---

## 5. 目标端导入语义（只读核实，非猜测）

对隔离环境里安装的 `@restregular/dsh-memory@0.60.2` 源码只读核对：

| 结论 | 位置 |
|---|---|
| `importRecords` 接受 `{version,records}` 或数组，单次 ≤5000 条 | `lib/provider/index.js:4687-4694` |
| 只转发 `scope/kind/content/tags/importance/triggers/expiredAt/initial` 给 `save()` | `index.js:4700-4725` |
| `save()` 插入时把 `createdAt/updatedAt` 重置为当前时间 → 原始创建时间**不能**保留 | `index.js:3748`、`store.js:821,853-862` |
| 目标按“作用域 + 内容”去重；重复导入 `skipped` | `store.js:886-894`、`index.js:4712-4715` |
| 目标 `save()` 会再次执行凭据扫描（`mode:refuse` 会抛 `SECRET_DETECTED`） | `index.js:3828-3836` |
| 正文上限 `limits.maxRecordChars ?? 4000` | `index.js:558,3780` |
| `exportAll()` 会导出 `createdAt/updatedAt`，故“导出→导入”本身丢时间戳 | `index.js:4660-4681` |

结论：**原始时间、来源、`supersedes/contradicts` 关系无法通过目标导入格式保留**；转换器用
`legacy-created-YYYYMMDD` / `legacy-id-<id>` 标签补偿，`id-map.csv` 留完整回查表，并在报告里
给出损失计数。这属于**已知损失**，不阻塞切换；若不接受，可选择不导入，旧库仍完整保留。

---

## 6. 零生产触碰 / 零额外出站 / 零 git push 声明

1. **零生产触碰**：本阶段所有创建/修改均位于
   `<workspace>\dsh-memory-harvester\`（`migration/`、`tools/stage3/`、`docs/`、
   `test/run-all.mjs`、`README.md`）与 `<workspace>\dme-test\`（`stage3/`、`evidence/`）。
   未对 `C:\Users\<user>\.dsh` 执行任何读取/写入/列目录/stat；转换器对 profile 路径做词法拒绝，
   `source-guard` 确认代码中没有硬编码用户路径。
2. **零额外出站**：本阶段没有调用 web/网络工具，没有安装包；转换器与工具只 import `node:*`
   与仓库内纯函数；`source-guard` 0 网络 findings。安装依赖属于 Runbook 中**用户手动**步骤，
   本阶段未执行。
3. **零 git push**：工作区不是 git 仓库，本阶段未执行任何 git 远程操作。
4. **未启动 DSH 宿主**：Stage 3 的全部自动验证都是纯 Node（无 Cordis、无 DSH、无 profile 写入）。
5. **未修改 `@restregular/dsh-memory`**：仅只读查看其在隔离环境里的源码/README；未拷贝进
   harvester 仓库、未 fork、未改动安装文件。

---

## 7. NOT-TESTED / 残余风险（如实披露）

0. **与 IMPL-SPEC 的有意偏差**：spec §3 写“`importance` 非契约刻度 → 单条
   `rejected-invalid-shape`”，实现改为“任一越界 → 整轮 exit 2（系统性契约不匹配）”。
   后者更保守（避免整库静默全员失败），已在 `migration/README.md` §3 文档化。
   同样，默认确认阈值取 1（只有完全确认才进正式作用域），也属于保守化偏差。

1. **真实旧格式未验证**：没有脱敏样本；转换器模板与真实导出可能不一致（字段名/枚举/刻度/
   删除模型）。首次使用必须先 `--dry-run`；`missingFields` 非空即停止。
2. **未做宿主内端到端导入**：本阶段没有启动 DSH 宿主，没有把合成 bundle 真正 `POST /import`；
   导入语义来自 0.60.2 源码只读核对，仍可能有宿主层差异（例如额外校验、版本差异）。
3. **Runbook 未执行**：所有安装/导入/回滚步骤均为用户手动操作设计，开发方未在真实 Desktop 上
   演练；首次执行请严格按顺序并保留每步输出。
4. **真实 profile 细节未核对**：旧 patch 行 id、旧插件名称、home 级 patch 是否存在等需按
   Runbook §0.2 在你的机器上现场确认；若 id 不同，同步修改 §2 YAML 后再继续。
5. **面板 6 标签逐点击未在本阶段验证**：审阅清单（§5）就是为用户补上 Stage 2B C6 / Stage 2C C5
   的真机点击验证而写；执行后请记录结果。
6. **tarball 安装路径未在生产 profile 实测**：Plugin Manager 支持本地 tarball（文档事实），但
   首次在你的 Desktop 上安装仍以实际对话框为准；失败时按 §9 故障速查停止，不要绕过。
7. **远程提炼未启用**：`remote.enabled:false` 为默认且 Runbook 不授权开启；C5 撤权演练与
   C1–C4/C6–C8 的真实 Provider 行为仍保持 Stage 2C 的 NOT-TESTED 状态。
8. **长正文/删除模型**：>4000 字符正文会被转换器拒绝（非截断）；物理删除在导出中不可见。

---

## 8. 交付后的停止声明

Stage 3 的产出已完成并验证，开发方到此**立即停止**：

- 不再修改任何文件；
- 不执行 Runbook 中的任何安装/导入/切换/回滚步骤；
- 不开启远程提炼、不启用向量、不清理旧物；
- 等待你亲自按 `dsh-memory-harvester/docs/MIGRATION-RUNBOOK.md` 执行切换。

执行顺序建议：§0 开工核对 → §1 备份 → §2 安装/挂载 → （可选）§3 导入 → §4 旧插件停用确认 →
§5 面板审阅 → §6 观察期；任何失败按 §7 手动回滚。若你提供旧插件脱敏样本，契约细化与干跑可
作为后续小任务单独授权。
