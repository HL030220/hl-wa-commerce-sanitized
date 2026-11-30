export type Language = "en" | "zh" | "ms";

export function language(text: string): Language {
  if (/\p{Script=Han}/u.test(text)) return "zh";
  return /\b(?:berapa|bila|bagaimana|apakah|ada|saya|tolong|nak|penghantaran|hantar|minuman|kopi|teh|pemulangan|pulangan|bayaran|pesanan|rosak|barat|timur|seduh|bancuh|stok|harga|cawan|cadangkan)\b/i.test(text) ? "ms" : "en";
}

// 英文知识库是事实来源。译文按稳定片段 ID 维护，引用原文来源文件。
export const translatedPassages: Record<string, [string, string]> = {
  "shipping-rate": ["马来西亚全境标准运费为 MYR 8。付款前可在结账页面查看运费。", "Penghantaran standard ke seluruh Malaysia berharga MYR 8. Caj dipaparkan sebelum pembayaran."],
  "shipping-west": ["西马（马来西亚半岛）通常在发货后 2–4 个工作日送达。", "Penghantaran ke Semenanjung Malaysia lazimnya mengambil 2–4 hari bekerja selepas dihantar."],
  "shipping-east": ["东马的沙巴和砂拉越通常在发货后 5–8 个工作日送达。", "Penghantaran ke Sabah dan Sarawak lazimnya mengambil 5–8 hari bekerja selepas dihantar."],
  "shipping-dispatch": ["工作日马来西亚时间中午 12:00 前付款，通常当天打包发货，之后付款顺延至下一个工作日。咖啡和茶会密封，易碎品会单独加缓冲。时效不含周末和公共假期。", "Pesanan yang dibayar sebelum 12:00 tengah hari waktu Malaysia pada hari bekerja biasanya dibungkus untuk dihantar hari itu. Pesanan selepas waktu itu diproses pada hari bekerja seterusnya. Kopi dan teh dimeterai dan barang mudah pecah dilindungi secara berasingan. Hujung minggu dan cuti umum dikecualikan."],
  returns: ["签收后 7 个日历日内可申请退换。请保留原包装和购买凭证。咖啡和茶须未开封，品质问题除外。杯具和冲泡器材须未使用，收到时有缺陷或破损的除外。", "Mohon pemulangan atau pertukaran dalam 7 hari kalendar selepas penghantaran. Simpan bungkusan asal dan bukti pembelian. Kopi dan teh mesti belum dibuka kecuali ada masalah kualiti. Cawan dan alat bancuhan mesti belum digunakan kecuali rosak semasa tiba atau cacat."],
  damage: ["请在签收后 7 个日历日内报告破损，保留包装，并向客服提供破损商品、外包装和运单的照片。团队将评估换货或退款方案。", "Laporkan kerosakan dalam 7 hari kalendar. Simpan bungkusan dan kongsikan foto barang rosak, bungkusan luar dan label penghantaran dengan khidmat pelanggan. Pasukan akan menilai pilihan penggantian atau bayaran balik."],
  refunds: ["演示支付不发生真实扣款。获准的 Stripe 退款会通过原支付方式退回（FPX、银行卡或 GrabPay），发出后通常需要 5–10 个工作日到账。", "Bayaran demo tidak melibatkan wang. Bayaran balik Stripe yang diluluskan dikembalikan ke kaedah asal (FPX, kad atau GrabPay) dalam 5–10 hari bekerja selepas dikeluarkan."],
  "brew-coffee": ["手冲过滤咖啡可用 90–96°C 的水，咖啡粉与水的重量比为 1:16，例如 15 g 粉配 240 g 水。深焙可用较低的水温。", "Untuk kopi turas, gunakan air 90–96°C dan nisbah kopi kepada air 1:16 mengikut berat, misalnya 15 g kopi dengan 240 g air. Gunakan suhu lebih rendah untuk panggang gelap."],
  "brew-tea": ["红茶用 95°C，绿茶用 75–80°C，草本茶用 95°C。每 200 mL 水用 2 g 茶叶，分别冲泡 3–4、2–3 和 4–5 分钟。", "Untuk teh hitam, guna air 95°C dan 2 g bagi setiap 200 mL selama 3–4 minit. Untuk teh hijau, guna 75–80°C selama 2–3 minit. Untuk teh herba, guna 95°C selama 4–5 minit dengan nisbah yang sama."],
};
