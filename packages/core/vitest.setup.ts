import { useTestSchema, loadRepoEnv } from "./src/__tests__/helpers/test-database.js";

// 先加载 .env：不加载则依赖 Postgres 的用例整片 describe.skip，
// 一条关键断言没跑，输出却是全绿。
await loadRepoEnv();

// 开发机的代理环境变量（http_proxy/HTTPS_PROXY/ALL_PROXY…）会让 fetchWithProxy
// 走真代理并绕开 globalThis.fetch 的用例 mock。需要代理语义的用例显式传 env
// 参数（见 proxy-fetch.test.ts）；这里一律剥掉，保证测试只依赖仓库内事实。
for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
  delete process.env[key];
}

// 数据库访问一律关进测试 schema —— 否则用例会往生产表里写工作流。
// 表由 globalSetup 建好，这里只改连接串（process.env 不跨进程）。
useTestSchema();

import { vi } from "vitest";

/*
 * 工作区存储（uploads/translations/… 走门面的那批）在 S3 配置存在时会写进
 * 真对象存储——单测必须落在临时磁盘上，行为才可断言。强制关掉：单元用例
 * 需要测 S3 时自己 __setS3ForTest 注入 fake client。
 */
const { __setS3ForTest } = await import("./src/db/source-store.js");
__setS3ForTest(null);

// 书持久化的进程内兜底是单例：不逐用例重置的话，前一个用例建的「书」
// 会漏进下一个用例的列表和索引里（chapter 2 vs chapter 1 那类串号）。
const { __resetBookPersistence } = await import("./src/state/book-persistence.js");
const { afterEach } = await import("vitest");
afterEach(() => {
  __resetBookPersistence();
});

// `@skoob/tianwang`'s hybrid engine value-imports
// `@xenova/transformers`, which eagerly loads `sharp`; its native binding is
// absent when dependencies are installed with --ignore-scripts, so importing
// the package barrel crashes test collection. Core tests always inject fake
// retrievers and never call the real pipelines, so the module is stubbed
// globally for every test file.
vi.mock("@xenova/transformers", () => ({
  pipeline: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  },
  AutoTokenizer: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
  AutoModelForSequenceClassification: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
}));
