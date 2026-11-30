"use client";

import { useEffect, useRef, useState } from "react";

type Activation = {
  state: "none" | "disabled" | "not_eligible" | "pending" | "expired" | "mismatch_pending" | "verified";
  code?: string;
  waLink?: string;
  qrDataUrl?: string | null;
  maskedCheckoutE164?: string;
  maskedSenderE164?: string;
  maskedVerifiedE164?: string;
};

let initialRequest: Promise<Activation | null> | null = null;

async function request(suffix = "", method: "GET" | "POST" = "GET", body?: object): Promise<Activation | null> {
  const isPost = method === "POST";
  const response = await fetch(`/api/order/wa-activation${suffix}`, {
    method,
    headers: isPost ? { "content-type": "application/json" } : undefined,
    body: isPost ? JSON.stringify(body ?? {}) : undefined,
    cache: "no-store",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Activation request failed");
  return response.json() as Promise<Activation>;
}

function issueInitially() {
  if (!initialRequest) {
    const pending = request("", "POST");
    initialRequest = pending;
    void pending
      .finally(() => {
        if (initialRequest === pending) initialRequest = null;
      })
      .catch(() => undefined);
  }
  return initialRequest;
}

export default function WhatsAppActivation() {
  const [activation, setActivation] = useState<Activation | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const actionInFlight = useRef(false);
  const deadline = useRef(0);

  useEffect(() => {
    let active = true;
    const current = ++generation.current;
    deadline.current = Date.now() + 15 * 60 * 1000;
    void issueInitially()
      .then((result) => {
        if (active && current === generation.current) setActivation(result);
      })
      .catch(() => {
        if (active && current === generation.current) setFailed(true);
      });
    return () => {
      active = false;
      generation.current++;
    };
  }, []);

  useEffect(() => {
    if (activation?.state !== "pending" && activation?.state !== "mismatch_pending") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (actionInFlight.current) {
        if (active && Date.now() < deadline.current) timer = setTimeout(poll, 3000);
        return;
      }
      const current = generation.current;
      try {
        const result = await request();
        if (!active || current !== generation.current || actionInFlight.current) return;
        setActivation((previous) =>
          result?.state === "pending" && previous?.state === "pending"
            ? { ...previous, ...result }
            : result,
        );
      } catch {
        if (!active || current !== generation.current) return;
        setFailed(true);
        return;
      }
      if (active && Date.now() < deadline.current) timer = setTimeout(poll, 3000);
    };
    if (Date.now() < deadline.current) timer = setTimeout(poll, 3000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [activation?.state]);

  async function act(accept?: boolean) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    const current = ++generation.current;
    try {
      let result: Activation | null;
      if (accept === undefined) result = await request("", "POST");
      else {
        result = await request("/confirm", "POST", { accept });
        if (!accept) result = await request("", "POST");
      }
      if (current === generation.current) {
        deadline.current = Date.now() + 15 * 60 * 1000;
        setActivation(result);
        setFailed(false);
      }
    } catch {
      if (current === generation.current) setFailed(true);
    } finally {
      actionInFlight.current = false;
      if (current === generation.current) setBusy(false);
    }
  }

  if (failed) {
    return (
      <div className="wa-activation" role="alert">
        We couldn't set up WhatsApp updates right now. Please refresh the page to try again.
      </div>
    );
  }
  if (!activation || activation.state === "none" || activation.state === "disabled" || activation.state === "not_eligible") return null;
  return (
    <div className="wa-activation">
      {activation.state === "pending" && activation.waLink && (
        <>
          <h2>Get order updates on WhatsApp</h2>
          <a className="wa-open" href={activation.waLink} target="_blank" rel="noopener noreferrer">
            Open WhatsApp
          </a>
          {activation.qrDataUrl && (
            <div className="wa-qr">
              <img src={activation.qrDataUrl} alt="QR code to open WhatsApp" />
              <p>Scan with your phone to open WhatsApp</p>
            </div>
          )}
          <p>Your code: {activation.code}</p>
          <p>This code expires in 24 hours. Send the prefilled message without editing the code.</p>
        </>
      )}
      {activation.state === "expired" && (
        <>
          <p>This code has expired.</p>
          <button disabled={busy} onClick={() => void act()}>
            Get a new code
          </button>
        </>
      )}
      {activation.state === "mismatch_pending" && (
        <>
          <p>
            Your WhatsApp number {activation.maskedSenderE164} differs from checkout number{" "}
            {activation.maskedCheckoutE164}. Use this WhatsApp number for order updates?
          </p>
          <div className="wa-actions">
            <button disabled={busy} onClick={() => void act(true)}>
              Confirm
            </button>
            <button disabled={busy} onClick={() => void act(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {activation.state === "verified" && (
        <p>
          WhatsApp updates are on for {activation.maskedVerifiedE164}. You can now check your order
          status on WhatsApp.
        </p>
      )}
    </div>
  );
}
