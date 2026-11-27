export const metaWebhookSample = {
  object: "whatsapp_business_account",
  entry: [{ id: "business", changes: [{ field: "messages", value: {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "60111111111", phone_number_id: "100000000000001" },
    messages: [
      { from: "60123456789", id: "wamid.inbound1", timestamp: "1700000000", type: "text", text: { body: "订单在哪里？" } },
      { from: "60123456789", id: "wamid.inbound2", timestamp: "1700000001", type: "text", text: { body: "谢谢" } },
    ],
    statuses: [{ id: "wamid.outbound", status: "delivered", timestamp: "1700000002", biz_opaque_callback_data: "550e8400-e29b-41d4-a716-446655440000" }],
  } }] }],
};
