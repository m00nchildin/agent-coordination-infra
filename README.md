# Agent Coordination Infra · v0.5 Worker Console

## 在设备本机管理共享

使用 v0.5 Worker 运行配对生成的 connect.sh 或 connect.ps1，在 **Worker 所在电脑** 打开 http://127.0.0.1:4605 。旧版 v0.4 Worker 需先升级。源码调试可在项目根目录运行：

```bash
npm run build
node dist/src/worker/daemon.js --console --tools-only --node-id demo --control-plane ws://127.0.0.1:4600/v1/nodes/connect
```

- 同一节点只启动一个进程。配对脚本设置了节点令牌和证书时自动启用页面。其他启动方式加 `--console`。可用 `--console-port 4606` 切换端口，或用 `--no-console` 恢复旧版命令行行为（完整模式会加载默认适配器）。
- 点击「添加仓库」，填写 ID，例如 mac-demo。浏览到项目根目录，授权子目录填写 src。检查本机绝对路径后保存。授权整个目录用单独的点号。移除仓库再保存即可停止共享。控制面仍需单独配置目标和访问权限。
- 配置保存在用户目录的 `.agent-coordination/sharing`，按控制面地址、节点和运行模式隔离。启动时显式传入的非空仓库列表优先，保存后下次启动请省略 `--repos` 和 `--repos-config` 以沿用页面配置。
- 仅工具模式不能开放 Agent。完整模式首次进入管理页默认关闭所有 Agent。检测 Codex、Claude Code、Pi 和通过 ACP_AGENT_BIN 指定的 ACP 程序。允许执行任务意味着信任控制面下发命令，目录授权只约束远程只读工具。
- 页面只监听本机回环地址，信任本机用户。共享配置和根路径只在本机管理，避免在多人共用设备上开启。任务执行期间不能保存。


面向异构 Coding Agent 协作同一代码库的 **Headless 跨设备多 Agent 协同运行时控制面（Multi-Agent Coordination Runtime）**。基于 TypeScript + Node.js 22 LTS + Fastify + SQLite WAL 构建，完整覆盖 **v0.1 Phase 1～4** 单机高可靠内核、**v0.2 跨设备协同**（Windows / macOS / Linux 反向 WS Worker 注册、标签调度、断连对账与无共享磁盘 Git Patch 同步）以及 **通用 ACP（Agent Client Protocol）与 Claude Code 适配器扩展**。

## 核心特性

### v0.1 Phase 1～4（单机高可靠内核 + 异构 Agent + 工作空间与观测）
- **SQLite WAL + `BEGIN IMMEDIATE`**：10 张核心表覆盖 Node、Workflow、Task DAG、Run、Mailbox、Event、Artifact、Resource Lease、Approval 与 Request Dedup。
- **强幂等 + 单活跃 Run 互斥 + Fencing Token 防脑裂**：`(principal_id, request_id)` + 请求体 SHA-256 校验；所有终态更新校验 `fencing_token`；重启自动将残留活跃 Run 对账为 `INTERRUPTED`。
- **无缺口断线回放 + 背压隔离**：`GaplessEventBus` 四步回放与 `4008 BACKPRESSURE_DISCONNECT` 慢消费者断连保护。
- **持久化信箱与防失控治理**：`followUp`（按 `coalesceKey` 合并）、`steer`、`abort`（级联取消子任务树）；Token 预算熔断（`HALTED`）、错误循环熔断（`CIRCUIT_OPEN`）、单次原子审批。
- **事务工作空间 + 零凭证 MCP + Web 观测面板**：Git Worktree 隔离、路径软租约冲突仲裁、白名单验证 Merge Gate 与一键回滚、`POST /mcp` 零凭证 Streamable HTTP MCP 端点、内置暗色观测控制台（`GET /ui`：因果 DAG、Diff 审查、审批弹窗、断点 Fork、实时节点在线数）。

### v0.2 跨设备协同（Windows + macOS + Linux）
- **反向 WebSocket 节点注册（`RemoteWsNodeTransport` + `CompositeNodeTransport`）**：Control Plane 暴露 `GET (WS) /v1/nodes/connect` 与 `GET /v1/nodes`；各设备上的 `WorkerDaemon` 主动外连注册（支持 Bearer Token 鉴权与自动重连），无需内网穿透或端口映射。
- **基于 `selector` 的多节点调度器（`NodeScheduler`）**：按 `selector`（如 `{ os: 'win32', gpu: true }`、`{ os: 'darwin', arch: 'arm64' }` 或显式 `{ nodeId: 'win-desktop' }`）、Agent 能力与槽位负载（`active_slots / max_slots`）自动派发。
- **心跳摘除与断连对账**：Worker 断线或心跳超时后自动标记 `OFFLINE`，将其残留活跃 Run 对账为 `INTERRUPTED`（`NODE_OFFLINE_RECONCILED`）并释放资源租约，旧节点重连发回的迟到事件由 `fencing_token` 拦截。
- **跨设备无共享磁盘代码同步（`src/runtime/patch-sync.ts`）**：支持从远端 Worker 的 Worktree 导出含新建文件的统一补丁与 SHA-256 校验值（`exportWorktreePatch`），并在目标节点校验后原子应用（`applyPatchToWorktree`）进入 Merge Gate。

### 丰富的异构 Adapter 层（含通用 ACP 协议 & Claude Code）
- **`AcpAdapter`（通用 ACP 协议适配器，`agentType: "acp"`）**：完整实现 Agent Client Protocol 的 stdio JSON-RPC 2.0 生命周期（`initialize`、可选 `authenticate`、`session/new` / `session/load`、`session/prompt`、`session/cancel`、`session/update` 增量事件流）：
  - **审批无缝桥接**：将 Agent 发出的 `session/request_permission` 回调自动映射为 Control Plane 原子 Approval，审批结果按 `allow_once` / `reject_once` 精确回传。
  - **Worktree 沙箱文件代理**：响应 `fs/read_text_file` 与 `fs/write_text_file` 客户端回调，并在 Worktree 根目录内做路径越界校验（拒绝目录穿越并返回 JSON-RPC 错误码 `-32001`）。
  - **支持任意兼容 ACP 的 Agent**：无需新增代码，通过 `adapterConfig`（`command` / `args` / `mcpServers` / `authMethodId`）或注册自定义别名 `new AcpAdapter('gemini-acp')` 即可接入 Gemini CLI（`--experimental-acp`）、Goose、Zed ACP Agent 等。
- **`ClaudeCodeAdapter`（`agentType: "claude-code"`）**：基于 `claude -p --output-format stream-json --verbose --include-partial-messages`（支持 `--input-format stream-json` 与 `--resume` 会话续接），自动捕获 `session_id`、流式解析 `stream_event` / `assistant` / `user` / `result`，并校验 `result.is_error` 防误判成功。
- **`CodexAdapter`（`agentType: "codex"`）**：双向 JSON-RPC 2.0 与审批回调。
- **`PiAdapter`（`agentType: "pi"`）**：JSONL 子进程驱动。
- **跨平台进程树清理（`src/adapters/process-utils.ts`）**：所有子进程适配器统一复用 `terminateProcessTree`，在 POSIX 下杀进程组（`-pgid`），在 Windows 下使用 `taskkill /PID <pid> /T /F` 彻底回收子进程树。

## 快速开始

### 一键安装并启动

在用户目录安装最新稳定版，默认在前台启动控制面。打开 [本机控制台](http://127.0.0.1:4600/ui)，按 Ctrl+C 停止。再次执行同一命令会检查最新版本并复用已安装的同版程序。升级前请先停止旧服务。

**macOS Apple Silicon 或 Linux x64（glibc）**，需要 Bash、curl、tar 和 sha256sum 或 shasum。

```bash
curl -fsSL https://raw.githubusercontent.com/m00nchildin/agent-coordination-infra/main/install.sh | bash
```

**Windows x64**，在 PowerShell 5.1 或 7 中运行。

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/m00nchildin/agent-coordination-infra/main/install.ps1')))
```

安装器从 GitHub Releases 下载平台离线包并核对 SHA-256。首次运行需要联网。优先复用兼容的 Node.js 22，缺少时从 nodejs.org 下载并校验专用运行时。安装过程无需 Git、npm 或管理员权限。Windows 默认安装到 `%LOCALAPPDATA%\agent-coordination`，其他平台为 `~/.agent-coordination`。通过 `COORD_INSTALL_DIR` 指定目录。各版本独立存放，共用安装根目录的 `coordination.db`，也可用 `COORD_DB_PATH` 指定已有数据库。

仅安装时，将 Bash 命令末尾的 `| bash` 换成 `| bash -s -- install`，或在 PowerShell 命令末尾加 ` -Mode install`。安装器会输出本地路径，可用安装的 Node 直接运行 `dist/src/index.js` 或 `dist/src/worker/daemon.js`。离线启动控制面时请显式指定同一个 `COORD_DB_PATH`。

### 从控制台一键配对设备

控制面需要包含配对功能的源码构建或新版发行包。已发布的 v0.4.0 Worker 可以直接配对。控制面默认关闭配对端口，以下为 Bash 示例，在项目根目录执行，将 IP 换成控制面实际的固定局域网 IPv4 地址。

```bash
export COORD_PAIR_HOST=192.168.1.20 COORD_PAIR_PORT=4603
mkdir -p "$HOME/.agent-coordination/tls"
export COORD_PAIR_CERT="$HOME/.agent-coordination/tls/server.pem"
export COORD_PAIR_KEY="$HOME/.agent-coordination/tls/server.key"
# 首次配置时生成一次，后续启动复用同一份证书和私钥
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=$COORD_PAIR_HOST" \
  -addext "subjectAltName=IP:$COORD_PAIR_HOST" -keyout "$COORD_PAIR_KEY" -out "$COORD_PAIR_CERT"
npm run build && node dist/src/index.js
```

1. 仅对可信设备开放 TCP 4603。保持管理端口 4600 仅本机可访问。配对端口只提供一次性脚本领取和 Worker 的 WSS 连接。
2. 打开本机 http://127.0.0.1:4600/ui，在「设备与 Agent 注册拓扑」点击「配对设备」。选择系统、节点名称和权限。默认仅工具模式，取消勾选会允许控制面向该设备派发任务。
3. 复制命令到目标电脑的 Bash 或 PowerShell。需要支持公钥固定的 curl、能访问 GitHub Releases 的网络和允许本地脚本运行的终端。安装器会校验发行包并在前台启动 Worker。回到设备列表确认节点在线。
4. 重连时运行安装目录下的 `paired/<节点名>/connect.sh`（用 bash）或 `connect.ps1`。默认目录为 `~/.agent-coordination` 或 Windows 的 `%LOCALAPPDATA%\agent-coordination`。仅工具模式默认不共享仓库，可在重连脚本后追加 `--repos-config <路径>`。

命令含一次性凭据，30 分钟有效，请勿公开。领取前可撤销，控制面重启或重新生成同名命令也会使旧命令失效。领取后节点独立密钥保存在该设备的 `node.token`，控制面仅保存摘要。离线节点重新领取同名命令会替换旧密钥。请保护私钥和设备目录，证书到期或更换地址后需更新配置并重新配对。

### 在另一台设备启动只读 Worker

先在控制面配置节点凭证 `COORD_NODE_TOKENS` 和管理凭证 `COORD_API_TOKEN`，通过内网隧道或反向代理提供可达的 WebSocket 地址。下例假设节点名为 `worker-b`，已在设备 B 的环境变量 `COORD_NODE_TOKEN` 中配置其专属凭证。将示例域名替换为实际地址。

在当前目录新建 UTF-8（无 BOM）的 `repos.json`，填入设备 B 上允许共享的实际目录。Windows 路径可使用 `D:/projects/payment-core`。

```json
[{"repoId":"payment-core","rootDir":"/path/to/payment-core","allowedSubdirs":["src"]}]
```

```bash
curl -fsSL https://raw.githubusercontent.com/m00nchildin/agent-coordination-infra/main/install.sh | bash -s -- worker --tools-only --node-id worker-b --control-plane wss://coord.example.com/v1/nodes/connect --repos-config ./repos.json
```

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/m00nchildin/agent-coordination-infra/main/install.ps1'))) -Mode worker -WorkerArgs @('--tools-only','--node-id','worker-b','--control-plane','wss://coord.example.com/v1/nodes/connect','--repos-config','./repos.json')
```

在控制台的「设备与 Agent」中确认节点在线。访问仓库还需要在控制面注册目标授权并签发远程客户端 Token，详见下文 v0.4 远程只读工具章节。需要完整 Agent 执行能力时，移除 `--tools-only` 和仓库参数，并在设备 B 配置相应 Agent。

### 从源码启动

开发环境使用 **Node.js 22 LTS** 与 **Git**。

```bash
# 1. 安装依赖
npm install

# 2. 类型检查、全量测试与编译
npm run typecheck
npm test
npm run build

# 3. 运行基准压测
npm run bench

# 4. 启动 Control Plane（默认监听 http://127.0.0.1:4600）
COORD_HOST=0.0.0.0 COORD_PORT=4600 COORD_API_TOKEN=your-secret npm run dev
```

### 跨设备启动 Worker Daemon 示例（例如 Tailscale / 局域网）

在 **Windows 台式机** 上连接控制面：
```powershell
npm run worker -- --control-plane ws://<控制面IP>:4600/v1/nodes/connect --node-id win-desktop --token your-secret --max-slots 4 --labels '{"gpu":true}'
```

在 **MacBook** 上连接同一个控制面：
```bash
npm run worker -- --control-plane ws://<控制面IP>:4600/v1/nodes/connect --node-id mac-laptop --token your-secret --max-slots 4
```

### 派发 ACP / Claude Code 任务示例

```json
POST /v1/tasks
{
  "workflowId": "<workflow_id>",
  "title": "用 Gemini CLI (ACP) 审查并修复 auth 模块",
  "agentType": "acp",
  "prompt": "检查 src/auth.ts 的边界条件并补充单元测试",
  "selector": { "os": "win32" },
  "adapterConfig": {
    "command": "gemini",
    "args": ["--experimental-acp"],
    "mcpServers": [
      { "name": "coord-plane", "type": "http", "url": "http://127.0.0.1:4600/mcp" }
    ]
  }
}
```

## 控制面 API 一览

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/` 或 `/ui` | 极简 Web 观测面板（DAG / Nodes / Diff / 审批 / 断点 Fork） |
| `GET` | `/v1/health` | 健康检查（v0.2.0 `hybrid-control-plane`） |
| `GET` | `/v1/nodes` | 列出所有本地与远程 Worker 节点状态、标签、槽位与心跳 |
| `GET (WS)` | `/v1/nodes/connect` | 远程 Worker 反向注册、心跳与事件回传 WS 通道 |
| `GET` / `POST` | `/v1/workflows` | 列出 / 创建 Workflow（支持 `Idempotency-Key`） |
| `GET` | `/v1/workflows/:id/graph` | 获取完整因果图快照（Tasks / Deps / Runs / Approvals / Artifacts / Leases） |
| `GET` | `/v1/workflows/:id/events` | 分页拉取有序因果事件（`?afterSeq=0&limit=500`） |
| `GET` / `POST` | `/v1/workflows/:id/artifacts` | 查询 / 发布不可变版本化 Artifact |
| `GET` / `POST` / `DELETE` | `/v1/leases` / `/v1/leases/:key` | 查询 / 申请 / 释放路径软租约 |
| `POST` | `/v1/tasks` | 创建 DAG Task 并由 `NodeScheduler` 调度派发 Run |
| `POST` | `/v1/tasks/:id/runs` | 为已有 Task 启动新 Run（已有活跃 Run 返回 `409`） |
| `POST` | `/v1/tasks/:id/fork` | 断点 Fork：从指定 Task / `forkAfterSeq` 派生新任务并派发 |
| `POST` | `/v1/tasks/:id/mailbox` | 投递 `followUp` / `steer` / `abort` 消息 |
| `POST` | `/v1/tasks/:id/cancel` | 递归级联取消 Task 及所有子任务 |
| `GET` | `/v1/runs/:id/diff` | 获取指定 Run 的 Git Worktree 变更文件与 Diff |
| `POST` | `/v1/approvals/:id/decision` | 原子提交 `APPROVED` / `DENIED` 审批决策 |
| `POST` | `/mcp` | 零凭证 Streamable HTTP MCP 端点（JSON-RPC 2.0） |
| `GET (WS)` | `/v1/ws` | 无缺口增量事件流（`workflow.subscribe` + `4008` 背压保护） |

## v0.4 远程只读 MCP 工具模式（A 控模型，B 纯工具）

在 **v0.4** 中，设备 A 可以完全使用自己的 MCP 客户端与模型进行规划和回答，控制面提供独立的只读 MCP 入口 **`POST /mcp/remote`**（仅暴露 5 个只读工具：`coord_list_targets`、`coord_list_files`、`coord_search`、`coord_read_file`、`coord_find_symbol`），设备 B 以 **`--tools-only`** 模式运行（零模型调用、零 Agent 子进程、严格路径与 symlink 越界防护、先脱敏后搜索/切片、零文件内容落盘审计），且调用失败时绝不降级到 `coord_ask_agent`。

### 1. 启动 Control Plane（含每节点独立 Worker Token）

```bash
COORD_HOST=0.0.0.0 COORD_PORT=4600 \
  COORD_API_TOKEN=admin-secret \
  COORD_NODE_TOKENS='{"worker-b":"worker-b-secret"}' \
  npm run dev
```

### 2. 在设备 B 上以 `tools-only` 模式启动 Worker

```bash
npm run worker -- \
  --control-plane ws://<控制面IP>:4600/v1/nodes/connect \
  --node-id worker-b \
  --token worker-b-secret \
  --tools-only \
  --repos '[{"repoId":"payment-core","rootDir":"/path/to/payment-core","allowedSubdirs":["src"]}]' \
  --max-tool-concurrency 4
```

### 3. 注册远程只读目标与签发远程客户端 Token

```bash
# 注册目标（默认拒绝外发，allowExternalModel=true 表示显式授权 A 侧外部模型读取）
curl -X POST http://127.0.0.1:4600/v1/remote-tools/targets \
  -H "Authorization: Bearer admin-secret" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "payment-core",
    "nodeId": "worker-b",
    "repoId": "payment-core",
    "ownerUid": "dev-a",
    "allowedPrincipals": ["dev-a"],
    "allowExternalModel": true,
    "enabled": true
  }'

# 签发仅限 POST /mcp/remote 使用的远程工具 Token（返回一次性明文 aci_rt_*）
curl -X POST http://127.0.0.1:4600/v1/remote-tools/tokens \
  -H "Authorization: Bearer admin-secret" \
  -H "Content-Type: application/json" \
  -d '{
    "principalId": "dev-a",
    "allowedTargets": ["payment-core"],
    "maxCallsPerDay": 200,
    "maxBytesPerDay": 5242880
  }'
```

### 4. 设备 A 的 MCP 客户端配置示例（Codex / Antigravity）

```json
{
  "mcpServers": {
    "coord-remote-readonly": {
      "type": "http",
      "url": "http://<控制面IP>:4600/mcp/remote",
      "headers": {
        "Authorization": "Bearer aci_rt_<签发的只读Token>"
      }
    }
  }
}
```

### v0.4 新增控制面 API

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `POST` | `/mcp/remote` | 独立远程只读 MCP 端点（仅暴露 5 个只读工具，严格隔离 `aci_rt_*` Token） |
| `GET` / `POST` | `/v1/remote-tools/targets` | 列出 / 创建或更新远程只读目标授权策略 |
| `PATCH` | `/v1/remote-tools/targets/:id` | 更新目标开关、`allowExternalModel`、白名单或自动递增 `policy_version` |
| `POST` / `DELETE` | `/v1/remote-tools/tokens` / `/v1/remote-tools/tokens/:id` | 签发 / 吊销远程只读客户端 Token（`aci_rt_*`） |
| `GET` | `/v1/remote-tools/calls` | 查询零内容落盘审计记录（`request_id` / `op` / `status` / `elapsed_ms` / `returned_bytes` / `error_code`） |
| `GET` | `/v1/remote-tools/usage` | 查询按 UTC 自然日统计的配额使用量 |

## 实测压测报告（`npm run bench`）

测试环境：`Node.js v22.14.0` · `linux/x64` · SQLite WAL (`synchronous = NORMAL`, `BEGIN IMMEDIATE`)。

| 基准项 | 样本规模 | 总耗时 | 吞吐量 | 延迟分位 / 一致性 |
| :--- | :---: | :---: | :---: | :--- |
| **SQLite WAL 事件写入（`BEGIN IMMEDIATE`）** | 10,000 events | 415.9 ms | **24,043 ops/sec** | p50 = 0.034 ms, p95 = 0.047 ms, p99 = 0.068 ms |
| **10,000 事件无缺口回放（`GaplessEventBus`）** | 10,001 events | 21.8 ms | **458,318 events/sec** | 0 缺口、0 重复 |
| **写接口幂等去重校验（`request_dedup`）** | 1,000 requests | 30.8 ms | **32,498 ops/sec** | SHA-256 指纹强一致 |
| **路径软租约仲裁（`resource_leases`）** | 1,000 ops | 202.3 ms | **4,943 ops/sec** | 含前缀冲突扫描与事件落库 |

## 目录结构

```text
agent-coordination-infra/
├── sql/schema.sql                      # 10 张核心表 SQLite WAL DDL
├── scripts/benchmark.ts                # 实测压测脚本（npm run bench）
├── src/
│   ├── index.ts                        # Control Plane 入口（CompositeNodeTransport + 心跳巡检）
│   ├── protocol/types.ts               # 状态机枚举、AppError、Zod Schema 与 Node/Event 协议
│   ├── store/
│   │   ├── schema.ts                   # 内嵌 DDL
│   │   └── database.ts                 # CoordinationStore（WAL / 幂等 / CAS / Nodes / Leases / Artifacts）
│   ├── events/event-bus.ts             # GaplessEventBus（四步无缺口回放 + 4008 背压）
│   ├── adapters/
│   │   ├── types.ts                    # AgentAdapter 与 NodeTransport 抽象
│   │   ├── process-utils.ts            # 跨平台进程树终止（POSIX -pgid / Windows taskkill /T /F）
│   │   ├── fake-adapter.ts             # 7 场景混沌测试桩
│   │   ├── codex-adapter.ts            # Codex App Server 双向 JSON-RPC 2.0 适配器
│   │   ├── pi-adapter.ts               # Pi RPC JSONL 子进程适配器
│   │   ├── claude-code-adapter.ts      # Claude Code Headless stream-json 适配器
│   │   └── acp-adapter.ts              # 通用 ACP 协议适配器（stdio JSON-RPC 2.0 + 审批 + 沙箱 FS）
│   ├── transport/
│   │   └── remote-ws-transport.ts      # RemoteWsNodeTransport + CompositeNodeTransport
│   ├── worker/
│   │   └── daemon.ts                   # 独立跨设备 WorkerDaemon（npm run worker）
│   ├── runtime/
│   │   ├── coordinator.ts              # CoordinatorRuntime + LocalNodeTransport
│   │   ├── scheduler.ts                # NodeScheduler（selector 路由 + 槽位管理 + 心跳摘除）
│   │   ├── workspace-manager.ts        # Git Worktree 隔离、软租约拦截、白名单 Merge Gate 与回滚
│   │   └── patch-sync.ts               # 跨设备 SHA-256 Git Patch 导出与原子应用
│   ├── mcp/mcp-server.ts               # 零凭证 Streamable HTTP MCP Server
│   ├── ui/dashboard.ts                 # 极简 Web 观测面板（DAG / Nodes / Diff / 审批 / Fork）
│   └── server/app.ts                   # Fastify HTTP + WebSocket 控制面路由
└── tests/
    ├── week1-reliability.test.ts       # Phase 1: 5 组可靠性与混沌验收测试
    ├── phase2-adapters.test.ts         # Phase 2: Codex / Pi 异构适配与进程组清理测试
    ├── phase3-workspace-mcp.test.ts    # Phase 3: Worktree / Lease / Merge Gate / MCP 测试
    ├── phase4-ui-fork.test.ts          # Phase 4: Web 观测面板、图快照与断点 Fork 测试
    ├── v02-cross-device.test.ts        # v0.2: 反向 WS 多设备调度、远端审批、断连对账与 Patch 同步测试
    └── v02-adapters-acp-claude.test.ts # v0.2: 通用 ACP（审批 + 路径越界拦截）与 Claude Code 适配测试
```
