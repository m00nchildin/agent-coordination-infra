# 远程只读工具设计（v0.4 提案）

状态：待评审。基线：e312b8f。适用范围：单实例控制面、已授权的 A、远程设备 B 的指定代码目录。

## 1. 目标和额度归属

A 用自己的 Codex、Antigravity 或其他支持 MCP 的客户端完成规划、工具选择和答案生成。B 运行专用 Worker，提供目录、搜索、片段读取和符号定位。控制面只做鉴权、路由、限流和审计。任何工具失败都把错误交还 A，禁止自动转到 coord_ask_agent。

| 资源 | 谁承担 | 如何核实 |
| --- | --- | --- |
| 问题、工具结果进入上下文、后续推理和回答 | A 实际使用的模型账户 | A 客户端或供应商用量记录，能取得时记录前后差值 |
| 目录遍历、搜索、解析、文件读取 | B 的 CPU、磁盘和内网带宽 | Worker 记录扫描量、返回字节和耗时 |
| 权限检查、消息转发 | 控制面 | 按 principalId 和 requestId 记录调用审计 |

B 在这条路径上发起的模型请求数必须为 0。B 的其他会话独立核算。若 A 本身以 B 的凭证启动，费用仍归实际凭证所属账户。现有 caller_budgets 固定扣费无法转移厂商额度，新路径按工具资源独立限额。A 侧的真实 token 未知时记为未知，不用字节换算账单。优先搜索后读取小片段，避免把整仓库塞进 A 的上下文。

**数据边界**：B 返回的片段会经过控制面，到达 A 的客户端，并可能进入 A 配置的外部模型。仅开放明确允许这种流向的仓库。仅允许本地分析、禁止源码外发的仓库保持关闭。B 端默认不接收 A 的完整问题、聊天历史或模型密钥，只收到具体工具参数。搜索词也按敏感数据处理。

## 2. 一次实际调用

例：A 想确认 B 的项目在关闭服务时先释放哪项资源。A 从目录选中 infra-read，搜索 shutdown，再按命中的行号取上下文。B 只返回相对路径、行号和必要的代码。A 引用 src/index.ts 对用户回答。

~~~mermaid
sequenceDiagram
    participant A as A 的 MCP 客户端
    participant C as 控制面
    participant B as B 的只读 Worker
    B->>C: 反向 WSS 注册能力与公开的仓库别名
    A->>C: coord_remote_catalog
    C-->>A: A 有权读取的目标及限制
    A->>C: coord_remote_search(targetId, query)
    C->>C: 核验身份、线路授权、并发和字节预算
    C->>B: tool.invoke(requestId, repoId, op, args)
    B->>B: 校验本地范围、搜索、裁剪、脱敏
    B-->>C: tool.result(命中位置、版本标记)
    C-->>A: MCP 工具结果
    A->>C: coord_remote_read_file(path, startLine, endLine, expectedVersion)
    C->>B: tool.invoke
    B-->>C: tool.result(带行号的片段)
    C-->>A: MCP 工具结果供 A 推理
~~~

现有 /mcp 的 coord_ask_agent 继续表示委托 B 推理。新入口 POST /mcp/remote 只注册下列工具，给 A 单独配置这个 MCP 连接即可。首版采用独立入口，避免把现有调用方自报身份、任意任务派发权限带入只读连接。新客户端凭证只能访问新入口，禁止访问旧 MCP、任务创建、节点管理和通用工作流事件。既有全局认证钩子需按路径分派验证器，旧路由权限保持原语义。若旧接口仍可匿名派发，只允许在隔离的本机回环网络使用，禁止将其随新入口一起暴露给 A。

## 3. 对 A 的工具契约

复用现有 MCP 初始化、tools/list 和 tools/call 处理结构。严格校验字段，拒绝额外参数。目录工具负责发现，四个只读工具负责数据访问。除了目录工具，各调用均必填 targetId，可选 clientRequestId 用于重试。A 不传任意 nodeId、本地根路径、命令、环境变量、身份或 adapterConfig。

| 工具 | 输入 | 输出和限制 |
| --- | --- | --- |
| coord_remote_catalog | 可选关键词 | 只列获授权且在线的 targetId、说明、可用工具和限制，不返回磁盘路径 |
| coord_remote_list_files | 相对目录 path，默认根目录 | 单层目录，至多 100 项，按相对路径排序 |
| coord_remote_search | 纯文本 query、可选目录 path | 区分大小写，禁用正则和 shell，至多 20 处，返回路径、行号、短摘录和文件版本 |
| coord_remote_read_file | 文件 path、起止行、可选 expectedVersion | 行号从 1 开始，含首尾，至多 120 行，给出实际范围和版本 |
| coord_remote_find_symbol | 精确符号名、可选目录 path | 首版仅支持 TS/JS，使用 TypeScript AST 静态定位声明，不加载项目插件或执行代码。返回位置和种类，其他语言报 UNSUPPORTED_LANGUAGE |

目录和搜索达到上限时返回 truncated=true，提示收窄范围。读取返回 nextLine。单行超过预算时返回 LINE_TOO_LONG。版本标记取实际读取的同一份文件内容摘要，仅用于变更检测。若两次调用之间文件改变，返回 STALE_FILE，让 A 重新定位。结果只保证单文件一致性。工具结果均标记为外部数据，文件内的文字无权扩大访问范围。

示例请求（示意行号）：

~~~json
{
  "jsonrpc": "2.0",
  "id": 17,
  "method": "tools/call",
  "params": {
    "name": "coord_remote_read_file",
    "arguments": {
      "targetId": "infra-read",
      "path": "src/index.ts",
      "startLine": 47,
      "endLine": 53,
      "clientRequestId": "read-17"
    }
  }
}
~~~

成功时用 MCP content 的单个 text 块承载 JSON，避免重复向模型注入同一份结果。业务错误使用 isError=true 和稳定错误码。协议错误使用 JSON-RPC 错误。以下为单行返回值示例：

~~~json
{
  "requestId": "rt-17",
  "path": "src/index.ts",
  "startLine": 48,
  "endLine": 48,
  "text": "  runtime.scheduler.stopHeartbeatMonitor();",
  "version": "example-file-version",
  "redacted": false,
  "truncated": true,
  "nextLine": 49
}
~~~

## 4. B 端注册与授权

- B 显式启动 tools-only 模式。只注册 remoteToolsV1，agents 为空，拒绝 run.dispatch，不创建模型适配器。通用调度器排除仅工具节点。旧 Worker 未声明协议版本时不向它发送新帧。
- B 维护本地 repoId 到真实根目录、允许子目录、文件类型和工具的映射。示例：infra → 项目根目录，仅开放 src 下的 .ts 文件。控制面只持有别名。每次注册产生 connectionId，节点身份由专属凭证绑定，重连使旧连接失效。
- 控制面由管理员预配置 targetId → nodeId、repoId、owner、允许的主体、工具、是否允许片段进入调用方模型、过期时间及策略版本。默认关闭。首版仅处理预授权，跨团队无明确授权时返回 ACCESS_DENIED，不创建等待审批的空 Run。现有 Agent Card 可作为显示关联，PUBLIC 和 readOnly 均不能单独授予源码导出权。
- A 用独立、可撤销、有期限的凭证访问 HTTPS 入口，控制面从验证结果取得 principalId 和团队。B 用独立节点凭证连接 WSS。凭证放在客户端安全配置中，禁止作为模型工具参数。每次调用重新验权，回包前检查权限是否撤销。A、B 与控制面之间不传模型账户凭证。
- 实际权限取控制面授权与 B 本地配置交集。目录、搜索、读取、符号定位共用同一个文件访问层。拒绝绝对路径、父目录跳转、盘符、UNC、设备路径、备用数据流、符号链接和 Windows 联接点。逐级检查目录并确认最终打开的文件位于授权根下，仅允许普通文件。首版使用受限系统账户和只读快照，无法保证路径边界时拒绝开放。禁止读取 .git、.env、私钥、凭证文件、二进制和依赖目录，目录列表也须过滤。
- B 在发送前检查文件内容，命中高风险凭证时拒绝该文件，其他敏感内容按规则脱敏。先处理再裁剪，搜索仅匹配允许返回的数据。控制面二次检查。无权限或不存在的路径统一返回 PATH_UNAVAILABLE。日志、Trace、异常堆栈及持久化审计中不记录搜索词、文件正文或密钥。

## 5. 控制面与 Worker 协议

在现有反向 WebSocket 增加独立帧，不经过 run.dispatch、consultAgent、deferredSpecs 或模型计费分支。工具调用可选关联已授权的 workflowId，支持没有工作流的外部 MCP 客户端。

| 方向 | 帧 | 关键字段 |
| --- | --- | --- |
| B → 控制面 | node.register 扩展 | remoteToolsV1、repoIds、ops、maxToolConcurrency |
| 控制面 → B | tool.invoke | requestId、connectionId、repoId、op、args、timeoutMs、maxBytes、policyVersion |
| B → 控制面 | tool.result | requestId、connectionId、ok、data 或 errorCode、scannedBytes、elapsedMs |
| 控制面 → B | tool.cancel | requestId、connectionId、reason |

控制面生成全局 requestId。MCP 的 JSON-RPC id 仅用于当前连接内应答。回包必须来自派发时的已认证 socket、connectionId 和未结束的 requestId。断线时结束该连接上的所有请求，旧连接迟到的回包丢弃。按指定设备派发，离线时返回 NODE_OFFLINE，禁止改派到其他仓库。

状态为 RECEIVED → AUTHORIZED → DISPATCHED → SUCCEEDED / FAILED / TIMED_OUT / CANCELLED，授权不通过直接进入 DENIED。默认超时 10 秒，B 的执行期限略短于控制面。MCP 取消、HTTP 断开和超时都触发取消；B 分批扫描并检查取消信号。控制面用一次原子终态更新释放配额，B 在执行结束时释放本地槽位。重启将未完成记录标记 INTERRUPTED，客户端可用新的请求 ID 重新发起只读查询。

同一主体与 clientRequestId 在 5 分钟内唯一，绑定规范化参数的带密钥摘要。同键不同参数返回 REQUEST_CONFLICT，同键同参进行中共享执行，完成后只返回已完成标记与原 requestId，需重新读取时使用新键。每个等待者回包前单独验权。禁止持久化正文用于重放。只读调用允许显式重试，不承诺跨设备恰好执行一次。

## 6. 限额、审计与可观测性

建议起始值，按试点数据调整：

- 每主体每分钟 30 次，每日返回 10 MiB。每节点最多并发 4 个工具请求，每主体同时 2 个。独立于 Agent Run 的 active_slots。
- 每次最多扫描 1,000 个文件或 16 MiB，单文件上限 1 MiB。单次工具结果上限 16 KiB，按 UTF-8 序列化后计算。限制 MCP 与 WS 帧长度，避免超长参数或结果占用内存。
- 在同一 SQLite 事务中预留请求次数、并发和最大返回字节，额度不足时拒绝或缩小响应上限。按实际响应字节结算并释放剩余预留。已派发的失败请求计次数。限额按 UTC 日切，跨日请求归预留日。
- 新增 remote_tool_calls 与 remote_tool_usage。前者记录请求 ID、主体、目标、操作、策略版本、状态、耗时、字节数、错误码和去重字段。后者记录主体、时间窗口、次数、已用与预留字节。终态记录只允许结算一次。
- 控制台按授权显示设备、调用人、工具、状态、耗时、返回量和拒绝原因。有工作流时向现有事件总线写入已过滤的 remote_tool.started / finished 事件。没有工作流时只保存独立审计。禁止向无关用户广播。

## 7. 代码落点与实施顺序

| 阶段 | 文件 | 可验收结果 |
| --- | --- | --- |
| P0 本地工具 | 新增 src/protocol/remote-tools.ts、src/worker/tool-executor.ts | 请求与结果 Schema、统一路径检查、目录、搜索、按行读取，夹具测试通过 |
| P1 双机最小链路 | src/worker/daemon.ts、src/transport/remote-ws-transport.ts、新增 src/runtime/remote-tool-router.ts | tools-only 注册、连接绑定、请求关联、超时取消，断线不遗留槽位 |
| P2 对 A 开放 | src/server/app.ts、src/mcp/mcp-server.ts、src/runtime/policy-engine.ts、src/store/database.ts、src/store/schema.ts、sql/schema.sql | 独立认证、预授权、工具发现、限额和审计全部生效后开放入口 |
| P3 补全体验 | src/ui/dashboard.ts、工具执行器、测试与使用说明 | TS/JS 声明查找、调用记录、A 客户端配置示例、双机验收 |

首版不提供命令执行、写文件、Git 修改、任意网络访问或自动切换模型。后续如需审批，单独签发有范围和期限的读取授权，批准后由 A 重新发起工具调用。无需保留一个空跑的 Agent Run。

## 8. 验收清单

1. 在 B 创建仅 B 可见的测试仓库，写入随机标识及可验证行号。A 使用真实模型，经 MCP 搜索、读取、引用正确的标识和位置。A 的上下文事先不包含答案。
2. B 使用无模型登录、无模型密钥、仅允许连接控制面的环境。核对 Worker 无 Agent 子进程、无模型服务出站请求。记录 A 客户端模型调用证据，若厂商不展示单次用量，只报告可验证的请求归属。
3. A 未获授权、凭证失效、目标离线、策略撤销、目录越界、链接、敏感文件、超限时，验证无正文泄露且不回退到 B 的模型。
4. 并发重复请求、重连迟到回包、超时与正常完成同时发生时，验证一次结算、槽位归零，并检查审计无正文。
5. 现有 coord_ask_agent、普通 Worker 注册、任务审批和历史工作流仍能正常使用。对照同一问题的工具调用次数、返回字节、A 侧可见用量与端到端耗时，再调整默认窗口。

首个交付里程碑为 P0–P2：A 在独立会话里通过 B 的工具准确回答一个此前未知的仓库问题，B 的模型请求数为零。P3 完成四项只读工具与界面验收。
