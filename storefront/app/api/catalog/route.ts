import {
  hlStoreFetch,
  noStoreJson,
  PublishableKeyMissingError,
  resolveMalaysiaRegionId,
} from "../../lib/hl-bff";

export const dynamic = "force-dynamic";

const demoProducts = new Map([
  ["demo-coffee", { image: "malaysian-coffee", legacyCategory: "coffee", position: 0 }],
  ["demo-ipoh-white-coffee", { image: "ipoh-white-coffee", position: 1 }],
  ["demo-dark-roast-coffee", { image: "dark-roast-coffee", position: 2 }],
  ["demo-drip-bag-coffee", { image: "drip-bag-coffee", position: 3 }],
  ["demo-tea", { image: "local-tea", legacyCategory: "tea", position: 4 }],
  ["demo-cameron-highlands-tea", { image: "cameron-highlands-tea", position: 5 }],
  ["demo-jasmine-green-tea", { image: "jasmine-green-tea", position: 6 }],
  ["demo-pandan-lemongrass-tea", { image: "pandan-lemongrass-tea", position: 7 }],
  ["demo-mug", { image: "ceramic-mug", legacyCategory: "cups-and-brewing", position: 8 }],
  ["demo-cork-coasters", { image: "cork-coasters", position: 9 }],
  ["demo-steel-tea-infuser", { image: "steel-tea-infuser", position: 10 }],
  ["demo-glass-teapot", { image: "glass-teapot", position: 11 }],
]);

function demoProduct(handle: unknown) {
  return typeof handle === "string" ? demoProducts.get(handle) : undefined;
}

export async function GET() {
  try {
    const regionId = await resolveMalaysiaRegionId();
    const fields = encodeURIComponent("+variants.calculated_price,+*categories");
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
          .sort((a, b) => (demoProduct(a.handle)?.position ?? Number.MAX_SAFE_INTEGER) - (demoProduct(b.handle)?.position ?? Number.MAX_SAFE_INTEGER))
          .map((product) => {
            const demo = demoProduct(product.handle);
            const thumbnail = typeof product.thumbnail === "string" && product.thumbnail.trim()
              ? product.thumbnail
              : demo && `/images/${demo.image}.webp`;
            const categoryHandles = Array.isArray(product.categories)
              ? product.categories.flatMap((category) =>
                  typeof category?.handle === "string" && category.handle ? [category.handle] : [],
                )
              : [];
            if (!categoryHandles.length && demo?.legacyCategory) categoryHandles.push(demo.legacyCategory);
            return {
              id: String(product.id ?? ""),
              title: String(product.title ?? ""),
              ...(typeof product.handle === "string" ? { handle: product.handle } : {}),
              ...(typeof product.description === "string" && product.description
                ? { description: product.description }
                : {}),
              ...(thumbnail ? { thumbnail } : {}),
              categoryHandles,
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
