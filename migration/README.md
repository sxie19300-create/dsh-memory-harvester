# 旧记忆迁移转换器（Stage 3：只读、模板模式）

> **本工具不会读取或写入生产记忆库，也不会启动 DSH 宿主。** 它只读取你提供的旧库**副本**，
> 产出可人工审阅的导入包、清单与报告；真正的导入由你手动在面板里执行。
>
> 旧插件的真实格式**从未被检查过**（Stage 3 禁止读取生产数据），因此本转换器是
> **schema-contract 驱动的模板**：它接受的每个字段、枚举与数值刻度都来自
> [`legacy-contract.v1.json`](./legacy-contract.v1.json)（`"verified": false`）。
> 输入与契约不一致时，它**失败关闭**（exit 2，不写任何文件），并给出确切的缺失字段
> 或失效假设；它不会猜测、强制转换、回填或静默丢弃记录。
>
> 缺失字段与待确认问题的完整清单见 [`MISSING-FIELDS.md`](./MISSING-FIELDS.md)。

---

## 1. 硬保证

| # | 保证 | 实现方式 |
|---|---|---|
| 1 | **源文件只读** | 源文件只以读方式打开；运行前后各取一次 sha256，运行中源文件变化则 exit 4。绝不写源文件旁边；`--report-json` 不得指向源文件本身或源目录内（exit 3，且尚未读取源文件），报告写完后再次核对源 sha256。除显式 `--report-json` 外不写文件。 |
| 2 | **不访问生产路径** | `--source` / `--out` / `--contract` / `--report-json` 落在用户 DSH profile 目录内时，**在任何 open/stat/readdir 之前**按词法拒绝（exit 3），且没有 override 开关。 |
| 3 | **零出站** | `migration/` 与 `tools/stage3/` 内没有网络模块/调用/socket；由 `tools/stage3/source-guard.mjs` 做静态审计（含 import allowlist）。零依赖安装。 |
| 4 | **零 DSH 耦合** | 纯 Node ESM + 本地纯函数脱敏助手；不 import 任何 DSH 包或记忆 provider，不启动 Cordis 宿主，不写 profile。 |
| 5 | **默认干跑** | 不带 `--write --out <dir>` 时只输出一个 JSON 摘要（可选 `--report-json`），不写任何其他文件。 |
| 6 | **产物不含原始秘密/PII** | 正文先脱敏再进入任何产物，脱敏范围**至少覆盖已装目标 0.60.2 的 denylist，含整块 PEM（头 + base64 正文 + END 行）**；报告只含 id、处置、计数与内容 sha256。诊断里的绝对路径做 home 掩码。 |
| 7 | **确定性** | 所有时间都来自 `--now`；同一输入两次干跑字节一致；`legacy-created-*` 标签用 UTC 日期。 |
| 8 | **原子写** | 每个产物先写临时同级文件（0600），再 rename 到位。 |
| 9 | **契约缺口失败关闭** | 未声明的 `status`、系统性刻度/词表不匹配 → 整轮 exit 2，不写任何文件，并指出要修的字段。 |

## 2. 用法

```text
node migration/convert-legacy.mjs --source <copy.json> [--out <dir>] [--contract <file>]
  [--dry-run | --write] [--ack-unverified-contract] [--now <epoch-ms>]
  [--confirm-min-confidence <n>] [--keep-pii] [--report-json <file>] [--quiet] [--help]
```

| 参数 | 说明 |
|---|---|
| `--source` | 旧库**副本**路径（必须是你复制出来的，不在 DSH profile 内）。 |
| `--out` | 产物目录；`--write` 必填；不能位于源目录内。 |
| `--contract` | 契约文件，默认 `migration/legacy-contract.v1.json`。 |
| `--dry-run` | 默认模式；只输出摘要，不写文件。 |
| `--write` | 产出 bundle + manifest + report + id-map；契约 `verified:false` 时必须同时给 `--ack-unverified-contract`。 |
| `--now <epoch-ms>` | 固定时钟（过期判断 + 生成时间），便于复现。 |
| `--confirm-min-confidence <n>` | 覆盖契约里的 `confidence.confirmedAt`（默认 1）。 |
| `--keep-pii` | 关闭主页路径/邮箱替换（bundle 会保留原始 PII；凭据仍会脱敏）。 |
| `--report-json <file>` | 把 stdout 摘要另存为文件（干跑唯一允许写出的文件）。不得等于源文件、不得位于源目录内（exit 3）；写完后再核对源 sha256（变化则 exit 4）。 |
| `--quiet` | 兼容脚本调用；stdout 仍只输出一个 JSON 对象。 |

**退出码**：`0` 成功 · `2` 契约/输入无效或缺失字段 · `3` 策略拒绝（受保护路径）·
`4` I/O 失败或源文件在运行中变化 · `5` 内部错误。

stdout 是一个 JSON 对象：`ok`、`mode`、`counts`、`dispositions`、`missingFields`、
`contractVerified`、`sourceSha256`、`outputs`、`notes`，以及 `routing`、`redaction`、
`losses`、`contractAssumptions`、`contractIssues`、`errors`。**永远不含正文。**

## 3. 契约就是模板

`legacy-contract.v1.json` 描述**有文档但未经验证**的旧格式：

- `topLevel`：顶层必需/可选键、`recordsKey`、`versionValue`；
- `record.required` / `record.optional` / `record.types`：接受哪些字段与类型；
- `record.requiredWhen`：`scope === "workspace"` 时必须有 `workspace`；
- `record.status`：声明的状态值；转换器只懂语义键 `active` / `superseded` / `retired`，
  以及删除别名 `deleted` / `removed`。**未声明的 status 值会让整轮 exit 2**，必须先用脱敏样本
  扩展契约；
- `record.importance`：假定 `1..5`，映射到目标 `0..1` 用 `(v-1)/4` 并钳制；
- `record.confidence`：假定 `0..1`，`confirmedAt: 1` —— **没有脱敏样本时，只有旧系统标记为
  “完全确认”的记录才会被自动提升到正式作用域**。降低阈值是用户看过样本后的显式决定
  （也可用 `--confirm-min-confidence` 单次覆盖）；干跑报告会打印**生效阈值**；
- `notes`：每条假设都会回显到 `contractAssumptions` 与报告里。

`verified:false` 期间：`--write` 必须带 `--ack-unverified-contract`，manifest 记录
`contractVerified:false` 与全部假设。等脱敏样本逐项确认后，才考虑把 `verified` 改为 `true`。

### 系统性不匹配 vs 单条坏记录

- **单条坏记录**（缺 `text`、类型错、id 重复等）→ 逐条 `rejected-invalid-shape`，其余继续；
- **系统性不匹配**（模板本身对该 store 不成立）→ 整轮 exit 2、不写文件，
  `missingFields` / `contractIssues` 指出假设：

| 检测 | 报错字段 |
|---|---|
| 任意 `confidence` 超出契约范围或非数字 | `record.confidence.scale` |
| 任意 `importance` 超出契约范围或非数字 | `record.importance.scale` |
| 存在 `status` 值但没有任何一个符合契约 | `record.status.enum` |
| 存在 `kind` 值但没有任何一个符合目标枚举 | `record.kind.enum` |
| 任意 `createdAt`/`updatedAt` 为有限值且落在 `(0, 1e11)`（明显是秒级时间戳） | `record.createdAt.scale` / `record.updatedAt.scale` |
| 单个未声明的 `status` 值 | `contract.record.status.<value>` |

报告的措辞是“契约模板不匹配——请用脱敏样本完善 `legacy-contract.v1.json`”，并给出受影响记录数。

## 4. 转换语义

每条记录**恰好**得到一个处置；计数总和必须等于输入记录数。按顺序首个命中：

| # | 处置 | 规则 |
|---|---|---|
| 1 | `rejected-invalid-shape` | 非对象；缺必需字段；类型错；`scope=workspace` 时缺/相对 `workspace`；`id` 非字符串或重复 |
| 2 | `excluded-deleted` | 已声明的删除状态（`deleted`/`removed`）或显式墓碑标记（`deletedAt`、`deleted:true`、`tombstone:true`） |
| 3 | `excluded-superseded` | `status=superseded`，或存在 `supersededBy`（已修正 → 不作当前有效） |
| 4 | `excluded-retired` | `status=retired`（退役/过期旧记录） |
| 5 | `excluded-expired` | `expiresAt`/`expiredAt` 为有限值且 `<= --now` |
| 6 | `excluded-empty` | `text.trim() === ''` |
| 7 | `excluded-duplicate` | 与更早保留记录同 `(targetScope, 归一化正文)`；最早 `createdAt` 胜出（同时间取输入顺序） |
| 8 | `rejected-unknown-scope` | scope 不是 `global`/`workspace` |
| 9 | `rejected-unknown-kind` | kind 不在 `fact\|decision\|preference\|procedure\|note\|rule\|state` |
| 10 | `kept` | 按下面规则路由为 confirmed / pending |

额外安全网：两个不同正文脱敏后变成同一文本 → 按 `excluded-duplicate`（`duplicate-after-masking`）
处理，避免目标端“同作用域+同内容”静默跳过一条；脱敏后正文超过目标上限 4000 字符 →
`rejected-invalid-shape`（`content-too-long`），**绝不截断**；即使一条都没保留，也会产出一份
`records: []` 的空 `import-bundle-001.json`（工具链/手册按“存在且可跳过”处理）。

**路由（不擅自提升确认状态）**：只有同时满足以下全部条件才 `confirmed`（进正式作用域）：
`confidence` 在契约范围内且 `>= confirmedAt`（默认 1，或 `--confirm-min-confidence`）、
kind ∈ `{fact, decision, preference, procedure}`、正文没有因凭据命中被脱敏。
其余全部进 `harvest-inbox`（rule/state/note 永不自动提升）。confirmed 记录保持原作用域
（`global` 或 `project:<规范化路径>`）；inbox 记录在 tags 里保留来源作用域信息。

**路径规范化**：`/` → `\`，去掉尾部路径分隔符，仅盘符大写（`D:/work/x/` → `D:\work\x`），
其余路径大小写原样保留；相对路径直接拒绝，不猜测。

**脱敏**：凭据先换成 `<REDACTED:SECRET>`（正文保留、`credentialHit:true`、路由到 inbox）。
脱敏规则是**已装目标 0.60.2 `lib/provider/secrets.js` denylist 的超集**：
整块 PEM（`-----BEGIN … PRIVATE KEY-----` 到 `-----END … PRIVATE KEY-----`，含 base64 正文；
BEGIN 到文件末尾的截断块也整块销毁）、`sk-…`、`gh[pousr]_…`、`AKIA…`、Slack `xox[baprs]-…`、
`Bearer …`、以及 `api_key/secret/token/password/passwd/pwd = …` 赋值（含裸 `token =`），
另加 Stage 2C 的引号型赋值。主页路径 → `<HOME>`；邮箱 → `<EMAIL>`。
报告只给类别名与计数，绝不出现命中内容。`--keep-pii` 关闭 PII 替换那一半（凭据仍然脱敏）。

**标签**（每条 ≤64 字符、最多 16 个）：
- 正式作用域：原 `tags`+`keywords`（trim、去重、截断）+ `legacy-migration`、
  `legacy-id-<id>`、`legacy-created-YYYYMMDD`；
- inbox：`harvested`、`pending-review`、`legacy-migration`、`legacy-id-<id>`、
  `legacy-created-YYYYMMDD`、`legacy-origin-<global|workspace>`、
  `legacy-scope-<sha1(scope).slice(0,8)>`（不放原始路径），必要时再加
  `legacy-credential-masked` / `legacy-pii-masked`。

**时间/来源/关系损失（不可避免，均报告）**：`createdAt`/`updatedAt` 会写进 bundle 供留档，
但目标导入会重新打时间戳（见 §5）；用 `legacy-created-YYYYMMDD` 标签补偿。
`source`/`provenance` 无法导入（只进标签）。`supersedes`/`supersededBy` 无法导入；
报告会给出“会丢失关系的保留记录数”。**绝不伪造关系**。
`updatedAt` 只在源里有时才写（不伪造）；标签损失分开统计：`tagsTruncated`（原标签被截到 64 字符）
与 `tagsDropped`（仅因 16 个上限被丢弃的**原**标签；与强制 legacy 标签重复的不算丢弃）。

## 5. 目标端导入损失（已按安装的 0.60.2 源码只读核实）

| 结论 | 证据 |
|---|---|
| `importRecords(input)` 接受 `{version, records:[…]}` 或数组，**每次最多 5000 条** | `lib/provider/index.js:4687-4694` |
| 每条只转发 `scope/kind/content/tags/importance/triggers/expiredAt/initial` 给 `save()` | `lib/provider/index.js:4700-4725` |
| `save()` / `store.save()` 在插入时把 **`createdAt = now`、`updatedAt = now`**，bundle 里的时间戳被忽略 | `lib/provider/index.js:3748`、`lib/provider/store.js:821,853-862` |
| 目标按“作用域 + 内容哈希”去重，重复导入只会 `skipped` | `lib/provider/store.js:886-894`、`lib/provider/index.js:4712-4715` |
| 目标在 `save()` 时**再跑一次**凭据扫描（`refuse` 会抛 `SECRET_DETECTED`），所以必须先脱敏；denylist 为：整块 PEM、`sk-…`、`gh[pousr]_…`、`AKIA…`、Slack `xox[baprs]-…`、`Bearer …`、`api_key/secret/token/password/passwd/pwd = …` | `lib/provider/index.js:3828-3836`、`lib/provider/secrets.js:19-30` |
| 目标正文上限 `limits.maxRecordChars ?? 4000` | `lib/provider/index.js:558,3780` |
| `exportAll()` 会导出 `createdAt`/`updatedAt`，所以“导出→导入”本身就会丢时间戳 | `lib/provider/index.js:4660-4681` |

结论：**原始创建/更新时间、来源、关系都无法在目标导入格式中保留**；转换器把它们编码进标签
并报告损失计数，`id-map.csv` 保留完整的 id 回查表。操作者不应期望在目标库里看到原始时间。

转换器**至少**按上表 denylist 脱敏；但目标是“宁可误拒”的保守实现，未来版本可能更严格，
因此导入时仍可能出现 `rejected > 0`——手册把这种情况定为**停止并上报**，不要重试或手工放宽。

## 6. 产物

| 文件 | 内容 |
|---|---|
| `import-bundle-001.json`、`-002.json`… | `{version:1, exportedAt, records:[{scope, kind, content, tags, importance?, createdAt, updatedAt?}]}`，每份 ≤5000 条；`updatedAt` 仅在源里有该字段时写入；一条都没保留时仍产出 `records: []` 的 `-001.json` |
| `migration-manifest.json` | 无正文：计数、处置、路由策略、脱敏类别、损失、警告、chunk 列表与 sha256、契约假设、`contractVerified`、源文件名/sha256/字节数 |
| `migration-report.md` | 计数表、策略、脱敏/损失摘要、契约假设、逐条 `id · 处置 · 目标作用域 · kind · 内容 sha256 · 原因`（无正文） |
| `id-map.csv` | `legacyId,disposition,targetScope,kind,contentSha256`，覆盖每条输入记录 |

只有 bundle 是交给目标导入接口的文件；manifest/report/id-map 是审计链。
manifest 里的 `chunks[].sha256` 让审阅者能确认 bundle 在转换后没有被编辑过。

## 7. 工具

```text
node tools/stage3/run-dryrun.mjs        # 固定 --now 的干跑 + 正式写演练 + 校验
node tools/stage3/verify-output.mjs     # 独立复核产物
node tools/stage3/source-guard.mjs      # 静态审计：无网络 / 无 DSH import / 无生产路径
node tools/stage3/fingerprint.mjs       # 稳定的 sha256 目录指纹（用于锁版）
```

证据写入 `dme-test/evidence/`：`stage-3-dryrun.json`、`stage-3-verify.json`、
`stage-3-source-guard.json`、`stage-3-fingerprint.json`、`stage-3-tests.txt`、
`stage-3-cli-smoke.json` 等。

所有工具都从自身文件位置推导包根（不硬编码机器路径），因此从冻结快照目录运行也一致。
指纹树只包含 `package.json`、`cordis.patch.yml`、`src/**/*.mjs`、`src/**/*.sql`、
可选 `README.md`；`treeSha256` 不含时间戳或绝对路径。

## 8. 测试

```text
node test/run-all.mjs                          # 全量（238 = 170 Stage 2A-2C + 68 Stage 3）
node --test migration/test/convert.test.mjs    # 仅转换器（68）
```

Stage 3 测试只使用 `os.tmpdir()` 与合成夹具。覆盖：每种处置的精确计数、作用域规范化/隔离、
去重、脱敏（整块 PEM / Slack / 裸 token 赋值 / 夹具假秘密与 PII 不出现在任何产物）、
confirmed/pending 路由（含 `confirmedAt:1` 与 `--confirm-min-confidence`）、契约不匹配 → exit 2、
系统性刻度/词表/时间戳秒级不匹配 → exit 2、单条时间戳非法 → 逐条拒绝、`--ack-unverified-contract`、
分块、0 条保留的空 bundle、manifest/report 无正文、源哈希不变、受保护源与 `DSH_HOME` 拒绝、
`--report-json` 不得覆盖源文件（equals source / inside source dir 两例）、源文件变化中止、
确定性 `--now`、干跑幂等、标签预算与截断/丢弃分开计数、`--report-json` 的 outputs 一致性。

## 9. 限制与残余风险

1. **别名路径**：受保护检查是词法的（对已通过检查的路径再做 realpath 确认）；profile 外的
   symlink/junction 指向受保护树的情况，在不触碰受保护树的前提下无法检测——刻意不做。
   请从普通目录使用复制出来的导出文件。
2. **project 作用域路径是字面量**：目标需要 `project:<绝对路径>`，所以位于 home 下的工作区
   会在 bundle 中保留该字面路径（不可避免），会给出警告，导入前请审阅。
3. **作用域里的 PII 无法脱敏**：脱敏只作用于正文；改写作用域会导致错误路由，因此拒绝而非
   静默改写。
4. **超过 4000 字符的正文会被拒绝**（不是截断）：需要产品侧决定如何处理长正文。
5. **删除模型未知**：物理删除在导出里不可见；墓碑标记必须先写进契约才能使用
   （见 `MISSING-FIELDS.md`）。
6. **`verified:true` 不等于人工审阅**：它只表示有人核对过脱敏样本；在此之前
   `--ack-unverified-contract` 始终必需。
7. **校验是静态的**：`source-guard.mjs` 是逐行正则扫描，证明的是所列模式不存在，
   不是所有可能副作用都不存在。
8. **`--quiet` 是 no-op**（stdout 本来就是一个 JSON）；接受它是为了脚本统一传参。
9. **测试缝**：`runCli(argv, { onAfterSourceRead })` 只用于模拟“源文件运行中被改”，
   生产调用者应忽略。
10. **目标 denylist 会演化**：转换器镜像的是 0.60.2 的 denylist；目标升级后可能更严格，
    导入仍可能拒绝个别记录——手册规定 `rejected > 0` 即停止并上报，不要绕过。
11. **空 bundle 是合法结果**：全部记录被排除/拒绝时仍产出 `records: []`，导入端应视为可跳过。

## 10. 操作者注意事项

- 永远不要把 `--source` 指向实时旧库：先导出**副本**再转换。工具会拒绝 profile 路径，
  但导出步骤由你本人负责（见 `docs/MIGRATION-RUNBOOK.md` §3）。
- 先用 `--dry-run --now <固定值>` 演练，再 `--write` 到全新目录，审阅 report + bundle。
  导入是手动步骤；本工具不会向任何地方发送数据。
- 保留**实际被导入的那一批**对应的 `migration-manifest.json` —— 它是审计记录
  （源 sha256 + chunk sha256 + 处置计数）。
