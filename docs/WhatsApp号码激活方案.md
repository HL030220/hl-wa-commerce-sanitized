> **语言：** [English](en/whatsapp-number-activation.md) | **简体中文**

# WhatsApp 号码归属激活

## 背景与客户流程

结账会标准化号码并留存已签名的通知许可。填错号码时，格式和签名仍可能有效。现在客户完成下单后，从订单成功页打开 WhatsApp 或扫描桌面二维码，并发送预填消息来证明号码归属。订单确认和自助查单均在激活后开放。

```mermaid
sequenceDiagram
    actor 买家
    participant 商城 as 商城 BFF
    participant HL
    participant WhatsApp as WhatsApp 服务
    买家->>商城: 完成结账并勾选通知
    商城->>HL: 凭 X-Cart-Secret 完成购物车，首次收口签发激活密钥
    HL-->>商城: 单次返回 x-wa-activation-secret，商城种下 sf_wa_act Cookie
    商城->>HL: 凭 X-Order-Activation-Secret 签发口令
    HL-->>商城: 返回链接、二维码和口令
    买家->>WhatsApp: 从本人号码发送预填消息
    WhatsApp->>HL: 验签后提交口令与发信号码
    alt 发信号码与结账号码一致
        HL-->>WhatsApp: 已验证
        WhatsApp->>WhatsApp: 入队订单确认及聊天回执
    else 号码不同
        HL-->>WhatsApp: 待买家确认改绑
        WhatsApp-->>买家: 提示回到订单成功页
        商城->>HL: 凭 X-Order-Activation-Secret 读取待改绑状态
        alt 买家确认改绑
            买家->>商城: 确认
            商城->>HL: accept 为 true（带 X-Order-Activation-Secret）
            HL->>WhatsApp: 提交订单确认入队，失败由补扫恢复
        else 买家取消改绑
            买家->>商城: 取消
            商城->>HL: accept 为 false，随后重新签发
        end
    end
```

| 状态 | 触发条件 | 下一状态 |
| --- | --- | --- |
| 未激活 `none` | 符合资格，商城 POST 签发 | `pending` |
| 等待验证 `pending` | 有效口令与结账号码一致 | `verified` |
| 等待验证 `pending` | 有效口令由不同号码发出 | `mismatch_pending` |
| 等待改绑 `mismatch_pending` | 原结账会话接受改绑 | `verified` |
| 等待改绑 `mismatch_pending` | 原结账会话取消改绑 | `pending`，销毁旧口令，再由商城签发 |
| 口令过期 `expired` | 待验证或待改绑的口令超过 24 小时 | 商城 POST 重签后回到 `pending` |
| 已验证 `verified` | 同一号码重发先前口令 | 保持 `verified`，借助同一业务键幂等补入队 |
| 无资格 `not_eligible` | 未勾选通知或结账签名无效 | 不签发 |

`none`、`expired` 和 `not_eligible` 是查询结果。数据库状态只有 `pending`、`mismatch_pending`、`verified`。

## 数据与安全规则

| 订单 metadata 键 | 内容 |
| --- | --- |
| `wa_binding_state` | 绑定状态，缺省表示未激活 |
| `wa_activation_token_hash` | 规范化为 16 位大写、无连字符口令的 SHA-256 十六进制摘要 |
| `wa_activation_expires_at` | 签发后 24 小时的 ISO 时间 |
| `wa_pending_sender_e164` | 等待确认的发信号码 |
| `wa_verified_e164` | 已验证的发信号码 |
| `wa_verified_at` | 绑定提交前生成的 UTC ISO 时间 |
| `wa_browser_secret_hash` | 首次成单收口时写入的浏览器激活密钥 SHA-256 摘要（Write-Once） |

- 口令由 10 个随机字节编码成 16 位 Crockford Base32，展示为四组四位。新口令覆盖旧摘要。首次成功绑定后，旧口令只允许同一号码重试订单确认入队，无法再次绑定。
- 首次成单收口（`POST /store/carts/:id/complete`）在事务行锁内单次写入 `wa_browser_secret_hash` 并通过响应头 `x-wa-activation-secret` 交给 Next.js BFF，由 BFF 以 `AES-256-GCM`（AAD `"sf_wa_act"`）存入 24 小时 `HttpOnly` Cookie `sf_wa_act`。签发、查询和确认改绑必须同时匹配原 `cart_id` 与请求头 `X-Order-Activation-Secret`，缺失或不匹配统一返回 `404 { message: "Order not found" }`；单独泄露 `cart_id`、公开订单号或 `order_id` 均无法签发或改绑。商城激活响应使用 `Cache-Control: no-store`，号码只返回国家区号和末四位，例如 `+60 ••• 6789`。购物车不能写入激活或归属内部字段，核心订单与购物车 Store API 均剥离这些字段。
- 签名始终使用原结账号码、cart id 和通知许可。绑定由通过通道认证的 E.164 发信号码决定。签发、消费和改绑使用 PostgreSQL 行锁，metadata 采用 JSONB 合并。
- 订单中只保留口令摘要。已验签入站事件在交给 worker 前将口令加密暂存，处理后清除加密字段。客服界面只看到脱敏正文，日志和 n8n 都不接收口令。每个会话 1 小时内累计 5 次无效或过期后，第 6 次及后续尝试静默限频。人工接管期间可完成绑定和订单确认入队，聊天回执保持静默。

## 接口

| 请求 | 响应 |
| --- | --- |
| `GET /store/carts/:id/wa-activation` | `200 { state, orderNumber, maskedCheckoutE164, maskedSenderE164?, maskedVerifiedE164? }`。无资格时为 `{ state: "not_eligible" }`，找不到唯一订单时为 `404 { message: "Order not found" }` |
| `POST /store/carts/:id/wa-activation` | 签发时为 `200 { state: "pending", orderNumber, code, waLink, qrDataUrl, expiresAt }`。已验证或未过期待改绑返回 GET 格式。未配置有效商家号码时为 `503 { message: "WhatsApp activation is not available" }`。无资格和找不到订单与 GET 相同 |
| `POST /store/carts/:id/wa-activation/confirm`，`{ accept: boolean }` | `200 { state: "verified" 或 "pending", orderNumber, maskedCheckoutE164, maskedVerifiedE164? }`。不可确认时为 `409 { message: "Activation cannot be confirmed" }`，请求体非法为 `400 { message: "Invalid request" }`。无资格和找不到订单与 GET 相同 |
| `POST /internal/commerce/wa-activations/consume`，`{ token, senderE164 }` | 服务令牌鉴权。规范口令须为 16 位大写字符。已知结果用 `200 { result, orderId?, orderNumber? }` 返回。`verified`、`already_verified` 附订单 ID 和数字单号，`mismatch_pending` 附数字单号，另有 `expired`、`invalid`。请求体非法返回 `400`，鉴权失败返回 `401` |
| `GET /internal/commerce/orders/:id/wa-confirmation` | 订单须勾选通知、结账签名有效且已激活才返回 `eligible: true`，`recipientE164` 取已验证号码 |
| `POST /internal/commerce/order-lookups`，`{ orderNumber, senderE164 }` | 只允许已验证号码匹配，未匹配统一 `404`。成功返回 `orderNumber`、`orderStatus`、`fulfillmentStatus` |
| `GET /internal/commerce/orders/wa-reconcile`，`from`、`before`、`cursorCreatedAt?`、`cursorOrderId?`、`limit?` | 按 `[from, before)` 和 `(verified_at, id)` 扫描，`orders[].createdAt` 保留字段名并返回带六位小数的激活时间 |
| `POST /internal/order-confirmations`，`{ orderId }` | WhatsApp 队列内部入口。已激活订单新入队或命中同一任务返回 `202`，订单不具备通知资格时返回 `200` 和 `skipped` |

Next.js 通过无 ID 语义路由 `/api/order/wa-activation` 与 `/api/order/wa-activation/confirm` 解密 `sf_wa_act` Cookie 并附带 `X-Order-Activation-Secret` 代理商城接口。确认页挂载签发，等待验证或改绑期间每 3 秒查询一次，单轮最长 15 分钟。`WHATSAPP_BUSINESS_E164` 填当前通道的商家号码。

## 网页与聊天文案

| 网页场景 | 英文文案 |
| --- | --- |
| 预填消息 | `Activate WhatsApp updates for order #N. Code: XXXX-XXXX-XXXX-XXXX` |
| 待验证 | `Get order updates on WhatsApp`，`Open WhatsApp`，`Your code: XXXX-XXXX-XXXX-XXXX`，`This code expires in 24 hours. Send the prefilled message without editing the code.` |
| 二维码 | `QR code to open WhatsApp`，`Scan with your phone to open WhatsApp` |
| 已过期 | `This code has expired.`，`Get a new code` |
| 待改绑 | `Your WhatsApp number {maskedSender} differs from checkout number {maskedCheckout}. Use this WhatsApp number for order updates?`，`Confirm`，`Cancel` |
| 已验证 | `WhatsApp updates are on for {masked}. You can now check your order status on WhatsApp.` |
| 请求失败 | `We couldn't set up WhatsApp updates right now. Please refresh the page to try again.` |

| 聊天结果 | 英文回执 |
| --- | --- |
| `verified` | `Your number is confirmed! WhatsApp updates and self-service lookup are now enabled for order #N, and your order confirmation will arrive shortly. You can reply with your order number (e.g. #N) anytime to check its status.` |
| `already_verified` | `Order #N is already linked to this number. No further verification is needed.` |
| `mismatch_pending` | `Verification received. This WhatsApp number differs from the phone number entered at checkout. Please return to the order confirmation page to confirm whether to use this number for updates.` |
| `expired` | `This verification code has expired. Please return to the order confirmation page to refresh and resend.` |
| `invalid` | `This verification code is invalid or has already been used. Please return to the order confirmation page to get a new code.` |
| `error` | `Unable to complete verification right now. Please resend the same message in a moment.` |

## 兼容影响与验收

历史订单和待激活订单不再具备自助查单资格。勾选通知的订单要激活后才入队。补扫保持 `createdAt` 响应字段与游标参数，取值语义改为激活时间。实际发信通道沿用队列的通道选择规则。

| 验证层 | 场景 |
| --- | --- |
| HL 自动化 | 口令编码、重签作废、签名与许可、过期、并发前置行锁、消费各分支、改绑接受和取消、敏感字段过滤、旧单排除、补扫游标和微秒 |
| WhatsApp 自动化 | 口令不进入分类、静音、限频、发信身份、上游错误、重复确认入队、入站口令脱敏和清理 |
| 真实 HL 与模拟网关 | 商城结账、签发与入站、激活后的查单、模拟确认发送与送达，以及未勾选通知控制单 |
| Web 构建与静态检查 | Next.js 生产构建，新增可见文案为英文，日志不输出口令 |

真机待验 ACT-01、ACT-02、ACT-03。恢复对应通道和两部获授权测试手机后，验证 Meta、Evolution 各自的同号激活、手机实收和查单，以及异号改绑后一号可查、另一号被拒。 [统一验收台账](../v1%20P0%20验收台账.md#正式环境待核对)
