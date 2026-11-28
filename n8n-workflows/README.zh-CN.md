> **语言：** [English](README.md) | **简体中文**

# n8n 查单工作流

`order-lookup.json` 面向 n8n **2.48.7**，入口为私网 `POST /webhook/wa-order-lookup`。只接受 `{taskId, text, taskToken}`，响应仅有 `intent`。Webhook 必须由私网入口限制来源，不能公开暴露。

## 配置与导入

1. 导入 `order-lookup.json`。在“分类请求”节点填写可信私网分类代理的 OpenAI Chat Completions 兼容 URL，并按代理配置调整请求中的 `model`。模型凭据保存在分类代理。在“受限查单工具”节点填写 WhatsApp 私有 API 的固定地址，例如 `http://whatsapp:9012/internal/ai/order-lookups`。
2. 在 n8n 中创建 Header Auth 凭据，Header Name 填 `Authorization`，Header Value 填 `Bearer ` 加上与 WhatsApp 服务相同的 `WA_N8N_WEBHOOK_TOKEN`。在“接收任务”节点选择该凭据。导出文件只包含凭据 ID 占位符。
3. 保存并发布工作流。将 WhatsApp 的 `WA_N8N_WEBHOOK_URL` 指向生产路径 `/webhook/wa-order-lookup`。编辑器监听调试时使用 `/webhook-test/wa-order-lookup`。
4. 分类代理接收 `{model, temperature, messages}`，其中 `messages` 只有固定分类提示与客户 `text`，应返回 `choices[0].message.content` 为 JSON 字符串，例如 `{"intent":"lookup_order"}`。只允许三个意图；格式错误、模型 HTTP 异常或工具 HTTP 异常会使执行失败，由 WhatsApp 服务固定转人工。代理应限制请求日志、超时和访问权限。

查单工具请求固定发往 WhatsApp 私有 API，两条工作流 HTTP 请求都禁用重定向。Bearer 凭据取自当前任务，正文仅含十进制 `orderNumber`。工具的 `matched`、`unavailable`、`error` 均由工作流统一返回 `lookup_order` 意图，主服务根据持久化的任务摘要生成回复或转人工。数字须紧跟 `#`、`order`、`order number`、`订单`、`订单号` 或 `单号`。多个候选或没有明确标记时询问订单号，越界或零时转人工。

模型返回 `lookup_order` 或 `ask_order_number` 时，工作流都复核正文中的订单号。有且仅有一个有效单号时调用受限查单工具，例如 `Could you tell me where order #123 is?` 提取 `123`。`handoff` 直接返回接管意图。

工作流关闭成功和错误执行数据持久化；还需在部署层关闭可能记录请求正文和 Authorization 的反向代理、分类代理和 HTTP 日志，并限制 n8n 管理界面权限。手工调试时 n8n 编辑器可能保留执行数据，请只使用虚构数据并按部署策略清除。

## 本地逻辑检查

在项目根目录运行 `node --test n8n-workflows/order-lookup.test.cjs`。生成器 `generate.cjs` 仅用于维护导出 JSON，修改生成器后执行 `node n8n-workflows/generate.cjs` 再运行测试。此检查不替代在锁定版 n8n 中导入、发布及以模拟分类服务和工具端点运行的集成验证。

## 模拟分类器

执行 `node n8n-workflows/mock-classifier.cjs`，默认监听 `127.0.0.1:19043/v1/chat/completions`，可用 `MOCK_CLASSIFIER_PORT` 更改端口。文本含退款、投诉、人工或客服等词时返回 `handoff`，包含明确订单号时返回 `lookup_order`，其他返回 `ask_order_number`。文本包含 `[mock-fail]` 时返回 HTTP 503。双通道实测及复跑方式见 [阶段 4 验收记录](../docs/stage4/验收记录.md)。
