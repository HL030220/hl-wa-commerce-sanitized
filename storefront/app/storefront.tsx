"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import StripePayment from "./checkout/stripe-payment";
import WhatsAppActivation from "./whatsapp-activation";

type Variant = {
  id: string;
  title: string;
  calculated_price?: { calculated_amount?: number };
};
type Product = {
  id: string;
  title: string;
  description?: string;
  thumbnail?: string;
  variants: Variant[];
};
type Item = {
  id: string;
  title: string;
  variant_title?: string;
  quantity: number;
  unit_price: number;
  total?: number;
};
type DeliverySummary = {
  city: string;
  postal_code: string;
  country_code: "my";
  masked_phone: string;
  whatsapp_opt_in: boolean;
};
type Cart = {
  items: Item[];
  currency_code: string;
  subtotal?: number;
  shipping_total?: number | null;
  total?: number;
  has_delivery_details?: boolean;
  selected_shipping_option_id?: string | null;
  delivery_summary?: DeliverySummary;
};
type Option = {
  id: string;
  name: string;
  amount?: number;
  calculated_price?: { calculated_amount?: number };
};
type Order = {
  display_id: number;
  total: number;
  currency_code: string;
  payment?: "demo" | "stripe-test" | "stripe-live";
};
type PaymentConfig =
  | { mode: "demo"; provider: string }
  | { mode: "stripe"; provider: string; publishableKey: string; test: boolean };
type PaymentSessionResult =
  | { mode: "demo" }
  | { mode: "stripe"; clientSecret: string };

const CROSS_SESSION_PAYMENT_RETURN_NOTICE =
  "Payment return received. Because this page opened in a new browser session, your order details are kept private here. If your payment succeeded, your order will be confirmed automatically. Return to your original browser tab if you need to finish WhatsApp setup.";

const shopLinks = [
  ["Home", "/"],
  ["Shop", "/#shop"],
  ["About", "/#about"],
  ["Contact", "/#contact"],
] as const;

function ShopLinks() {
  return <nav className="shop-links" aria-label="Store navigation">
    {shopLinks.map(([label, href]) => <a key={href} href={href}>{label}</a>)}
  </nav>;
}

function BagIcon() {
  return <svg className="bag-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 7h14l2 13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1L5 7Z" />
    <path d="M9 10V6a3 3 0 0 1 6 0v4" />
  </svg>;
}

const money = (n: number | undefined, c = "MYR") =>
  n == null
    ? "Calculated at checkout"
    : new Intl.NumberFormat("en-MY", {
        style: "currency",
        currency: c.toUpperCase(),
      }).format(n);

class ApiError extends Error {
  constructor(public status: number) {
    super("Store request failed");
  }
}

async function api<T>(
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
  body?: unknown,
): Promise<T> {
  const sendJson = method === "POST" || method === "PATCH" || body !== undefined;
  const r = await fetch(`/api/${path}`, {
    method,
    headers: sendJson ? { "content-type": "application/json" } : undefined,
    body: sendJson ? JSON.stringify(body ?? {}) : undefined,
    cache: "no-store",
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status);
  return d as T;
}

function readStoredReceipt(): Order | null {
  const saved = sessionStorage.getItem("demo_completed_order");
  if (!saved) return null;
  try {
    const parsed = JSON.parse(saved) as Record<string, unknown>;
    if (
      typeof parsed.display_id !== "number" ||
      typeof parsed.total !== "number" ||
      typeof parsed.currency_code !== "string"
    ) {
      sessionStorage.removeItem("demo_completed_order");
      return null;
    }
    const payment =
      parsed.payment === "demo" ||
      parsed.payment === "stripe-test" ||
      parsed.payment === "stripe-live"
        ? parsed.payment
        : undefined;
    return {
      display_id: parsed.display_id,
      total: parsed.total,
      currency_code: parsed.currency_code,
      ...(payment ? { payment } : {}),
    };
  } catch {
    sessionStorage.removeItem("demo_completed_order");
    return null;
  }
}

async function completeCurrentOrder(): Promise<Order> {
  const result = await api<{ order?: Order }>("checkout/complete", "POST", {});
  if (!result.order) {
    throw new Error("Order could not be completed");
  }
  const receipt: Order = {
    display_id: result.order.display_id,
    total: result.order.total,
    currency_code: result.order.currency_code,
    ...(result.order.payment ? { payment: result.order.payment } : {}),
  };
  sessionStorage.setItem("demo_completed_order", JSON.stringify(receipt));
  return receipt;
}

export default function Storefront({
  page,
  banner,
}: {
  page: "shop" | "cart" | "checkout" | "success";
  banner?: React.ReactNode;
}) {
  const router = useRouter();
  const step = page;
  const price = (amount: number | undefined, currency = "MYR") => money(amount, currency);
  const [payment, setPayment] = useState<PaymentConfig>();
  const [clientSecret, setClientSecret] = useState<string>();
  const [crossSessionReturn, setCrossSessionReturn] = useState(false);
  const [bagLoadFailed, setBagLoadFailed] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [deliveryError, setDeliveryError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const actionInFlight = useRef(false);
  const [products, setProducts] = useState<Product[]>([]),
    [cart, setCart] = useState<Cart | null>(null),
    [order, setOrder] = useState<Order | null>(null),
    [options, setOptions] = useState<Option[]>([]),
    [selected, setSelected] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [ready, setReady] = useState(false);

  useEffect(() => {
    async function load() {
      try {
        if (page === "success") {
          setOrder(readStoredReceipt());
          return;
        }

        let isPaymentReturn = false;
        if (page === "checkout") {
          const url = new URL(window.location.href);
          if (url.searchParams.has("redirect_status") || url.searchParams.has("payment_intent")) {
            isPaymentReturn = true;
          }
          if (
            url.searchParams.has("redirect_status") ||
            url.searchParams.has("payment_intent") ||
            url.searchParams.has("payment_intent_client_secret")
          ) {
            for (const name of ["payment_intent", "payment_intent_client_secret", "redirect_status"]) {
              url.searchParams.delete(name);
            }
            window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
          }
        }

        try {
          const bagState = await api<{ cart: Cart | null; completedPendingReceipt?: boolean }>("cart");
          if (bagState.completedPendingReceipt) {
            const receipt = await completeCurrentOrder();
            setOrder(receipt);
            setCart(null);
            router.replace("/confirmation");
            return;
          }
          if (!bagState.cart) {
            setCart(null);
            if (page === "checkout" && isPaymentReturn) {
              setCrossSessionReturn(true);
            }
            if (page === "checkout") return;
          } else {
            setCart(bagState.cart);
            if (bagState.cart.selected_shipping_option_id) {
              setSelected(bagState.cart.selected_shipping_option_id);
            }
            if (page === "checkout" && isPaymentReturn) {
              try {
                const receipt = await completeCurrentOrder();
                setOrder(receipt);
                setCart(null);
                router.replace("/confirmation");
                return;
              } catch (err) {
                if (
                  err instanceof ApiError &&
                  err.status === 409 &&
                  bagState.cart.selected_shipping_option_id
                ) {
                  const sessionRes = await api<PaymentSessionResult>(
                    "checkout/payment-session",
                    "POST",
                    { shippingOptionId: bagState.cart.selected_shipping_option_id },
                  );
                  if (sessionRes.mode === "stripe") {
                    setClientSecret(sessionRes.clientSecret);
                  }
                } else {
                  throw err;
                }
              }
            }
          }
        } catch {
          setBagLoadFailed(true);
          setError("We could not reload your bag. Please try again.");
          if (page !== "shop") return;
        }

        if (page === "checkout") setPayment(await api<PaymentConfig>("checkout/config"));
        if (page !== "shop") return;
        const { products: catalog } = await api<{ products: Product[] }>("catalog");
        setProducts(catalog);
      } catch {
        setError(
          page === "shop"
            ? "We could not load the store right now. Please try again."
            : "Checkout is temporarily unavailable. Please try again.",
        );
      } finally {
        setReady(true);
      }
    }
    void load();
  }, [page, router]);

  async function run(fn: () => Promise<void>, onError = setError) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch {
      onError("We could not complete this step. Check your details and try again.");
    } finally {
      setBusy(false);
      actionInFlight.current = false;
    }
  }

  async function refresh() {
    const data = await api<{ cart: Cart | null; completedPendingReceipt?: boolean }>("cart");
    if (data.completedPendingReceipt) {
      const receipt = await completeCurrentOrder();
      setOrder(receipt);
      setCart(null);
      router.replace("/confirmation");
      return null;
    }
    setCart(data.cart);
    return data.cart;
  }

  async function add(variantId: string, productTitle: string) {
    setAnnouncement("");
    await run(async () => {
      const data = await api<{ cart: Cart }>("cart/items", "POST", {
        variantId,
        quantity: 1,
      });
      setCart(data.cart);
      setAnnouncement(`${productTitle} added to your shopping bag.`);
    });
  }

  async function quantity(item: Item, value: number) {
    if (!cart) return;
    await run(async () => {
      const data =
        value <= 0
          ? await api<{ cart: Cart }>(`cart/items/${encodeURIComponent(item.id)}`, "DELETE")
          : await api<{ cart: Cart }>(`cart/items/${encodeURIComponent(item.id)}`, "PATCH", {
              quantity: value,
            });
      setCart(data.cart);
      setOptions([]);
      setSelected("");
    });
  }

  async function details(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!cart) return;
    const d = new FormData(e.currentTarget);
    setDeliveryError("");
    await run(async () => {
      const v = (name: string) => String(d.get(name) || "").trim();
      const result = await api<{ cart: Cart; shippingOptions: Option[] }>(
        "checkout/details",
        "POST",
        {
          email: v("email"),
          shipping_address: {
            first_name: v("first_name"),
            last_name: v("last_name"),
            address_1: v("address_1"),
            address_2: v("address_2") || undefined,
            city: v("city"),
            province: v("province") || undefined,
            postal_code: v("postal_code"),
            country_code: "my",
            phone: v("phone"),
          },
          whatsapp_opt_in: d.get("whatsapp_opt_in") === "on",
        },
      );
      setCart(result.cart);
      setOptions(result.shippingOptions);
      setSelected("");
      if (!result.shippingOptions.length) {
        setDeliveryError("No shipping options are available for this address. Check your delivery details and try again.");
      }
    }, setDeliveryError);
  }

  async function complete() {
    if (!cart || !payment || !selected) return;
    await run(async () => {
      const sessionResult = await api<PaymentSessionResult>("checkout/payment-session", "POST", {
        shippingOptionId: selected,
      });
      if (sessionResult.mode === "stripe") {
        await refresh();
        setClientSecret(sessionResult.clientSecret);
        return;
      }
      await finishPayment();
    });
  }

  async function restartStripePayment() {
    if (!selected) return;
    await run(async () => {
      const sessionResult = await api<PaymentSessionResult>("checkout/payment-session", "POST", {
        shippingOptionId: selected,
        recreate: true,
      });
      if (sessionResult.mode !== "stripe") {
        throw new Error("Stripe payment session unavailable");
      }
      await refresh();
      setClientSecret(sessionResult.clientSecret);
    });
  }

  async function finishPayment() {
    const receipt = await completeCurrentOrder();
    setOrder(receipt);
    setCart(null);
    router.replace("/confirmation");
  }

  const bagUnitCount = cart?.items?.reduce((sum, item) => sum + item.quantity, 0) || 0;
  const bagCount = `${bagUnitCount} ${bagUnitCount === 1 ? "item" : "items"}`;
  const checkoutStep = clientSecret ? "Payment" : options.length ? "Shipping" : "Delivery";
  const bagDetails = cart && bagUnitCount > 0 && (
    <div className="bag-details" id="bag-details">
      <ul className="items">
        {cart.items.map((item) => (
          <li className="item" key={item.id}>
            <div>
              <strong>{item.title}</strong>
              {item.variant_title && <small>{item.variant_title}</small>}
              {step === "checkout" && clientSecret ? (
                <small>Quantity {item.quantity}</small>
              ) : (
                <div className="quantity">
                  <button disabled={busy} onClick={() => quantity(item, item.quantity - 1)}
                    aria-label={`Decrease quantity of ${item.title}`}>
                    −
                  </button>
                  <span>{item.quantity}</span>
                  <button disabled={busy} onClick={() => quantity(item, item.quantity + 1)}
                    aria-label={`Increase quantity of ${item.title}`}>
                    +
                  </button>
                </div>
              )}
            </div>
            <strong>{price(item.total ?? item.unit_price * item.quantity)}</strong>
          </li>
        ))}
      </ul>
      <div className="bag-totals">
        <div className="total">
          <span>Subtotal</span>
          <strong>{price(cart.subtotal)}</strong>
        </div>
        {cart.shipping_total != null && (
          <div className="total">
            <span>Shipping</span>
            <strong>{price(cart.shipping_total)}</strong>
          </div>
        )}
        <div className="total grand">
          <span>Total</span>
          <strong>{price(cart.total)}</strong>
        </div>
        {step !== "checkout" && (
          <button className="full" disabled={busy} onClick={() => router.push("/checkout")}>
            Proceed to checkout
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className={`store-shell store-${step}`}>
      <header>
        <div className="header">
          <a className="wordmark" href="/">Everyday Goods MY</a>
          {(step === "shop" || step === "cart") && <ShopLinks />}
          <a className="bag-link" href="/cart" aria-label={ready ? `Shopping bag, ${bagCount}` : "Shopping bag"}>
            <BagIcon />
            <span className="bag-link-label">Shopping bag</span>
            {ready && <span className="bag-link-count">{bagUnitCount}</span>}
          </a>
        </div>
      </header>
      <main>
        {banner}
        {error && (
          <div className="error" role="alert">
            {error}
            <button className="link" onClick={() => location.reload()}>Reload</button>
          </div>
        )}
        {step === "shop" ? (
          <>
            <section className="shop-hero" aria-labelledby="shop-title">
              <div>
                <h1 id="shop-title">Everyday essentials for your home</h1>
                <p>Delivered across Malaysia</p>
              </div>
            </section>
            <section id="shop" className="catalog" aria-labelledby="catalog-title">
              <h2 id="catalog-title">Featured products</h2>
              <p className={announcement ? "bag-announcement" : "visually-hidden"} role="status">{announcement}</p>
              <div className="products">
                {products.map((product) => (
                  <article className="product card" key={product.id}>
                    <div className="product-image">
                      {product.thumbnail && <img src={product.thumbnail} alt="" width="480" height="384" decoding="async"
                        onError={(event) => { event.currentTarget.hidden = true; }} />}
                    </div>
                    <div className="product-info">
                      <h3>{product.title}</h3>
                      {product.description && <p>{product.description}</p>}
                      {product.variants.map((variant) => (
                        <div className="variant" key={variant.id}>
                          <div>
                            <strong>{price(variant.calculated_price?.calculated_amount)}</strong>
                            {product.variants.length > 1 && <small>{variant.title}</small>}
                          </div>
                          <button disabled={busy} aria-label={`Add to bag: ${product.title}${product.variants.length > 1 ? `, ${variant.title}` : ""}`}
                            onClick={() => add(variant.id, product.title)}>
                            Add to bag
                          </button>
                        </div>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
              {!ready && <p className="muted" role="status">Loading products…</p>}
              {ready && !error && !products.length && <p>No products are currently available.</p>}
            </section>
            {bagDetails && (
              <section className="card cart cart-full" aria-labelledby="shop-bag-title">
                <div className="section-heading">
                  <h2 id="shop-bag-title">Shopping bag</h2>
                  <span>{bagCount}</span>
                </div>
                {bagDetails}
              </section>
            )}
          </>
        ) : step === "success" ? (
          <section className="success card">
            {!ready ? (
              <h1>Loading order confirmation…</h1>
            ) : !order ? (
              <>
                <h1>No order confirmation available</h1>
                <a className="button" href="/">Back to shop</a>
              </>
            ) : (
              <>
                <div className="check" aria-hidden="true">✓</div>
                <h1>Thank you for your order</h1>
                <p>{order.payment?.startsWith("stripe")
                  ? "Your payment was confirmed."
                  : "Your test order has been placed."}</p>
                <div className="receipt">
                  <div><span>Order number</span><strong>#{order.display_id}</strong></div>
                  <div><span>Order total</span><strong>{price(order.total, order.currency_code)}</strong></div>
                </div>
                {order.payment !== "stripe-live" && <p>Test payment. No money was charged.</p>}
                <WhatsAppActivation />
                <a className="button" href="/">Continue shopping</a>
              </>
            )}
          </section>
        ) : step === "checkout" && crossSessionReturn ? (
          <section className="success card">
            <h1>Payment return received</h1>
            <p role="status">{CROSS_SESSION_PAYMENT_RETURN_NOTICE}</p>
            <a className="button" href="/">Back to shop</a>
          </section>
        ) : (
          <>
            <div className="page-heading">
              <h1>{step === "cart" ? "Your shopping bag" : "Checkout"}</h1>
              {step === "checkout" && bagDetails && (
                <ol className="checkout-steps" aria-label="Checkout steps">
                  {["Delivery", "Shipping", "Payment"].map((label) => (
                    <li key={label} aria-current={label === checkoutStep ? "step" : undefined}>
                      <span>{label}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
            {!ready ? (
              <p role="status" className="muted">Loading your shopping bag…</p>
            ) : bagLoadFailed ? (
              <a className="button" href="/">Back to shop</a>
            ) : !cart || !bagDetails ? (
              <section className="card empty-bag" aria-label="Empty shopping bag">
                <BagIcon />
                <p>Your shopping bag is empty</p>
                <a className="button full" href="/#shop">Continue shopping</a>
              </section>
            ) : step === "cart" ? (
              <section className="card cart cart-full" aria-label="Shopping bag items">
                <div className="section-heading"><h2>Items in your bag</h2><span>{bagCount}</span></div>
                {bagDetails}
                <a className="link cart-return" href="/#shop">Continue shopping</a>
              </section>
            ) : (
              <div className="layout checkout-layout">
                <aside className={`card cart checkout-summary${summaryOpen ? "" : " is-collapsed"}`} aria-label="Order summary">
                  <div className="section-heading summary-heading">
                    <h2>Order summary</h2>
                    <span>{bagCount}</span>
                  </div>
                  <button className="summary-toggle" type="button" aria-controls="bag-details" aria-expanded={summaryOpen}
                    onClick={() => setSummaryOpen(!summaryOpen)}>
                    <span>Order summary</span><strong>{price(cart.total)}</strong>
                    <span className="summary-chevron" aria-hidden="true" />
                  </button>
                  {bagDetails}
                  {!clientSecret && <a className="link summary-edit" href="/cart">Edit shopping bag</a>}
                </aside>
                {clientSecret && payment?.mode === "stripe" ? (
                  <section className="card form-card checkout-form">
                    <StripePayment key={clientSecret} publishableKey={payment.publishableKey}
                      clientSecret={clientSecret} total={price(cart.total)} test={payment.test}
                      onPaid={finishPayment} onRestart={restartStripePayment} />
                  </section>
                ) : (
                  <section className="card form-card checkout-form">
                    <div className="section-heading">
                      <h2>Delivery details</h2>
                      <button className="link" onClick={() => router.push("/")}>
                        Back to shop
                      </button>
                    </div>
                    <form
                      onSubmit={details}
                      onChange={() => {
                        if (deliveryError) setDeliveryError("");
                        if (options.length) {
                          setOptions([]);
                          setSelected("");
                        }
                      }}
                    >
                      <div className="form-grid">
                        <label>
                          First name
                          <input name="first_name" required autoComplete="given-name" />
                        </label>
                        <label>
                          Last name
                          <input name="last_name" required autoComplete="family-name" />
                        </label>
                        <label className="wide">
                          Email address
                          <input
                            name="email"
                            type="email"
                            required
                            autoComplete="email"
                          />
                        </label>
                        <label className="wide">
                          Mobile number
                          <input
                            name="phone"
                            type="tel"
                            required
                            placeholder="e.g. +60 12 345 6789"
                            autoComplete="tel"
                          />
                        </label>
                        <label className="wide">
                          Address
                          <input
                            name="address_1"
                            required
                            autoComplete="address-line1"
                          />
                        </label>
                        <label className="wide">
                          Address line 2 (optional)
                          <input name="address_2" autoComplete="address-line2" />
                        </label>
                        <label>
                          City
                          <input
                            name="city"
                            required
                            autoComplete="address-level2"
                          />
                        </label>
                        <label>
                          State (optional)
                          <input name="province" autoComplete="address-level1" />
                        </label>
                        <label>
                          Postcode
                          <input
                            name="postal_code"
                            required
                            autoComplete="postal-code"
                          />
                        </label>
                        <label>
                          Country
                          <input value="Malaysia" readOnly />
                        </label>
                      </div>
                      <label className="consent">
                        <input type="checkbox" name="whatsapp_opt_in" />
                        <span>Send me updates about this order on WhatsApp.</span>
                      </label>
                      {deliveryError && <p className="error inline-error" role="alert">{deliveryError}</p>}
                    <button className="full" disabled={busy || !cart || !payment}>
                        {busy
                          ? "Loading…"
                          : options.length
                            ? "Update shipping options"
                            : "See shipping options"}
                      </button>
                    </form>
                    {options.length > 0 && (
                      <div className="shipping">
                        <h2>Shipping method</h2>
                        {options.map((o) => (
                          <label className="shipping-option" key={o.id}>
                            <input
                              type="radio"
                              name="shipping"
                              checked={selected === o.id}
                              disabled={busy}
                              onChange={() => setSelected(o.id)}
                            />
                            <span>{o.name}</span>
                            <strong>
                              {price(o.amount ?? o.calculated_price?.calculated_amount)}
                            </strong>
                          </label>
                        ))}
                        {payment?.mode === "stripe" ? (
                          <p>Pay by FPX online banking, credit or debit card, or GrabPay.</p>
                        ) : (
                          <p className="notice">
                            Test payment. Placing this order will not charge you.
                          </p>
                        )}
                        <button
                          className="full"
                          disabled={busy || !selected || !payment}
                          onClick={complete}
                        >
                          {busy
                            ? "Please wait…"
                            : payment?.mode === "stripe"
                              ? "Continue to payment"
                              : "Place test order"}
                        </button>
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}
          </>
        )}
      </main>
      <footer>
        {step === "cart" && <ShopLinks />}
        {step === "shop" && (
          <div className="store-info">
            <section id="about" aria-labelledby="about-title">
              <h2 id="about-title">About Everyday Goods MY</h2>
              <p>Everyday essentials delivered across Malaysia.</p>
            </section>
            <section id="contact" aria-labelledby="contact-title">
              <h2 id="contact-title">Contact</h2>
              <p>For WhatsApp order updates and order status, opt in at checkout and follow the setup steps on your confirmation page.</p>
            </section>
          </div>
        )}
        <p>Everyday Goods MY</p>
      </footer>
    </div>
  );
}
