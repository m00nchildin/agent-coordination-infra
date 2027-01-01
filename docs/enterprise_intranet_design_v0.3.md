# 企业内网多 Agent 协同与咨询控制面架构设计方案（v0.3 演进蓝图）

> 基于 `agent-coordination-infra`（v0.2 跨设备 + 通用 ACP/MCP 运行时）面向公司内网研发协同与跨团队异步咨询场景的架构升级方案，适用于内部立项、技术评审与信息安全评审。

---

## 1. 背景、核心定位与边界

### 1.1 要解决的真实痛点
在中大型研发组织中，跨模块、跨团队的日常协作存在大量**高频、低创造力、强打断性**的咨询请求：
- 「这个下游接口的某个枚举值现在还生效吗？触发条件是什么？」
- 「测试环境报 `ERR_4021`，是哪个服务的哪条风控/校验规则拦的？」
- 「上周上线的新版本改动，有没有影响到我们消费的 MQ 字段？」

传统的静态文档库（Wiki / 飞书文档）和静态 RAG 存在结构性缺陷：**文档永远滞后于代码、PR 和最新配置**。而如果让每个服务/模块的负责人（或团队）在统一控制面上挂载一个绑定最新代码仓库与公开上下文的 Agent，就能让其他同事（或他们的本地 IDE Agent）直接向对应模块的 Agent 发起查询，由 Agent 实时读代码、查提交记录并给出**带源码引用的结构化答复**，把 60%～70% 的打断式咨询异步消化掉。

### 1.2 核心定位与非目标（Non-Goals）
- **核心定位**：将 `agent-coordination-infra` 从单人/跨设备 Coding Agent 编排器，升级为**内网多 Agent 协同与只读咨询控制面（Intranet Agent Coordination & Consultation Control Plane）**。
- **明确非目标（安全红线）**：
  1. **绝不做“远程穿透个人电脑读取私密文件/私人聊天记录”**——这既无法通过企业信息安全评审，也会引发同事强烈抵制。
  2. **绝不允许未授权的跨人写操作**——对外提供咨询服务的 Agent 默认严格运行在**只读沙箱模式（`readOnly: true`）**，任何越权或写变更必须走显式人工审批流。
  3. **绝不让被咨询方承担无限算力与 Token 成本**——采用公共托管只读节点 + 调用方配额归属机制。

---

## 2. 总体系统架构

```mermaid
flowchart TB
  subgraph Entry["1. 统一接入层 (Entrypoints)"]
    IM["IM 群机器人 / 私聊 (@模块Agent)"]
    IDE["开发者 IDE / CLI (零凭证 /mcp)"]
    UI["Web 观测与审批控制台 (/ui)"]
  end

  subgraph ControlPlane["2. 内网协同控制面 (Control Plane)"]
    Auth["SSO / OIDC 鉴权网关"]
    Policy["RBAC / ACL 策略引擎 + DLP 脱敏"]
    Registry["Agent Card 能力目录 & 意图路由"]
    Coord["CoordinatorRuntime (DAG / 幂等 / Fencing / Approval)"]
    Quota["Caller Budget (调用方配额 & 熔断)"]
    Trace["GaplessEventBus & 不可篡改审计 Trace"]
  end

  subgraph Execution["3. 双轨执行面 (Execution Plane)"]
    subgraph SharedPool["A. 公共托管 Worker 池 (推荐默认)"]
      W1["Service Agent: 订单/支付 (只读 Git Mirror)"]
      W2["Service Agent: 网关/鉴权 (只读 Git Mirror)"]
      W3["Service Agent: 数据/风控 (只读 Git Mirror)"]
    end
    subgraph PersonalPool["B. 个人可选 Worker (自愿开启)"]
      P1["个人代理 Worker (白名单目录 + 审批兜底)"]
    end
  end

  IM --> Auth
  IDE --> Auth
  UI --> Auth
  Auth --> Policy --> Registry --> Coord
  Coord --> Quota
  Coord --> Trace
  Coord -- "反向 WS (/v1/nodes/connect)" --> SharedPool
  Coord -- "反向 WS (/v1/nodes/connect)" --> PersonalPool
```

### 2.1 双轨执行面设计（为什么不能只靠个人电脑）
| 维度 | A. 公共托管 Worker 池（Team / Service Front-Desk） | B. 个人可选 Worker（Personal Proxy Agent） |
| :--- | :--- | :--- |
| **部署位置** | 内网 K8s / 公共容器集群 | 工程师本机（`npm run worker` 自愿连接） |
| **可用性** | 7×24 在线，不随个人合盖休眠断线 | 随个人设备在线，离线时自动降级为异步留言 |
| **上下文来源** | 定时同步的只读 Git 仓库镜像、公开 RFC、发布单、告警日志 | 个人显式勾选的白名单目录（如公开周报、设计草稿） |
| **算力与 Token 成本** | 统一走公司内部模型网关，按调用方部门/个人计费 | 可配置走公司网关，不消耗被调用者个人额度 |
| **适用阶段** | **Phase 1～2 主力形态**（低阻力、易过安全评审） | **Phase 3 补充形态**（配合审批流处理个人专属上下文） |

---

## 3. 核心协议与数据模型扩展（v0.2 → v0.3）

在现有 10 张 SQLite WAL 核心表基础上，仅需新增 **3 张核心治理表** 与 **1 套回答溯源契约** 即可支撑企业内网协同。

### 3.1 Agent Card 能力目录（`agent_cards`）
借鉴 A2A（Agent-to-Agent）Agent Card 思想，每个注册到控制面的 Worker 节点可声明其托管的领域 Agent 卡片，供控制面按意图自动发现与路由：

```sql
CREATE TABLE IF NOT EXISTS agent_cards (
  id              TEXT PRIMARY KEY,          -- 例如 'svc-payment-core' 或 'user-zhangsan-proxy'
  node_id         TEXT NOT NULL,             -- 所属 Worker 节点 ID
  owner_uid       TEXT NOT NULL,             -- 负责人企业工号/SSO ID
  team            TEXT NOT NULL,             -- 所属团队/部门
  agent_type      TEXT NOT NULL,             -- 'acp' | 'claude-code' | 'codex' | 'pi'
  display_name    TEXT NOT NULL,             -- 例如 '支付核心服务咨询 Agent'
  description     TEXT NOT NULL,             -- 职责与擅长解答范围（用于意图路由）
  repos_json      TEXT NOT NULL DEFAULT '[]',-- 授权只读的代码仓库/目录白名单
  visibility      TEXT NOT NULL DEFAULT 'TEAM', -- 'PUBLIC' | 'TEAM' | 'APPROVAL_REQUIRED'
  read_only       INTEGER NOT NULL DEFAULT 1,-- 1=强制只读沙箱，禁止写文件/执行写命令
  max_concurrency INTEGER NOT NULL DEFAULT 4,
  updated_at      INTEGER NOT NULL,
  FOREIGN KEY (node_id) REFERENCES nodes(id)
);
```

### 3.2 调用方配额与权限策略（`caller_budgets` & `acl_policies`）
- **谁问谁买单（Caller Budget）**：以 SSO 认证后的 `principal_id` / `team_id` 为维度记录日/月 Token 消耗与 QPM 限流，防止单人或循环脚本把某个核心服务的 Agent 打爆。
- **策略校验点（Policy Gate）**：在 `CoordinatorRuntime.createAndDispatchTask` 调度之前执行 `PolicyEngine.authorize(caller, agentCard)`：
  - `PUBLIC`：公司内网已登录员工均可发起只读咨询。
  - `TEAM`：仅同部门/白名单合作部门成员可调用；跨部门调用自动转为 `WAITING_APPROVAL`，向 `owner_uid` 发审批通知。
  - `APPROVAL_REQUIRED`：任何外部调用均需 `owner_uid` 点击批准后才启动 Run。

### 3.3 强制引用溯源契约（Evidence-First Consultation Contract）
为了消除咨询问答中的幻觉与责任模糊，控制面对所有咨询类 Task 注入统一的系统输出约束（通过 `Artifact` 落库并回传前端/IM）：

```json
{
  "answer": "ERR_4021 由风控前置校验拦截，当单笔金额超过 50,000 且未命中白名单时触发。",
  "confidence": 0.92,
  "verificationStatus": "AGENT_DRAFT",
  "citations": [
    {
      "repo": "payment-core",
      "path": "src/risk/amount-guard.ts",
      "lines": "84-109",
      "commit": "a3f91c2"
    }
  ],
  "needsOwnerVerify": false
}
```
- **低置信度自动升级**：当 `confidence < 0.75` 或 `citations` 为空，或 Agent 判定问题涉及未落代码的口径拍板时，控制面自动将状态流转为 `WAITING_APPROVAL`，通知 Owner 人工复核/补充后发送给提问者。

---

## 4. 安全、隐私与合规架构（内网五层纵深防御）

1. **身份与传输安全（SSO + mTLS / 短效签名）**
   - 替换 v0.2 的单一静态 `COORD_API_TOKEN`，接入企业 SSO（OIDC / OAuth2），所有 API、MCP 与 WebSocket 携带用户身份声明。
   - 远程 Worker 注册使用签发给特定节点/服务的短效凭证，定期轮换。
2. **适配器级强制只读沙箱（`AcpAdapter` `readOnly` 模式）**
   - 扩展 `src/adapters/acp-adapter.ts` 支持 `readOnly: true`：
     - 对 `fs/write_text_file` 直接拒绝并返回 JSON-RPC 错误码 `-32002 (READ_ONLY_VIOLATION)`。
     - 对 `fs/read_text_file` 校验路径既在 Worktree 内，又命中 `agent_cards.repos_json` 白名单（并屏蔽 `.env`、`*secret*`、`*.pem`、`id_rsa` 等敏感文件名模式）。
     - 对 `session/request_permission` 中的任何写文件/非白名单 Shell 命令直接拒绝或挂起转 Owner 审批。
3. **出口 DLP 敏感信息脱敏**
   - 在 `GaplessEventBus` 与回复出口增加轻量正则/规则扫描层，自动拦截或掩码 AK/SK、数据库连接串、JWT Token、手机号/身份证等敏感字段，防止 Agent 误读测试配置后原样输出给无权限调用方。
4. **不可篡改全链路审计 Trace**
   - 直接复用现有的 `events` 顺序表（`seq` 单调递增、`causationId` 因果链），每条跨人/跨组调用完整留痕：*调用人 `principal_id` → 路由目标 `agent_card_id` → 执行设备 `node_id` → 实际读取的文件列表 → 输出摘要 → 审批人决策 → Token 消耗*，满足企业内网合规审计要求。
5. **熔断与防失控保护**
   - 复用现有的 `max_tokens` 预算熔断（`HALTED`）、连续错误熔断（`CIRCUIT_OPEN`）与单次原子审批，新增 `max_hops`（防止 A 调 B、B 调 C、C 又调回 A 的跨 Agent 死循环，复用 `max_depth` 限制最大递归深度为 3）。

---

## 5. 典型端到端协作流

### 5.1 场景 A：IDE 内无感跨组查接口（MCP 入口）
```mermaid
sequenceDiagram
  actor DevA as 开发者 A (IDE / CLI)
  participant CP as Control Plane (/mcp)
  participant Policy as Policy & Registry
  participant AgentB as 支付服务只读 Agent (ACP)

  DevA->>CP: MCP tool: ask_agent(target="payment-core", query="退款幂等键怎么生成的？")
  CP->>Policy: 校验 DevA 权限 + 扣减 DevA 配额
  Policy-->>CP: ALLOW (readOnly=true)
  CP->>AgentB: 反向 WS 派发只读 Task (fencing_token=1)
  AgentB->>AgentB: 检索 payment-core 源码 (仅允许只读白名单)
  AgentB-->>CP: 返回结构化答案 + 源码行号引用 + Trace 事件
  CP-->>DevA: 直接在 IDE 中返回带文件行号引用的答复（零打断团队 B）
```

### 5.2 场景 B：跨 3 组联合排障（Control Plane 自动 DAG 编排）
当提问涉及多个服务（例如「为什么订单 8821 支付成功但权益没到账？」）：
1. 控制面根据 `Agent Card` 能力目录，创建一个包含 3 个并行子任务的 **Task DAG**：
   - `T1` → 路由至 `gateway-agent`（查请求链路与鉴权日志）
   - `T2` → 路由至 `payment-agent`（查支付回调发送逻辑）
   - `T3` → 路由至 `entitlement-agent`（查 MQ 消费与幂等丢弃逻辑）
2. 下游汇聚任务 `T4`（`dependsOn: [T1, T2, T3]`）在三组并行查完后自动触发，综合三份带源码引用的 Artifact 输出完整根因分析。
3. 全过程在新版 Web 观测台（`/ui`）的 **Causal Task DAG** 与 **Run Waterfall Trace** 中一目了然。

### 5.3 场景 C：涉及敏感范围或拍板决策（审批兜底）
当调用触发 `APPROVAL_REQUIRED` 或 Agent 返回 `needsOwnerVerify: true`：
1. Run 挂起为 `WAITING_APPROVAL`，控制面通过 IM 机器人给 Owner 推送卡片（含提问人、问题、Agent 拟好的初稿与引用）。
2. Owner 点击 **批准直接回复 / 修改后回复 / 拒绝** → 调用 `POST /v1/approvals/:id/decision`。
3. 决策通过后答案回传提问方，同时沉淀为版本化 `Artifact`，下次同类问题可直接复用。

---

## 6. 存储与高可用演进路径

| 演进阶段 | 适用规模 | 控制面部署 | 存储与事件总线 | 改造工作量 |
| :--- | :--- | :--- | :--- | :--- |
| **v0.3 试点版** | 10～50 人（1～3 个团队） | 单实例 Node.js 22 进程 | 保持现有 **SQLite WAL**（已实测 24k writes/s、458k replay/s） | 极低（直接复用现有内核） |
| **v0.4 部门版** | 50～500 人（多业务线） | 无状态多副本（K8s） | 抽象 `Store` 接口迁移至 **PostgreSQL** + **Redis Streams / PubSub** 广播 WS 事件 | 中（`CoordinationStore` 已高度封装） |
| **v1.0 公司级** | 500+ 人 | 多区高可用 + 独立网关 | PostgreSQL + ClickHouse（冷热分离长周期审计 Trace）+ 统一模型网关 | 高（按试点 ROI 决定） |

---

## 7. 与现有代码的精准改造清单

现有 `agent-coordination-infra` v0.2 代码库约 **80% 核心底座可直接复用**，升级到 v0.3 内网试点版只需增量开发以下模块：

1. **协议与存储层（`src/protocol/types.ts`、`src/store/schema.ts`、`src/store/database.ts`）**
   - 新增 `agent_cards`、`caller_budgets` 表与 CRUD 方法；新增 `GET/POST /v1/agents` 能力目录接口。
2. **策略与安全层（新增 `src/runtime/policy-engine.ts`）**
   - 实现 `authorize(principal, agentCard)`、调用方配额检查与出口 DLP 脱敏过滤器。
3. **只读沙箱扩展（`src/adapters/acp-adapter.ts`）**
   - 增加 `readOnly: boolean` 与 `allowedPaths` 配置，拦截 `fs/write_text_file`、敏感文件名及写命令权限请求。
4. **入口桥接层（`src/mcp/mcp-server.ts` + 新增 `src/integrations/im-webhook.ts`）**
   - 在 `/mcp` 新增 `list_agent_cards` 与 `ask_agent` 工具，让开发者 IDE 里的 Agent 一键跨组提问。
   - 提供轻量 IM Webhook 适配（飞书/企微/钉钉通用事件回调），把群里 `@` 转为 `/v1/tasks`，把 `approval.requested` 推为交互式审批卡片。
5. **观测台增强（`src/ui/dashboard.ts`）**
   - 在「设备与 Agent」视图直接展示每张 Agent Card 的 Owner、可见范围（`PUBLIC`/`TEAM`/`APPROVAL`）、只读徽标与调用统计。

---

## 8. 分阶段落地计划与试点验收指标（KPIs）

| 阶段 | 周期 | 落地范围 | 核心验收指标 |
| :--- | :---: | :--- | :--- |
| **Phase 1：单组只读试点** | 2 周 | 1～2 个高频被咨询的核心仓库 + 公共只读 Worker + `/mcp` & 群机器人 | 拦截 ≥40% 重复代码咨询；平均首响 <45s；源码引用准确率 ≥90%；**0 次越权读/写事件** |
| **Phase 2：跨组 DAG 协同** | 4 周 | 扩展至 4～6 个上下游关联团队，上线 Agent Card 自动路由与跨组并行排障 DAG | 跨组排障平均耗时缩短 ≥50%；周活调用 ≥100 次；Trace 审计覆盖率 100% |
| **Phase 3：审批复核与个人代理** | 4 周 | 开放自愿接入的个人白名单代理 + IM 一键审批复核 + 高频问答沉淀 | Owner 人工介入率 <25%；沉淀可复用团队知识 Artifact ≥50 条 |
