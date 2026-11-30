import { useState } from "react";

export type Product = {
  id: string;
  title: string;
  handle?: string;
  description?: string;
  thumbnail?: string;
  categoryHandles: string[];
  variants: {
    id: string;
    title: string;
    calculated_price?: { calculated_amount?: number };
  }[];
};

const categories = [
  { handle: "coffee", title: "Coffee" },
  { handle: "tea", title: "Tea" },
  { handle: "cups-and-brewing", title: "Cups & Brewing" },
] as const;

type Category = (typeof categories)[number]["handle"];

type CatalogProps = {
  products: Product[];
  ready: boolean;
  busy: boolean;
  error: string;
  announcement: string;
  price: (amount: number | undefined) => string;
  onAdd: (variantId: string, title: string) => void;
};

export default function Catalog({ products, ready, busy, error, announcement, price, onAdd }: CatalogProps) {
  const [selected, setSelected] = useState<Category | "all">("all");
  const all = selected === "all";
  const primaryCategory = (product: Product) =>
    categories.find(({ handle }) => product.categoryHandles.includes(handle))?.handle;
  const sections = categories
    .filter(({ handle }) => all || handle === selected)
    .map(({ handle, title }) => ({
      handle,
      title,
      products: products.filter((product) =>
        all ? primaryCategory(product) === handle : product.categoryHandles.includes(handle),
      ),
    }));
  const remaining = all ? products.filter((product) => !primaryCategory(product)) : [];
  const visibleSections = [
    ...sections.filter((section) => section.products.length),
    ...(remaining.length ? [{ handle: "other", title: "Other products", products: remaining }] : []),
  ];
  const visibleCount = all ? products.length : visibleSections[0]?.products.length ?? 0;

  return (
    <section id="shop" className="catalog" aria-labelledby="catalog-title">
      <h2 id="catalog-title">Featured products</h2>
      {products.length > 0 && (
        <div className="catalog-filters">
          <div className="catalog-categories" role="group" aria-label="Product category">
            <button type="button" aria-pressed={all} onClick={() => setSelected("all")}>All products</button>
            {categories.map(({ handle, title }) => (
              <button type="button" key={handle} aria-pressed={selected === handle} onClick={() => setSelected(handle)}>
                {title}
              </button>
            ))}
          </div>
          <p className="catalog-count" role="status">{visibleCount} {visibleCount === 1 ? "product" : "products"}</p>
        </div>
      )}
      <p className={announcement ? "bag-announcement" : "visually-hidden"} role="status">{announcement}</p>
      {visibleSections.map((section) => (
        <section className="catalog-group" key={section.handle} aria-labelledby={`catalog-${section.handle}`}>
          <h3 id={`catalog-${section.handle}`}>{section.title}</h3>
          <div className="products">
            {section.products.map((product) => (
              <article className="product card" key={product.id} onPointerDown={() => {
                const handle = product.handle;
                if (handle && /^[A-Za-z0-9_-]{1,59}$/.test(handle)) window.dispatchEvent(new CustomEvent("hl-support-context", { detail: `prod_${handle}` }));
              }} onFocus={() => {
                const handle = product.handle;
                if (handle && /^[A-Za-z0-9_-]{1,59}$/.test(handle)) window.dispatchEvent(new CustomEvent("hl-support-context", { detail: `prod_${handle}` }));
              }}>
                <div className="product-image">
                  {product.thumbnail && (
                    <img src={product.thumbnail} alt="" width="480" height="384" loading="lazy" decoding="async"
                      onError={(event) => { event.currentTarget.hidden = true; }} />
                  )}
                </div>
                <div className="product-info">
                  <h4>{product.title}</h4>
                  {product.description && <p>{product.description}</p>}
                  {product.variants.map((variant) => (
                    <div className="variant" key={variant.id}>
                      <div>
                        <strong>{price(variant.calculated_price?.calculated_amount)}</strong>
                        {product.variants.length > 1 && <small>{variant.title}</small>}
                      </div>
                      <button type="button" disabled={busy}
                        aria-label={`Add to bag: ${product.title}${product.variants.length > 1 ? `, ${variant.title}` : ""}`}
                        onClick={() => onAdd(variant.id, product.title)}>
                        Add to bag
                      </button>
                    </div>
                  ))}
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
      {!ready && <p className="muted" role="status">Loading products…</p>}
      {ready && !error && !visibleCount && (
        <p className="muted">{all ? "No products are currently available." : "No products are currently available in this category."}</p>
      )}
    </section>
  );
}
