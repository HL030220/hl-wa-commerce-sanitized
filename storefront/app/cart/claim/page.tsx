"use client";
import { useState } from "react";

export default function ClaimPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function claim() {
    setBusy(true);
    try {
      const token = new URLSearchParams(location.search).get("token");
      const response = await fetch("/api/cart/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }), cache: "no-store" });
      if (!response.ok) throw new Error("Claim failed");
      location.replace("/cart");
    } catch { setError("This link is invalid, expired, or already used. Please request a new link."); setBusy(false); }
  }
  return <main className="claim-page"><section className="card"><h1>Open your shopping bag</h1><p>Use this link to load your selected items into this browser.</p><button className="button" disabled={busy} onClick={() => void claim()}>Open shopping bag</button>{error && <p role="alert">{error}</p>}</section></main>;
}
