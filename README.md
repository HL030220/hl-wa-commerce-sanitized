# HL · WhatsApp 商城演示

阶段 1 提供马来西亚商城、测试结账和 HL 后台。HL 电商服务复用开源框架的商品、库存、购物车、配送、系统支付和订单流程。项目实现 Next.js 商城界面、MYR 种子数据，以及结账时手机号和 WhatsApp 订单通知许可的校验与保存。阶段 2 增加 Meta Cloud API 和 Evolution API 适配器及持久化 Webhook。阶段 3 将商城订单事件、漏单补扫和订单确认发送接入持久队列，并提供查询、核对和补发接口。阶段 4 实现安全查单、人工接管与客服操作。

## 交付与验收指南

- [空库启动、环境配置、通道切换与排障](docs/stage5/启动与排障.md)
- [失败与未知结果核对、补发步骤](docs/stage5/补发步骤.md)
- [两分钟演示脚本](docs/stage5/两分钟演示脚本.md)
- [v1 P0 验收台账](<v1 P0 验收台账.md>) · [阶段 5 验收记录与故障复跑](docs/stage5/验收记录.md) · [独立复现记录](docs/stage5/独立复现.md) · [开发进度](开发进度.md)

阶段 5 的当前验收状态见台账。完整查单及真实通道需单独配置 n8n、分类服务和网关。

## 公网部署

以本仓的固定提交为部署版本。Compose 默认将应用端口绑定到本机回环地址。在 Linux 主机上配置 HTTPS 反向代理，暴露商城及实际启用的供应商回调，其他端口保留在本机或私网。 [Docker Compose 生产部署](https://docs.docker.com/compose/how-tos/production/)

| 入口 | 部署配置 |
| --- | --- |
| 商城 | 将商城域名代理到本机端口 `3000`，设置 `HL_LOCAL_HTTP=false`，按实际 HTTPS 来源调整 `STORE_CORS`、`ADMIN_CORS` 和 `AUTH_CORS`。反向代理应覆盖转发协议和主机头。 |
| Stripe | 仅在启用 Stripe 时对外代理 `/hooks/payment/stripe_stripe` 到本机端口 `9000`。 |
| Meta | 仅在启用 Meta 时对外代理 `/webhooks/whatsapp/meta` 到本机端口 `9010`，保留原始请求体。 |
| 管理及基础设施 | HL 后台、WhatsApp 客服台、Evolution 回调、n8n、PostgreSQL 和 Redis 通过本机、私网或受控访问入口连接。 |

从 `.env.example` 派生服务器专用配置，使用服务器环境或密钥管理服务注入生产凭据。先用 Stripe 沙盒和授权测试号码核对结账、回调、对账及通知。默认启动脚本会运行演示种子，正式销售前根据实际商品、配送和生产支付配置调整种子及部署流程。

## 本地启动

升级已有部署时，将外部配置更新为 `HL_LOCAL_HTTP`、`HL_BACKEND_URL` 和 `HL_PUBLISHABLE_KEY`，沿用原值，再重建并重启商城和后台。由于后台入口 `index.html` 在服务启动时载入内存，仅替换运行容器内的静态文件不会生效，必须通过重建或重启 `commerce` 容器加载新构建产物。已有生产库日常重启或仅更新界面时，建议在 `.env` 中设置 `HL_RUN_MIGRATIONS=false` 与 `HL_RUN_SEED=false`，避免每次启动重复执行迁移和演示种子；确需变更表结构或演示数据时再显式执行一次性命令。后台启动时若启用演示种子会自动更新框架默认的店铺名称。

准备支持 Linux 容器的 Docker 和 Docker Compose。在项目根目录用 PowerShell 7 生成本地配置。首次生成后保留 `.env`，使数据库密码和结账签名密钥在重启后保持一致。

```powershell
if (-not (Test-Path .env)) {
    $localConfig = Get-Content -Raw .env.example
    foreach ($name in 'POSTGRES_PASSWORD', 'JWT_SECRET', 'COOKIE_SECRET', 'STOREFRONT_SESSION_SECRET', 'CHECKOUT_SIGNING_SECRET') {
        $secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
        $localConfig = $localConfig -replace "(?m)^$name=\r?$", "$name=$secret"
    }
    Set-Content -LiteralPath .env -Value $localConfig -Encoding utf8
}
docker compose up --build -d --wait
```

每个新数据库创建一次后台账号。执行时将示例密码替换成自己的本地密码。

```powershell
docker compose exec commerce npm --prefix /app run hl -- --built user -e admin@example.test -p '<替换为本地后台密码>'
```

浏览器访问 [商城](http://localhost:3000) 和 [HL 后台](http://localhost:9000/app)。启动时会自动执行数据库迁移和演示种子。Next.js 服务通过内部地址读取 Store API，发布密钥由种子通过共享卷提供。若需查看启动失败原因，使用 `docker compose ps` 和 `docker compose logs commerce storefront`。本地停止服务用 `docker compose down`，数据以 Compose 命名卷保存。

### 使用本机进程启动

也可以在已启动 PostgreSQL 和 Redis 的环境里直接运行应用。在 HL 的 PowerShell 会话设置 `DATABASE_URL`、`REDIS_URL`、`JWT_SECRET`、`COOKIE_SECRET` 和 `CHECKOUT_SIGNING_SECRET`。使用独立的空数据库，结账签名密钥至少 32 个字符。以下命令从项目根目录开始运行。

```powershell
$env:STOREFRONT_KEY_FILE = Join-Path ([System.IO.Path]::GetTempPath()) 'wa-commerce-demo-key'
$env:HL_LOCAL_HTTP = 'true'
$env:ADMIN_CORS = 'http://localhost:9000,http://127.0.0.1:9000'
$env:AUTH_CORS = $env:ADMIN_CORS
Set-Location commerce
npm ci --include=dev
npm run build
$env:NODE_ENV = 'production'
npm run hl -- --built db:migrate
npm run hl -- --built seed
npm run hl -- --built user -e admin@example.test -p '<替换为本地后台密码>'
npm run hl -- --built start --host 127.0.0.1
```

在第二个 PowerShell 会话从项目根目录启动商城。设置 `STOREFRONT_SESSION_SECRET`（至少 32 个字符；留空时可回退读取长度不小于 32 字符的 `COOKIE_SECRET`）与 `HL_LOCAL_HTTP`。

```powershell
$env:STOREFRONT_KEY_FILE = Join-Path ([System.IO.Path]::GetTempPath()) 'wa-commerce-demo-key'
$env:HL_BACKEND_URL = 'http://127.0.0.1:9000'
$env:HL_LOCAL_HTTP = 'true'
$env:STOREFRONT_SESSION_SECRET = '<替换为至少 32 字符的随机密钥>'
Set-Location storefront
npm ci --include=dev
npm run build
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3000
```

## 阶段 1 验收

1. 在商城添加任意一个商品，进入购物车和结账。使用马来西亚配送地址、本地格式测试号码 `012-345 6789`，勾选 WhatsApp 订单通知，提交页面标记的测试支付。
2. 记下确认页的订单号。在 HL 后台的 **Orders** 打开对应订单，比较订单号与 MYR 金额。
3. 在 PostgreSQL 检查同一 `display_id` 的记录。把查询中的 `1` 换成实际单号，并核对标准化结果与许可布尔值。

```powershell
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

```sql
SELECT display_id,
       currency_code,
       metadata->>'checkout_phone_e164' = '+60123456789' AS phone_is_e164,
       metadata->'whatsapp_opt_in' AS whatsapp_opt_in
FROM "order"
WHERE display_id = 1 AND deleted_at IS NULL;
```

本地测试单使用系统测试支付，无需第三方支付凭据。未勾选通知时仍可下单，订单的 `whatsapp_opt_in` 为 JSON 布尔值 `false`。阶段 1 验收到订单字段保存为止。

### 马来西亚线上支付

默认配置 `CHECKOUT_PAYMENT_MODE=demo` 供本地演示和 P0 回归使用。需要验证线上支付时，在隔离环境设为 `stripe`，配置同一马来西亚 Stripe 商户账号的 `STRIPE_API_KEY`、`STRIPE_PUBLISHABLE_KEY` 和 `STRIPE_WEBHOOK_SECRET`，先使用测试密钥。启动时的 HL 种子脚本会将 Malaysia 地区切换到 Stripe，已有数据库也适用。独立部署时在加载配置后运行 `npm run seed`。

1. 在 Stripe 商户后台检查 FPX 和 GrabPay 的可用状态。结账以 MYR 创建支付会话，Stripe 支付表单提供 FPX、信用卡或借记卡和 GrabPay。
2. 使用公开 HTTPS 地址将 Stripe 事件转发到 HL 的 `/hooks/payment/stripe_stripe`，订阅 `payment_intent.succeeded`，并把该端点的签名密钥填入 `STRIPE_WEBHOOK_SECRET`。本机沙盒可用 Stripe CLI 转发。Compose 的 9000 端口默认绑定本机。
3. 在沙盒分别验证三种方式的成功场景，以及失败重试、支付跳转后返回、买家付款后未返回商城等场景。核对 Stripe 支付结果、HL 订单号和支付状态，并验证已授权的 WhatsApp 订单确认。正式启用时使用生产密钥和对应回调的签名密钥。
4. **持续对账与异常处理闭环**：当 `CHECKOUT_PAYMENT_MODE=stripe` 时，HL 后台定时任务（默认每分钟 `STRIPE_RECONCILE_CRON=*/1 * * * *`）与结账完成实时钩子共同追踪每笔「已付款、无订单」交易（`stripe_payment_incidents`）：回调中断且会话有效时自动补齐建单至 `order_created`；库存不足、结账校验失败、重复扣款或已有退款补偿尝试时单向锁定退款轨道，使用确定性幂等键执行全额退款并退避重试直至 `refunded`，连续失败超限时进入 `manual_review` 供已认证管理员通过 `/admin/payment-reconciliation/*` 查询与处置。详见 [Stripe 支付对账与异常处理方案](docs/Stripe支付对账与异常处理方案.md)。

[FPX](https://docs.stripe.com/payments/fpx) · [GrabPay](https://docs.stripe.com/payments/grabpay) · [Stripe 支付对账与异常处理方案](docs/Stripe支付对账与异常处理方案.md)

## Optional Add-on: Ads & Attribution

广告归因默认关闭，广告服务故障与商城隔离。需要启用时，使用本仓的 `wa-commerce-ads/` 目录。将 `STOREFRONT_ORIGIN` 设为商城的 HTTPS 来源，并生成独立的 Webhook 共享密钥。 [广告扩展说明](wa-commerce-ads/README.md)

| Environment variable | Runtime value |
| --- | --- |
| `ADS_WEBHOOK_URL` | Ads service `/webhooks/orders` URL reachable from Commerce. Its presence enables storefront attribution and Meta referral capture in WhatsApp. |
| `ADS_WEBHOOK_SECRET` | Shared webhook secret. Commerce sends `X-Ads-Webhook-Secret` and `X-Ads-Signature` when configured. |
| `NEXT_PUBLIC_ADS_API_URL` | Browser-reachable `/api/banners` URL. Leave it empty when building the image and inject it when running the storefront container. The server reads it at runtime. The homepage requests `placement=home_top` and expects `image_url`, `alt`, and optional `link_url`, or HTTP `204` for an empty placement. |

Set the variables in the root `.env` and recreate Commerce and the storefront. Recreate the `whatsapp` service too if the profile is enabled. For native deployments, set the webhook URL and secret in Commerce, the webhook URL and Banner API URL in the storefront, and the webhook URL in WhatsApp. Use the same `WA_PROVIDER` setting in Commerce and WhatsApp. To unplug the service, clear the three advertising values and restart the same processes.

Attribution uses the **storefront-side last click**. The browser session keeps the latest visit with attribution parameters. The first millisecond timestamp for the current `fbclid` is reused on repeat visits with that ID. Orders persist the attribution in `metadata.attribution`. `total` is in the order currency's major unit and `items_count` sums line quantities. The optional phone hash uses SHA-256 of the E.164 digits, encoded as lowercase hex. Plaintext phone, email and address fields are excluded from the payload.

Website events optionally carry `order.client_user_agent`. The storefront server reads the checkout request header, removes non-printable characters and limits the value to 512 ASCII characters. Meta Cloud API advertising referrals come from signed inbound messages for the same account and sender as the verified activation. Commerce adds `ctwa_clid` and `source_id` to order attribution and uses the verified WhatsApp phone hash for that Purchase. Meta activation can resolve the initial `order.ctwa_status: "pending"` to `"resolved"` under the same event ID. Update the ads receiver before deploying this version of Commerce so it can validate the additional v1 fields.

```json
{
  "schema_version": 1,
  "event": "order.placed",
  "event_id": "order.placed:order_example",
  "timestamp": "2026-11-27T00:00:00.000Z",
  "order": {
    "id": "order_example",
    "display_id": 1024,
    "currency_code": "myr",
    "total": 33,
    "items_count": 2,
    "client_user_agent": "ExampleBrowser/1.0",
    "attribution": {"utm_source":"meta","utm_campaign":"cny","fbclid":"example","fbclid_ts":"1795737600000"}
  },
  "customer": {"phone_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
}
```

`X-Ads-Signature` uses `t=<Unix seconds>,v1=<lowercase HMAC-SHA256 hex>`. The HMAC key is the shared secret and its input is `t + "." + rawBody`, using the exact serialized body sent over HTTP. The receiver can deduplicate by `event_id`.

Commerce logs a warning on delivery failure and continues order processing. The webhook times out after three seconds and is attempted once. The Banner API times out after 1.5 seconds, at which point the placement stays hidden. Tests cover disabled configuration, payload privacy and signatures, and independent WhatsApp processing during HTTP errors and timeouts. [Commerce tests](commerce/tests/order-placed-ads.test.cjs) · [Storefront tests](storefront/tests/bff-security.test.mts) · [Order and WhatsApp smoke test](whatsapp/tests/commerce-e2e.ts)

## 商城 BFF 与 Store API 契约

浏览器只访问 Next.js 同源无 ID 语义路由（`/api/*`），客户端不保存或传输 `cart_id`、`payment_collection_id` 与 `order_id`。BFF 使用 `STOREFRONT_SESSION_SECRET`（未显式配置时回退读取长度 `>= 32` 的 `COOKIE_SECRET`）经 HKDF-SHA256 派生独立密钥，以 `AES-256-GCM`（绑定 Cookie 名作为 AAD）管理 `HttpOnly; SameSite=Lax; Path=/api` 会话 Cookie `sf_cart` 与 `sf_wa_act`，并在所有写接口执行同源与 JSON `Content-Type` 守卫。HL Store API 在内网同时校验 `x-publishable-api-key` 与每车独立密钥 `X-Cart-Secret`（激活接口校验 `X-Order-Activation-Secret`），并剥离收货人 PII、保留 metadata 与 `payment_sessions.data`。

| 阶段 | BFF 路由 | 内网 HL 路径与凭据 |
| --- | --- | --- |
| 商品 | `GET /api/catalog` | 服务端查马来西亚 MYR 区域后请求 `GET /store/products?region_id=…&fields=+variants.calculated_price` |
| 支付配置 | `GET /api/checkout/config` | `GET /store/checkout-payment` |
| 购物车 | `GET /api/cart`、`POST /api/cart/items`、`PATCH/DELETE /api/cart/items/[itemId]` | 首次加购调 `POST /store/carts` 取响应头 `x-cart-secret` 种下 `sf_cart`；后续带 `X-Cart-Secret` 访问 `/store/carts/:id*`，仅返回脱敏 `PublicCartDTO` |
| 结账资料与运费 | `POST /api/checkout/details` | 带 `X-Cart-Secret` 调 `POST /store/carts/:id/checkout-details` 与 `GET /store/shipping-options?cart_id=…` |
| 支付会话 | `POST /api/checkout/payment-session` | 带 `X-Cart-Secret` 绑定配送方式、确保支付集合并创建 `pp_system_default` 或 `pp_stripe_stripe` 会话（Stripe 模式仅返回单次 `clientSecret`） |
| 完成订单 | `POST /api/checkout/complete` | 带 `X-Cart-Secret` 调 `POST /store/carts/:id/complete`，首次成单收口锁定 `wa_browser_secret_hash` 并通过响应头 `x-wa-activation-secret` 轮换为 `sf_wa_act` Cookie、清除 `sf_cart` |
| 号码激活 | `GET/POST /api/order/wa-activation`、`POST /api/order/wa-activation/confirm` | 持 `sf_wa_act` 附带 `X-Order-Activation-Secret` 转发至 `/store/carts/:id/wa-activation*` |

手机号可用马来西亚本地写法或带 `+` 的国际格式，后端保存 E.164 `checkout_phone_e164` 和 JSON 布尔值 `whatsapp_opt_in` 到订单元数据。后端在完成购物车时校验与购物车绑定的签名及手机号，确保字段由结账接口产生。账单地址沿用配送地址。

### WhatsApp 号码激活

在根目录 `.env` 设置 `WHATSAPP_BUSINESS_E164`，填写当前通道的商家号码。原生启动 HL 时也需向该进程注入此变量。切换通道时同步更新号码。

勾选通知后照常结账。订单成功页凭 `sf_wa_act` 激活会话获取 **Open WhatsApp** 链接、桌面二维码和 24 小时口令。买家需用本人的 WhatsApp 发送预填消息。发信号码与结账号码一致时立即激活，异号时回到同一浏览器的成功页确认改绑。确认消息在激活后入队，自助查单也只接受已激活号码。仅有结账号码的历史订单无法自助查单。 [号码激活方案](docs/WhatsApp号码激活方案.md)

从根目录运行本地回归。WhatsApp 测试需要设置隔离的 `WA_TEST_DATABASE_URL` 和 `WA_TEST_REDIS_URL`。两个端到端脚本还需要运行 HL 和商城，并使用模拟网关和测试凭据。

```powershell
Push-Location commerce
node -r ts-node/register --test tests/order-lookups.test.cjs tests/wa-confirmation.test.cjs tests/checkout-payment.test.cjs tests/wa-activation.test.cjs tests/cart-ownership.test.cjs tests/stripe-reconciliation.test.cjs
npx tsc --noEmit
Pop-Location
npm --prefix whatsapp run typecheck
npm --prefix whatsapp test
npm --prefix storefront test
npm --prefix storefront run build
node whatsapp/tests/commerce-e2e.ts
node whatsapp/tests/inbound-e2e.ts
```

## WhatsApp 服务

使用 Node.js 24.12.0、PostgreSQL 和 Redis。按根目录 `.env.example` 配置 `WA_DATABASE_URL`、`WA_REDIS_URL` 与所选通道。根目录 `.env` 由 WhatsApp 服务启动和迁移命令读取，进程环境变量优先。通道配置齐全时同时监听两个 Webhook，订单通知与管理 API 通过单独的私有端口提供，默认是 `127.0.0.1:9012`。

生成两份不同的随机令牌，分别填入 `WA_INTERNAL_TOKEN` 和 `COMMERCE_INTERNAL_TOKEN`，HL 与 WhatsApp 两个进程使用相同的对应值。本机运行时，在 HL 进程设置 `WHATSAPP_INTERNAL_URL=http://127.0.0.1:9012`，WhatsApp 的 `COMMERCE_INTERNAL_URL` 指向 HL。启动监听器之前，WhatsApp 会初始化补扫起点。若需从部署前的确切时间补扫，在首次启动前设置 `WA_RECONCILE_FROM` 为 UTC ISO 时间。

```powershell
npm ci --prefix whatsapp
npm --prefix whatsapp run db:migrate
npm --prefix whatsapp start
```

使用 Compose 时，在根目录 `.env` 填好通道与内部令牌，并将 `WHATSAPP_COMPOSE_URL` 设为 `http://whatsapp:9012`。执行 `docker compose --profile whatsapp up --build -d --wait`，Compose 会初始化 WhatsApp 数据表，并映射三个端口到本机回环地址。公网代理仅转发 Meta Webhook 路径。Evolution 容器从私有网络访问其 Webhook。

| 通道 | Webhook | 测试准备 |
| --- | --- | --- |
| Meta Cloud API | `GET/POST /webhooks/whatsapp/meta`，默认 `127.0.0.1:9010` | 配置 Meta App、App Secret、验证令牌、访问令牌和测试业务号码 ID。将该路径经公网 HTTPS 转发到 Meta 监听器，保持请求正文的原始字节，并订阅 `messages`。登记收件测试号。 |
| Evolution API v2.3.7 | `POST /webhooks/whatsapp/evolution`，默认 `127.0.0.1:9011` | 绑定专用测试号到 `WHATSAPP-BAILEYS` 实例。由 Evolution 所在私网访问此监听器。跨容器或跨主机时，把 `WA_EVOLUTION_WEBHOOK_HOST` 配成 Evolution 可达的私网接口。 |

Meta 订单确认模板按一个正文位置参数配置，`{{1}}` 为订单号，例如 `Your order #{{1}} is confirmed. Thank you for your purchase.`。把供应商批准的模板名称和语言写入 `WA_META_ORDER_TEMPLATE_NAME` 与 `WA_META_ORDER_TEMPLATE_LANGUAGE`（例如 `en` 或 `en_US`）。用收件测试号向业务号码发送一条新消息，核对已验签入站记录的 `occurredAt`，随后在 24 小时窗口内验证文本。再发送包含演示订单号的模板，在手机核对订单号，并用 WAMID 和回传的尝试 ID 核对状态。 [Meta Webhook 验证](https://developers.facebook.com/docs/graph-api/webhooks/getting-started) · [Meta 发送接口](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api) · [Meta 状态回执](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status/)

HL 英文订单确认模板命名为 `hl_order_confirmation_en`，语言为 `en_US`，类别为实用型，正文为 `Your HL order #{{1}} is confirmed. Thank you for your purchase.`。发送环境在 Meta 批准后设置对应的模板名和语言。审核期间可继续使用已经获批的模板。号码验证提示由应用发送，使用自己的文案。

Evolution 使用实例 API 密钥调用 `POST /webhook/set/{instance}`，请求体按下例配置。将地址换成 Evolution 可以访问的私网地址，并注入独立的 `WA_EVOLUTION_WEBHOOK_SECRET`。从测试手机验证入站，再发送普通文本和含订单号的固定确认文案，用响应的 `key.id`、同一实例的回执和手机收件互相核对。 [Evolution v2.3.7 Webhook 配置](https://github.com/evolution-foundation/evolution-api/blob/2.3.7/src/api/integrations/event/webhook/webhook.schema.ts) · [Evolution 文本发送](https://github.com/evolution-foundation/docs-evolution/blob/main/v2/api-reference/message-controller/send-text.mdx)

```json
{
  "webhook": {
    "enabled": true,
    "url": "http://whatsapp-private:9011/webhooks/whatsapp/evolution",
    "headers": { "x-wa-webhook-secret": "<独立的 Webhook 密钥>" },
    "byEvents": false,
    "base64": false,
    "events": ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE"]
  }
}
```

从项目根目录用以下命令实测。把 `WA_TEST_TO_E164` 换成已登记的测试收件号。普通文本实测使用 `text`，Meta 还需把 `WA_TEST_LAST_INBOUND_AT` 设置为同一号码已验签新消息的 UTC 时间。订单确认实测使用 `order_confirmation`，把 `WA_TEST_ORDER_NUMBER` 换成实际演示订单号。进程中的 `WA_PROVIDER` 可覆盖 `.env`，用于切换实测通道。

```powershell
$env:WA_TEST_TO_E164 = '<测试收件号的 E.164 号码>'
$env:WA_TEST_MESSAGE_KIND = 'order_confirmation'
$env:WA_TEST_ORDER_NUMBER = '<演示订单号>'
@'
import { randomUUID } from "node:crypto";
import { createProviderRegistry } from "./whatsapp/providers/factory.ts";
const provider = createProviderRegistry().active;
const message = process.env.WA_TEST_MESSAGE_KIND === "text"
  ? { type: "text", text: "WhatsApp channel test" }
  : { type: "order_confirmation", orderNumber: process.env.WA_TEST_ORDER_NUMBER };
const attemptId = randomUUID();
const result = await provider.send({
  accountId: provider.accountId,
  toE164: process.env.WA_TEST_TO_E164,
  message,
  attemptId,
  lastCustomerMessageAt: process.env.WA_TEST_LAST_INBOUND_AT,
});
console.log({ provider: provider.provider, attemptId, ...result });
if (result.status !== "accepted") process.exitCode = 1;
'@ | node --env-file=.env --input-type=module
```

发送返回 `accepted` 后核对状态回执和手机收件。切换 `WA_PROVIDER` 时保留原通道完整配置和监听入口，便于继续接收原通道回执。新订单使用当前通道，已有任务按持久化的通道和账号发送。同单重推和补扫共享原任务。

### 阶段 3 管理和故障恢复

将 `WA_ADMIN_OPERATORS_JSON` 配置为 JSON 数组。每个操作员都使用独立随机令牌，至少 32 字符。只配置令牌的既有私网部署可以直接通过 `Authorization: Bearer <令牌>` 访问私有端口。为每个客服操作员配置密码哈希后，管理 API 仅接受完成两步登录后签发的会话。

```json
[{"id":"demo-operator","token":"<该操作员的独立随机令牌>","permissions":["notifications:read","notifications:write"]}]
```

| 操作 | 路径及请求 |
| --- | --- |
| 列表 | `GET /admin/whatsapp/notifications`，可用 `status`、`provider`、`orderRef`、`from`、`to`、`limit` 和 `offset` 筛选。日期区间包含起点，排除终点。 |
| 详情 | `GET /admin/whatsapp/notifications/{id}`，读取尝试、网关消息 ID、状态历史和审计。 |
| 补发 | `POST /admin/whatsapp/notifications/{id}/retry`，JSON 为 `{"reason":"已修复模板配置"}`。只有允许补发的失败任务可进入下一周期。 |
| 核对 | `POST /admin/whatsapp/notifications/{id}/resolve`，提交 `reason`、`outcome` 和 `evidence`。结论可为 `accepted`、`delivered`、`not_sent` 或 `not_delivered`。 |

管理写请求需带 `Idempotency-Key`。同一操作员对同一任务和动作重推相同请求时返回首次结果。对状态为 `unknown` 的任务，先从详情取 `active_attempt_id`，再从供应商记录核对。证据字段为 `source`、可追溯记录 `reference`、`attemptId` 和按结论需要的 `providerMessageId`。用 `gateway_record` 提交网关记录，或以 `recipient_verification` 记录已核实的手机送达。核对由授权操作员完成，服务校验状态、证据字段及已有消息 ID，并将结论和证据与状态更新一同保存。回执未出现时保留 `unknown`。确认未发送或最终未送达并完成核对后，才可调用补发。

### 阶段 3 本地模拟验收

在专用测试数据库和 Redis 上执行下列命令。设置 `WA_TEST_DATABASE_URL` 与 `WA_TEST_REDIS_URL`，队列集成会创建独立测试 schema。测试使用两个真实适配器向本机模拟网关发请求，并统计网关实际收到的 HTTP 次数。

```powershell
npm --prefix whatsapp run typecheck
npm --prefix whatsapp test
```

端到端验收使用实际运行的 HL 与 Next.js。将测试 HL 的 `WHATSAPP_INTERNAL_URL` 指向 `http://127.0.0.1:19012`，由验收脚本启动测试事件代理。默认 HL 地址为 `http://127.0.0.1:19000`，商城为 `http://127.0.0.1:13000`，可用 `WA_TEST_COMMERCE_URL`、`WA_TEST_STOREFRONT_URL` 覆盖。设置测试服务令牌和后台账号 `WA_TEST_ADMIN_EMAIL`、`WA_TEST_ADMIN_PASSWORD`。`commerce-e2e.ts` 在两个通道分别完成测试支付、口令签发、签名入站激活、查单和模拟确认送达，并检查未勾选的控制单。`inbound-e2e.ts` 在签名入站激活后复验查单、人工接管及恢复，需额外设置 `WA_TEST_N8N_TOKEN`。 [开发进度](开发进度.md)

### 阶段 4 查单与人工接管

客户只发送 `hello`、`hi` 等常见问候时，WhatsApp 服务回复英文欢迎语，并提供输入订单号和联系人工的方式。服务直接识别 `where is order?`、`where is order #123` 等常见英文查单问法。已有订单号时，服务使用已认证入站的发信号码向 HL 校验该订单的激活归属。缺少订单号时，服务先追问。退款、投诉和明确要求人工的消息直接进入接管。

其他自然语言通过 n8n 分类。按工作流说明导入并发布工作流，在 WhatsApp 服务配置 `WA_N8N_WEBHOOK_URL` 和独立的 `WA_N8N_WEBHOOK_TOKEN`。分类不可用或智能查单服务异常时，对应消息转人工。 [n8n 工作流说明](n8n-workflows/README.md)

### 查单容错与自助恢复

WhatsApp 面向买家的自动回复与 Evolution 订单确认文案统一使用英文（入站仍兼容中文、英文和常见马来文关键词）。订单不存在、未激活和号码不匹配时均收到相同的英文未核验提示。前两次提示客户纠正，连续第三次转人工（客户也可随时回复 `human agent`、`agent` 或 `人工` 直接转接）。每次未匹配后的 15 分钟内仍计入连续次数，超时或成功查单后重新计数。收到欢迎语、激活成功、询问单号、纠错或切回自助的提示后，可在 15 分钟内直接回复 `#123` 或 `＃123`，由受限查单接口按已激活号码处理。

转人工后可以继续留言，也可单独回复 `0` 或 `AI` 切回自助查单。默认连续静默 30 分钟后，客户发来下一条消息时，系统关闭旧接管并继续处理当条消息。客户留言和客服回复都会更新活动时间。

| 配置 | 默认值 | 用途 |
| --- | --- | --- |
| `WA_ORDER_MISS_THRESHOLD` | `3` | 连续未核验转人工阈值，接受正整数。设为 `1` 恢复首次未核验即转人工的行为。 |
| `WA_HANDOFF_IDLE_MINUTES` | `30` | 自动恢复的静默时长，接受非负整数。设为 `0` 禁用超时恢复，客户口令和客服手动关闭仍可用。 |

本机升级时先运行 `npm --prefix whatsapp run db:migrate`，再重启 WhatsApp 服务。使用 Compose 时，按上文启动命令重新构建 WhatsApp 服务，启动时会自动迁移。

### 私有 Web 客服台

打开 WhatsApp 客服台后，先输入客服操作员 `id` 和密码，点击 `Continue`。第一步通过后，输入该操作员原有的令牌，再点击 `Verify token and sign in`。客服台与 HL 电商后台分别管理账号，HL 后台使用自己现有的管理员账号和密码。 [WhatsApp 客服台](http://127.0.0.1:9012/admin/whatsapp/ui)

在 Bash 中运行以下命令生成客服密码哈希。密码至少 15 个字符，输入时不回显。将哈希填入对应操作员的 `passwordHash` 字段，保留原 `token` 和 `permissions`。启用两步登录后，每个操作员都要配置密码哈希。在 Compose 的 `.env` 中用单引号括住整个 JSON 数组，按原样传递哈希中的 `$` 字符。重新创建 WhatsApp 服务以加载配置。

```bash
read -rsp 'WhatsApp password: ' wa_support_password
printf '\n'
printf '%s\n' "$wa_support_password" | node whatsapp/admin-auth.ts
unset wa_support_password
```

账号和密码通过后，须在 5 分钟内提交同一操作员的令牌。令牌校验只尝试一次，输错后须从第一步重新开始。两步都通过后，浏览器标签页保存 8 小时会话。点击 `Sign out` 会立即撤销会话，更换凭据或移除操作员也会使先前会话失效。客服台使用 WhatsApp 私有管理端口，公网代理应使用 HTTPS。

反向代理按路径把客服页面和客服管理接口交给 WhatsApp 服务，客服路由优先于通用电商后台路由。电商登录与管理员接口继续交给 HL。代理仅转发所需路由，并保留应用的登录和权限校验。

客服台默认每 4 秒刷新，正在输入的草稿和翻阅历史的位置会保留。点击 `Refresh` 可跳到最新消息。

- 在 `Human Handoffs` 标签页查看排队会话、消息状态和操作审计。输入回复后可按 `Enter` 或点击 `Send reply` 发送，按 `Ctrl+Enter` 换行，或点击 `Unmute & Resume AI` 关闭接管。
- 在 `Notifications & Retries` 标签页按状态查看任务。可补发的失败任务可以点击 `Retry delivery` 重新入队，未知状态须先填写核查结论和可追溯证据并提交 `Submit resolution`。权限分别由 `notifications:read` 和 `notifications:write` 控制。

客服操作员通过 `WA_ADMIN_OPERATORS_JSON` 获得 `handoffs:read` 或 `handoffs:write` 权限。两步登录启用后，使用客服会话作为 Bearer 凭据访问管理 API。写请求带 `Idempotency-Key`，重复发送相同请求会复用原结果。

| 操作 | 路径及请求 |
| --- | --- |
| 列表 | `GET /admin/whatsapp/handoffs`，默认显示打开的接管，可用 `status=open\|closed\|all`、`limit`、`offset` 筛选。 |
| 详情 | `GET /admin/whatsapp/handoffs/{id}`，查看同一会话中的消息、发送结果和操作审计。 |
| 回复 | `POST /admin/whatsapp/handoffs/{id}/reply`，JSON 为 `{"text":"Hello, let me help you with your request.","reason":"跟进客户请求"}`。返回同一发送队列中的任务 ID。 |
| 关闭 | `POST /admin/whatsapp/handoffs/{id}/close`，JSON 为 `{"reason":"已处理"}`。关闭后新消息恢复 AI 处理。 |

Meta 文本仍受 24 小时服务窗口约束。窗口关闭时，详情中的消息发送状态会显示失败及原因 `outside_customer_service_window`。收到客户新消息后，客服可提交新的回复请求。双通道本地验收见 [阶段 4 验收记录](docs/stage4/验收记录.md)。

## 固定版本

| 组件 | 版本 |
| --- | --- |
| Node.js / npm | `24.12.0` / `11.6.2` |
| HL 电商框架依赖 | `2.23.0` |
| Next.js / React | `16.4.6` / `19.2.9` |
| PostgreSQL / Redis | `17.9` / `8.10.3` |
| n8n / Evolution API / Meta Graph API | `2.48.7` / `v2.3.7` / `v26.0` |

应用依赖锁见各服务的 npm 锁文件。n8n、Evolution API 和 Meta Graph API 的版本保存在环境模板。 [Next.js 发布记录](https://github.com/vercel/next.js/releases/tag/v16.4.6) · [n8n 镜像版本](https://hub.docker.com/r/n8nio/n8n/tags?name=2.48.7) · [Evolution API 发布记录](https://github.com/evolution-foundation/evolution-api/releases/tag/2.3.7) · [Meta Graph API 版本](https://developers.facebook.com/docs/graph-api/changelog/versions/)
