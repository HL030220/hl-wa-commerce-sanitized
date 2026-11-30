import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// 使用 Node 24 内置 module.registerHooks 兼容 Next.js bundler 风格的省略后缀导入
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("node_modules")
    ) {
      const baseDir = dirname(fileURLToPath(context.parentURL));
      for (const ext of [".ts", ".tsx", ".js"]) {
        const candidate = resolvePath(baseDir, `${specifier}${ext}`);
        if (existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const { NextRequest } = await import("next/server");
const {
  buildCookieAttributes,
  CART_COOKIE_MAX_AGE,
  CART_COOKIE_NAME,
  deriveCookieKey,
  isSecureCookieEnabled,
  projectPublicCart,
  projectPublicOrderReceipt,
  resolveSessionMasterSecret,
  sealCookiePayload,
  unsealCartCookie,
  unsealWaActCookie,
  verifyMutationCsrf,
  WA_ACT_COOKIE_NAME,
} = await import("../app/lib/session-cookie.ts");
const { GET: getCart } = await import("../app/api/cart/route.ts");
const { GET: getCatalog } = await import("../app/api/catalog/route.ts");
const { POST: addCartItem } = await import("../app/api/cart/items/route.ts");
const { POST: completeCheckout } = await import("../app/api/checkout/complete/route.ts");
const { POST: saveCheckoutDetails } = await import("../app/api/checkout/details/route.ts");
const { proxy } = await import("../proxy.ts");
const { ATTRIBUTION_COOKIE, checkoutAdsAttribution, decodeAttribution } = await import("../app/lib/ads-attribution.ts");

const envBase = {
  STOREFRONT_SESSION_SECRET: "0123456789abcdef0123456789abcdef_master_secret",
  HL_LOCAL_HTTP: "true",
} as unknown as NodeJS.ProcessEnv;

test("商品目录保留商家图片和分类，兼容旧商品并按预览顺序呈现演示款", async (t) => {
  const savedEnv = process.env;
  const savedFetch = global.fetch;
  process.env = { ...savedEnv, ...envBase, HL_PUBLISHABLE_KEY: "test-key" };
  t.after(() => { process.env = savedEnv; global.fetch = savedFetch; });
  global.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/regions")) {
      return Response.json({ regions: [{ id: "my", currency_code: "myr", countries: [{ iso_2: "my" }] }] });
    }
    assert.equal(url.searchParams.get("fields"), "+variants.calculated_price,+*categories");
    return Response.json({ products: [
      { id: "other", handle: "other" },
      { id: "tea", handle: "demo-tea", thumbnail: "https://shop.example.test/tea.webp" },
      { id: "new", handle: "demo-glass-teapot", categories: [{ handle: "cups-and-brewing", metadata: { private: true } }] },
      { id: "coffee", handle: "demo-coffee" },
    ] });
  };

  const result = await getCatalog();
  assert.equal(result.status, 200);
  const { products } = await result.json();
  assert.deepEqual(products.map(({ id }) => id), ["coffee", "tea", "new", "other"]);
  assert.equal(products[0].thumbnail, "/images/malaysian-coffee.webp");
  assert.deepEqual(products[0].categoryHandles, ["coffee"]);
  assert.equal(products[1].thumbnail, "https://shop.example.test/tea.webp");
  assert.equal(products[2].thumbnail, "/images/glass-teapot.webp");
  assert.deepEqual(products[2].categoryHandles, ["cups-and-brewing"]);
  assert.equal(products[2].categories, undefined);
  assert.equal(products[3].thumbnail, undefined);
  assert.deepEqual(products[3].categoryHandles, []);
});

test("广告配置留空时整条归因链路为 no-op，启用后将最后一次点击交给结账", async (t) => {
  const storefront = "https://shop.example.test";
  const details = { email: "buyer@example.test", whatsapp_opt_in: true };
  const previous = process.env;
  process.env = { ...previous, ...envBase, HL_PUBLISHABLE_KEY: "test-key", ADS_WEBHOOK_URL: "" };
  t.after(() => { process.env = previous; });

  const landing = new NextRequest(`${storefront}/?utm_source=meta&fbclid=test123&utm_medium=%20`);
  assert.equal(proxy(landing), undefined);
  process.env.ADS_WEBHOOK_URL = "http://local-ads.test/webhook";
  const first = proxy(new NextRequest(`${storefront}/cart?gclid=old&ctwa_clid=old`));
  const latest = proxy(landing);
  assert.ok(first?.cookies.get(ATTRIBUTION_COOKIE));
  assert.ok(latest?.cookies.get(ATTRIBUTION_COOKIE)?.httpOnly);
  assert.equal(latest?.cookies.get(ATTRIBUTION_COOKIE)?.path, "/");
  assert.match(latest?.headers.get("set-cookie") ?? "", /Path=\/api\/checkout\/details; Max-Age=0/);
  assert.equal(latest?.cookies.get(ATTRIBUTION_COOKIE)?.expires, undefined);
  assert.equal(proxy(new NextRequest(`${storefront}/checkout`)), undefined);
  const latestValue = latest?.cookies.get(ATTRIBUTION_COOKIE)?.value;
  const clickedAt = decodeAttribution(latestValue)?.fbclid_ts;
  assert.match(String(clickedAt), /^\d{13}$/);
  const legacyTime = "1764172800000";
  const prior = Buffer.from(JSON.stringify({ fbclid: "test123", fbclid_ts: legacyTime, utm_campaign: "discard" })).toString("base64url");
  for (const [click, timestamp] of [["test123", legacyTime], ["new-click", String(clickedAt)]]) {
    const req = new NextRequest(`${storefront}/?utm_source=latest&fbclid=${click}&fbclid_ts=0000000000000`, {
      headers: { cookie: `${ATTRIBUTION_COOKIE}=${prior}` },
    });
    const decoded = decodeAttribution(proxy(req)?.cookies.get(ATTRIBUTION_COOKIE)?.value);
    assert.equal(decoded?.utm_campaign, undefined);
    assert.equal(decoded?.utm_source, "latest");
    assert.ok(Math.abs(Number(decoded?.fbclid_ts) - Number(timestamp)) < 1000);
  }

  const cartSession = sealCookiePayload(CART_COOKIE_NAME, {
    v: 1, cartId: "cart_ads", secret: "0000000000000000000000000000000000000000000000000000000000000000",
    iat: Math.floor(Date.now() / 1000),
  });
  const cookie = `${CART_COOKIE_NAME}=${cartSession}; ${ATTRIBUTION_COOKIE}=${latest?.cookies.get(ATTRIBUTION_COOKIE)?.value}`;
  const forwarded: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/checkout-details")) forwarded.push(JSON.parse(String(options.body)));
    return Response.json({ cart: {}, shipping_options: [] });
  });

  for (const enabled of [true, false]) {
    if (!enabled) process.env.ADS_WEBHOOK_URL = "";
    const response = await saveCheckoutDetails(new NextRequest(`${storefront}/api/checkout/details`, {
      method: "POST",
      headers: { origin: storefront, "content-type": "application/json", cookie, "user-agent": "Acceptance browser/1.0" },
      body: JSON.stringify(enabled ? { ...details, attribution: { ctwa_clid: "forged", client_user_agent: "forged" } } : details),
    }));
    assert.equal(response.status, 200);
  }
  assert.deepEqual(forwarded, [
    { ...details, attribution: { utm_source: "meta", fbclid: "test123", fbclid_ts: clickedAt, client_user_agent: "Acceptance browser/1.0" } },
    details,
  ]);
});

test("结账浏览器标识无需归因 Cookie，移除控制字符、截断并忽略 Cookie 中的浏览器标识与 CTWA", () => {
  const cookie = Buffer.from(JSON.stringify({ client_user_agent: "forged", ctwa_clid: "forged", source_id: "100" })).toString("base64url");
  assert.deepEqual(checkoutAdsAttribution(cookie, " \t\u0000Browser\u007f"), { client_user_agent: "Browser" });
  assert.deepEqual(checkoutAdsAttribution(undefined, `Browser ${"x".repeat(600)}`), { client_user_agent: `Browser ${"x".repeat(504)}` });
  assert.deepEqual(checkoutAdsAttribution(cookie, null), {});
});

function flipSingleBitInBase64Url(token: string, charIndex: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const current = alphabet.indexOf(token[charIndex]);
  assert.notEqual(current, -1);
  const flipped = alphabet[current ^ 1];
  return token.slice(0, charIndex) + flipped + token.slice(charIndex + 1);
}

test("HKDF 独立密钥派生、COOKIE_SECRET 回退兼容与本地 HTTP Cookie Secure 红线", () => {
  const cartKey = deriveCookieKey(CART_COOKIE_NAME, envBase);
  const actKey = deriveCookieKey(WA_ACT_COOKIE_NAME, envBase);
  assert.equal(cartKey.length, 32);
  assert.equal(actKey.length, 32);
  assert.notDeepEqual(cartKey, actKey);

  // 未设 STOREFRONT_SESSION_SECRET 时平滑回退读取长度 >= 32 的 COOKIE_SECRET
  assert.equal(
    resolveSessionMasterSecret({ COOKIE_SECRET: "c".repeat(32) } as unknown as NodeJS.ProcessEnv),
    "c".repeat(32),
  );
  assert.throws(() => resolveSessionMasterSecret({ COOKIE_SECRET: "short" } as unknown as NodeJS.ProcessEnv));
  assert.throws(() =>
    resolveSessionMasterSecret({
      STOREFRONT_SESSION_SECRET: "too-short",
      COOKIE_SECRET: "c".repeat(32),
    } as unknown as NodeJS.ProcessEnv),
  );

  // 本地 HTTP 容器红线：HL_LOCAL_HTTP=true 时 Secure=false，否则 Secure=true
  assert.equal(isSecureCookieEnabled({ HL_LOCAL_HTTP: "true" } as unknown as NodeJS.ProcessEnv), false);
  assert.equal(isSecureCookieEnabled({ HL_LOCAL_HTTP: "false" } as unknown as NodeJS.ProcessEnv), true);
  assert.equal(isSecureCookieEnabled({} as unknown as NodeJS.ProcessEnv), true);

  const attrs = buildCookieAttributes(CART_COOKIE_MAX_AGE, envBase);
  assert.deepEqual(attrs, {
    httpOnly: true,
    sameSite: "lax",
    path: "/api",
    maxAge: 604800,
    secure: false,
  });
});

test("AES-256-GCM 1-bit 篡改拒绝、跨 Cookie AAD 隔离与过期拒绝", () => {
  const now = 1_760_000_000;
  const cartToken = sealCookiePayload(
    CART_COOKIE_NAME,
    { v: 1, cartId: "cart_abc123", secret: "s".repeat(32), iat: now },
    envBase,
  );
  assert.deepEqual(unsealCartCookie(cartToken, now + 60, envBase), {
    v: 1,
    cartId: "cart_abc123",
    secret: "s".repeat(32),
    iat: now,
  });

  // 逐位翻转开头（IV）、中间（密文）与末尾（AuthTag 含 base64url 最低 bit）均立即解密失败
  for (const idx of [0, 5, Math.floor(cartToken.length / 2), cartToken.length - 2, cartToken.length - 1]) {
    const tampered = flipSingleBitInBase64Url(cartToken, idx);
    assert.equal(unsealCartCookie(tampered, now, envBase), null, `Tampered index ${idx} must fail`);
  }

  // 跨 Cookie AAD 替换：将 sf_cart 密文作为 sf_wa_act 解密或反之均失败
  const actToken = sealCookiePayload(
    WA_ACT_COOKIE_NAME,
    { v: 1, cartId: "cart_abc123", actSecret: "a".repeat(32), exp: now + 3600 },
    envBase,
  );
  assert.equal(unsealWaActCookie(cartToken, now, envBase), null);
  assert.equal(unsealCartCookie(actToken, now, envBase), null);

  // 过期校验
  assert.equal(unsealCartCookie(cartToken, now + CART_COOKIE_MAX_AGE + 1, envBase), null);
  assert.equal(unsealWaActCookie(actToken, now + 3600, envBase), null);
  assert.notEqual(unsealWaActCookie(actToken, now + 3599, envBase), null);
});

test("CSRF 纵深守卫拦截跨站 Origin、Sec-Fetch-Site 与非 JSON Content-Type", () => {
  const makeReq = (method: string, headers: Record<string, string>, url = "http://127.0.0.1:3000/api/cart/items") => ({
    url,
    method,
    headers: new Headers(headers),
  });

  // 合法同源与反向代理同源放行
  assert.equal(
    verifyMutationCsrf(
      makeReq("POST", { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "content-type": "application/json; charset=utf-8" }),
    ).ok,
    true,
  );
  assert.equal(
    verifyMutationCsrf(
      makeReq("POST", {
        origin: "https://shop.example.my",
        host: "storefront:3000",
        "x-forwarded-host": "shop.example.my",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
      }),
    ).ok,
    true,
  );
  assert.equal(
    verifyMutationCsrf(makeReq("DELETE", { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" })).ok,
    true,
  );

  // 跨站 Origin、null Origin、Sec-Fetch-Site: cross-site 与非 JSON Content-Type 全部 403
  const blocked = [
    makeReq("POST", { origin: "https://evil.example", host: "127.0.0.1:3000", "content-type": "application/json" }),
    makeReq("POST", { origin: "null", host: "127.0.0.1:3000", "content-type": "application/json" }),
    makeReq("POST", { "sec-fetch-site": "cross-site", host: "127.0.0.1:3000", "content-type": "application/json" }),
    makeReq("POST", { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "content-type": "application/x-www-form-urlencoded" }),
    makeReq("PATCH", { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "content-type": "text/plain" }),
    makeReq("POST", { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" }),
    makeReq("DELETE", { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "content-type": "text/plain" }),
  ];
  for (const candidate of blocked) {
    const res = verifyMutationCsrf(candidate);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 403);
  }
});

test("PublicCartDTO 与成单回执严格白名单投影：零 ID、零 PII、零 client_secret", () => {
  const dto = projectPublicCart({
    id: "cart_01SECRET",
    email: "secret@example.test",
    customer_id: "cus_01SECRET",
    shipping_address: {
      first_name: "Ahmad",
      last_name: "Razak",
      address_1: "No 10 Jalan Bukit Bintang",
      city: "Kuala Lumpur",
      postal_code: "55100",
      country_code: "my",
      phone: "+60123456789",
    },
    billing_address: { phone: "+60123456789" },
    metadata: { cart_secret_hash: "hash_123", checkout_phone_e164: "+60123456789" },
    payment_collection: {
      id: "paycol_01SECRET",
      payment_sessions: [{ id: "payses_1", data: { client_secret: "pi_123_secret_456" } }],
    },
    currency_code: "myr",
    subtotal: 25,
    shipping_total: 8,
    total: 33,
    has_delivery_details: true,
    selected_shipping_option_id: "so_std",
    delivery_summary: {
      city: "Kuala Lumpur",
      postal_code: "55100",
      country_code: "my",
      masked_phone: "+60 ••• 6789",
      whatsapp_opt_in: true,
    },
    items: [
      {
        id: "cali_1",
        cart_id: "cart_01SECRET",
        title: "Malaysian Coffee",
        variant_title: "Standard",
        quantity: 1,
        unit_price: 25,
        total: 25,
        metadata: { internal: "drop" },
      },
    ],
  });

  const serialized = JSON.stringify(dto);
  assert.doesNotMatch(serialized, /cart_[A-Za-z0-9]+|pay_?col_[A-Za-z0-9]+|order_[A-Za-z0-9]+/);
  assert.equal(serialized.includes("secret@example.test"), false);
  assert.equal(serialized.includes("Bukit Bintang"), false);
  assert.equal(serialized.includes("+60123456789"), false);
  assert.equal(serialized.includes("pi_123_secret_456"), false);
  assert.equal(dto.delivery_summary?.masked_phone, "+60 ••• 6789");

  const receipt = projectPublicOrderReceipt(
    { id: "order_01SECRET", cart_id: "cart_01SECRET", display_id: 42, total: 33, currency_code: "myr" },
    "demo",
  );
  assert.deepEqual(receipt, { display_id: 42, total: 33, currency_code: "myr", payment: "demo" });
  assert.doesNotMatch(JSON.stringify(receipt), /order_|cart_/);
});

test("BFF 路由集成：损坏 Cookie 自动清理、跨站请求不触达 HL、成单轮换 sf_cart -> sf_wa_act", async () => {
  process.env.STOREFRONT_SESSION_SECRET = envBase.STOREFRONT_SESSION_SECRET;
  process.env.HL_LOCAL_HTTP = "true";
  process.env.HL_PUBLISHABLE_KEY = "pk_test_store";
  process.env.HL_BACKEND_URL = "http://hl.internal:9000";

  const originalFetch = global.fetch;
  let upstreamCalls = 0;
  try {
    // 1. 跨站写请求直接 403 且绝不访问 HL
    global.fetch = async () => {
      upstreamCalls++;
      return new Response("{}", { status: 200 });
    };
    const crossSiteReq = new NextRequest("http://127.0.0.1:3000/api/cart/items", {
      method: "POST",
      headers: {
        origin: "https://attacker.example",
        host: "127.0.0.1:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({ variantId: "variant_1", quantity: 1 }),
    });
    const crossSiteRes = await addCartItem(crossSiteReq);
    assert.equal(crossSiteRes.status, 403);
    assert.equal(upstreamCalls, 0);

    // 2. 损坏的 sf_cart Cookie 调用 GET /api/cart 返回 { cart: null } 并回写 Max-Age=0 清理
    const corruptedReq = new NextRequest("http://127.0.0.1:3000/api/cart", {
      headers: { cookie: "sf_cart=tampered_invalid_ciphertext_value_1234567890" },
    });
    const corruptedRes = await getCart(corruptedReq);
    assert.equal(corruptedRes.status, 200);
    assert.deepEqual(await corruptedRes.json(), { cart: null });
    assert.match(corruptedRes.headers.get("set-cookie") || "", /sf_cart=.*Max-Age=0/i);
    assert.equal(upstreamCalls, 0);

    // 3. 首次加购建车种下 sf_cart，成单后立即清除 sf_cart 并种下 sf_wa_act
    global.fetch = async (input, init) => {
      upstreamCalls++;
      const url = String(input);
      if (url.endsWith("/store/regions")) {
        return new Response(
          JSON.stringify({ regions: [{ id: "reg_my", currency_code: "myr", countries: [{ iso_2: "my" }] }] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/store/carts") && init?.method === "POST") {
        return new Response(JSON.stringify({ cart: { id: "cart_live1" } }), {
          status: 200,
          headers: { "x-cart-secret": "cart_secret_value_from_commerce_12345" },
        });
      }
      if (url.includes("/store/carts/cart_live1/line-items")) {
        assert.equal(new Headers(init?.headers).get("x-cart-secret"), "cart_secret_value_from_commerce_12345");
        return new Response(
          JSON.stringify({
            cart: {
              id: "cart_live1",
              currency_code: "myr",
              subtotal: 25,
              shipping_total: 0,
              total: 25,
              items: [{ id: "cali_1", title: "Coffee", quantity: 1, unit_price: 25, total: 25 }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/store/checkout-payment")) {
        return new Response(JSON.stringify({ mode: "demo", provider: "pp_system_default" }), { status: 200 });
      }
      if (url.endsWith("/store/carts/cart_live1/complete")) {
        assert.equal(new Headers(init?.headers).get("x-cart-secret"), "cart_secret_value_from_commerce_12345");
        return new Response(
          JSON.stringify({
            type: "order",
            order: { id: "order_live1", display_id: 7, total: 33, currency_code: "myr", whatsapp_opt_in: true },
          }),
          {
            status: 200,
            headers: { "x-wa-activation-secret": "order_act_secret_from_commerce_67890", "x-order-updates-opt-in": "false" },
          },
        );
      }
      throw new Error(`Unexpected upstream URL: ${url}`);
    };

    const addReq = new NextRequest("http://127.0.0.1:3000/api/cart/items", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        host: "127.0.0.1:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({ variantId: "variant_1", quantity: 1 }),
    });
    const addRes = await addCartItem(addReq);
    assert.equal(addRes.status, 200);
    const setCookiesAfterAdd = addRes.headers.getSetCookie();
    const sfCartHeader = setCookiesAfterAdd.find((c) => c.startsWith("sf_cart="));
    assert.ok(sfCartHeader);
    assert.match(sfCartHeader, /HttpOnly/i);
    assert.match(sfCartHeader, /SameSite=lax/i);
    assert.match(sfCartHeader, /Path=\/api/i);
    const sfCartVal = sfCartHeader.split(";")[0].slice("sf_cart=".length);

    const completeReq = new NextRequest("http://127.0.0.1:3000/api/checkout/complete", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3000",
        host: "127.0.0.1:3000",
        "content-type": "application/json",
        cookie: `sf_cart=${sfCartVal}`,
      },
      body: "{}",
    });
    const completeRes = await completeCheckout(completeReq);
    assert.equal(completeRes.status, 200);
    const completeData = await completeRes.json();
    assert.deepEqual(completeData, {
      order: { display_id: 7, total: 33, currency_code: "myr", payment: "demo", whatsapp_opt_in: false },
    });
    const cookiesAfterComplete = completeRes.headers.getSetCookie();
    assert.ok(cookiesAfterComplete.some((c) => c.startsWith("sf_cart=;") && /Max-Age=0/i.test(c)));
    const sfWaActHeader = cookiesAfterComplete.find((c) => c.startsWith("sf_wa_act=") && !/Max-Age=0/i.test(c));
    assert.ok(sfWaActHeader);
    assert.match(sfWaActHeader, /HttpOnly/i);
    assert.match(sfWaActHeader, /Path=\/api/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test("商城全部前端页面与交互组件统一使用英文界面，无中文可见文案残留", () => {
  const appDir = resolvePath(dirname(fileURLToPath(import.meta.url)), "../app");
  const tsxFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && entry.name.endsWith(".tsx")) tsxFiles.push(fullPath);
    }
  };
  walk(appDir);
  assert.ok(tsxFiles.length >= 6);

  for (const filePath of tsxFiles) {
    const raw = readFileSync(filePath, "utf8");
    // 剔除行内与块级中文代码注释后，确认所有可见文案、属性与交互提示均为英文
    const withoutComments = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|\s)\/\/.*$/gm, "");
    assert.doesNotMatch(
      withoutComments,
      /[\u4e00-\u9fff]/,
      `Found unexpected Chinese UI copy in ${filePath}`,
    );
  }

  const layout = readFileSync(join(appDir, "layout.tsx"), "utf8");
  assert.match(layout, /lang="en-MY"/);
  assert.match(layout, /HL \| Everyday Goods/);

  const storefront = readFileSync(join(appDir, "storefront.tsx"), "utf8");
  const catalog = readFileSync(join(appDir, "catalog.tsx"), "utf8");
  assert.match(catalog, /Add to bag/);
  assert.match(storefront, /Proceed to checkout/);
  assert.doesNotMatch(storefront, /zh-MY|zh-CN/);
});


test("Telegram 运行时配置清洗与默认关闭", async (t) => {
  const saved = process.env;
  process.env = {
    ...saved,
    TELEGRAM_BOT_TOKEN: "",
    WA_TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_TOKEN_CONFIGURED: "",
    NEXT_PUBLIC_TELEGRAM_BOT_USERNAME: "",
    TG_BOT_USERNAME: "",
    NEXT_PUBLIC_TG_BOT_USERNAME: "",
    TG_WIDGET_SUBTEXT: "",
  };
  t.after(() => { process.env = saved; });
  const { GET } = await import("../app/api/support-config/route.ts");
  assert.deepEqual(await GET().json(), { botUsername: "", widgetSubtext: "" });
  process.env.TG_BOT_USERNAME = "@HL_bot";
  process.env.TELEGRAM_WEBHOOK_SECRET = "leftover-secret";
  assert.equal((await GET().json()).botUsername, "");
  process.env.TELEGRAM_TOKEN_CONFIGURED = "1";
  process.env.TG_WIDGET_SUBTEXT = " hello\n" + "a".repeat(50);
  const response = GET();
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { botUsername: "HL_bot", widgetSubtext: "hello" + "a".repeat(31) });
  process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME = "@Current_HL_bot";
  process.env.NEXT_PUBLIC_TG_BOT_USERNAME = "Old_HL_bot";
  assert.equal((await GET().json()).botUsername, "Current_HL_bot");
  process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME = "";
  process.env.TG_BOT_USERNAME = "";
  process.env.TELEGRAM_TOKEN_CONFIGURED = "";
  process.env.WA_TELEGRAM_BOT_TOKEN = "legacy-test-token";
  assert.equal((await GET().json()).botUsername, "Old_HL_bot");
  const widget = readFileSync(resolvePath(dirname(fileURLToPath(import.meta.url)), "../app/telegram-chat-widget.tsx"), "utf8");
  assert.match(widget, /config.widgetSubtext &&/);
  const example = readFileSync(resolvePath(dirname(fileURLToPath(import.meta.url)), "../../.env.example"), "utf8");
  assert.match(example, /^TG_WIDGET_SUBTEXT=\r?$/m);
  assert.doesNotMatch(widget + example, new RegExp(["Wa", "demo", "got", "limit"].join(" "), "i"));
});

test("购物车一次性认领仅向浏览器签发加密 Cookie", async (t) => {
  const saved = process.env, originalFetch = global.fetch;
  process.env = { ...saved, ...envBase, COMMERCE_INTERNAL_TOKEN: "internal-test", HL_BACKEND_URL: "http://hl.internal" };
  t.after(() => { process.env = saved; global.fetch = originalFetch; });
  const { POST } = await import("../app/api/cart/claim/route.ts");
  let used = false, secretHash = "";
  global.fetch = async (input, init) => {
    assert.equal(String(input), "http://hl.internal/internal/commerce/ai/cart-claims");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer internal-test");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.token, "a".repeat(43));
    assert.match(body.cartSecretHash, /^[a-f0-9]{64}$/);
    secretHash = body.cartSecretHash;
    if (used) return Response.json({}, { status: 404 });
    used = true;
    return Response.json({ cartId: "cart_claimed" });
  };
  const req = () => new NextRequest("http://127.0.0.1:3000/api/cart/claim", { method: "POST", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" }, body: JSON.stringify({ token: "a".repeat(43) }) });
  const response = await POST(req());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const cookie = response.cookies.get(CART_COOKIE_NAME);
  assert.ok(cookie?.httpOnly);
  const session = unsealCartCookie(cookie.value);
  assert.equal(session?.cartId, "cart_claimed");
  const { createHash } = await import("node:crypto");
  assert.equal(createHash("sha256").update(session!.secret).digest("hex"), secretHash);
  assert.doesNotMatch(response.headers.get("set-cookie") || "", /cart_claimed/);
  assert.equal((await POST(req())).status, 400);
  assert.equal((await POST(new NextRequest("http://127.0.0.1:3000/api/cart/claim", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" }))).status, 403);
});

test("Telegram 成单激活沿用订单激活密钥", async (t) => {
  const saved = process.env, originalFetch = global.fetch;
  process.env = { ...saved, ...envBase, HL_PUBLISHABLE_KEY: "test-key", HL_BACKEND_URL: "http://hl.internal" };
  t.after(() => { process.env = saved; global.fetch = originalFetch; });
  const token = sealCookiePayload(WA_ACT_COOKIE_NAME, { v: 1, cartId: "cart_done", actSecret: "x".repeat(32), exp: Math.floor(Date.now() / 1000) + 300 });
  let upstreamStatus = 200;
  let upstreamRequests = 0;
  global.fetch = async (input, init) => {
    upstreamRequests++;
    assert.match(String(input), /carts\/cart_done\/telegram-activation$/);
    assert.equal(new Headers(init?.headers).get("x-order-activation-secret"), "x".repeat(32));
    const payload = init?.method === "GET"
      ? { state: "verified", address: "internal" }
      : { token: "a".repeat(43), metadata: { secret: "internal" } };
    return Response.json(payload, { status: upstreamStatus });
  };
  const { GET, POST } = await import("../app/api/order/telegram-activation/route.ts");
  const request = (method = "POST", origin = "http://127.0.0.1:3000", cookie = `${WA_ACT_COOKIE_NAME}=${token}`) =>
    new NextRequest("http://127.0.0.1:3000/api/order/telegram-activation", {
      method,
      headers: { host: "127.0.0.1:3000", origin, "content-type": "application/json", cookie },
      body: method === "POST" ? "{}" : undefined,
    });
  const response = await POST(request());
  assert.deepEqual(await response.json(), { token: "a".repeat(43) });
  assert.deepEqual(await (await GET(request("GET"))).json(), { state: "verified" });
  assert.equal((await POST(request("POST", "https://evil.example"))).status, 403);
  assert.equal((await GET(request("GET", "http://127.0.0.1:3000", ""))).status, 404);
  assert.equal(upstreamRequests, 2);
  upstreamStatus = 404;
  const disabled = await POST(request());
  assert.equal(disabled.status, 404);
  assert.equal(disabled.headers.get("set-cookie"), null);
});

test("付款确认页包含双通道选择、退出通知门禁和 SVG 对勾", () => {
  const app = resolvePath(dirname(fileURLToPath(import.meta.url)), "../app");
  const checkout = readFileSync(join(app, "storefront.tsx"), "utf8");
  assert.match(checkout, /order\.whatsapp_opt_in !== false &&\s*\(\s*<section[^>]*aria-label="Order updates">\s*<WhatsAppActivation \/>\s*\{telegramUsername && <TelegramActivation/);
  assert.match(checkout, /Send me order updates on WhatsApp or Telegram\./);
  assert.match(checkout, /Send me updates about this order on WhatsApp\./);
  assert.match(checkout, /className="check"[^>]*>\s*<svg[\s\S]*?<path/);
  const whatsapp = readFileSync(join(app, "whatsapp-activation.tsx"), "utf8");
  const telegram = readFileSync(join(app, "telegram-activation.tsx"), "utf8");
  assert.match(whatsapp, /activation\.state === "disabled"/);
  assert.match(whatsapp, /QR code to open WhatsApp/);
  assert.match(whatsapp, /"mismatch_pending"/);
  assert.match(whatsapp, /Get a new code/);
  assert.match(telegram, /Open Telegram/);
  assert.match(telegram, /QRCode\.toDataURL\(link/);
  assert.match(telegram, /state === "verified"/);
});

test("三服务源码为 UTF-8 且无乱码，确认页源码不含 BOM", () => {
  const repo = resolvePath(dirname(fileURLToPath(import.meta.url)), "../..");
  const generated = new Set(["node_modules", ".medusa", ".next", "dist", "coverage", ".git"]);
  const mojibake = /\u00e2[\u0153\u20ac\u02c6]|\u00c2[\u00b7\u00a0]|\u00c3|\u00ef\u00bb\u00bf|\ufffd/u;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function scan(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !generated.has(entry.name) && !entry.name.startsWith(".next-")) scan(path);
      if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx|css|sql)$/.test(entry.name)) {
        assert.equal(mojibake.test(decoder.decode(readFileSync(path))), false, path);
      }
    }
  }
  for (const service of ["storefront", "whatsapp", "commerce"]) scan(join(repo, service));
  const page = readFileSync(join(repo, "storefront/app/storefront.tsx"));
  assert.notDeepEqual(Array.from(page.subarray(0, 3)), [0xef, 0xbb, 0xbf]);
});
