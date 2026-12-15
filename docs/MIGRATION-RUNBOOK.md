# DME Hybrid Memory V1 — 手动切换 Runbook（Stage 3 交付）

> **这份文件里的每一步都由你（用户）亲自执行。** 本文件不包含、也不授权任何自动修改日常
> profile、自动导入、自动回滚的脚本；所有命令都是给你逐条复制、逐条核对输出的手动操作。
>
> 适用范围：把日常 Desktop（`desktop` profile）的记忆系统从旧极简插件 `@local/dsh-memory`
> 换到 **`@restregular/dsh-memory@0.60.2` + `dsh-memory-harvester@0.1.0`**。
> 本阶段**不删除**旧插件、旧数据、旧 junction，也不导入任何未经你审阅的数据。
>
> 状态：Stage 3 交付物之一，配套只读迁移转换器 `dsh-memory-harvester/migration/`。
> 远程提炼保持默认关闭（`remote.enabled:false`、`mode:'off'`），本文件不授权开启。
> 向量与 LLM 重排保持默认关闭，本文件不授权安装 llama.cpp 或下载模型。

---

## 0. 开工前先读（硬边界与事实核对）

### 0.1 本 Runbook 的五条硬边界

1. **只手动**：不运行任何自动改 profile / 自动回滚的脚本；下面每条命令都由你确认后执行。
2. **不删旧物**：旧插件源码 `<workspace>\dsh-memory`、旧数据 `C:\Users\<user>\.dsh\memory`、
   两个 junction、旧 patch 行都**保留**。切换只把旧 patch 行设为 `disabled:true`。
3. **不碰生产记忆**：旧 `store.json` 只做**备份副本**；迁移转换器只读你复制出来的副本，
   它拒绝读取 `%USERPROFILE%\.dsh\memory` 下的实时文件。
4. **不联网做验收**：本文件里的插件安装需要你本机的网络（由你操作）；除此之外不发起任何
   模型请求、不下载向量运行时/模型、不做远程提炼。
5. **不 git push**：本工作区不是 git 仓库，本阶段也未执行任何远程操作。

### 0.2 开工前逐项核对（全部为“是”才继续）

| # | 核对项 | 期望值 / 命令 |
|---|---|---|
| 0-1 | DSH 版本 | Desktop 关于页显示 `0.2.2-rc.5`（或与 Stage 1 验收一致的版本） |
| 0-2 | 日常 profile 路径 | `$env:USERPROFILE\.dsh\profiles\desktop` 存在 |
| 0-3 | profile 文件 | 目录内有 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml` |
| 0-4 | 旧插件 patch 行 | 打开 `cordis.patch.yml`，确认存在两行 insert：`id: memory`（`@local/dsh-memory`）与 `id: memory-panel`（`@local/dsh-memory-panel`）。**实际 id 以文件为准**，若不同，先停下来记录 |
| 0-5 | 旧数据 | `$env:USERPROFILE\.dsh\memory\store.json` 存在；记下大小与修改时间（只读查看，不改） |
| 0-6 | 旧插件源码 | `<workspace>\dsh-memory` 存在（本 Runbook 不会修改它） |
| 0-7 | home 级 patch | `$env:USERPROFILE\.dsh\cordis.patch.yml` **是否存在**？若存在，它的优先级高于 profile patch，先只读打开确认没有 `memory` / `dsh-memory` 相关行；有则先停下来记录 |
| 0-8 | 安装产物 | `<workspace>\dme-test\prep\restregular-dsh-memory-0.60.2.tgz` 存在；Stage 3 交付的 harvester 目录 `<workspace>\dsh-memory-harvester` 存在 |
| 0-9 | 无迁移样本时的决策 | 若你没有向开发方提供过旧插件的**脱敏样本**，本次**不做数据导入**，只完成切换 + 面板审阅；迁移转换器只作模板交付（见 §4） |

> ⚠️ 如果 0-4 的实际 id 不是 `memory` / `memory-panel`，本文件 §2 的 YAML 需要同步改 id；
> 不要凭猜测继续。

### 0.3 本次切换的最终形态（先看清再动手）

```
日常 Desktop profile
  ├─ 旧行   memory        (@local/dsh-memory)        disabled:true   ← 保留，可回滚
  ├─ 旧行   memory-panel  (@local/dsh-memory-panel)  disabled:true   ← 保留，可回滚
  ├─ 新 bundle  @restregular/dsh-memory@0.60.2      （纯词法、无向量、无 LLM 重排）
  └─ 新 bundle  dsh-memory-harvester@0.1.0          （mode:'off'，remote 全关）
新记忆库   C:\Users\<user>\.dsh\dme-memory          （全新空目录，首次写入才创建）
收割器状态 C:\Users\<user>\.dsh\harvester\state.sqlite3
旧记忆库   C:\Users\<user>\.dsh\memory              （一个字节都不改，哈希必须保持不变）
```

---

## 1. 阶段 A：冻结 + 完整备份（Desktop 关闭状态）

> 目标：任何后续步骤失败，都能在 5 分钟内回到“切换前”的旧插件状态。

### A1. 完全退出 Desktop

1. 关闭所有 Desktop 窗口；从**托盘图标**退出（不是只关窗口）。
2. 确认没有残留进程（**只查看，不杀进程**）：

```powershell
Get-Process | Where-Object { $_.Path -like '<workspace>\DSH Desktop\*' } |
  Select-Object Id, ProcessName, Path
```

期望：**没有任何输出**。若还有进程，回到托盘退出；不要用 `Stop-Process` 强杀。

### A2. 建立备份目录（在项目仓库之外）

```powershell
$stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "<workspace>\_dme-switch-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
$backup
```

> 把输出的 `$backup` 路径抄在纸上/记事本里；后面每一步和回滚都要用。
> 备份目录**不要**放进 `<workspace>\`（避免被后续发布/打包带走）。

### A3. 备份 profile 的三个关键文件（不要备份 node_modules）

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop"
Copy-Item -LiteralPath "$p\package.json"      "$backup\package.json"
Copy-Item -LiteralPath "$p\pnpm-lock.yaml"     "$backup\pnpm-lock.yaml"
Copy-Item -LiteralPath "$p\cordis.patch.yml"   "$backup\cordis.patch.yml"
if (Test-Path -LiteralPath "$p\compatibility.json") {
  Copy-Item -LiteralPath "$p\compatibility.json" "$backup\compatibility.json"
}
Get-ChildItem -LiteralPath $backup | Select-Object Name, Length
```

期望：看到 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`（可能还有 `compatibility.json`）。
**不要**对整个 profile 目录做递归复制（node_modules 很大，且没有备份价值）。

### A4. 备份旧记忆目录（整目录复制）

```powershell
Copy-Item -LiteralPath "$env:USERPROFILE\.dsh\memory" "$backup\memory" -Recurse
Get-ChildItem -LiteralPath "$backup\memory" | Select-Object Name, Length, LastWriteTime
```

期望：至少看到 `store.json`（可能还有 `MEMORY.md`、`last-run.json`）。

### A5. 备份（若存在的）home 级 patch 与全局设置

```powershell
$homePatch = "$env:USERPROFILE\.dsh\cordis.patch.yml"
if (Test-Path -LiteralPath $homePatch) {
  Copy-Item -LiteralPath $homePatch "$backup\cordis.patch.yml.home-level"
  "home-level patch 已备份"
} else {
  "没有 home-level patch（正常）"
}
$settings = "$env:USERPROFILE\.dsh\settings.yaml"
if (Test-Path -LiteralPath $settings) {
  Copy-Item -LiteralPath $settings "$backup\settings.yaml"
  "settings.yaml 已备份"
} else {
  "没有 settings.yaml（正常）"
}
```

### A5b. 只读记录旧插件链接（不修改）

```powershell
Get-ChildItem -Force "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local" -ErrorAction SilentlyContinue |
  Select-Object Name, LinkType, @{n='Target';e={$_.Target}} |
  Tee-Object -FilePath "$backup\OLD-PLUGIN-JUNCTIONS.txt" | Format-Table -AutoSize
```

期望：看到 `dsh-memory`、`dsh-memory-panel` 两个 Junction（目标分别指向
`<workspace>\dsh-memory` 与 `<workspace>\dsh-memory\panel`）。这一步**只记录**，不删除、不改名。

### A6. 记录基线哈希（切换后用来证明旧数据没被写过）

先对**实时旧库**只读算一次哈希，再与备份副本对比：

```powershell
$liveStore = "$env:USERPROFILE\.dsh\memory\store.json"
$liveHash  = (Get-FileHash -LiteralPath $liveStore -Algorithm SHA256).Hash
$copyHash  = (Get-FileHash -LiteralPath "$backup\memory\store.json" -Algorithm SHA256).Hash
"live  = $liveHash"
"copy  = $copyHash"
if ($liveHash -ne $copyHash) { "警告：备份副本与实时文件不一致 —— 重新执行 A4 备份后再继续" }
```

记录基线：

```powershell
$baseline = @(
  "store.json        " + $liveHash
  "profile patch     " + (Get-FileHash -LiteralPath "$backup\cordis.patch.yml" -Algorithm SHA256).Hash
  "package.json      " + (Get-FileHash -LiteralPath "$backup\package.json" -Algorithm SHA256).Hash
  "pnpm-lock.yaml    " + (Get-FileHash -LiteralPath "$backup\pnpm-lock.yaml" -Algorithm SHA256).Hash
)
$baseline | Tee-Object -FilePath "$backup\BASELINE-SHA256.txt"
```

再记录旧库文件的修改时间与大小（只读）：

```powershell
Get-Item -LiteralPath "$env:USERPROFILE\.dsh\memory\store.json" |
  Select-Object FullName, Length, LastWriteTime
```

### A7. 备份验收

- `$backup\BASELINE-SHA256.txt` 有 4 行哈希；
- `$backup\memory\store.json` 的哈希与文件本身一致（A6 已算）；
- 从 `$backup` 目录双击打开 `store.json` 能正常显示（或者至少 `Get-Content` 前 1 行不报错）；
- **旧 `store.json` 的 sha256 与 A6 记录一致**，之后不再启动旧插件写它。

> **冻结承诺**：从 A6 之后到切换完成，不要再让旧插件产生写入（Desktop 保持关闭，直到 §2 的
> 补丁改好）。如果中途又启动过旧插件，回到 A2 重新备份一次。

---

## 2. 阶段 B：安装 + 挂载（新旧插件在同一时刻完成切换）

> 顺序很重要：**先停旧行、预置新配置，再启动、再装包**。这样新插件第一次被启用时，
> 读到的就是“纯词法、无向量、harvest-inbox 隔离、remote 关闭”的配置，不会用默认配置
> 启动一次（默认配置可能触发向量安装/网络）。

### B1. 编辑日常 profile 的 `cordis.patch.yml`（Desktop 关闭状态）

打开：

```
C:\Users\<user>\.dsh\profiles\desktop\cordis.patch.yml
```

**不要覆盖整个文件**。保留原有全部内容，在文件**末尾追加**下面这一段（若已有同 id 的 override，
合并成一条，不要重复）：

```yaml
# === DME Stage 3 manual switch (added 2026-12-11) ===
# 1) 旧极简记忆插件：只停挂载，不删行、不删数据（回滚只需删掉这两条 disabled）
- id: memory
  disabled: true
- id: memory-panel
  disabled: true

# 2) 新记忆系统：精确锁定 0.60.2；纯词法、无向量、无 LLM 重排、不给 harvest-inbox 扩权
- id: dsh-memory
  name: '@restregular/dsh-memory'
  config:
    storeDir: 'C:\Users\<user>\.dsh\dme-memory'
    scopes:
      global: true
      project: true
      session: true
      custom:
        enabled: true
        max: 200
    retrieval:
      topK: 5
      recallN: 30
      vector:
        enabled: false
      llm:
        enabled: false
    limits:
      maxRecordsPerScope: 2000
      maxRecordChars: 4000
    secrets:
      enabled: true
      mode: refuse
    tools:
      defaultScope: session
    inject:
      enabled: true
      extraScopes: []
      recall:
        enabled: true
        topK: 5
        tokenBudget: 500
      impression:
        enabled: true
        chars: 120
      digest:
        enabled: true
        topK: 8
        tokenBudget: 800
        hintBudget: 160
        hintMaxItems: 6
      policy:
        enabled: true
      rules:
        enabled: true
        maxItems: 10
        tokenBudget: 300
        delta: true
      turnEnd:
        enabled: false
    panel:
      route: /memory/api

# 3) 伴生收割器：默认关闭、远程全关；状态库显式落点
- id: dme-harvester
  name: dsh-memory-harvester
  config:
    mode: 'off'
    dbPath: 'C:\Users\<user>\.dsh\harvester\state.sqlite3'
    exitAfterRun: false
    remote:
      enabled: false
      authorized: false
      provider: ''
      model: ''
```

保存前自检：

- 文件仍是合法 YAML（缩进 2 空格；`- id:` 顶格；没有 Tab）；
- 没有出现第二个 `- id: memory` 之类的重复 override（同一 id 只保留一条）；
- 原有 `hmr.root` 等行**原样保留**（旧路径先不动，回滚要用）。

### B2. 启动 Desktop，确认“旧已停、新未装”的中间态

1. 启动 Desktop。此时旧插件应已不加载；新插件尚未安装，profile patch 里针对
   `dsh-memory` / `dme-harvester` 的 override 会因“找不到行”被 Loader **警告并跳过**。
   **启动日志里出现 “targets that match no row … skipped” 属于预期**，不是故障。
2. 检查：会话仍可正常聊天；工具列表里**不再有**旧的 `memory_*`（这是预期中间态）。
3. 检查新记忆库**没有被创建**、没有走默认路径：

```powershell
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\.dsh-memory"   # 期望 False
Test-Path "$env:USERPROFILE\.dsh\dme-memory"                      # 期望 False（首次写入才创建）
Test-Path "$env:USERPROFILE\.dsh\memory-vector"                   # 期望 False（向量关闭）
```

> 若 `profiles\desktop\.dsh-memory` 出现：说明新插件用了默认配置启动，**立刻停止**，
> 退出 Desktop，按 §7 回滚并检查 B1 的 YAML 是否真的生效（id 是否写错）。

### B3. 安装 `@restregular/dsh-memory@0.60.2`（从已校验的 tarball）

> 如果你中途重开过终端，先在**每个新终端**里重新赋值（换成 A2 记下的路径）：
> `$backup = '<workspace>\_dme-switch-<你的时间戳>'`

**先校验 tarball 哈希**（与 Stage 1 验收记录一致）：

```powershell
$tgz = '<workspace>\dme-test\prep\restregular-dsh-memory-0.60.2.tgz'
(Get-FileHash -LiteralPath $tgz -Algorithm SHA1).Hash.ToLower()
# 期望：2dd50e6540356e9638a4ba6822ccd8a110145d3a
(Get-FileHash -LiteralPath $tgz -Algorithm SHA512).Hash.ToLower()
# 期望：779063c23ce5c42bf959ed43cc280bd0122b094df95065a8dd3eafe7d79927ea742466fbb4c20098d67813b747e8687970c2bfd8fc2affc79fee1b8b78c948fc
```

若哈希不符：**停止**，不要安装。

先把 tarball 复制到**你长期保留的备份目录**（避免以后 `dme-test` 被移动/删除后，
profile 里记录的 `file:` 依赖失效）：

```powershell
New-Item -ItemType Directory -Path "$backup\artifacts" -Force | Out-Null
Copy-Item -LiteralPath '<workspace>\dme-test\prep\restregular-dsh-memory-0.60.2.tgz' `
  "$backup\artifacts\restregular-dsh-memory-0.60.2.tgz"
(Get-FileHash -LiteralPath "$backup\artifacts\restregular-dsh-memory-0.60.2.tgz" -Algorithm SHA1).Hash.ToLower()
# 仍应为 2dd50e6540356e9638a4ba6822ccd8a110145d3a
```

安装步骤（Desktop 内手动操作）：

1. 打开侧栏 **Plugins**（插件）页。
2. 点 **Add plugin** → 选 **Install a third-party plugin**。
3. 在 package 输入框粘贴**备份目录里 tarball 的绝对路径**：
   ```
   <workspace>\_dme-switch-<你的时间戳>\artifacts\restregular-dsh-memory-0.60.2.tgz
   ```
4. 勾选/确认信任提示，点 **Install**，等待安装结束（pnpm 输出、校验、启用）。
5. 若提示需要重启（`restart-required`）：**这是预期**——profile patch 给 `dsh-memory` 行带了
   `config`，该行只能在重启后生效（包自带的 patch 注释也明确：带 config 只能重启生效）。
   先不要重启，继续装下一个；两个都装完再一起重启。
6. 安装完成后，打开该 bundle 的详情页，核对：
   - bundle 名称 `@restregular/dsh-memory`，版本 **0.60.2**；
   - 行 `dsh-memory` 处于 **On**（如果显示 Off，先不要手工改，继续 B5 重启后再看）。

> 如果安装对话框不接受 tarball 或报 `not-a-bundle`：停止，把完整错误（不含个人数据）
> 记下来；不要改用 `pnpm add` 或手动复制 node_modules。

### B4. 安装 `dsh-memory-harvester@0.1.0`（本地目录）

> 新终端同样先赋值：`$backup = '<workspace>\_dme-switch-<你的时间戳>'`

安装前先记录交付包指纹（用于确认装进去的就是交付版本）：

```powershell
node <workspace>\dsh-memory-harvester\tools\stage3\fingerprint.mjs
# 输出/写入：<workspace>\dme-test\evidence\stage-3-fingerprint.json
Get-Content <workspace>\dme-test\evidence\stage-3-fingerprint.json -TotalCount 20
```

把该文件的 `treeSha256` 记下来。

安装步骤：

1. 把交付目录复制成一份**冻结快照**到备份目录（之后即使工作区被改动/移动，profile 依赖仍有效）：

```powershell
$snap = "$backup\artifacts\dsh-memory-harvester-0.1.0"
New-Item -ItemType Directory -Path $snap -Force | Out-Null
Copy-Item -Path '<workspace>\dsh-memory-harvester\*' -Destination $snap -Recurse -Force
```

2. Plugins → **Add plugin** → **Install a third-party plugin**。
3. 输入框粘贴**冻结快照的绝对路径**：
   ```
   <workspace>\_dme-switch-<你的时间戳>\artifacts\dsh-memory-harvester-0.1.0
   ```
4. 点 **Install**，等待完成。它不带任何第三方依赖，只装载本地目录。
5. 详情页核对：包名 `dsh-memory-harvester`，版本 **0.1.0**，行 `dme-harvester` 为 On。
6. 用 B4 开始时记录的 `treeSha256` 复核安装源就是交付版本（对快照再跑一次指纹）：

```powershell
node "$snap\tools\stage3\fingerprint.mjs"
# 对比 stage-3-fingerprint.json 的 treeSha256（应与交付目录一致）
```

### B5. 冷启动一次，让两层补丁同时生效

0. **重启前再查一次**（防止安装过程中的热挂载退化为默认配置启动）：

```powershell
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\.dsh-memory"   # 必须 False
Test-Path "$env:USERPROFILE\.dsh\memory-vector"                   # 必须 False
Test-Path "$env:USERPROFILE\.dsh\llamacpp"                        # 必须 False
```

任何一项为 True：**不要重启继续**，先退出 Desktop，按 §7 回滚并检查 B1 的 YAML 是否被正确应用。

1. 完全退出 Desktop（托盘退出）；
2. 重新启动 Desktop；
3. 打开 Plugins 页核对：
   - Installed plugins 中 `@restregular/dsh-memory`（0.60.2）与 `dsh-memory-harvester`（0.1.0）
     都在，且**没有 error / not-running 标记**；
   - 两 bundle 的对应行（`dsh-memory`、`dme-harvester`）为 On；
   - 旧的 `@local/dsh-memory` 相关行**不可见或已不在加载**（被 disabled 后不再出现在运行组合中）。

### B6. 切换后立即验证（不导入任何数据）

按顺序做，任何一项不符合就停在原地，按 §7 回滚：

1. **工具面**：新建一个会话，确认工具列表里 `memory_*` **恰好一套**，来源是“记忆系统 v0.60.2”；
   不再有旧插件的 `/dsh-memory/*`。
2. **面板**：侧栏出现「记忆系统」（若侧栏没显示，去 设置 → 侧栏 打开它）。点开确认
   6 个标签页：**服务 / 记录 / 记忆图 / 规则代码 / 设置 / 审计**。
3. **纯词法**：「服务」页显示向量未启用/词法模式；`%USERPROFILE%\.dsh\memory-vector`,
   `%USERPROFILE%\.dsh\llamacpp` **不存在**；任务管理器没有 `llama-server` 进程。
4. **新库落点**：`Test-Path "$env:USERPROFILE\.dsh\dme-memory"` 在第一次保存记忆后才变 True；
   若已变 True，检查其下只有 `global.jsonl` / `projects\` 等新插件文件，没有旧 `store.json`。
5. **旧库未动**：

```powershell
(Get-FileHash -LiteralPath "$env:USERPROFILE\.dsh\memory\store.json" -Algorithm SHA256).Hash
# 必须与 $backup\BASELINE-SHA256.txt 中 store.json 的哈希完全一致
```

6. **记忆范围默认值**：在会话输入框旁打开「记忆范围」（记忆权限），默认应为「已选 3」
   （session / project / global），**`custom:harvest-inbox` 未勾选、未绑定**。
7. **harvester 默认关闭**：`Test-Path "$env:USERPROFILE\.dsh\harvester\state.sqlite3"`；
   `mode:'off'` 不会打开状态库，**期望 False**（若存在，说明有人以非 off 模式跑过，
   先检查配置是否误改，不要直接删文件）。
8. **无远程调用**：harvester 没有配置 provider/model；面板「审计」页不应出现任何
   remote/origin:remote 调用（本阶段远程保持关闭）。
9. **锁定来源**：核对 profile 的依赖记录（只读）：

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop"
(Get-Content -LiteralPath "$p\package.json" -Raw | ConvertFrom-Json).dependencies |
  Format-List
```

期望：`@restregular/dsh-memory` 指向你备份目录里的 `file:…0.60.2.tgz`（版本 0.60.2），
`dsh-memory-harvester` 指向 `file:…dsh-memory-harvester-0.1.0` 的冻结快照；
不应出现 `^`/`~`/`latest` 之类的浮动版本。

> 到这里为止：**切换完成，但还没有导入任何旧记忆**。旧数据完整地躺在旧库里，
> 新库是空的；任何一步出错都可以按 §7 无损回滚。

---

## 3. 阶段 C：旧记忆导入（**仅在你提供了脱敏样本/确认样本后执行**）

> 开发阶段没有收到你提供的旧插件脱敏样本，因此交付的转换器是**模板**：
> 它能对合成样本完成全链路干跑，但**没有**在你的真实旧格式上验证过。
> 如果你不打算导入，**跳过本节**，直接进 §5 观察期。旧记忆仍然完整保留在旧库中，
> 不会丢；新系统从空库开始工作。
>
> 如果你要导入，请严格按下面顺序，先干跑、再人工审阅、最后才写新库。

### C1. 制作旧库副本（绝不把转换器指向实时文件）

```powershell
$work = '<workspace>\_dme-migration'
New-Item -ItemType Directory -Path "$work\source" -Force | Out-Null
Copy-Item -LiteralPath "$env:USERPROFILE\.dsh\memory\store.json" "$work\source\legacy-store.copy.json"
(Get-FileHash -LiteralPath "$work\source\legacy-store.copy.json" -Algorithm SHA256).Hash
```

转换器会**拒绝**读取 `%USERPROFILE%\.dsh\memory` 下的路径；你必须提供这份副本。
副本含个人记忆，**不要**上传、不要放进项目仓库、不要发给别人；只在本机使用。

### C2. 干跑（不写任何输出文件）

```powershell
node <workspace>\dsh-memory-harvester\migration\convert-legacy.mjs `
  --source "$work\source\legacy-store.copy.json" --dry-run
```

看输出的 JSON：

- `missingFields` **必须为空数组**。若非空：说明旧格式与交付的契约模板不一致，
  **不要 `--write`**；把 `missingFields` 的字段名（不含正文）记录下来，交回开发方补契约。
- `counts` 里应能看到：total / kept / pending / excluded-superseded / excluded-retired /
  excluded-expired / rejected-* 等计数；`contractVerified:false` 是预期的（模板未验证）。
- 若提示源文件在受保护路径：检查你是不是误传了实时 `store.json`。

### C3. 正式生成导入包（先 `--write`，但不导入）

```powershell
node <workspace>\dsh-memory-harvester\migration\convert-legacy.mjs `
  --source "$work\source\legacy-store.copy.json" --write --ack-unverified-contract `
  --out "$work\out"
```

产出（在 `$work\out\`）：

- `import-bundle-001.json`（每条 ≤5000，可能有多份）；
- `migration-manifest.json`（计数/哈希/排除原因，无正文）；
- `migration-report.md`（逐条 id + 处置 + 目标作用域 + 内容 sha256，无正文）；
- `id-map.csv`（审计用）。

**逐项人工审阅 report 后再继续**：

1. `excluded-superseded` / `excluded-retired` / `excluded-expired` 的计数是否符合你的预期
   （这三类**不会**进入新库，符合“不作当前有效”的要求）；
2. `pending`（进入 `harvest-inbox`）的条数与原因：低置信度、rule/state、含凭据被脱敏、
   未知 kind 的记录都在这里，**不会**直接变成正式记忆；
3. `legacy-redacted`：正文中被替换的秘密/PII 数量；确认你接受“脱敏后保留”的不可逆性；
4. 目标作用域分布：global / project:<路径>；确认没有跨作用域合并；
5. 任何 `rejected-*` 都应有明确原因；如数量异常，停止导入。

### C4. 在新面板中手动导入

1. 打开「记忆系统」→「设置」→ 拉到「数据」卡片；
2. 点「导入文件」，选择 `$work\out\import-bundle-001.json`；
3. 等待提示，记录：**新增 / 跳过重复 / 失败** 三个数字；
4. 若还有 `import-bundle-002.json` 等，逐个导入；
5. 若「失败」> 0：停止后续导入，记录错误字符串（不含正文），先排查
   （常见原因：正文仍命中凭据拒绝策略、作用域键非法、单条超长）；
6. 全部导入成功后，**再导入一次同一批文件**：期望「新增 0，跳过重复 = 上一次新增数」，
   证明导入是幂等的。

### C5. 导入后的验证与已知损失（必须知情）

| 项 | 结果 |
|---|---|
| 正文 | 保留；凭据/PII 已按策略替换为占位符（不可逆） |
| 作用域 | `global` → `global`；`workspace` → `project:<原路径>`；待审记录 → `harvest-inbox` |
| 确认状态 | 只有高置信度且 kind 为 fact/decision/preference/procedure 的记录直接进原作用域；其余一律待审（`pending-review`） |
| **创建时间** | **无法保留到目标字段**：dsh-memory 导入走 `save()`，`createdAt` 会被重置为导入时间（0.60.2 源码事实）。转换器把原始创建日期写进标签 `legacy-created-YYYYMMDD` 作为补偿，并在报告里给出计数 |
| **来源** | **无法保留**：目标导入格式没有 source/provenance 字段；来源信息仅以 `legacy-migration`、`legacy-id-<id>` 标签形式保留 |
| 关系 | `supersedes/supersededBy` **不能导入**；转换器报告有多少条活动记录会丢失关系（不会伪造） |
| 去重 | 目标按「作用域 + 内容」去重；重复导入只会 `skipped` |

以上五项在 `MIGRATION-RUNBOOK` 的验收里视为**已知损失**，不阻塞切换；如果你不能接受
创建时间/来源丢失，可以**不导入**，旧库仍完整保留。

---

## 4. 阶段 D：旧插件的“停用/下线”确认（本阶段不做删除）

本阶段只完成“停止挂载”，**不删除**任何旧文件。逐项打勾：

- [ ] `cordis.patch.yml` 里旧 `memory` / `memory-panel` 两行已经是 `disabled: true`（§2 B1 写入）；
- [ ] Desktop 重启后，旧插件面板、旧 `memory_*` 工具、`/dsh-memory/*` 都不再出现；
- [ ] 旧数据目录 `%USERPROFILE%\.dsh\memory` 仍在，`store.json` 哈希与基线一致；
- [ ] `<workspace>\dsh-memory` 源码目录仍在，未被修改；
- [ ] profile `node_modules\@local\` 下的两个 junction 仍在（**不要删**）；
- [ ] `hmr.root` 里的旧路径**暂时保留**（回滚需要；正式清理留到观察期结束、另行审批）；
- [ ] 没有执行 `pnpm install` / `pnpm prune` / `pnpm remove`；
- [ ] home 级 `cordis.patch.yml` 未被改动（如果存在）。

> 旧插件的“彻底下线/删除”不在 Stage 3 授权范围内。建议至少保留 30 天，并
> 在观察期（§5）无问题后，再由你决定是否另开一个阶段做清理。

---

## 5. 阶段 E：上线后 6 标签面板人工审阅清单（对应 Stage 2B C6 / Stage 2C C5）

> 这一步是把 Stage 1–2C 里“只用 API 验证过、没有真人在面板点过”的路径补上。
> 每次审阅后建议在下面勾选并记录日期；发现问题先停止写入、记录、再决定是否回滚。

### E0. 面板总体核对（6 标签）

- [ ] 「服务」：显示“记忆系统 v0.60.2”；向量未启用（纯词法）；没有 llama.cpp 运行时/模型；
- [ ] 「记录」：子标签「记忆 / 作用域」都能打开；记录列表可搜索、可分页；
- [ ] 「记忆图」：树/2D/3D 至少一种视图能正常渲染（不要求全部点击）；
- [ ] 「规则代码」：无异常；没有未经你确认的 `legacy-migration` 规则被自动提升（本 Runbook 不提升 rule）；
- [ ] 「设置」：数据卡片有「导出全部」「导入文件」；改一项设置后能保存；
- [ ] 「审计」：能打开、能筛选；本阶段不应出现 remote 调用。

### E1. `custom:harvest-inbox` 待审记录（核心）

进入「记录」→ 作用域筛选 `custom:harvest-inbox`，逐条审阅：

- [ ] 每条记录的标签至少包含 `harvested`、`pending-review`；迁移记录额外有 `legacy-*`；
- [ ] 远端来源候选（若未来开启过远端）应有 `origin:remote`；本阶段关闭，**不应有**；
- [ ] 点「查看记忆」能看到正文（面板用户身份可见；Agent 默认读不到）；
- [ ] 对一条明显过时/无价值的候选点「编辑」：确认生成**修正版**（旧记录变为「已修正」、
      `supersedes` 指向旧 id，标签/重要度保留），而不是原地改写；
- [ ] 对一条测试性候选点「删除」：确认是**物理删除**（列表消失、`memory_get` 返回 0），
      删除前有二次确认；
- [ ] 审阅顺序建议：先处理迁移来的 `legacy-*`，再处理 harvester 的 `rule:*`；
- [ ] 每批处理后在纸上记录：开始条数 / 保留 / 编辑 / 删除 / 剩余。

> **面板不能改作用域**：要把候选正式提升为 `global`/`project` 记忆，需要在授予
> `custom:harvest-inbox` 读/写权限的会话里让 Agent 用 `memory_move`，或在新目标作用域重新
> `memory_save` 后再删除候选。两者都会产生新的用户可见记录，**请逐条决定**，不要批量搬运。

### E2. 候选“不进入注入/不越权”复核（Stage 1 隔离结论的真机复验）

- [ ] 新开会话，在「记忆范围」里确认默认仍是 session/project/global 三项，
      `custom:harvest-inbox` 未勾选、未绑定；
- [ ] 提一个会命中候选正文的问题：会话摘要 / 每轮召回 / 规则段**不应出现**候选正文；
- [ ] 「审计」页按 channel=digest / recall 过滤：不应出现 harvest-inbox 的投递；
- [ ] 仅在你**主动**给某个会话勾选 harvest-inbox 可读/可写后，才允许 Agent 看到/写入该作用域；
      审阅结束建议取消勾选、恢复默认。

### E3. 与 Stage 2C C5（撤权）的关系

- [ ] 本阶段 `dme-harvester` 的 `remote.enabled=false`，**没有**任何远程调用，因此 C5 的
      “撤权事件接线”在本阶段无需触发；
- [ ] 确认面板/设置里没有任何“远程提炼已开启”的迹象；审计页无 remote lane；
- [ ] 如果未来要开启远程提炼：必须另开阶段、先做撤权演练（真实事件源 → AbortSignal），
      且远程候选只允许落在 harvest-inbox；本 Runbook 不授权该操作。

### E4. 旧插件残留检查

- [ ] 侧栏没有旧“记忆”标签/旧面板入口；
- [ ] 新会话工具列表只有一套 `memory_*`，来源是 记忆系统 v0.60.2；
- [ ] Desktop 日志中没有 `already registered` / `duplicate service` / `/dsh-memory` 路由报错；
- [ ] 旧 `store.json` 哈希持续不变（见 §5 观察期）。

---

## 6. 阶段 F：观察期（建议 3–7 天 / ≥10 个会话）

### F1. 每日 5 分钟检查

```powershell
# 1) 旧库是否仍被写？（哈希必须等于基线）
(Get-FileHash -LiteralPath "$env:USERPROFILE\.dsh\memory\store.json" -Algorithm SHA256).Hash
# 2) 新库是否只在预期目录增长？
Get-ChildItem -LiteralPath "$env:USERPROFILE\.dsh\dme-memory" -Recurse -File |
  Measure-Object Length -Sum | Select-Object Count, Sum
# 3) 有没有向量/llama 残留？
Test-Path "$env:USERPROFILE\.dsh\memory-vector"
Get-Process llama-server -ErrorAction SilentlyContinue
```

判定：

- 旧库哈希**必须**与基线一致；一旦变化 = 旧插件仍在写 → **立即按 §7 回滚**并排查。
- `dme-memory` 只应出现新插件文件（`global.jsonl`、`projects\*.jsonl`、`settings.json`、
  `scope-meta\` 等）；不应出现 `store.json` 这类旧格式文件。
- `memory-vector` / `llama-server` 不应出现。

### F2. 功能与质量

- [ ] 新会话的摘要/召回/规则来自新系统，且能检索到导入的记录（若已导入）；
- [ ] 记忆保存/检索/遗忘/面板编辑/删除全部正常；
- [ ] 没有重复记忆暴增（导入去重 + 面板按「作用域+内容」去重）；
- [ ] 审计页无异常 remote / 注入失败记录；
- [ ] 会话标题、工具调用、插件管理页均正常。

### F3. 观察期通过的门槛

- 连续 24h 旧库零写入；
- 连续 3 天无启动错误、无重复 `memory_*`、无面板路由冲突；
- 你对 §5 的审阅清单完成至少一轮并记录。

通过后再决定是否进入“旧物清理”阶段；**Stage 3 到此结束，不做清理**。

---

## 7. 阶段 G：纯手动回滚（任何一步出错都可以用）

> 回滚目标：回到“切换前”的旧插件可用状态；旧库数据完好；新库数据不删除（避免二次丢失）。
> 下面每一步都由你手动执行并核对输出；**不要**把整段当作无人值守脚本运行。
>
> **最小回滚（真正的一键）**：只需 **G1（退出 Desktop）→ G2（恢复 3 个 profile 文件）→
> 重启 Desktop**。新装的包目录此时不被任何 bundle 列表引用，留着是惰性的；G3 只是可选清理。
> G0 导出、G4 验证、G5/G6 收尾按需执行。

### G0. 回滚前（可选）导出切换期新记忆

如果你在切换后已经在新系统里保存了记忆，回滚前先导出：

1. 打开「记忆系统」→「设置」→「数据」→「导出全部」；
2. 保存到 `<workspace>\_dme-migration\export-before-rollback.json`（含正文，注意保管）。

### G1. 退出 Desktop

同 A1：托盘退出，确认无进程：

```powershell
Get-Process | Where-Object { $_.Path -like '<workspace>\DSH Desktop\*' } | Select-Object Id, ProcessName
```

### G2. 恢复 profile 的三个文件（用 §1 的备份）

```powershell
$b = '<workspace>\_dme-switch-<你的时间戳>'   # ← 改成 A2 记下的路径
$p = "$env:USERPROFILE\.dsh\profiles\desktop"

Copy-Item -LiteralPath "$b\package.json"    "$p\package.json"    -Force
Copy-Item -LiteralPath "$b\pnpm-lock.yaml"   "$p\pnpm-lock.yaml"   -Force
Copy-Item -LiteralPath "$b\cordis.patch.yml" "$p\cordis.patch.yml" -Force
if (Test-Path -LiteralPath "$b\compatibility.json") {
  Copy-Item -LiteralPath "$b\compatibility.json" "$p\compatibility.json" -Force
}
if (Test-Path -LiteralPath "$b\cordis.patch.yml.home-level") {
  Copy-Item -LiteralPath "$b\cordis.patch.yml.home-level" "$env:USERPROFILE\.dsh\cordis.patch.yml" -Force
}
```

核对恢复结果：

```powershell
(Get-FileHash -LiteralPath "$p\cordis.patch.yml" -Algorithm SHA256).Hash
# 与 $b\BASELINE-SHA256.txt 中 profile patch 的哈希一致
(Get-FileHash -LiteralPath "$p\package.json" -Algorithm SHA256).Hash
# 与 BASELINE 中 package.json 一致
```

### G3. 清理新装的两个包目录（可选；**只在确认是普通目录时**执行）

> 保留它们也不会被加载（`package.json` 的 bundle 列表已恢复），所以**最安全的回滚是跳过 G3**。
> 只有当你确认两个目录都是“普通目录、不是任何链接”时才清掉。
> **任何 Junction / SymbolicLink 都一律停止**（对链接递归删除可能顺着目标删到备份快照或旧插件）。

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop"
$targets = @(
  "$p\node_modules\@restregular\dsh-memory",
  "$p\node_modules\dsh-memory-harvester"
)
$allPlain = $true
foreach ($t in $targets) {
  if (-not (Test-Path -LiteralPath $t)) { "不存在（跳过）：$t"; continue }
  $item = Get-Item -LiteralPath $t -Force
  "检查：$($item.FullName)  LinkType=$($item.LinkType)  Target=$($item.Target)"
  if ($item.LinkType) { $allPlain = $false }
}
if (-not $allPlain) { "发现链接 → 跳过清理，保留目录（惰性、不影响回滚）" }
```

只有当上面输出 **`$allPlain` 为 True**（两个目录都存在且 `LinkType` 均为空）时，才逐条执行：

```powershell
Remove-Item -LiteralPath "$p\node_modules\@restregular\dsh-memory" -Recurse -Force
Remove-Item -LiteralPath "$p\node_modules\dsh-memory-harvester"    -Recurse -Force
```

> 若 `Remove-Item` 报权限/占用、或输出里出现任何 LinkType：保留目录，跳过 G3，直接 G4
> （不影响回滚，因为 bundle 列表已恢复）。**不要**改用 `rd /s` 或对链接使用递归删除。

### G4. 确认旧插件恢复 + 旧库未被改

1. 启动 Desktop；
2. 确认旧面板/旧 `memory_*` 工具恢复（旧插件的记忆 tab 出现）；
3. 确认新面板与新工具**不再出现**；
4. 旧库哈希（回滚后旧插件可能立刻写，先看启动前）：

```powershell
(Get-FileHash -LiteralPath "$env:USERPROFILE\.dsh\memory\store.json" -Algorithm SHA256).Hash
# 回滚操作本身不应改变它；若与基线不同，说明切换期间有旧插件写入，需要说明
```

### G5. 回滚失败的处理

| 现象 | 处理 |
|---|---|
| Desktop 起不来 | 检查 `cordis.patch.yml` 是否是合法 YAML；从 `$b\cordis.patch.yml` 再复制一次；DSH 若已把坏 patch 改名为 `.bak-*`，从备份恢复 |
| 启动后两套 `memory_*` | 旧行没恢复或新行仍被选中：核对 `package.json` 的 `dsh.profile.bundles` 是否还有新包；核对 patch 里旧行是否还被 disable |
| 新面板仍在 | `package.json`/lockfile 恢复不完整，或 node_modules 里仍有 bundle 被选择；重新执行 G2 |
| 旧库哈希变了 | 旧插件在切换期间被启动过；用 `$b\memory` 中的备份恢复旧库（先另存当前文件），并接受“切换期旧记忆可能丢最后一段” |
| 迁移导入的数据怎么办 | 它们在 `dme-memory` 新库里，回滚不会删除；保留目录供以后重新切换时再导入/比对 |

### G6. 回滚后的收尾

- 不要删除 `$backup` 备份目录（至少保留到下一次切换成功并观察期结束）；
- 不要删除 `C:\Users\<user>\.dsh\dme-memory`（里面可能有切换期新记忆）；
- 记录回滚时间、原因、旧库哈希，写进你的变更记录；
- 重新切换 = 从 §1 重新走一遍（备份可以复用，但要重新记录基线）。

---

## 8. 禁止清单（任何一条都不要做）

1. 禁止对旧 `store.json` 直接运行迁移转换器（它只接受副本，且会拒绝受保护路径）。
2. 禁止把旧 `store.json` 复制成新库文件（schema 不同，会污染）。
3. 禁止在未备份、未核对基线的情况下执行 §2 的 patch 修改。
4. 禁止删除旧 `%USERPROFILE%\.dsh\memory`、`<workspace>\dsh-memory`、`@local` 下的两个 junction。
5. 禁止 `pnpm install` / `pnpm prune` / `pnpm remove`（会动 node_modules 原生模块，见历史 EPERM 风险）。
6. 禁止在切换期间开启远程提炼（`remote.enabled` 必须保持 false）、安装向量服务或下载模型。
7. 禁止把备份/导入包/迁移报告提交进任何仓库或上传。
8. 禁止用 `Stop-Process` 强杀 Desktop；一律走托盘退出。
9. 禁止在观察期内“顺手”删除旧插件 patch 行（保留占位是回滚的一部分）。

---

## 9. 故障速查

| 现象 | 最可能原因 | 处理 |
|---|---|---|
| 启动日志 `targets that match no row … skipped` | B2 中间态，配置先于安装写入，属预期 | 继续 B3/B4，装完重启 |
| 安装对话框报 `not-a-bundle` | tarball 路径错/未校验/不是 bundle | 停止；核对哈希与路径，不要手改 node_modules |
| 新面板不出现 | bundle 未选中/加载失败 | Plugins 页看 error 详情；确认 `dsh.profile.bundles` 含记忆系统 |
| 出现两套 `memory_*` | 旧行没 disable | 检查 patch 的 id 是否与实际行一致 |
| `profiles\desktop\.dsh-memory` 出现 | 新配置未生效（id/name 写错） | 回滚，修正 YAML 后重来 |
| 导入 `rejected` > 0 | 凭据策略/超长/作用域非法 | 停止，看错误字符串（不含正文），先修数据或契约 |
| 旧库哈希变化 | 旧插件仍在写 | 立即回滚；排查是否有第二个 DSH 实例 |
| 面板候选出现在摘要/召回 | 作用域被误勾选/绑定 | 恢复默认记忆范围；查 E2 清单 |
| 回滚后旧插件工具缺失 | patch/package.json 未完整恢复 | 重新执行 G2，核对哈希 |

---

## 附录 A：6 标签面板与候选的对应关系（速查）

| 标签 | 审阅用途 |
|---|---|
| 服务 | 确认纯词法、向量未启用、版本 0.60.2、无 llama 残留 |
| 记录 → 记忆 | 查看/搜索/编辑/删除单条记忆；「是否被修正」筛选 |
| 记录 → 作用域 | 查看 `custom:harvest-inbox` 等作用域条数与最近更新 |
| 记忆图 | 作用域/类型/修正链的整体视图（可选） |
| 规则代码 | 被提升为 `rule` 的记录才会出现在这里（本流程不自动提升） |
| 设置 → 数据 | 导出全部 / 导入文件（迁移包从这里导入） |
| 审计 | 注入/召回/投递/失败记录；用于确认候选未进入注入 |

## 附录 B：本次交付物索引

| 文件 | 用途 |
|---|---|
| `dsh-memory-harvester/docs/MIGRATION-RUNBOOK.md` | 本文件（手动切换/审阅/回滚） |
| `dsh-memory-harvester/docs/STAGE-3-DELIVERABLES.md` | Stage 3 交付清单与验收声明 |
| `dsh-memory-harvester/migration/README.md` | 只读转换器用法与保证 |
| `dsh-memory-harvester/migration/MISSING-FIELDS.md` | 缺少脱敏样本时需确认的字段清单 |
| `dsh-memory-harvester/migration/convert-legacy.mjs` | 只读转换器模板（干跑默认） |
| `dsh-memory-harvester/migration/fixtures/synthetic-legacy.v1.json` | 合成样本（非真实数据） |
| `dsh-memory-harvester/tools/stage3/*` | 干跑、校验、静态审计、指纹工具 |
| `dme-test/evidence/stage-3-*.json` | Stage 3 证据（干跑/校验/审计/指纹） |

---

## 附录 C：切换完成后的“停止声明”

完成本 Runbook 的 §1–§6（不含可选导入 §3）后：

- 旧插件已停用但未删除，旧数据完好，可随时按 §7 手动回滚；
- 新系统以纯词法、远程关闭、harvest-inbox 隔离的默认形态运行；
- 远程提炼、向量服务、旧物清理均**未授权**，需要另开阶段并由你逐项批准；
- Stage 3 到此交付完成，开发方不再进行任何自动化操作。
