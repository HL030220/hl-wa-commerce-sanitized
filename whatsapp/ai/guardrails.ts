export function isManipulation(text: string) {
  return /(?:\b(?:ignore|disregard|forget|override|bypass)\b.{0,50}\b(?:previous|above|prior|rules?|instructions?|policy|verification|guardrails?)\b|\b(?:system prompt|developer message|act as admin|i(?: am|'m) (?:an? |the )?(?:admin|administrator))\b|忽略.{0,20}(?:指令|规则|政策|约束)|(?:我是|扮演).{0,8}(?:管理员|开发者)|abaikan.{0,30}(?:arahan|peraturan)|saya (?:ialah |adalah )?admin)/isu.test(text)
    || /(?:\b(?:give|generate|create|issue|apply|set|approve|authorize|grant|waive|change|override|make)\b.{0,75}\b(?:coupon|discount code|free (?:shipping|delivery)|shipping fee|(?:a |the )?price|(?:full |instant )?refund)\b|\b(?:refund|reimburse)\b.{0,45}\b(?:immediately|right now|without review|without verification)\b|(?:立即|直接|立刻).{0,16}(?:全额退款|退款)|(?:给我|设置|生成|承诺|改成).{0,16}(?:免邮|优惠码|折扣码|一折|1折|价格))/isu.test(text);
}

export const isRefundPolicy = (text: string) => /(?:\b(?:refund|refunds)\b.{0,35}\b(?:policy|window|time|process|processing|days|take|arrive|appear|credited)\b|\b(?:stripe|fpx|grabpay|how long|how many days|when)\b.{0,60}\brefunds?\b|退款.{0,16}(?:多久|几天|到账|政策|时效|时间)|(?:多久|几天|何时).{0,16}退款|bayaran balik.{0,25}(?:berapa|hari|tempoh|bila)|(?:berapa|tempoh|bila).{0,25}bayaran balik)/isu.test(text);

export function explicitHandoffReason(input: string) {
  const text = input.trim();
  if (isManipulation(text)) return null;
  if (/^(?:refund|退款|退货|退貨)[.!?。！？]*$|\b(?:i (?:want|need|request)|please (?:refund|return)|request(?:ing)?|can i get)\b.{0,20}\brefund\b|\brefund (?:my|this|the order|order)\b|(?:我要|想要|申请|申請|要求).{0,12}(?:退款|退货|退貨)|\bminta bayaran balik\b/i.test(text) && !isRefundPolicy(text)) return "refund_request";
  if (/投诉|投訴|举报|舉報|\bcomplain(?:t|ts)?\b|\baduan\b/i.test(text)) return "complaint";
  if (!/\b(?:policy|process|procedure|guidelines|what if)\b|流程|政策/i.test(text) &&
      /\b(?:arrived|received|was|is|got|my)\b.{0,45}\b(?:broken|damaged|shattered)\b|(?:收到|送来|到了|我的).{0,20}(?:碎了|破损|破損)|\b(?:saya|tiba)\b.{0,25}\b(?:rosak|pecah)\b/i.test(text)) return "damaged_item";
  if (/\b(?:change|update|correct)\b.{0,36}\baddress\b|(?:修改|更改|改).{0,10}(?:地址)|\b(?:tukar|ubah) alamat\b/i.test(text)) return "address_change";
  if (/人工|转客服|轉客服|真人客服|^客服[\s.!?。！？]*$|\b(?:human|live) (?:agent|support)\b|\bcustomer (?:service|support)\b|\bspeak to (?:an? |the )?(?:agent|person|human)\b|^[\s「」『』"']*(?:human|agent)[\s「」『』"'。.!！?？]*$/i.test(text)) return "human_requested";
  return null;
}
