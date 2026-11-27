import { describe, expect, it } from "vitest";
import { resolveStudioPort, resolveStudioProjectRoot, resolveStudioWebRoot } from "./runtime-env.js";

describe("Skoob Studio runtime environment", () => {
  it("uses Skoob runtime variables", () => {
    const env = {
      SKOOB_STUDIO_PORT: "5001",
      SKOOB_PROJECT_ROOT: "./skoob-project",
    };

    expect(resolveStudioPort(env)).toBe(5001);
    expect(resolveStudioProjectRoot({ env, cwd: "/workspace", argv: ["node", "studio"] }))
      .toBe("/workspace/skoob-project");
  });

  it("serves the current Web distribution on 9002 in unified mode", () => {
    expect(resolveStudioPort({ SKOOB_SERVE_WEB: "1" })).toBe(9002);
    expect(resolveStudioWebRoot({ env: { SKOOB_SERVE_WEB: "1" }, studioRoot: "/app/packages/studio" }))
      .toBe("/app/packages/web/dist");
    expect(resolveStudioWebRoot({ env: {}, studioRoot: "/app/packages/studio" })).toBeUndefined();
    expect(resolveStudioPort({ SKOOB_SERVE_WEB: "1", SKOOB_STUDIO_PORT: "9102" })).toBe(9102);
  });

  it.each(["0", "-1", "9002bad", "65536"])("rejects invalid ports: %s", (port) => {
    expect(() => resolveStudioPort({ SKOOB_STUDIO_PORT: port })).toThrow("Invalid SKOOB_STUDIO_PORT");
  });

  it("rejects an extra preview listener or legacy UI in the unified distribution", () => {
    expect(() => resolveStudioWebRoot({ env: {
      SKOOB_SERVE_WEB: "1", SKOOB_AGENT_PREVIEW_ORIGIN: "http://localhost:9088",
    }, studioRoot: "/app/packages/studio" })).toThrow("separate agent preview listener");
    expect(() => resolveStudioWebRoot({ env: {
      SKOOB_SERVE_WEB: "1", SKOOB_SERVE_LEGACY_UI: "1",
    }, studioRoot: "/app/packages/studio" })).toThrow("SKOOB_SERVE_LEGACY_UI");
  });

  it("falls back to the existing defaults", () => {
    expect(resolveStudioPort({})).toBe(4579);
    expect(resolveStudioProjectRoot({
      env: {},
      cwd: "/workspace",
      argv: ["node", "studio"],
    })).toBe("/workspace");
  });
});
