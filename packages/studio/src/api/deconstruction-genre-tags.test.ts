/**
 * 拆书题材标签落库测试。
 *
 * 锁的是 /create 书目卡的标签口径：卡片显示的就是 asset.tags 原样透传，
 * 大类/细分是拆书拆得出来的分类，版权枚举（research-only/licensed）不是——
 * 它早年混进 tags 曾把英文枚举直接漏到卡面上。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const queryStrict = vi.fn();
vi.mock("@skoob/core/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@skoob/core/db")>();
  return { ...actual, queryStrict: (...a: unknown[]) => queryStrict(...a) };
});

import { persistDeconstructionGenreTags } from "./deconstruction-run.js";
import type { GraphWritePort } from "./deconstruction-masters.js";

interface FakeGraphState {
  readonly genre: string;
  readonly genreLabel?: string;
  readonly subGenre?: string;
}

function fakeGraph(state: FakeGraphState) {
  const port: GraphWritePort = {
    executeWrite: async () => null,
    executeRead: async <T,>(cypher: string): Promise<T[]> => {
      if (cypher.includes("RETURN g.genre AS genre")) {
        return [{ genre: state.genre, subGenre: state.subGenre ?? "", genreLabel: state.genreLabel ?? "" }] as unknown as T[];
      }
      return [] as unknown as T[];
    },
  };
  return port;
}

beforeEach(() => {
  queryStrict.mockReset();
  queryStrict.mockResolvedValue([]);
});

describe("persistDeconstructionGenreTags", () => {
  it("genre_label 原始题材优先，细分跟在后面，并把旧版权枚举洗掉", async () => {
    queryStrict.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT") ? [{ tags: ["licensed"] }] : []);

    await persistDeconstructionGenreTags(fakeGraph({ genre: "xianxia", genreLabel: "仙侠", subGenre: "魔门修真" }), "my-book");

    expect(queryStrict).toHaveBeenCalledWith("UPDATE asset SET tags=$1 WHERE type='book' AND slug=$2",
      [["仙侠", "魔门修真"], "my-book"]);
  });

  it("genre_label 缺失时用 GENRE_ZH 兜底——英文大类编码不能漏到卡面", async () => {
    queryStrict.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT") ? [{ tags: ["research-only"] }] : []);

    await persistDeconstructionGenreTags(fakeGraph({ genre: "urban", subGenre: "异能碰撞" }), "my-book");

    expect(queryStrict).toHaveBeenCalledWith("UPDATE asset SET tags=$1 WHERE type='book' AND slug=$2",
      [["都市", "异能碰撞"], "my-book"]);
  });

  it("细分与大类重复时去重——卡片只展示前两个标签，重复占位等于浪费一个", async () => {
    queryStrict.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT") ? [{ tags: [] }] : []);

    await persistDeconstructionGenreTags(fakeGraph({ genre: "fantasy", subGenre: "奇幻" }), "my-book");

    expect(queryStrict).toHaveBeenCalledWith("UPDATE asset SET tags=$1 WHERE type='book' AND slug=$2",
      [["奇幻"], "my-book"]);
  });

  it("图谱没判出题材 → 不写库，保持原标签", async () => {
    await persistDeconstructionGenreTags(fakeGraph({ genre: "" }), "my-book");

    expect(queryStrict).not.toHaveBeenCalled();
  });

  it("保留已有的非版权标签，题材追加在后", async () => {
    queryStrict.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT") ? [{ tags: ["爽文", "licensed"] }] : []);

    await persistDeconstructionGenreTags(fakeGraph({ genre: "scifi", subGenre: "星际" }), "my-book");

    expect(queryStrict).toHaveBeenCalledWith("UPDATE asset SET tags=$1 WHERE type='book' AND slug=$2",
      [["爽文", "科幻", "星际"], "my-book"]);
  });
});
