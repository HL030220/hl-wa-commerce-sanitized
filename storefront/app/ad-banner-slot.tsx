"use client";

import { useEffect, useState } from "react";

type Banner = { imageUrl: string; alt: string; linkUrl?: string };

function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  try {
    const url = new URL(value, window.location.origin);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    // 忽略无法显示的广告资源。
  }
}

export default function AdBannerSlot({ placement, apiUrl }: { placement: string; apiUrl: string }) {
  const [banner, setBanner] = useState<Banner | null>(null);

  useEffect(() => {
    const endpoint = webUrl(apiUrl);
    if (!endpoint) return;
    const url = new URL(endpoint);
    url.searchParams.set("placement", placement);
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(1500)]);

    async function load() {
      try {
        const response = await fetch(url, {
          signal,
          credentials: "omit",
          referrerPolicy: "no-referrer",
        });
        if (!response.ok) return;
        const data = await response.json();
        const imageUrl = webUrl(data?.image_url);
        if (!signal.aborted && imageUrl && typeof data?.alt === "string" && data.alt.trim()) {
          setBanner({ imageUrl, alt: data.alt, linkUrl: webUrl(data.link_url) });
        }
      } catch {
        // 广告请求失败时，保持广告位为空。
      }
    }

    void load();
    return () => lifetime.abort();
  }, [apiUrl, placement]);

  if (!banner) return null;
  const image = <img src={banner.imageUrl} alt={banner.alt} referrerPolicy="no-referrer"
    onError={() => setBanner(null)} style={{ display: "block", width: "100%", height: "auto" }} />;
  return (
    <aside aria-label="Promotion" style={{ marginTop: 16 }}>
      {banner.linkUrl ? <a href={banner.linkUrl} rel="noreferrer">{image}</a> : image}
    </aside>
  );
}
