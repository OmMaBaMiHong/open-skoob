import { useDragToScroll } from "./useDragToScroll";
import "./ProductEntryRail.css";

export function ProductEntryRail({ products }: {
  readonly products: ReadonlyArray<{ readonly name: string; readonly shortName?: string; readonly href: string; readonly logo?: string }>;
}) {
  const track = useDragToScroll<HTMLDivElement>();
  if (products.length === 0) return null;
  return <nav className="product-entry-rail" aria-label="产品快捷入口">
    <div className={`product-entry-track${track.dragging ? " is-dragging" : ""}`} tabIndex={0}
      aria-label="产品入口，可横向滚动" ref={track.ref} {...track.handlers}>
      {products.map(product => <a className="product-entry-link" key={product.href} href={product.href}
        target="_blank" rel="noopener noreferrer" title={product.name}
        aria-label={`${product.name}（在新标签页打开）`}>
        {product.logo ? <img className="product-entry-logo" src={product.logo} alt="" width={18} height={18} />
          : <span className="product-entry-monogram" aria-hidden="true">{Array.from(product.name)[0]}</span>}
        <span className="product-entry-name">{product.name}</span>
        {product.shortName && <span className="product-entry-short-name">{product.shortName}</span>}
      </a>)}
    </div>
  </nav>;
}
