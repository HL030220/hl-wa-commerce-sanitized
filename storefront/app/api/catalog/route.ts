import {
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  resolveMalaysiaRegionId,
} from "../../lib/hl-bff";

export const dynamic = "force-dynamic";

const demoThumbnails = new Map([
  ["demo-coffee", "/images/malaysian-coffee.webp"],
  ["demo-tea", "/images/local-tea.webp"],
  ["demo-mug", "/images/ceramic-mug.webp"],
]);

export async function GET() {
  try {
    const regionId = await resolveMalaysiaRegionId();
    const fields = encodeURIComponent("+variants.calculated_price");
    const response = await hlStoreFetch(
      `products?region_id=${encodeURIComponent(regionId)}&fields=${fields}`,
    );
    if (!response.ok) {
      return noStoreJson({ message: "Catalog is temporarily unavailable" }, response.status);
    }
    const data = (await response.json()) as { products?: unknown[] };
    const products = Array.isArray(data.products)
      ? data.products
          .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === "object")
          .map((product) => {
            const thumbnail = typeof product.thumbnail === "string" && product.thumbnail.trim()
              ? product.thumbnail
              : typeof product.handle === "string" ? demoThumbnails.get(product.handle) : undefined;
            return {
              id: String(product.id ?? ""),
              title: String(product.title ?? ""),
              ...(typeof product.description === "string" && product.description
                ? { description: product.description }
                : {}),
              ...(thumbnail ? { thumbnail } : {}),
              variants: Array.isArray(product.variants)
                ? product.variants
                    .filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object")
                    .map((variant) => {
                      const calc =
                        variant.calculated_price && typeof variant.calculated_price === "object"
                          ? (variant.calculated_price as { calculated_amount?: unknown })
                          : undefined;
                      return {
                        id: String(variant.id ?? ""),
                        title: String(variant.title ?? ""),
                        ...(typeof calc?.calculated_amount === "number"
                          ? { calculated_price: { calculated_amount: calc.calculated_amount } }
                          : {}),
                      };
                    })
                : [],
            };
          })
      : [];
    return noStoreJson({ products });
  } catch (error) {
    if (error instanceof PublishableKeyMissingError) {
      return noStoreJson({ message: "Store configuration is temporarily unavailable" }, 503);
    }
    return noStoreJson({ message: "Store service is temporarily unavailable" }, 503);
  }
}
