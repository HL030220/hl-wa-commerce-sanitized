"use client";

import { useEffect, useRef, useState } from "react";

type Intent = { status: string; last_payment_error?: unknown };
type StripeResult = { paymentIntent?: Intent; error?: { message?: string } };
type PaymentElement = {
  mount: (node: HTMLElement) => void;
  destroy: () => void;
  on: (event: "ready" | "loaderror", callback: () => void) => void;
};
type Elements = {
  create: (type: "payment", options: { layout: "accordion"; paymentMethodOrder: string[] }) => PaymentElement;
};
type StripeClient = {
  elements: (options: { clientSecret: string }) => Elements;
  retrievePaymentIntent: (secret: string) => Promise<StripeResult>;
  confirmPayment: (options: {
    elements: Elements;
    confirmParams: { return_url: string };
    redirect: "if_required";
  }) => Promise<StripeResult>;
};
type StripeFactory = (key: string, options: { locale: "en" }) => StripeClient;

let stripeScript: Promise<StripeFactory> | undefined;
function loadStripe() {
  stripeScript ??= new Promise<StripeFactory>((resolve, reject) => {
    const browser = window as Window & { Stripe?: StripeFactory };
    if (browser.Stripe) {
      resolve(browser.Stripe);
      return;
    }
    const script = document.createElement("script");
    script.src = "https://js.stripe.com/v3/";
    script.onload = () => {
      if (browser.Stripe) resolve(browser.Stripe);
      else reject(new Error("Stripe.js did not initialize"));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error("Stripe.js could not be loaded"));
    };
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    stripeScript = undefined;
    throw error;
  });
  return stripeScript;
}

type State = "loading" | "payable" | "pending" | "paid" | "unavailable" | "expired";

export default function StripePayment({
  publishableKey, clientSecret, total, test, onPaid, onRestart,
}: {
  publishableKey: string;
  clientSecret: string;
  total: string;
  test: boolean;
  onPaid: () => Promise<void>;
  onRestart: () => Promise<void>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const stripe = useRef<StripeClient | null>(null);
  const elements = useRef<Elements | null>(null);
  const inFlight = useRef(false);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const finish = useRef(onPaid);
  useEffect(() => { finish.current = onPaid; }, [onPaid]);
  const [state, setState] = useState<State>("loading");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let disposed = false;
    let element: PaymentElement | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    async function check() {
      if (disposed || inFlight.current) return;
      clearTimeout(timer);
      inFlight.current = true;
      setBusy(true);
      setMessage("");
      try {
        if (!stripe.current) {
          const factory = await loadStripe();
          if (disposed) return;
          stripe.current = factory(publishableKey, { locale: "en" });
        }
        const { paymentIntent } = await stripe.current.retrievePaymentIntent(clientSecret);
        if (disposed) return;
        if (!paymentIntent) throw new Error("Payment status unavailable");
        switch (paymentIntent.status) {
          case "succeeded":
            setState("paid");
            try {
              await finish.current();
            } catch {
              if (!disposed) setMessage("Your payment went through. Check again to retrieve your order confirmation.");
            }
            break;
          case "requires_payment_method":
          case "requires_confirmation": {
            setState("payable");
            if (paymentIntent.last_payment_error) setMessage("The payment was not completed. Please try again.");
            if (!element && container.current) {
              elements.current = stripe.current.elements({ clientSecret });
              element = elements.current.create("payment", {
                layout: "accordion",
                paymentMethodOrder: ["fpx", "card", "grabpay"],
              });
              element.on("ready", () => setReady(true));
              element.on("loaderror", () => {
                element?.destroy();
                element = undefined;
                elements.current = null;
                setReady(false);
                setState("unavailable");
                setMessage("The payment form could not load. Please check again.");
              });
              element.mount(container.current);
            }
            break;
          }
          case "canceled":
            setState("expired");
            break;
          default:
            setState("pending");
            if (paymentIntent.status === "processing" && polls++ < 5)
              timer = setTimeout(() => void check(), 3000);
        }
      } catch {
        if (!disposed) {
          setState("unavailable");
          setMessage("We could not check the payment. Please check again before making another payment.");
        }
      } finally {
        if (!disposed) {
          inFlight.current = false;
          setBusy(false);
        }
      }
    }
    refresh.current = check;
    void check();
    return () => {
      disposed = true;
      clearTimeout(timer);
      element?.destroy();
      stripe.current = null;
      elements.current = null;
      inFlight.current = false;
    };
  }, [publishableKey, clientSecret]);

  async function pay(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || !stripe.current || !elements.current || !ready) return;
    inFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const { error } = await stripe.current.confirmPayment({
        elements: elements.current,
        confirmParams: { return_url: new URL("/checkout", window.location.origin).href },
        redirect: "if_required",
      });
      if (error) {
        await reloadAfterError(error.message);
        return;
      }
    } catch {
      // 网络中断时先重新读取支付状态，避免重复付款。
      setState("unavailable");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
    await refresh.current();
  }

  async function reloadAfterError(message?: string) {
    inFlight.current = false;
    await refresh.current();
    if (message) setMessage((current) => current || message);
  }

  return (
    <form className="shipping" onSubmit={pay}>
      <h2>Payment method</h2>
      {test && <p className="notice">Stripe test mode. No money will be charged.</p>}
      <div hidden={state !== "payable"} ref={container} />
      {message && <p role="alert">{message}</p>}
      {state === "loading" && <p role="status">Loading secure payment…</p>}
      {state === "pending" && <p role="status">Payment is awaiting confirmation. Complete any steps in your bank or wallet, then check again.</p>}
      {state === "paid" && <p role="status">Payment verified. Confirming your order…</p>}
      {state === "expired" && <p role="status">This payment session has expired.</p>}
      {state === "payable" && <button className="full" disabled={!ready || busy}>Pay {total}</button>}
      {["pending", "paid", "unavailable"].includes(state) && (
        <button type="button" disabled={busy} onClick={() => void refresh.current()}>Check payment status</button>
      )}
      {state === "expired" && (
        <button type="button" disabled={busy} onClick={() => void onRestart()}>Start a new payment</button>
      )}
    </form>
  );
}
