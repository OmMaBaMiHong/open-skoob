/**
 * 全程一次的准备：建测试 schema 并跑真实迁移。
 *
 * 放在 globalSetup 而不是 setupFiles，因为后者是**每个 worker 跑一遍** ——
 * 十几个进程同时建同一套表会撞，串行化又会等到超时。见 test-database.ts。
 */
import { createTestSchema } from "../core/src/__tests__/helpers/test-database.js";

export default async function setup(): Promise<void> {
  await createTestSchema();
}
