// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { GraphData } from "../novel-graph/graph-layout";

vi.mock("react-force-graph-2d", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  let previousData: any;
  let previousNode: any;
  let previousLink: any;
  return {
    default: React.forwardRef((props: Record<string, any>, _ref) => {
      const sameData = previousData === props.graphData;
      const sameNode = previousNode === props.graphData.nodes[0];
      const sameLink = previousLink === props.graphData.links[0];
      if (previousData === undefined) {
        props.graphData.nodes[0].x = 123;
        props.graphData.nodes[0].y = -45;
      }
      previousData = props.graphData;
      previousNode = props.graphData.nodes[0];
      previousLink = props.graphData.links[0];
      return React.createElement("div", {
        "data-testid": "force-graph",
        "data-bg": props.backgroundColor,
        "data-same-data": String(sameData),
        "data-same-node": String(sameNode),
        "data-same-link": String(sameLink),
        "data-node-x": String(props.graphData.nodes[0].x),
        "data-node-y": String(props.graphData.nodes[0].y),
      });
    }),
  };
});

vi.mock("react-force-graph-3d", () => ({ default: () => null }));
vi.mock("three/examples/jsm/renderers/CSS2DRenderer.js", () => ({
  CSS2DRenderer: class {},
  CSS2DObject: class {},
}));

import { GraphCanvas } from "./GraphCanvas";

const graph: GraphData = {
  nodes: [
    { id: "author", label: "作者", kind: "Author" },
    { id: "book", label: "作品", kind: "Book" },
  ],
  edges: [{ id: "authored", source: "author", target: "book", type: "AUTHORED" }],
};

const themeTokens = ["--bg", "--text", "--accent", "--danger", "--graph-link", "--graph-link-muted", "--graph-link-highlight", "--graph-author", "--graph-book", "--graph-genre", "--graph-setting"];
const previousTheme = document.documentElement.dataset.theme;
const previousTokens = new Map(themeTokens.map((name) => [name, document.documentElement.style.getPropertyValue(name)]));
const originalResizeObserver = globalThis.ResizeObserver;

function setTheme(theme: "light" | "dark"): void {
  const color = theme === "dark" ? "#ffffff" : "#000000";
  document.documentElement.dataset.theme = theme;
  for (const token of themeTokens) document.documentElement.style.setProperty(token, color);
}

afterEach(() => {
  if (previousTheme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = previousTheme;
  for (const [name, value] of previousTokens) {
    if (value) document.documentElement.style.setProperty(name, value);
    else document.documentElement.style.removeProperty(name);
  }
  if (originalResizeObserver) globalThis.ResizeObserver = originalResizeObserver;
  else Reflect.deleteProperty(globalThis, "ResizeObserver");
});

it("keeps graph node/link objects and physics coordinates when the theme changes", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class { observe() {} disconnect() {} },
  });
  setTheme("light");
  const host = document.createElement("div");
  const root = createRoot(host);

  try {
    await act(async () => root.render(<GraphCanvas graph={graph} density="overview" />));
    const lightGraph = host.querySelector<HTMLElement>("[data-testid='force-graph']")!;
    const lightBackground = lightGraph.dataset.bg;

    await act(async () => {
      setTheme("dark");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const darkGraph = host.querySelector<HTMLElement>("[data-testid='force-graph']")!;
    expect(darkGraph.dataset.bg).not.toBe(lightBackground);
    expect(darkGraph.dataset.sameData).toBe("true");
    expect(darkGraph.dataset.sameNode).toBe("true");
    expect(darkGraph.dataset.sameLink).toBe("true");
    expect(darkGraph.dataset.nodeX).toBe("123");
    expect(darkGraph.dataset.nodeY).toBe("-45");
  } finally {
    act(() => root.unmount());
  }
});
