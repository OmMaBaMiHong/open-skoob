import { describe, expect, it } from "vitest";
import { dataSourceEnv, dataSourcePort, onlineDataSourceEnv } from "./data-source-profile.js";

const profile = `SKOOB_DATABASE_URL=postgres://online/db
SKOOB_NEO4J_URI=bolt://online:7687
SKOOB_NEO4J_USER=neo4j
SKOOB_NEO4J_PASSWORD=online-graph
SKOOB_S3_ENDPOINT=http://online:9000
SKOOB_S3_ACCESS_KEY=online-access
SKOOB_S3_SECRET_KEY=online-secret
SKOOB_S3_BUCKET=online-sources
SKOOB_SECRET_KEY=online-encryption
SKOOB_SUB2API_URL=https://accounts.example
SKOOB_SUB2API_ADMIN_API_KEY=online-account-key
SKOOB_OAUTH_CLIENT_ID=online-client
SKOOB_TIANWANG_ORIGIN=https://remote-executor.example
SKOOB_STUDIO_PORT=80
SKOOB_RUNTIME=local`;

describe("developer data source profiles", () => {
  it("uses the configured local API listener while keeping the Vite browser origin for OAuth", () => {
    const env = dataSourceEnv("local", profile, { SKOOB_STUDIO_PORT: "4579" }, "/project");
    expect(env.SKOOB_STUDIO_PORT).toBe("4579");
    expect(env.SKOOB_ALLOWED_ORIGINS).toContain("http://localhost:9002");
    expect(env.SKOOB_SERVE_WEB).toBe("0");
    expect(env.SKOOB_PUBLIC_BASE_URL).toBe("http://localhost:9002");
  });
  it("replaces online identity, model gateway and remote execution when loading local data", () => {
    const local = profile.replace("https://accounts.example", "http://127.0.0.1:8382");
    const env = dataSourceEnv("local", local, {
      SKOOB_SUB2API_URL: "https://accounts.production", SKOOB_SUB2API_ADMIN_PASSWORD: "online-password",
      SKOOB_OAUTH_CLIENT_SECRET: "online-secret", SKOOB_GAOTK_LLM_BASE: "https://online-model/v1",
      SKOOB_CLOUD_ORIGIN: "https://cloud", SKOOB_ENGINE_API_BASE_URL: "https://remote-engine",
      SKOOB_ENGINE_API_KEY: "remote-key",
    }, "/project");
    expect(env.SKOOB_DATA_SOURCE).toBe("local");
    expect(env.SKOOB_STUDIO_PORT).toBe("9002");
    expect(env.SKOOB_SUB2API_URL).toBe("http://127.0.0.1:8382");
    expect(env.SKOOB_SUB2API_ADMIN_PASSWORD).toBeUndefined();
    expect(env.SKOOB_OAUTH_CLIENT_SECRET).toBeUndefined();
    expect(env.SKOOB_CLOUD_ORIGIN).toBe("http://localhost:9002");
    expect(env.SKOOB_GAOTK_LLM_BASE).toBe("http://127.0.0.1:8382/v1");
    expect(env.SKOOB_ENGINE_API_BASE_URL).toBe("");
    expect(env.SKOOB_ENGINE_API_KEY).toBe("");
    expect(env.SKOOB_DATA_DIR).toBe("/project/.skoob");
    expect(env.SKOOB_EXECUTION_HOST).toBe("shared");
  });
  it("runs the current local host with a complete online storage profile", () => {
    const base = { SKOOB_DATABASE_URL: "postgres://local/db", SKOOB_S3_MANUSCRIPT_BUCKET: "local-manuscripts",
      SKOOB_PUBLIC_BASE_URL: "https://production.example", SKOOB_DEV_EXECUTION_HOST: "dev:my-mac", SKOOB_NEO4J_DATABASE: "local-graph", SKOOB_TIANWANG_ORIGIN: "https://cloud" };
    const env = onlineDataSourceEnv(profile, base, "/project");
    expect(env.SKOOB_DATABASE_URL).toBe("postgres://online/db");
    expect(env.SKOOB_OAUTH_CLIENT_ID).toBe("online-client");
    expect(env.SKOOB_SUB2API_ADMIN_API_KEY).toBe("online-account-key");
    expect(env.SKOOB_SECRET_KEY).toBe("online-encryption");
    expect(env.SKOOB_S3_MANUSCRIPT_BUCKET).toBeUndefined();
    expect(env.SKOOB_NEO4J_DATABASE).toBeUndefined();
    expect(env.SKOOB_TIANWANG_ORIGIN).toBe("");
    expect(env.SKOOB_RUNTIME).toBe("");
    expect(env.SKOOB_STUDIO_PORT).toBe("9004");
    expect(env.SKOOB_PUBLIC_BASE_URL).toBe("http://localhost:9004");
    expect(env.SKOOB_CLOUD_ORIGIN).toBe("http://localhost:9004");
    expect(env.SKOOB_ALLOWED_ORIGINS).toBe("http://localhost:9004,http://127.0.0.1:9004");
    expect(env.SKOOB_STUDIO_HOST).toBe("127.0.0.1");
    expect(env.SKOOB_EXECUTION_HOST).toBe("dev:my-mac");
    expect(env.SKOOB_DATA_DIR).toBe("/project/.skoob/data-sources/online");
    expect(base.SKOOB_DATABASE_URL).toBe("postgres://local/db");
  });
  it("does not silently fill missing online credentials from local credentials", () => {
    expect(() => onlineDataSourceEnv("SKOOB_DATABASE_URL=postgres://online/db", {
      SKOOB_SECRET_KEY: "local-secret", SKOOB_S3_ENDPOINT: "http://local:9000",
    }, "/project")).toThrow("SKOOB_SECRET_KEY");
  });
  it("keeps local and online data browser origins separate", () => {
    expect(dataSourcePort("local", {})).toBe(9002);
    expect(dataSourcePort("online", {})).toBe(9004);
  });
});
