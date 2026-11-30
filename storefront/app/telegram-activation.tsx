"use client";
import { useEffect, useState } from "react";
import QRCode from "qrcode";

type Activation = { state: "verified" | "pending" | "expired" | "disabled" } | { token: string };

async function request(method: "GET" | "POST"): Promise<Activation | null> {
  const isPost = method === "POST";
  const response = await fetch("/api/order/telegram-activation", {
    method,
    cache: "no-store",
    headers: isPost ? { "content-type": "application/json" } : undefined,
    body: isPost ? "{}" : undefined,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Telegram activation request failed");
  return response.json();
}

export default function TelegramActivation({ username }: { username: string }) {
  const [activation, setActivation] = useState<Activation | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [qr, setQr] = useState<{ link: string; dataUrl: string }>();
  const link = activation && "token" in activation
    ? `https://t.me/${username}?start=act_${activation.token}`
    : undefined;

  useEffect(() => {
    let active = true;
    void request("POST").then((result) => {
      if (active) setActivation(result);
    }).catch(() => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (!link) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 30 * 60 * 1000;
    void QRCode.toDataURL(link, { width: 256 }).then((dataUrl) => {
      if (active) setQr({ link, dataUrl });
    }).catch(() => undefined);

    async function poll() {
      try {
        const result = await request("GET");
        if (active && (!result || ("state" in result && result.state !== "pending"))) {
          setActivation(result);
          return;
        }
      } catch {
        // 短暂断网时保留当前链接，继续查询实际绑定状态。
      }
      if (active && Date.now() < deadline) timer = setTimeout(poll, 3000);
      else if (active) setActivation({ state: "expired" });
    }
    timer = setTimeout(poll, 3000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [link]);

  function retry() {
    setActivation(null);
    setFailed(false);
    setAttempt((previous) => previous + 1);
  }

  const state = activation && "state" in activation ? activation.state : undefined;
  if (!failed && (!activation || state === "disabled")) return null;
  return (
    <div className="wa-activation">
      <h2>Get order updates on Telegram</h2>
      {link && (
        <>
          <a className="wa-open" href={link} target="_blank" rel="noopener noreferrer">Open Telegram</a>
          {qr && qr.link === link && (
            <div className="wa-qr">
              <img src={qr.dataUrl} alt="QR code to open Telegram" />
              <p>Scan with your phone to open Telegram</p>
            </div>
          )}
          <p>Tap Start in Telegram to finish linking your order.</p>
        </>
      )}
      {state === "verified" && <p role="status">Telegram updates are on. You can now check your order status on Telegram.</p>}
      {state === "expired" && <p>This link has expired.</p>}
      {failed && <p role="alert">Unable to set up Telegram updates. Please try again.</p>}
      {(failed || state === "expired") && (
        <button type="button" onClick={retry}>{failed ? "Try again" : "Get a new link"}</button>
      )}
    </div>
  );
}
