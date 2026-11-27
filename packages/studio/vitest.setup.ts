import { useTestSchema, loadRepoEnv } from "../core/src/__tests__/helpers/test-database.js";

// 先加载 .env：不加载则依赖 Postgres 的用例整片 describe.skip，
// 一条关键断言没跑，输出却是全绿。
await loadRepoEnv();

// 开发机的代理环境变量（http_proxy/HTTPS_PROXY/ALL_PROXY…）会让 fetchWithProxy
// 走真代理并绕开 globalThis.fetch 的用例 mock。需要代理语义的用例显式注入
// explicitProxyUrl 或自设 env；这里一律剥掉，保证测试只依赖仓库内事实。
for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
  delete process.env[key];
}

// 数据库访问一律关进测试 schema —— 否则用例会往生产表里写工作流。
// 表由 globalSetup 建好，这里只改连接串（process.env 不跨进程）。
useTestSchema();

import { vi } from "vitest";

// 工作区存储（uploads/worlds/translations… 走门面的那批）在 S3 配置存在时会
// 写进真对象存储；单测必须落在临时磁盘上。强制关闭（需要 S3 的用例自己注入 fake）。
const { __setS3ForTest } = await import("../core/src/db/source-store.js");
__setS3ForTest(null);

// 书配置持久层单例（core 侧）逐用例重置：上个用例经门面写的 book.json
// 不能漏进下个用例的读取（revisionGate/语言覆盖会跨用例残留）。
import { afterEach } from "vitest";
const bookPersistenceModule = await import("../core/src/state/book-persistence.js");
afterEach(() => { bookPersistenceModule.__resetBookPersistence(); });

// 天工检测结果缓存（迁移 100）是持久表，测试 schema 跨运行保留：不清空的话上一次运行
// 写入的结果会让下一次同文本检测直接命中缓存、跳过被测的模型调用。每条用例从空缓存开始。
import { beforeEach } from "vitest";
const { queryStrict: queryForCacheReset } = await import("../core/src/db/index.js");
beforeEach(async () => {
  await queryForCacheReset("DELETE FROM deai_verdict_cache", []).catch(() => undefined);
  await queryForCacheReset("DELETE FROM tianmo_scan_cache", []).catch(() => undefined);
});

// `@skoob/tianwang`'s hybrid engine value-imports
// `@xenova/transformers`, which eagerly loads `sharp`; its native binding is
// absent when dependencies are installed with --ignore-scripts, so importing
// the package barrel crashes test collection. Studio tests always inject fake
// embedders/rerankers/chunk stores and never call the real pipelines, so the
// module is stubbed globally for every test file.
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
