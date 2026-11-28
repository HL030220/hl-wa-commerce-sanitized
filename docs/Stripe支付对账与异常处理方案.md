> **语言：** [English](en/stripe-payment-reconciliation.md) | **简体中文**

# Stripe 线上支付持续对账与异常处理闭环方案

## 1. 背景与问题根因

商城在 `CHECKOUT_PAYMENT_MODE=stripe` 模式下使用自动请款（`capture_method: "automatic"`，覆盖马来西亚银行卡、FPX 网银与 GrabPay）。对 HL v2（`2.23.0`）核心结账工作流（`completeCartWorkflow`、`processPaymentWorkflow` 与 `compensatePaymentIfNeededStep`）的审计定位出三类会导致**「Stripe 已扣款、HL 无订单」**且缺乏后续闭环的场景：

1. **回调中断且买家未返回商城（Webhook Outage）**：买家在银行或钱包端完成扣款（Stripe `PaymentIntent.status = "succeeded"`），但浏览器关闭未调用 `/api/checkout/complete`，同时 Stripe Webhook 因网络/隧道中断未能送达 HL。此时 HL 本地 `payment_session` 仍处于 `pending`，无 `payment` 行、无订单。
2. **建单前置步骤失败跳过原生退款补偿（Pre-Authorization Failure）**：浏览器先于延迟 Webhook 调用 `completeCartWorkflow`，若在 `authorizePaymentSessionStep` 之前的步骤（如 `reserveInventoryStep` 库存不足或结账校验）抛出异常，此时本地数据库尚未创建 `payment` 记录，`compensatePaymentIfNeededStep` 检查 `paymentSession.payment?.captured_at` 为空而直接跳过退款，导致 Stripe 资金已实扣但未发起退款。
3. **原生退款补偿调用失败仅记录日志（Refund Compensation Failure）**：当本地已有 `captured` 支付记录且建单回滚触发 `refundPaymentAndRecreatePaymentSessionWorkflow` 时，若 Stripe 退款请求因网络超时、限流（`429`）、上游 `5xx` 或账户可用余额不足失败，`PaymentModuleService.refundPayment` 会将该 `refund` 记录标记为 `failed` 并软删除，`compensatePaymentIfNeededStep` 捕获异常后仅输出 `logger.error`，无后续持久化异常队列或退避重试。

---

## 2. 总体闭环架构与状态机

在 `commerce/` 服务内构建**实时捕获 + 双向持续对账 + 幂等恢复/退款闭环 + 管理端异常队列**四层保障，所有 Stripe 私钥与支付账本严格收敛在 `commerce/` 内部：

1. **实时异常捕获钩子（`commerce/src/api/middlewares.ts`）**：`POST /store/carts/:id/complete` 返回非订单结果（`type: "cart"` 或 HTTP `>= 400`）时，非阻塞立即触发对该购物车关联 Stripe PaymentIntent 的核查与补偿。
2. **后台持续双向对账（`commerce/src/jobs/stripe-payment-reconcile.ts`）**：默认每分钟（`STRIPE_RECONCILE_CRON`）自动运行：
   - **源 A（Stripe 权威账本扫描）**：按持久化游标与重叠回溯窗口（默认回溯 24 小时，新单预留 45 秒冷静期避免与正常结账抢锁）批量扫描 `paymentIntents.list` 中带 `metadata.session_id` 且 `status = "succeeded"` 的扣款，兜底回调完全中断的场景。
   - **源 B（HL 本地高危扫描）**：扫描 `stripe_payment_incidents` 中所有到期未结案记录，以及本地 `payment` 表中已存在但未关联有效 `order_cart` 订单的孤儿支付（含存在软删除 `failed` 退款记录的交易）。
3. **互斥终态与幂等资金安全护栏（`commerce/src/lib/stripe-reconciliation.ts`）**：
   - **唯一任务与唯一台账**：全系统统一收敛至单一定时任务 `stripe-payment-reconcile`（配 `skipIfRunning` 单实例互斥锁）、单一实时钩子与单一管理路由集，共享唯一权威台账 `stripe_payment_incidents`（若历史库存在旧 `payment_reconciliation_case` 表则自动幂等无损归并）。
   - **双重防并发建单（分布式锁 + 购物车持久化退款锁）**：退款执行期间全程持有与 `completeCartWorkflow` 相同的购物车分布式锁（`cart_id`），并在未成单购物车 `metadata` 写入受保护持久化标记 `payment_reconciliation_refund_locked_at`，由 `validate-checkout.ts` 永久拦截后续任何迟到重投回调或重复建单请求；若已退款交易意外出现订单，立即转入 `manual_review`（`order_created_after_refund`）且禁止自动覆盖。
   - **跨环境共享沙盒隔离**：若 Stripe 上的 `PaymentIntent` 在本库既无对应 `payment_session` 也无 `payment` 且不在本库台账中，直接视为其他隔离环境的付款 `ignored`，绝不误退。
   - **单向锁定退款轨道与确定性演进幂等键**：一旦某笔交易曾触发过退款补偿、购物车已被另一笔支付成单（重复扣款）、支付会话已被替换/软删除，或建单因库存不足等确定性业务原因失败，`resolution_target` 单向锁定为 `refund`；统一使用确定性幂等键 `stripe_reconcile_refund:{paymentIntentId}:r{amountRefunded}:f{terminalFailedRefundCount}`——网络超时/503 结果未知时严格复用同一键防双退，存在部分退款或 Stripe 已明确产生终态 `failed`/`canceled` 退款对象时自动演进新键避免被锁死。
   - **退款结案**。HL 退款方法和直接 Stripe 退款请求返回后，统一分页回查 Stripe 退款列表。累计 `succeeded` 的金额达到实扣金额才记为 `refunded`。Stripe 仍在处理时保留 `refund_pending`，失败或金额不足时保留 `refund_failed` 并退避重试，达到自动重试上限后转 `manual_review`。首次从旧表导入的已退款记录也进入回查队列。

```mermaid
stateDiagram-v2
    [*] --> detected: 定位到 Stripe succeeded 且 HL 无订单
    detected --> order_created: 会话有效且库存/校验通过，自动完成 completeCartWorkflow
    detected --> retrying_order: 建单遇瞬时系统错误（未达重试上限）
    retrying_order --> order_created: 退避重试建单成功
    retrying_order --> refund_pending: 重试耗尽或转为不可履约错误，锁定 refund 轨道
    detected --> refund_pending: 库存不足/数据失效/会话已废弃/重复扣款/已有失败退款记录
    refund_pending --> refunded: 幂等全额退款成功（amount_refunded == amount_captured）
    refund_pending --> refund_failed: Stripe 退款失败或成功金额不足，按退避排期重试
    refund_failed --> refunded: 自动退避重试或管理员 retry-refund 成功
    refund_failed --> manual_review: 自动退款连续失败达上限（默认 6 次）
    manual_review --> refunded: 管理员排查后执行 retry-refund 或凭据 resolve
    manual_review --> resolved: 管理员提交可追溯外部处理凭据结案
```

---

## 3. 数据表设计

表结构由 `ensureStripeReconciliationSchema` 在种子脚本与对账入口自动幂等初始化（位于 `commerce` PostgreSQL 数据库）：

| 表名 | 核心字段与唯一约束 | 用途 |
| --- | --- | --- |
| `stripe_payment_reconcile_checkpoint` | `consumer PRIMARY KEY`、`last_stripe_created_gte`、`last_run_at`、`last_finished_at`、`last_error` | 保存 Stripe 账本增量扫描游标与最近一次任务状态 |
| `stripe_payment_incidents` | `id PRIMARY KEY`、`payment_intent_id UNIQUE`、`payment_session_id`、`payment_collection_id`、`payment_id`、`cart_id`、`order_id`、`order_display_id`、`refund_id`、`currency_code`、`amount_captured`、`amount_refunded`、`status`、`resolution_target`、`order_attempt_count`、`refund_attempt_count`、`next_attempt_at`、`failure_code`、`last_error`、`resolved_at` | 每笔「已付款、无订单」交易唯一一条权威记录，持续追踪至 `order_created`、`refunded` 或 `resolved` |
| `stripe_payment_incident_events` | `id`、`incident_id`、`actor_type`、`actor_id`、`action`、`from_status`、`to_status`、`idempotency_key`、`request_fingerprint`、`reason`、`details`；管理员写操作 `(actor_id, action, incident_id, idempotency_key)` 唯一 | 全生命周期状态迁移历史与管理员幂等审计（同键异参返回 `409`） |

---

## 4. 管理端异常队列与操作接口

所有接口挂载于 HL 后台 路由前缀下，默认强制要求已认证后台管理员身份（Bearer JWT、Admin Session 或 Secret API Key），响应均为 `Cache-Control: no-store`：

| 方法与路径 | 说明与参数 |
| --- | --- |
| `GET /admin/payment-reconciliation/incidents` | 查询异常队列与各状态统计计数。支持 `status`（`open` 筛选全部未结案记录，或指定具体状态 / `all`）、`paymentIntentId`、`cartId`、`limit`、`offset`。 |
| `GET /admin/payment-reconciliation/incidents/:id` | 查看单笔异常详情与完整 `events` 审计时间线。 |
| `POST /admin/payment-reconciliation/run` | 立即触发一轮对账扫描与恢复。可选 `{ paymentIntentId?, cartId?, lookbackSeconds?, graceSeconds? }`（手动扫描默认 `graceSeconds: 0`）。 |
| `POST /admin/payment-reconciliation/incidents/:id/retry-order` | 需携带 `Idempotency-Key` 头与 `{ reason }`。仅当 `resolution_target != 'refund'` 且未处于终态时允许重试建单；已进入退款轨道时返回 `409`。 |
| `POST /admin/payment-reconciliation/incidents/:id/retry-refund` | 需携带 `Idempotency-Key` 头与 `{ reason }`。使用同一确定性幂等键对 `refund_failed` 或 `manual_review` 等未结案记录立即执行全额退款。 |
| `POST /admin/payment-reconciliation/incidents/:id/resolve` | 需携带 `Idempotency-Key` 头与 `{ outcome, reference, reason, orderId?, refundId? }`。凭 Stripe Dashboard 退款单号等可追溯凭据人工核销结案。 |

---

## 5. 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `STRIPE_RECONCILE_CRON` | `*/1 * * * *` | HL 后台持续对账定时任务 Cron 表达式（仅在 `CHECKOUT_PAYMENT_MODE=stripe` 时执行） |
| `STRIPE_RECONCILE_LOOKBACK_SECONDS` | `86400` | 首次启动或全量回溯扫描的 Stripe 交易时间窗口（秒，默认 24 小时） |
| `STRIPE_RECONCILE_OVERLAP_SECONDS` | `3600` | 游标推进时的重叠回溯窗口（秒，覆盖异步支付方式延迟到账） |
| `STRIPE_RECONCILE_GRACE_SECONDS` | `45` | 对新扣款交易预留的正常结账/Webhook 处理冷静期（秒） |
| `STRIPE_RECONCILE_MAX_ORDER_ATTEMPTS` | `2` | 瞬时故障下自动重试建单的最大次数，超限后自动转入全额退款 |
| `STRIPE_RECONCILE_MAX_REFUND_ATTEMPTS` | `6` | 自动退避重试退款的最大次数（30s → 30m），超限后升级为 `manual_review` |

---

## 6. 自动化与真实 Stripe 沙盒故障恢复验证（2026-11-26）

### 6.1 复跑命令

```powershell
# 1. 单元与故障注入回归（无需外部数据库即可运行）
Push-Location commerce
npx tsc --noEmit
node -r ts-node/register --test tests/stripe-reconciliation.test.cjs
npm run build
Pop-Location

# 2. 隔离 PostgreSQL 17.9 + Redis 8.10.3 + 编译版 HL + 真实 Stripe 沙盒三场景恢复验收
node commerce/tests/stripe-reconciliation-sandbox-e2e.cjs
```

### 6.2 真实马来西亚 Stripe 沙盒三场景实测脱敏结果（单一对账构建复验）

HL 服务构建产物的 `src/jobs` 经断言核实仅含唯一任务 `stripe-payment-reconcile.js`：

| 补验场景 | 脱敏 PaymentIntent / 购物车 | 注入故障与中间状态 | 最终状态与对账核验 |
| --- | --- | --- | --- |
| 1. 回调完全中断且买家关闭页面 | `pi_3Ufz...1Jz2L4` / `cart_01...NK8S6X` | 不投递 Webhook、不调用 `/complete`，本地 `order` 为 `0`、`payment_session` 为 `pending` | 对账定位交易并恢复建单至 `order_created`，生成订单 `#1`（MYR 33.00），`payment_collection` 为 `completed`，Stripe `amount_refunded = 0` |
| 2. Stripe 已扣款但 HL 建单失败 | `pi_3Ufz...8zxQ72` / `cart_01...2GWD0B` | 扣款 `succeeded`（`3300`）后将库存设为 `0`，调用 `/complete` 触发库存不足建单失败 | 实时钩子写入 `payment_reconciliation_refund_locked_at` 持久化锁并完成全额退款 `re_3Ufz...gZh3Gs`（`3300`）收敛至 `refunded`；恢复库存后再次调用 `/complete` 仍被拦截零成单 |
| 3. 建单失败且首次退款补偿失败后恢复 | `pi_3Ufz...BIGlgu` / `cart_01...4AAQPQ` | 库存不足建单失败 + 首次退款注入网关 `503`，管理端 `status=open` 准确查出 `refund_failed`（Stripe 此时 `amount_refunded = 0`） | 网关恢复后经 `/admin/payment-reconciliation/incidents/:id/retry-refund` 复用确定性幂等键退回 `re_3Ufz...FZ1v0q`（`3300`）；同键重放返回 `200`、同键篡改返回 `409`，Stripe 仅产生 `1` 笔退款，队列 `open = 0` |

