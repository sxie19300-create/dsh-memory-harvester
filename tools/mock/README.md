# DME Mock LLM

Stage 1 隔离测试用的**本地 OpenAI 兼容 mock 模型服务器**，替代真实模型供隔离 DSH 宿主调用。
只监听 `127.0.0.1`，自身不发起任何出站连接（零外部出站），并把宿主发来的每个请求原样记录到 JSONL，供后续阶段核对 purpose / 调用点 / 工具声明。

> 这是测试替身，不是生产适配器：它不联网、不持有凭据、不读 `~/.dsh` 或 DSH 宿主源码。

## 文件

| 文件 | 说明 |
| --- | --- |
| `mock-llm.mjs` | 服务器本体（Node 内置 `http`，无第三方依赖） |
| `selftest.mjs` | 真实拉起服务器并用 `fetch` 断言的端到端自测，写证据 JSON |
| `scenarios/normal.json` | 纯文本回复 |
| `scenarios/toolcall.json` | 先返回 `memory_get` 工具调用（流式分片 arguments），工具结果回传后返回最终文本 |
| `scenarios/title.json` | 按 `purpose=title` 匹配的简短标题回复（含自定义 usage） |

## CLI 用法

```powershell
node mock-llm.mjs --scenario scenarios\normal.json --log <jsonl> --port-file <json> [--default-content <text>]
```

| 参数 | 说明 |
| --- | --- |
| `--scenario <file>` | 场景文件；省略时所有请求都走默认文本 |
| `--log <file>` | 每个请求追加一行 JSONL；目录自动创建 |
| `--port-file <file>` | 启动后写入 `{port,url,host,address,pid,scenario,startedAt}` |
| `--default-content <text>` | 队列耗尽/无匹配时的回退文本（优先于场景内 `default_content`） |
| `--port <n>` | 监听端口，默认 `0`（临时端口） |
| `-h`, `--help` | 帮助 |

启动后 **stdout 只有一行**（机器可读契约，供宿主/脚本解析）：

```json
{"port":64792,"url":"http://127.0.0.1:64792/v1"}
```

人读日志全部走 stderr（`[mock-llm] ...`）。把 `url` 填到隔离 DSH profile 的 OpenAI 兼容 provider `baseURL` 即可。

### 优雅退出

- `SIGTERM` / `SIGINT` / `SIGBREAK`：`server.close()` 后以 0 退出（3 秒兜底）。
- `POST /__admin/shutdown`：仅本地可用的测试辅助端点，返回 `{"ok":true}` 后优雅退出，供自测确定性地拉起/停掉实例。

## 端点

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/v1/models` | `{"object":"list","data":[{"id":"dme-mock-model","object":"model","created":0,"owned_by":"dme-mock"}]}` |
| POST | `/v1/chat/completions` | 按场景返回；`stream:true` 走 SSE `chat.completion.chunk`，否则普通 `chat.completion` JSON |
| POST | `/__admin/shutdown` | 本地测试辅助：优雅退出 |
| 其他 | — | 404 + 记录；已知路径错误方法返回 405 |

`/models` 与 `/chat/completions`（无 `/v1` 前缀）也接受，便于不同 baseURL 写法。

### SSE 格式

`data: {...}\n\n` 依次为：role delta → content delta（可多片）→ `finish_reason` → 可选 `usage` → `data: [DONE]`。
只有请求带 `stream_options.include_usage: true` 时才发 usage 块（与 OpenAI 一致）。
工具调用在流里用 `delta.tool_calls[{index,id,type,function:{name,arguments}}]`，`stream_arguments: true` 时 arguments 会分成多片增量下发（第一片带 id/name，后续片只带 index 与 arguments 片段）。

## 场景格式

```json
{
  "name": "toolcall",
  "default_content": "回退文本",
  "responses": [
    {
      "match": { "has_tools": true, "last_role": "user" },
      "tool_calls": [
        { "id": "call_1", "type": "function",
          "function": { "name": "memory_get", "arguments": { "key": "dme.mock.probe" } } }
      ],
      "finish_reason": "tool_calls",
      "stream_arguments": true,
      "chunk_size": 5
    },
    { "match": { "last_role": "tool" }, "content": "最终文本", "finish_reason": "stop" }
  ]
}
```

顶层也可以直接是数组（等价于只给 `responses`）。

单个条目的字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `content` | string | 助手文本；纯工具调用回合省略 |
| `tool_calls` | array | OpenAI 工具调用；`arguments` 可写对象或 JSON 字符串，缺省 `{}`，缺省 `id` 自动生成 |
| `finish_reason` | string | 缺省：有 tool_calls 时 `tool_calls`，否则 `stop` |
| `usage` | object | `{prompt_tokens,completion_tokens,total_tokens}`；缺省按字符数估算（非流式总是返回 usage） |
| `delay_ms` | number | 响应前等待毫秒（缺省 0），用于验证宿主超时/时序 |
| `chunk_size` | number | 流式时把 content / arguments 按 N 字符切片（缺省一整片） |
| `chunk_delay_ms` | number | 流式分片间隔（缺省 0） |
| `stream_arguments` | boolean | 工具调用 arguments 是否增量分片（缺省 false = 单 delta 全量） |
| `match` | object | 条件条目，见下 |

### 队列与 match 语义

- 条目**按顺序消费**；无 `match` 的条目到达队首即被消费。
- 带 `match` 的条目只有在请求满足条件时才被消费；未满足时**保留在队列里**等待后续请求，且不会跨过它去消费后面的条目。
- 队列耗尽或无可匹配条目时返回回退文本：`--default-content` > 场景 `default_content` > 内置默认句。

`match` 支持的键：

| 键 | 说明 |
| --- | --- |
| `last_role` | 最后一条 message 的 role（字符串或数组） |
| `has_tools` | 请求是否声明了非空 `tools` |
| `last_contains` | 最后一条 message 文本包含某子串 |
| `last_name` / `tool_name` | 最后一条 message 的 `name`/`tool_name` |
| `purpose` | 提取到的 purpose（字符串或数组） |
| `stream` | 是否流式 |
| `model` | 请求里的 `model` |

`match` 能避免"标题生成/探活请求插队吃掉工具调用剧本"的问题：给工具调用条目加 `has_tools: true`，给最终文本条目加 `last_role: "tool"`。

## 请求日志格式

每个请求一行 JSON（`--log`）：

```json
{"ts":"2026-12-11T08:20:00.000Z","method":"POST","url":"/v1/chat/completions",
 "headers":{"authorization":"[redacted]", "content-type":"application/json", ...},
 "body":{...完整请求体...},
 "requestIndex":2, "route":"chat", "purpose":"memory_extract",
 "purposeCandidates":[{"source":"header:x-dsh-purpose","value":"memory_extract"}],
 "model":"dme-mock-model", "stream":false,
 "messages":{"count":1,"lastRole":"user"},
 "declaredTools":{"count":2,"names":["memory_get","memory_save"]},
 "response":{"kind":"chat.completion","status":200,"scenarioIndex":0,"finishReason":"stop","delayMs":0,"ms":3}}
```

- 必需字段：`ts` / `method` / `url` / `headers` / `body`；其余为诊断扩展，便于核对宿主调用点与工具声明。
- `authorization` 在写入前替换为 `[redacted]`；`proxy-authorization`、`x-api-key`、`api-key`、`cookie`、`set-cookie` 同样处理。
- purpose 同时从**头**（任何含 `purpose` 的头名）和**请求体**（任意层级含 `purpose` 的字段，深度 ≤3）提取；其他自定义头/字段（如 `X-DSH-*`）原样保留在 `headers` / `body` 里，后续阶段可直接核对。
- 未知路径、405 也会记录，`response.status` 标明结果。

## 自测

```powershell
node selftest.mjs
```

会真实拉起 3 个实例（`normal` / `toolcall` / `title`），覆盖：启动契约、port 文件、`/v1/models`、非流式、SSE（含多片 content 与 usage 块）、`delay_ms`、队列耗尽回退、404/405、JSONL 字段完整性、authorization 脱敏、purpose（头/体两种来源）、tool_calls 流式分片重组、工具结果后的最终文本、**标题/探活请求插队不消耗带 match 守卫的工具调用条目**、declaredTools 回显、优雅退出；其中 `toolcall` 实例**在 Stage 0 netguard 下启动**，断言 guard 已安装且阻断事件为 0（证明无出站）。

- 证据：`dme-test/evidence/notes/mock-llm-selftest.json`
- 临时数据：`dme-test/mock/selftest/`（各场景 JSONL、port 文件、netguard 日志）

## 已知限制

- 只实现 `GET /v1/models` 与 `POST /v1/chat/completions`；embeddings、responses、count_tokens 等未实现，会 404。
- 场景是**单进程内共享的全局队列**，不支持按 `model` 区分队列，也不支持并发请求下的"每会话"隔离；并发时按到达顺序消费。
- usage 为字符数估算（场景未显式给时），不代表真实 token 数。
- 非流式在工具调用回合返回 `message.content: null`（与 OpenAI 一致）；流式 usage 仅在 `stream_options.include_usage` 时下发。
- 不支持 TLS、鉴权校验、压缩；任何客户端都能连（仅本机回环）。
- 仅用于隔离测试环境，**不得**指向生产 profile 或真实凭据。
