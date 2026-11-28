> **语言：** [English](validation.md) | **简体中文**

# HL 广告扩展验收

## 已验证

- 本地测试覆盖 Webhook 原文签名、事件去重、转化重试、Banner、ROI、只读 MCP 和审批流程。
- 模拟 CTWA 归因已验证号码激活后释放同一事件的唯一转化，并核对无重复网站转化。
- 隔离 Meta 测试资产上已验证网站 CAPI Test Events、网站事件送达、Marketing API 只读查询及获授权的广告组日预算变更。
- Linux 容器与隔离 HTTPS Tunnel 已验证启动、Banner 跨域、签名 Webhook 和管理端访问控制。

## 待验证

- 使用获授权的真实 CTWA 测试广告完成点击、下单及 WhatsApp 同号激活，核对唯一的业务消息转化。
- 使用获授权的已发布测试广告验证真实暂停及状态读回。审批机制已用模拟服务验证。

在本目录运行 `npm ci`、`npm run typecheck` 和 `npm test` 可复跑本地验证。在线测试所需令牌、数据集和广告资产由部署环境单独提供。 [广告扩展说明（English）](../README.md)
