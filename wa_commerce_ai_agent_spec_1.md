> **语言：** [English](docs/en/v1-spec.md) | **简体中文**

# `wa-commerce-ai` 开发规格说明书（Coding Agent Specification）

本规格书面向 AI 开发 Agent（如 Cursor、Claude Code、Windsurf 等）与全栈工程师，用于从零构建一个面向电商场景的 **“电商网站 + WhatsApp AI 自动化闭环系统”** GitHub 作品集项目。项目重点验证两项核心工程能力：**独立搭建可扩展电商系统** 与 **生产级 WhatsApp 自动化维护**。

## 1\. 项目目标与技术选型

### 1.1 核心业务闭环

系统需完整跑通以下 4 条端到端链路，并支持通过 Docker Compose 一键在本地或单台 VPS 上拉起：

1. **WhatsApp AI 导购与查单（Inbound）**：用户在 WhatsApp 询问商品、库存、价格或订单状态，AI Agent 调用电商实时 API 回复并生成**一键预填购物车链接**。
2. **订单全生命周期通知（Outbound）**：用户在商城下单或商家发货后，电商后端通过事件订阅推送至自动化引擎，自动发送 WhatsApp 订单确认与物流通知。
3. **弃单自动挽回（Recovery）**：定时扫描超时未支付购物车，由 LLM 生成个性化提醒并附带恢复结账链接。
4. **生产级运维与保护（Maintenance）**：实现消息幂等去重、人工客服接管静音、实例断线告警与发信限流。

### 1.2 技术栈矩阵

|层级|选用组件|角色与选型理由|官方参考|
|-|-|-|-|
|电商后端（主方案）|Medusa v2 (Node.js / TypeScript)|无头电商框架，内置模块化架构与事件订阅机制，适合与外部自动化系统解耦集成|[Medusa GitHub](https://github.com/medusajs/medusa) / [Events \& Subscribers 文档](https://docs.medusajs.com/learn/fundamentals/events-and-subscribers)|
|电商后端（备选轻量方案）|EverShop (TypeScript / React / GraphQL)|若开发周期压缩至 2–3 天，可替换为 EverShop，用其 Webhook/扩展机制复用同一套 n8n 与 Evolution API 流程|[EverShop GitHub](https://github.com/evershopcommerce/evershop)|
|商城前端|Next.js (App Router)|展示商品、支持通过 URL 参数恢复购物车并收集 WhatsApp 手机号完成结账|[Medusa Next.js Storefront](https://github.com/medusajs/medusa-starter-default)|
|AI 编排与工作流|n8n (Self-hosted)|承接双向 Webhook、运行 AI Agent 节点、管理定时任务与失败重试，支持导出 JSON 版本化管理|[n8n GitHub](https://github.com/n8n-io/n8n) / [AI Agent 节点文档](https://docs.n8n.io/integrations/builtin/cluster-nodes/root-nodes/n8n-nodes-langchain.agent)|
|WhatsApp 网关|Evolution API v2|开源 WhatsApp REST API 网关，支持多实例扫码、Webhook 事件推送与媒体消息收发|[Evolution API GitHub](https://github.com/evolution-foundation/evolution-api) / [Evolution Manager](https://github.com/evolution-foundation/evolution-manager-v2)|
|数据与状态层|PostgreSQL 16 + Redis 7|Postgres 存储业务数据与工作流状态；Redis 负责事件总线、对话记忆、幂等去重锁与人工接管状态|—|

> \\\*\\\*给开发 Agent 的执行约束\\\*\\\*：除非用户另行指定，默认严格按 \\\*\\\*Medusa v2\\\*\\\* 主方案实现。所有代码必须使用 TypeScript（严格类型检查），禁止在代码中硬编码任何 API Key、手机号或密钥。

## 2\. 仓库目录规范（Monorepo）

请按以下目录结构初始化项目，确保面试官或审阅者能快速定位架构、代码与运维文档：

```text
wa-commerce-ai/
├── docker-compose.yml                  # 全套基础设施与应用编排
├── .env.example                        # 环境变量模板（含详细注释）
├── Makefile                            # 常用快捷命令（up/down/seed/bootstrap/logs）
├── scripts/
│   ├── init-postgres-dbs.sql           # 启动时自动创建 medusa / evolution / n8n 三个独立库
│   └── bootstrap-evolution.sh          # 自动创建 WA 实例、配置 Webhook 与自定义鉴权 Header
├── commerce/                           # Medusa v2 后端服务
│   ├── medusa-config.ts                # 配置 Postgres、Redis Event Module 与 CORS
│   └── src/
│       ├── api/
│       │   ├── store/ai/
│       │   │   ├── products/route.ts   # 供 n8n AI Agent 调用的精简商品与库存检索接口
│       │   │   └── quick-cart/route.ts # 根据 variant\\\_id 与数量生成购物车并返回恢复链接
│       │   └── admin/abandoned-carts/route.ts # 供 n8n 弃单挽回定时任务查询的接口
│       ├── subscribers/
│       │   ├── order-placed-wa.ts      # 监听 order.placed 推送至 n8n
│       │   └── fulfillment-created-wa.ts # 监听发货事件推送至 n8n
│       ├── utils/
│       │   ├── phone.ts                # 手机号清洗与 E.164 标准化工具
│       │   └── n8n-client.ts           # 带超时、指数退避重试与鉴权头的 Webhook 客户端
│       └── scripts/
│           └── seed.ts                 # 初始化 MYR（RM）区域与 6–8 个演示 SKU
├── storefront/                         # Next.js 商城前端
│   └── src/app/
│       ├── cart/recover/page.tsx       # 读取 ?cart\\\_id= 写入本地会话并跳转结账页
│       └── checkout/                   # 结账表单增加 WhatsApp 号码校验与提示
├── n8n-workflows/                      # 可直接导入 n8n 的版本化工作流 JSON
│   ├── 01-wa-ai-sales-agent.json
│   ├── 02-order-status-notifier.json
│   ├── 03-abandoned-cart-recovery.json
│   └── 04-wa-health-monitor.json
├── docs/
│   ├── architecture.md                 # Mermaid 架构图与时序图
│   └── troubleshooting.md              # 断连恢复、防封号限流、Webhook 排障手册
└── README.md                           # 面向招聘方的中英双语/英文主文档
```

## 3\. 基础设施与环境变量契约

### 3.1 Docker Compose 拓扑设计

所有服务运行在同一自定义桥接网络 `wa\\\_commerce\\\_net` 下，确保内部 Webhook 调用不经过公网回环。

|服务名|镜像 / 构建源|内部端口|宿主机映射|持久化卷 / 依赖|
|-|-|-|-|-|
|`postgres`|`postgres:16-alpine`|`5432`|`5432:5432`|挂载 `pg\\\_data` 与 `./scripts/init-postgres-dbs.sql:/docker-entrypoint-initdb.d/init.sql`；配置 `pg\\\_isready` healthcheck|
|`redis`|`redis:7-alpine`|`6379`|`6379:6379`|开启 `--appendonly yes`，挂载 `redis\\\_data`；配置 `redis-cli ping` healthcheck|
|`medusa`|`./commerce/Dockerfile`|`9000`|`9000:9000`|`depends\\\_on: postgres (healthy), redis (healthy)`|
|`storefront`|`./storefront/Dockerfile`|`3000`|`3000:3000`|`depends\\\_on: medusa`|
|`evolution-api`|官方 Evolution API v2 Docker 镜像|`8080`|`8080:8080`|挂载实例存储卷；`depends\\\_on: postgres (healthy), redis (healthy)`|
|`n8n`|`docker.n8n.io/n8nio/n8n:latest`|`5678`|`5678:5678`|挂载 `n8n\\\_data`；`depends\\\_on: postgres (healthy), redis (healthy)`|

### 3.2 数据隔离约定

* **PostgreSQL 逻辑库隔离**：通过 `init-postgres-dbs.sql` 一次性创建 `medusa\\\_db`、`evolution\\\_db`、`n8n\\\_db`，禁止不同服务共用同一张 schema。
* **Redis DB 隔离**：

  * `DB 0`：Medusa Redis Event Module 与缓存
  * `DB 1`：Evolution API 会话与缓存
  * `DB 2`：n8n 工作流业务状态（幂等去重锁、人工接管开关、对话记忆、弃单提醒记录）

### 3.3 必需环境变量（`.env.example`）

|变量名|所属服务|说明与示例|
|-|-|-|
|`POSTGRES\\\_USER` / `POSTGRES\\\_PASSWORD`|Postgres|数据库管理员凭据|
|`REDIS\\\_URL`|通用|`redis://redis:6379`（各服务按需追加 `/0`、`/1`、`/2`）|
|`MEDUSA\\\_BACKEND\\\_URL`|Medusa / Storefront / n8n|内网 `http://medusa:9000`，外网演示 `http://localhost:9000`|
|`STOREFRONT\\\_PUBLIC\\\_URL`|Medusa / n8n|用于拼接发给用户的结账链接，例如 `http://localhost:3000`|
|`MEDUSA\\\_PUBLISHABLE\\\_API\\\_KEY`|Storefront / n8n|Medusa Store API 访问密钥|
|`MEDUSA\\\_INTERNAL\\\_API\\\_KEY`|Medusa / n8n|用于保护 `/admin/abandoned-carts` 等内部自动化接口|
|`N8N\\\_WEBHOOK\\\_BASE\\\_URL`|Medusa / Evolution|内网统一使用 `http://n8n:5678/webhook`|
|`N8N\\\_MEDUSA\\\_SECRET`|Medusa / n8n|Medusa 推送事件至 n8n 时携带的 `X-Medusa-Webhook-Secret`|
|`EVOLUTION\\\_API\\\_URL`|n8n / 脚本|内网 `http://evolution-api:8080`|
|`EVOLUTION\\\_API\\\_KEY`|Evolution / n8n|Evolution API 全局认证 Key|
|`EVOLUTION\\\_INSTANCE\\\_NAME`|Evolution / n8n|默认 `wa-commerce-main`|
|`EVOLUTION\\\_WEBHOOK\\\_SECRET`|Evolution / n8n|注册 Webhook 时附带的自定义头 `X-Evolution-Secret`|
|`LLM\\\_API\\\_KEY` / `LLM\\\_MODEL`|n8n|AI Agent 使用的模型密钥与型号（如 OpenAI / Gemini）|
|`ALERT\\\_WEBHOOK\\\_URL`|n8n|WhatsApp 断线告警接收地址（Telegram Bot / Slack / 邮件）|

## 4\. 模块级开发规格

### 4.1 电商后端（`commerce/` — Medusa v2）

#### A. 手机号标准化工具（`src/utils/phone.ts`）

Evolution API v2 要求发送接口的 `number` 参数为**纯数字国际格式（含国家区号，不含 `+`、空格或横杠）**，例如马来西亚号码 `60123456789`（参见 [Evolution API 客户端规范](https://packagist.org/packages/happones/laravel-evolution-client)）。

* 输入 `+60 12-345 6789` → 输出 `60123456789`
* 输入 `012-3456789`（当配置默认国家区号 `DEFAULT\\\_COUNTRY\\\_CODE=60` 时）→ 去掉前导 `0` 并补 `60`，输出 `60123456789`
* 若清洗后长度小于 9 位或大于 15 位，返回 `null` 并记录 warning 日志，不触发发送。

#### B. 订单与履约事件订阅器（`src/subscribers/`）

遵循 [Medusa Events and Subscribers](https://docs.medusajs.com/learn/fundamentals/events-and-subscribers) 规范，每个订阅器导出默认异步函数（接收 `{ event, container }`）与 `config` 对象：

1. `order-placed-wa.ts`：监听 `order.placed`（参考 [Medusa Events Reference](https://docs.medusajs.com/resources/events-reference)）。
2. `fulfillment-created-wa.ts`：监听发货/履约创建事件（如 `shipment.created` 或 `order.fulfillment\\\_created`，以当前安装的 Medusa v2 版本事件列表为准）。

**推送至 n8n 的统一 JSON Payload 契约**：

```json
{
  "event": "order.placed",
  "event\\\_id": "evt\\\_ord\\\_01J...",
  "timestamp": "2026-11-23T01:00:00.000Z",
  "order": {
    "id": "order\\\_01J...",
    "display\\\_id": 1024,
    "currency\\\_code": "myr",
    "total": 189.00,
    "customer\\\_name": "Wei Ming",
    "whatsapp\\\_number": "60123456789",
    "items": \\\[
      { "title": "Heavyweight Cotton Hoodie (Black / M)", "quantity": 1, "unit\\\_price": 189.00 }
    ],
    "tracking\\\_number": null,
    "order\\\_url": "http://localhost:3000/order/confirmed/order\\\_01J..."
  }
}
```

* **HTTP 请求要求**（`src/utils/n8n-client.ts`）：

  * Header 必带 `X-Medusa-Webhook-Secret: ${process.env.N8N\\\_MEDUSA\\\_SECRET}` 与 `Content-Type: application/json`。
  * 超时 5 秒；遇到 `5xx` 或网络超时执行最多 3 次指数退避重试（`1s → 2s → 4s`），失败后写入结构化错误日志，**不得阻塞或回滚 Medusa 主下单事务**。

#### C. 供 AI Agent 与弃单任务调用的自定义 API（`src/api/`）

1. `GET /store/ai/products?q=<keyword>\\\&limit=5`

   * 返回字段严格精简（减少 LLM Token 消耗）：`product\\\_id`、`title`、`description\\\_short`、`variants: \\\[{ variant\\\_id, title, sku, price\\\_myr, inventory\\\_quantity, in\\\_stock }]`、`product\\\_url`。
2. `POST /store/ai/quick-cart`

   * 入参：`{ "items": \\\[{ "variant\\\_id": "variant\\\_...", "quantity": 1 }], "whatsapp\\\_number": "60123456789" }`
   * 行为：在 Medusa 中创建 Cart、关联对应 Region（MYR）、写入 `metadata.whatsapp\\\_number`，返回 `{ "cart\\\_id": "cart\\\_...", "checkout\\\_url": "${STOREFRONT\\\_PUBLIC\\\_URL}/cart/recover?cart\\\_id=cart\\\_..." }`。
3. `GET /admin/abandoned-carts?min\\\_age\\\_minutes=120\\\&max\\\_age\\\_minutes=1440`

   * 鉴权：校验 `X-Internal-Api-Key`。
   * 行为：查询尚未转化为订单、包含商品项且 `metadata.whatsapp\\\_number` 或 `shipping\\\_address.phone` 非空的购物车列表。

#### D. 演示种子数据（`src/scripts/seed.ts`）

* 初始化 `Malaysia (MYR)` 销售区域与默认运费选项。
* 预置 6–8 个贴近真实电商品类的商品（含尺码/颜色多规格及明确库存数，其中至少 1 个规格设为 `inventory\\\_quantity: 0` 用于演示 AI 识别“缺货”并推荐替代款）。

### 4.2 商城前端（`storefront/` — Next.js）

* **购物车一键恢复页（`/cart/recover`）**：读取 URL 中的 `cart\\\_id`，调用后端验证购物车有效后写入浏览器 Cookie/Session，并直接重定向至 `/checkout`。若购物车已过期或已完成支付，展示友好提示页并引导返回首页。
* **结账页 WhatsApp 号码收集**：在收货信息表单明确标注 `WhatsApp Number (for order updates)`，提交时做基础格式校验，并同时写入订单收货电话与 `metadata.whatsapp\\\_number`。

### 4.3 WhatsApp 网关（Evolution API）

编写 `scripts/bootstrap-evolution.sh` 实现幂等初始化：

1. 检查实例 `${EVOLUTION\\\_INSTANCE\\\_NAME}` 是否已存在，不存在则调用创建接口。
2. 为该实例注册 Webhook，指向 `${N8N\\\_WEBHOOK\\\_BASE\\\_URL}/evolution-inbound`：

   * 仅订阅必要事件：`MESSAGES\\\_UPSERT`（新消息）与 `CONNECTION\\\_UPDATE`（连接状态变化），减少无效噪音。
   * **安全校验**：由于 Evolution API 原生不对 Webhook 做 HMAC 签名，必须在注册 Webhook 时配置自定义 Header `X-Evolution-Secret: ${EVOLUTION\\\_WEBHOOK\\\_SECRET}`（参见 [Evolution Webhook 安全实践](https://packagist.org/packages/happones/laravel-evolution-client)），n8n 入口严格比对。
3. 输出二维码获取指令或 Management UI 访问地址，方便用户扫码绑定测试号。

### 4.4 n8n 自动化工作流设计（`n8n-workflows/`）

所有工作流导出为干净的 JSON（剔除真实凭证 ID，改用环境变量或统一 Credential 占位名）存放在 `n8n-workflows/`。

#### 工作流 1：`01-wa-ai-sales-agent.json`（AI 导购与查单）

按以下严格顺序编排节点：

1. **Webhook Trigger**：监听 `POST /webhook/evolution-inbound`。
2. **Auth \& Event Guard（IF 节点）**：

   * 校验 Header `x-evolution-secret === $env.EVOLUTION\\\_WEBHOOK\\\_SECRET`。
   * 若事件为 `CONNECTION\\\_UPDATE`，路由至工作流 4；仅放行 `MESSAGES\\\_UPSERT`。
   * 过滤掉 `data.key.fromMe === true`（防死循环）、群聊 `@g.us` 与广播 `@broadcast`。
3. **Redis 幂等去重锁（Redis 节点，DB 2）**：

   * 执行原子写入 Key `wa:dedup:{messageId}`，值 `1`，`NX` + `EX 86400`。
   * 若 Key 已存在（网关重推），立即静默终止（返回 200）。
4. **人工接管状态检查与触发（Redis + Code 节点）**：

   * 检查用户文本是否命中人工接管关键词（`人工`、`客服`、`投诉`、`退款`、`human`、`agent`、`refund`）。
   * 若命中：写入 `wa:handoff:{phone}`（TTL `7200` 秒，2 小时），回复固定提示“已为您转接人工客服，请稍候”，并向管理员发送通知后终止。
   * 若未命中但 Redis 中已存在 `wa:handoff:{phone}`：直接静默终止，不让 AI 插嘴。
5. [**AI Agent 节点**](https://docs.n8n.io/integrations/builtin/cluster-nodes/root-nodes/n8n-nodes-langchain.agent)：

   * **Memory**：绑定 Redis Chat Memory，Session Key 为 `wa:memory:{phone}`（保留最近 10 轮对话，TTL 24 小时）。
   * **Tools（HTTP Request Tool）**：

     * `search\\\_products`：调用 `GET /store/ai/products?q={{keyword}}`
     * `create\\\_checkout\\\_link`：调用 `POST /store/ai/quick-cart`
     * `lookup\\\_order`：根据订单号（`display\\\_id`）+ 当前用户 `whatsapp\\\_number` 校验归属后返回订单与物流状态
   * **System Prompt 硬性约束**：

     * 只能依据 `search\\\_products` 返回的实时数据回答价格与库存，严禁编造 SKU 或价格。
     * 若某规格库存为 0，明确告知缺货并主动推荐同款有货规格。
     * 当用户明确表示要购买某规格和数量时，调用 `create\\\_checkout\\\_link` 并将返回的结账链接发送给用户。
     * 回复简洁友好，适配手机屏幕（每次不超过 3–4 段短句），跟随用户语言（中文 / 英文 / 马来语自动适配）。
6. **防风控延迟与发送（Wait + HTTP Request）**：

   * 随机延迟 `1.5–3` 秒后调用 Evolution API 发送文本消息接口。

#### 工作流 2：`02-order-status-notifier.json`（订单与发货通知）

1. **Webhook Trigger**：监听 `POST /webhook/medusa-events`。
2. **Secret 校验**：比对 `x-medusa-webhook-secret`。
3. **Redis 幂等锁**：Key `wa:order\\\_notified:{order.id}:{event}`（`NX` + `EX 604800`，7 天），防止重复推送同一订单事件。
4. **Switch 路由**：

   * `order.placed` → 组装包含订单号、商品清单、总金额（RM）与订单详情链接的确认消息。
   * `order.fulfillment\\\_created` / `shipment.created` → 组装发货通知与物流追踪号。
5. **Evolution API 发送节点**：启用 `Retry on Fail`（3 次，间隔 5 秒）。

#### 工作流 3：`03-abandoned-cart-recovery.json`（弃单挽回）

1. **Schedule Trigger**：每 30 分钟执行一次。
2. **HTTP Request**：调用 Medusa `GET /admin/abandoned-carts?min\\\_age\\\_minutes=120\\\&max\\\_age\\\_minutes=1440`。
3. **Split In Batches + Redis 去重**：检查 `wa:cart\\\_reminded:{cart\\\_id}` 是否存在；若不存在则写入（TTL `604800` 秒）。
4. **LLM 节点**：根据购物车内商品名生成 2 句自然、不生硬的提醒文案，并附上 `${STOREFRONT\\\_PUBLIC\\\_URL}/cart/recover?cart\\\_id={cart\\\_id}`。
5. **限流发送**：每条消息之间固定 `Wait` 5 秒，避免批量并发触发 WhatsApp 风控。

#### 工作流 4：`04-wa-health-monitor.json`（实例断线告警）

1. **Webhook / 子工作流入口**：接收 Evolution API `CONNECTION\\\_UPDATE` 事件。
2. **状态判定**：当 `state === "close"` 且非主动登出，使用 Redis 节流 Key `wa:alert:disconnect`（TTL `900` 秒，15 分钟内不重复轰炸）。
3. **告警推送**：向 `${ALERT\\\_WEBHOOK\\\_URL}` 发送包含实例名、断开时间与重连排障链接的告警消息。

## 5\. 生产级运维与 Redis Key 规范

为了直观体现岗位要求的“维护 WhatsApp 自动化”能力，请将所有运行时保护机制显式文档化并严格执行：

|Redis Key（DB 2）|用途|写入策略|建议 TTL|
|-|-|-|-|
|`wa:dedup:{messageId}`|防止 Evolution API 重试导致重复回复|`SET ... NX EX`|24 小时 (`86400s`)|
|`wa:handoff:{phone}`|人工接管期间静音 AI 自动回复|`SET ... EX`|2 小时 (`7200s`)|
|`wa:memory:{phone}`|AI Agent 多轮对话上下文|n8n Redis Memory|24 小时 (`86400s`)|
|`wa:order\\\_notified:{orderId}:{event}`|订单通知幂等防重|`SET ... NX EX`|7 天 (`604800s`)|
|`wa:cart\\\_reminded:{cartId}`|弃单单次提醒防骚扰|`SET ... NX EX`|7 天 (`604800s`)|
|`wa:alert:disconnect`|断线告警节流防刷屏|`SET ... NX EX`|15 分钟 (`900s`)|

## 6\. 分阶段开发指令与验收标准（Coding Agent Checklist）

请按以下 5 个阶段顺序推进，每完成一个阶段先跑通验收项再进入下一阶段：

### Phase 1：基础设施与数据库隔离

* **任务**：编写 `docker-compose.yml`、`.env.example`、`Makefile` 与 `scripts/init-postgres-dbs.sql`。
* **验收**：运行 `docker compose up -d postgres redis evolution-api n8n` 后，4 个容器均为 `healthy` / `running`，且 Postgres 内确认存在 `medusa\\\_db`、`evolution\\\_db`、`n8n\\\_db`。

### Phase 2：Medusa 电商后端与种子数据

* **任务**：初始化 `commerce/`，配置 Redis Event Module，编写 `seed.ts`、自定义 `/store/ai/\\\*` 与 `/admin/abandoned-carts` 接口，以及 `order-placed-wa.ts` 订阅器。
* **验收**：

  * `curl http://localhost:9000/store/ai/products?q=hoodie` 返回精简 JSON 与准确库存。
  * `curl -X POST http://localhost:9000/store/ai/quick-cart` 返回有效 `cart\\\_id` 与 `checkout\\\_url`。
  * 模拟下单后，n8n 测试 Webhook 成功收到带 `X-Medusa-Webhook-Secret` 的规范 JSON。

### Phase 3：Next.js 商城前端与购物车恢复

* **任务**：初始化 `storefront/`，实现 `/cart/recover?cart\\\_id=...` 自动恢复并跳转结账，以及结账页 WhatsApp 手机号字段校验。
* **验收**：浏览器直接打开 Phase 2 生成的 `checkout\\\_url`，无需手动加购即可看到对应商品并完成测试下单。

### Phase 4：Evolution API 初始化与 4 条 n8n 工作流

* **任务**：编写 `scripts/bootstrap-evolution.sh` 与 `n8n-workflows/` 下 4 个完整可导入的 JSON 文件。
* **验收**：

  * 同一条 `MESSAGES\\\_UPSERT` 模拟请求连发 2 次，第 1 次正常回复，第 2 次被 Redis 幂等锁拦截无重复回复。
  * 发送“我要找人工”后，再次发送商品咨询，AI 保持静默。
  * 询问缺货规格时，AI 明确告知缺货且不编造库存。
  * 完整端到端测试：WhatsApp 问价 → 收到结账链接 → 网页下单 → WhatsApp 自动收到订单确认。

### Phase 5：运维手册与高转化率 README

* **任务**：编写 `docs/architecture.md`、`docs/troubleshooting.md` 与根目录 `README.md`。
* **README 必含模块**：

  1. 顶部业务价值一句话定位 + 演示 GIF 占位位置（标注录制脚本：左屏 WhatsApp、右屏商城结账）。
  2. Mermaid 系统架构图。
  3. 3 步本地一键启动命令（`cp .env.example .env` → `docker compose up -d` → 导入工作流与扫码）。
  4. **Production \& Maintenance** 专栏：集中展示幂等防重、Webhook 自定义头鉴权、人工接管、断线告警与限流策略。
  5. **Architecture Trade-offs**：对比 Evolution API（零模板审核、快速验证）与官方 WhatsApp Cloud API（高并发合规）的切换路径。

