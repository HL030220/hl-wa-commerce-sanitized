"use client";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import QRCode from "qrcode";

type Config = { botUsername: string; widgetSubtext: string };
export default function TelegramChatWidget() {
  const pathname = usePathname();
  const [config, setConfig] = useState<Config>({ botUsername: "", widgetSubtext: "" });
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState("storefront");
  const [qr, setQr] = useState<{ size: number; cells: boolean[] } | null>(null);
  useEffect(() => {
    void fetch("/api/support-config", { cache: "no-store" }).then((r) => r.json()).then(setConfig).catch(() => {});
    const update = (event: Event) => {
      const next = (event as CustomEvent<unknown>).detail;
      if (typeof next === "string" && /^(?:storefront|prod_[A-Za-z0-9_-]{1,59}|ord_[1-9]\d{0,9})$/.test(next)) setContext(next);
    };
    window.addEventListener("hl-support-context", update);
    return () => window.removeEventListener("hl-support-context", update);
  }, []);
  useEffect(() => {
    let next = "storefront";
    if (pathname === "/confirmation") {
      try {
        const receipt = JSON.parse(sessionStorage.getItem("demo_completed_order") || "null");
        if (Number.isSafeInteger(receipt?.display_id) && receipt.display_id > 0 && receipt.display_id <= 2_147_483_647) next = `ord_${receipt.display_id}`;
      } catch {}
    }
    setContext(next);
  }, [pathname]);
  const link = `https://t.me/${config.botUsername}?start=${context}`;
  useEffect(() => {
    if (!config.botUsername || !open) return;
    const code = QRCode.create(link, { errorCorrectionLevel: "M" });
    setQr({ size: code.modules.size, cells: Array.from(code.modules.data, Boolean) });
  }, [link, config.botUsername, open]);
  if (!config.botUsername) return null;
  return <aside className="tg-widget" aria-label="Telegram support">
    {open && <div className="tg-panel" id="tg-panel"><button className="tg-close" type="button" aria-label="Close support" onClick={() => setOpen(false)}>×</button>
      <h2>HL AI Concierge</h2><p className="tg-tagline">24/7 Instant · No Whitelist Needed</p>
      <p>Ask about products, brewing and store policies, or try order tracking with #DEMO101.</p>
      {qr && <svg className="tg-qr" viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`} role="img" aria-label="QR code to chat on Telegram" shapeRendering="crispEdges"><rect x="-4" y="-4" width={qr.size + 8} height={qr.size + 8} fill="white" />{qr.cells.map((cell, i) => cell && <rect key={i} x={i % qr.size} y={Math.floor(i / qr.size)} width="1" height="1" fill="#174b2c" />)}</svg>}
      <a className="tg-link" href={link} target="_blank" rel="noopener noreferrer">Chat on Telegram</a>
    </div>}
    <button className="tg-launch" type="button" aria-expanded={open} aria-controls="tg-panel" aria-label="Open Telegram support" onClick={() => setOpen(!open)}><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.4 3.2 2.7 10.4c-1.3.5-1.3 1.2-.2 1.5l4.8 1.5 1.8 5.5c.2.6.1.8.8.8.5 0 .8-.2 1.1-.5l2.3-2.2 4.7 3.4c.9.5 1.5.2 1.7-.8l3.1-14.6c.3-1.3-.5-1.9-1.4-1.5ZM8 13l10.8-6.8c.5-.3 1-.1.6.2l-8.9 8-.4 4.1L8 13Z" /></svg></button>
    {config.widgetSubtext && <span className="tg-subtext" title={config.widgetSubtext}>{config.widgetSubtext}</span>}
  </aside>;
}
