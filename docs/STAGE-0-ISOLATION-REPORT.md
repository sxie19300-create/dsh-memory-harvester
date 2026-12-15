# DME Hybrid Memory V1 — Stage 0 隔离预检报告

- **阶段判定：Stage 0A = GO，Stage 0B = GO，Stage 0 整体 = GO**
- 判定时间：2026-12-11（Asia/Shanghai）
- 判定依据：本报告 + `dme-test/evidence/stage-0a.json`、`dme-test/evidence/stage-0b.json` 全量证据
- **授权范围声明**：本文件只覆盖 Stage 0（0A/0B）。完成本报告后立即停止，等待人工审批。
  未安装 `@restregular/dsh-memory`、未创建 Harvester 业务代码、未进入 Stage 1、未改动生产 profile 或旧记忆插件。

---

## 1. 环境事实（实测，非推断）

| 项 | 值 | 证据来源 |
|---|---|---|
| DSH 安装 | `<workspace>\DSH Desktop`（DeepSeek Harness 0.2.2-rc.5） | exe `VersionInfo.FileVersion` |
| Electron | 44.7.0 | `<workspace>\DSH Desktop\version` |
| 宿主运行时 | Node v24.21.0（Electron 内置 Node，`ELECTRON_RUN_AS_NODE=1`） | `dme-test/logs/stage-0a-netguard-canary.jsonl`（guard 记录 `"node":"v24.21.0"`） |
| 本机 Node（仅用于隔离检查工具本身） | v24.20.0 | `node --version` |
| 生产 DSH_HOME | `C:\Users\<user>\.dsh` | 仅做根目录元数据对照，未读取其中任何内容 |
| 生产 Electron userData（实测） | `C:\Users\<user>\AppData\Roaming\@deepseek-ai/dsh-desktop` | 运行中桌面宿主及其 Chromium 子进程的命令行 |
| 隔离工作区 | `<workspace>\dsh-memory-harvester`、`<workspace>\dme-test` | 0A-1 |

---

## 2. 隔离边界

### 2.1 允许写入根（白名单）

| 根 | 用途 |
|---|---|
| `<workspace>\dsh-memory-harvester\` | Harvester 源码、工具、文档（本阶段仅 `tools/isolation/*` 与 `docs/`） |
| `<workspace>\dme-test\` | 隔离测试环境（DSH_HOME、profile、临时目录、证据、日志） |

### 2.2 明确禁止根（0A-4 逐项前缀比对，无重叠）

- `C:\Users\<user>\.dsh`（生产 DSH_HOME）
- `C:\Users\<user>\.dsh\profiles\desktop`（生产 desktop profile）
- `C:\Users\<user>\AppData\Roaming\@deepseek-ai`（生产 Electron userData 父目录）
- `<workspace>\dsh-memory`（现有旧记忆插件）
- `<workspace>\DSH Desktop\resources\app.asar\dsh`（DSH 宿主实现目录）

### 2.3 环境重定向表（0A-6 实测）

子进程环境**从零重建**，不继承父会话的凭据类变量：

| 变量 | 指向 | 验证 |
|---|---|---|
| `DSH_HOME` | `dme-test\home` | 0B-3 在该目录生成 `.anonymous-user-id`、`storages\` |
| `DSH_AGENTS_HOME` | `dme-test\userprofile\.agents` | 0A-6 前缀校验 |
| `USERPROFILE` / `HOME` | `dme-test\userprofile` | 0A-6；0B-3 未在该目录生成 fallback `.dsh` |
| `APPDATA` | `dme-test\appdata\roaming` | 0A-6 |
| `LOCALAPPDATA` | `dme-test\appdata\local` | 0A-6；0B-4 捕获到宿主原生扩展缓存写入此处 |
| `TEMP` / `TMP` | `dme-test\temp` | 0B-4 捕获到 `dsh-acl-skill-*`、`dsh-spill-*` |
| 工作目录 | `dme-test\work` | 0A-8 |
| `DSH_PROFILE` / `DSH_SESSION_ID` | **不继承、不设置** | 0A-6 |

### 2.4 最小测试实例启动模板（0A-8 校验通过）

```text
file : <workspace>\DSH Desktop\DeepSeek Harness.exe
args : --expose-internals
       <workspace>\DSH Desktop\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js
       dme-test
cwd  : <workspace>\dme-test\work
env  : 上述重定向表 + ELECTRON_RUN_AS_NODE=1
       + NODE_OPTIONS=--require "<workspace>/.../dsh-memory-harvester/tools/isolation/netguard.cjs"
       + HTTP(S)_PROXY/ALL_PROXY=http://127.0.0.1:<本地拒绝代理端口>
       + NO_PROXY=127.0.0.1,localhost,::1
```

- profile 以**相对名称** `dme-test` 传入，不含任何生产路径；
- 不使用 `--patch`，不挂载任何第三方/测试插件（0B-2 证明：组合结果 99 个 entry 全部为 `@deepseek-ai/*`，无 `file://` 外部来源，无重复 id）；
- 进程以 `taskkill /PID <自有 PID> /T /F` 终止，代码中不存在 `/IM` 或按进程名终止（0A-9）。

---

## 3. Stage 0A（静态预检）结果：11/11 PASS

证据：`dme-test/evidence/stage-0a.json`（`verdict: GO`）

| ID | 检查项 | 结果 | 关键证据 |
|---|---|---|---|
| 0A-1 | 工作区/测试根存在并解析在白名单内 | PASS | 7 个根目录全部存在，realpath 均位于 `<workspace>` 下 |
| 0A-2 | junction / symlink / reparse point | PASS | 两份根目录递归扫描（含 5 级祖先）reparse point 数 = **0** |
| 0A-3 | UNC / 映射盘 / subst / 卷类型 | PASS | D: 为 **Fixed / NTFS / Healthy**；`subst` 输出为空；SMB 映射 = 0；`Get-PSDrive D` 无 `DisplayRoot`；路径均为盘符绝对路径 |
| 0A-4 | 白名单与禁止根零重叠 | PASS | 4 个根 × 5 个禁止根两两比对无交集；profile 未引用生产 home；测试 home ≠ 生产 home |
| 0A-5 | 生产凭据材料 | PASS | 测试树内可疑文件名 = 0、内容特征（`sk-*`、`api_key=`、`Bearer`）命中 = 0；父会话敏感环境变量名 = 0 |
| 0A-6 | 子环境重建 | PASS | 无敏感变量名；无生产路径值；全部重定向在 `dme-test` 内；无 `DSH_PROFILE`/`DSH_SESSION_ID`；guard 预加载已设置 |
| 0A-7 | 出站阻断机制（双门禁） | PASS | 见第 5 节：fetch / 裸 TCP / DNS 全部被 guard 拒绝，loopback 正常；本地拒绝代理对 HTTP 与 CONNECT 均返回 403 并留痕 |
| 0A-8 | 启动参数隔离 | PASS | 模板字符串中生产路径/生产 userData/profile 命中 = 0；profile 为相对名；cwd 在 `dme-test` 内 |
| 0A-9 | 进程终止策略 | PASS | 源码审计：仅 `taskkill /PID <pid> /T /F`；无 `/IM`、无按名 `Stop-Process` |
| 0A-10 | 生产基线快照 | PASS | 启动前记录生产 9 个宿主 PID 与 Electron userData 元数据 |
| 0A-11 | 0A 自身写入范围 | PASS | 仅写 `dme-test/evidence|logs|temp` |

---

## 4. Stage 0B（受控启动探针）结果：7/7 PASS

证据：`dme-test/evidence/stage-0b.json`（`verdict: GO`）
探针条件：0A=GO 才允许启动（脚本内置门禁）；单实例、base-only profile、无第三方插件、guard + 拒绝代理在线；运行 22s 后按自有 PID 树终止。

| ID | 检查项 | 结果 | 关键证据 |
|---|---|---|---|
| 0B-1 | 获取实际 Electron userData | PASS | 实测 `C:\Users\<user>\AppData\Roaming\@deepseek-ai/dsh-desktop`；依据：桌面主进程命令行**无** `--user-data-dir`，而其 Chromium 子进程全部携带该值 → 路径由 app 内部设定，不是启动器传入 |
| 0B-2 | 组合树只含官方 base、无第三方/探针插件 | PASS | `--dump-config`（公开 CLI）exit 0，99 个 entry，外部来源 = 0，重复 id = 0，profile bundles = `["@deepseek-ai/dsh-base"]` |
| 0B-3 | DSH_HOME 被识别、状态落在重定向 home | PASS | 探针前重置本会话产物后，启动再次生成 `home\.anonymous-user-id`（37 B）与 `home\storages\`；`userprofile\.dsh` fallback **未**生成；宿主进程在超时前持续存活（24.7s，空闲态无 app surface，属预期） |
| 0B-4 | 全部新写入路径都在 `dme-test` 内 | PASS | 新增 17 条路径全部位于 `dme-test`；绝对路径逃逸 = 0；生产 DSH_HOME 根、安装 exe、安装目录、Electron userData 元数据前后完全一致；捕获到 `appdata\local\node-addon-native-custom-loader\...`（证明 LOCALAPPDATA 重定向生效）与 `temp\dsh-acl-skill-*`（证明 TEMP 重定向生效） |
| 0B-5 | 只操作自有测试 PID | PASS | 生产宿主 PID 集合 9 → 9，缺失 = 0；测试宿主 PID 及其进程树在退出后清空；终止方式为精确 PID 树 |
| 0B-6 | 启动期零外部出站 | PASS | 17 次采样（约 700ms/次）：非 loopback TCP = 0、UDP 端点 = 0、监听端口 = 0、guard 拦截事件 = 0、拒绝代理记录 = 0；guard 已装入 dump 进程与宿主进程 |
| 0B-7 | 不创建/不触碰生产 Electron userData | PASS | 该目录元数据前后一致；测试宿主是 `ELECTRON_RUN_AS_NODE` 的纯 Node 进程，采样树中无 Chromium 子进程 |

补充结论：

- 宿主读取 `$DSH_HOME` 的证据不只是“配置里写着”：`home\.anonymous-user-id` 与 `home\storages\` 是宿主在启动时真实创建的；
- 宿主会把 profile 的 `cordis.yml` 规范化重写一次（mtime 变化），这是宿主正常行为；后续阶段的配置修改应写 `cordis.patch.yml`，不要依赖 `cordis.yml` 内容；
- base-only profile 不启动 app surface，因此无监听端口；真实 Web 面板属 Stage 1。

---

## 5. 零出站机制与证据（D2 第一、二道门禁的本地部分）

### 5.1 机制（三层，全部在 `dme-test` 内实现，不改系统设置）

1. **Node 出站 guard（fail closed）**：`tools/isolation/netguard.cjs` 通过 `NODE_OPTIONS=--require` 预加载到测试宿主及其子进程；拦截 `net.connect`/`tls.connect`/`dns.*`/`http(s).request`/`fetch`/`http2.connect` 中的非 loopback 目标，命中即写 JSONL 审计并抛 `DME_EGRESS_BLOCKED`。loopback 放行（宿主内部通信需要）。
2. **本地拒绝代理**：`tools/isolation/lib.mjs` 内的 HTTP 代理只监听 `127.0.0.1`，对普通请求与 `CONNECT` 一律返回 403 并逐条留痕；子环境 `HTTP(S)_PROXY/ALL_PROXY` 指向它，配合 `NODE_USE_ENV_PROXY=1`。
3. **环境代理白名单**：`NO_PROXY=127.0.0.1,localhost,::1`，保证宿主自身 loopback 不被代理劫持。

### 5.2 金丝雀实测（0A-7，全部通过）

| 断言 | 实测 |
|---|---|
| guard 已装入 Electron-as-Node 进程 | `guard-installed`，`node v24.21.0` |
| `fetch('https://example.com')` | 被拒：`DME_EGRESS_BLOCKED: fetch {"host":"example.com"}` |
| 裸 TCP `net.connect({host:'1.1.1.1',port:443})` | 被拒：`DME_EGRESS_BLOCKED: net.connect {"host":"1.1.1.1"}` |
| `dns.lookup('example.com')` | 被拒：`DME_EGRESS_BLOCKED: dns.lookup {"host":"example.com"}` |
| loopback HTTP | 正常（`loopbackOk: true`） |
| 拒绝代理 HTTP 绝对 URI | 403，代理记录 1 条 |
| 拒绝代理 `CONNECT` | 403，代理记录 1 条 |
| 金丝雀进程非 loopback 连接 | 0 |

### 5.3 边界与未测项（如实披露）

- 该 guard 是 **JS 运行时层** 的阻断：若有原生插件/绕过 Node 模块的裸 socket 直连，可能绕开；本阶段测试宿主未观察到任何此类调用（也无第三方插件）。
- **Chromium 网络栈**（GUI/Web 渲染进程）不在本阶段被测：未启动 Electron GUI shell（原因见 7.1）。未来若启用，需要追加 `--proxy-server=127.0.0.1:<拒绝代理>` + `--host-resolver-rules="MAP * ~NOTFOUND"` 等参数并单独立项验证（标记 NOT-TESTED）。
- 未修改 Windows 防火墙、系统代理、DNS 或任何全局网络设置；无 `netsh`/`Set-NetFirewallRule` 调用。
- 本阶段所有测试在“有网环境 + 进程级 fail-closed 阻断”下运行，不是物理断网；Stage 1/2 每次测试必须复用同一机制并保留 guard/代理日志。

---

## 6. 凭据隔离（D2 第一道）

- 子环境从零重建，父会话的 `*_KEY/*_TOKEN/*_SECRET/*_PROXY` 等敏感变量既不存在也拒绝继承（0A-5 实测父会话敏感变量名 = 0）。
- `dme-test` 树内无 `.credentials*`、`auth.json`、`*.pem/*.key` 等文件，内容扫描无 `sk-*`/`api_key=`/`Bearer` 特征（0A-5）。
- 探针宿主以无凭据、无 provider 配置方式启动，未连接任何生产凭据存储。
- **重要风险留给 Stage 1**：`--dump-config` 显示 base 组合包含 `session-title` 与 `session-title-llm`（隐式 `purpose='session-title'` 的 LLM 路径）。本阶段没有用户轮次，故未触发；Stage 1 若模拟用户输入，必须通过测试 Provider / 网络阻断证明该隐式调用不消耗真实额度，不能默认免责。

---

## 7. 关键发现、限制与 NOT-TESTED 清单

### 7.1 发现 1（对 Stage 1 影响最大）：Electron GUI shell 的 userData 无法被重定向进 `dme-test`

- 实测：生产桌面主进程无 `--user-data-dir`，但全部 Chromium 子进程都带 `--user-data-dir="C:\Users\<user>\AppData\Roaming\@deepseek-ai/dsh-desktop"` → 该路径是 **app 内部设定**，不是启动器/环境变量传入。
- 因此 `--user-data-dir` 或 `APPDATA` 重定向**没有证据**能改变桌面 shell 的 userData（Windows 已知文件夹 API 走注册表，环境变量不可靠）。
- 若与生产桌面实例同时运行第二个 GUI shell，会命中同一 userData 的单实例锁，存在干扰/写入生产 Electron 缓存的风险。
- **处置**：本阶段**不启动** Electron GUI shell（标记 `NOT-TESTED`），不冒触碰生产 Electron userData 的风险。
- **Stage 1 前置决策**：面板（5 标签）验证需要浏览器环境，可选路线需用户批准其一：
  (a) 用 `dsh web` 启动隔离 profile，在**专用浏览器 profile** 中验证（浏览器 userData 需指向 `dme-test`，且浏览器网络栈需追加阻断参数）；
  (b) 由用户手动在真实桌面 GUI 中验收（不使用隔离测试实例）；
  (c) 在独立 Windows 账户/Windows Sandbox 中运行（落在 `dme-test` 之外，需单独授权）；
  (d) 接受面板项 `NOT-TESTED`。
  在用户决定前，Stage 1 不应开始 GUI 相关验收。

### 7.2 发现 2：宿主的原生扩展缓存写 `LOCALAPPDATA`

启动时宿主在 `%LOCALAPPDATA%\node-addon-native-custom-loader\` 生成缓存。若不重定向 `LOCALAPPDATA`，会写进生产用户目录。本阶段已重定向，并在 0B-4 捕获到该写入落在 `dme-test` 内；后续阶段不得移除该重定向。

### 7.3 发现 3：`home\.anonymous-user-id` / `storages\` 是 DSH_HOME 识别的强证据

宿主启动即创建这两者；0B-3 在重置后再次生成，排除了“旧遗留文件”的可能。

### 7.4 发现 4：profile 的 `cordis.yml` 会被宿主规范化重写

本阶段 profile 的 `cordis.yml` mtime 在启动后被宿主改写（属正常 profile 装载行为）。后续阶段把自定义配置写进 `cordis.patch.yml` / profile patch，不要以 `cordis.yml` 为准。

### 7.5 限制：无法做内核级“零外部写入”穷尽证明

0B-4 是“正向清点 + 生产元数据对照 + 全部数据根重定向”的组合证据，不是 ETW/文件系统过滤驱动的穷尽审计。任何声称“绝无任何外部写入”的表述都应加此限定。

### 7.6 NOT-TESTED 清单（不记为 PASS）

| 项 | 原因 |
|---|---|
| Electron GUI shell 启动与 userData 重定向 | 见 7.1，存在触碰生产 Electron userData 的风险 |
| Chromium/渲染进程网络栈阻断 | 未启动 GUI/浏览器；需 Stage 1 单独立项 |
| 内核级文件写入审计 | 未引入 ETW/Procmon 类审计，避免额外依赖与系统级配置 |
| 60s 空闲 RSS / CPU 资源基线 | Stage 1 验收项，本阶段未测 |
| 真实 Provider 零额度消耗（含 session-title） | Stage 1 验收项，本阶段无用户轮次 |
| `@restregular/dsh-memory` 加载/卸载、面板、`ctx.memory` 签名 | Stage 1 内容，尚未安装、未触碰 |
| GUI 用 base-only 隔离 profile 能否启动（desktop profile 为 app-owned） | 未验证，Stage 1 前置问题 |

---

## 8. 进程与清理记录

| 项 | 记录 |
|---|---|
| 测试宿主进程 | 仅由本阶段工具启动的 1 个宿主实例；以精确 PID + 进程树终止；探针结束后复查无残留 `cli.js --profile dme-test` 进程 |
| 生产 Desktop | 生产宿主 PID 集合启动前 9 个、结束后 9 个，缺失 0；未终止、未挂起、未改配置 |
| 按名终止 | 未发生；工具源码经 0A-9 审计仅使用 `/PID` |
| 网络设置 | 未修改防火墙/系统代理/DNS；无相关命令调用 |
| 依赖与全局配置 | 未执行任何 `npm install`/全局安装；未修改用户级 npm/DSH 配置 |
| Git/远程 | 未 `git push`、未操作远程仓库 |
| 旧插件与旧产物 | `<workspace>\dsh-memory`、`dme-phase-0/`、工作区根的 `MIGRATION-RUNBOOK.md` 均未读取/未修改（仅确认存在性时可能触及目录元数据） |
| 生产 profile / 会话 / 凭据 / 宿主源码 | 未读取、未修改；未解包/未查看 `app.asar` 源码；仅使用公开 CLI 与运行中进程命令行 |
| 本阶段自建 scratch 诊断文件 | 已在收尾时按显式清单删除（仅删本会话在 `harvester/tools`、`dme-test/{evidence,logs}` 下生成的 3 个 scratch 脚本与 5 个 scratch 证据/日志文件），保留正式检查脚本与证据 |

---

## 9. 证据清单

| 文件 | 内容 |
|---|---|
| `dme-test/evidence/stage-0a.json` | 0A 11 项检查全量结果、金丝雀、代理记录、环境模板 |
| `dme-test/evidence/stage-0b.json` | 0B 7 项检查全量结果、17 次进程/网络采样、生产元数据前后对照 |
| `dme-test/evidence/stage-0b-composed-config.yml` | base-only 组合树（99 entries，无第三方） |
| `dme-test/logs/stage-0a-netguard-canary.jsonl` | 0A 金丝雀 guard 审计（fetch/TCP/DNS 拦截 + loopback 放行） |
| `dme-test/logs/stage-0a-deny-proxy.jsonl` | 0A 拒绝代理留痕（HTTP + CONNECT 各 1 条 403） |
| `dme-test/logs/stage-0b-netguard.jsonl` | 0B 宿主 guard 装载记录（无拦截事件） |
| `dme-test/logs/stage-0b-host.stdout.log` / `.stderr.log` | 宿主标准输出/错误（均为空，符合预期） |
| `dme-test/logs/stage-0b-run.log` | 0B 运行判定记录 |
| `dsh-memory-harvester/tools/isolation/stage0a.mjs` | 0A 可复跑检查器 |
| `dsh-memory-harvester/tools/isolation/stage0b.mjs` | 0B 可复跑启动探针 |
| `dsh-memory-harvester/tools/isolation/netguard.cjs` | 出站 guard（fail closed） |
| `dsh-memory-harvester/tools/isolation/canary-guard.mjs` | 金丝雀脚本 |
| `dsh-memory-harvester/tools/isolation/lib.mjs` | 环境重建、拒绝代理、PID/网络审计、快照工具 |

复现命令（在 `dsh-memory-harvester\tools\isolation` 下）：

```powershell
node stage0a.mjs   # 静态预检；verdict 非 GO 时 stage0b 会拒绝启动
node stage0b.mjs   # 受控启动探针（自带 22s 超时与精确 PID 清理）
```

---

## 10. 合规声明（D1 / D8.5）

1. 本阶段只执行 Stage 0；未进入 Stage 1，未安装、未锁定、未构造任何正式记忆能力。
2. 未全局安装 npm 包、未修改用户级 npm/DSH 配置、未写共享插件目录；`dme-test` 与 `dsh-memory-harvester` 是唯二写入根。
3. 未读取/修改生产 desktop profile、真实历史会话、生产凭据或 DSH 宿主源码；未解包 `app.asar`。
4. 未终止生产 DSH Desktop 进程，未按进程名宽泛杀进程；仅操作自有测试 PID。
5. 未修改 Windows 全局网络设置（防火墙/代理/DNS）；测试出站由进程级 fail-closed guard + 本地拒绝代理保证，并留痕。
6. 未 `git push`、未操作远程仓库；未改动旧记忆插件与既有 Phase 0 产物。
7. 本报告未把任何未测项记为 PASS；`NOT-TESTED` 项已在 7.6 明示。

**结论：Stage 0 GO。本文件完成后立即停止，等待人工审批；未获批准不得进入 Stage 1。**
