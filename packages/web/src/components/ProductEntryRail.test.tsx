import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { ProductEntryRail } from "./ProductEntryRail";

it("uses one link per product, keeps the full name, supplies a missing-logo initial, and hides an empty rail", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const products = Array.from({ length: 9 }, (_, index) => ({
    name: index === 0 ? "中转站 GaoTK" : "名称较长的产品布局测试",
    href: `https://relay.example/${index}`,
    logo: index === 0 ? "/brand/gaotk.svg" : undefined,
  }));
  try {
    await act(async () => root.render(<ProductEntryRail products={products} />));
    const links = [...host.querySelectorAll("a")];
    expect(links).toHaveLength(9);
    expect(links[0].href).toBe(products[0].href);
    expect(links[0].target).toBe("_blank");
    expect(links[0].rel).toBe("noopener noreferrer");
    expect(links[1].title).toBe(products[1].name);
    expect(host.querySelector(".product-entry-monogram")?.textContent).toBe("名");
    expect(host.querySelectorAll("button, h2, p")).toHaveLength(0);
    await act(async () => root.render(<ProductEntryRail products={[]} />));
    expect(host.childElementCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
