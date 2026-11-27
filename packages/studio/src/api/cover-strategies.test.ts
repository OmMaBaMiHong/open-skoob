import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultCoverConfig, resolveCoverStyle, publicCoverStyles, CoverConfigSchema, loadCoverConfig, saveCoverConfig } from "./cover-strategies.js";
import { queryStrict, requirePool } from "@skoob/core/db";
vi.mock("@skoob/core/db", () => ({ queryStrict: vi.fn(), requirePool: vi.fn() }));

describe("封面策略", () => {
  it("完整标签与英文别名匹配，不以子串混淆题材", () => {
    const config = defaultCoverConfig("owner");
    expect(resolveCoverStyle(config, { genre: "urban-suspense" }).style.id).toBe("urban-suspense");
    expect(resolveCoverStyle(config, { genre: "都市悬疑" }).style.id).toBe("urban-suspense");
    expect(resolveCoverStyle(config, { genre: "非都市情感故事" }).reason).toContain("默认");
    expect(resolveCoverStyle(config, { genre: "scifi" }).style.id).toBe("scifi-frontier");
    expect(resolveCoverStyle(config, { genre: "架空历史·庙堂权谋" }).style.id).toBe("history-ark");
    expect(resolveCoverStyle(config, { genre: "都市东方奇幻·民俗异闻" }).style.id).toBe("fantasy-east");
    expect(resolveCoverStyle(config, { genre: "科幻末世/赛博朋克" }).style.id).toBe("scifi-frontier");
  });
  it("用户选择优先于来源，明确选择失效时报错而不替换", () => {
    const config = defaultCoverConfig("owner");
    expect(resolveCoverStyle(config, { genre: "历史", styleId: "urban-emotion", boundStyleId: "history-ark" }).style.id).toBe("urban-emotion");
    config.styles[1]!.enabled = false;
    expect(() => resolveCoverStyle(config, { genre: "历史", boundStyleId: "history-ark" })).toThrow("停用");
    expect(() => resolveCoverStyle(config, { genre: "历史", styleId: "unknown" })).toThrow("不存在");
    config.styles.forEach(s => { s.enabled = false; });
    expect(() => resolveCoverStyle(config, { genre: "未知" })).toThrow("停用");
    expect(publicCoverStyles(config)).toEqual([]);
  });
  it("组合标签、优先级、稳定 ID 决定冲突结果", () => {
    const config = defaultCoverConfig("owner");
    config.styles.push({ ...config.styles[1]!, id: "a-combined", genres: ["历史+悬疑"] });
    expect(resolveCoverStyle(config, { genre: "history · suspense" })).toMatchObject({ style: { id: "a-combined" }, reason: expect.stringContaining("3 条规则") });
    config.styles[1]!.priority = 101;
    expect(resolveCoverStyle(config, { genre: "历史,悬疑" }).style.id).toBe("history-ark");
  });
  it("公开目录不包含提示词和平台身份，重复 ID 被拒绝", () => {
    const config = defaultCoverConfig("owner");
    expect(publicCoverStyles(config)[0]).not.toHaveProperty("artStyle");
    config.styles.push(config.styles[0]!);
    expect(() => CoverConfigSchema.parse(config)).toThrow("ID");
  });
});

describe("版本发布", () => {
  beforeEach(() => vi.clearAllMocks());
  it("未初始化为空，数据库异常透传，不隐式补种子", async () => {
    vi.mocked(queryStrict).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("db unavailable"));
    await expect(loadCoverConfig()).resolves.toBeNull();
    await expect(loadCoverConfig()).rejects.toThrow("db unavailable");
    expect(requirePool).not.toHaveBeenCalled();
  });
  it("版本冲突回滚且不写资产", async () => {
    const query = vi.fn().mockImplementation(async (sql: string) => ({ rows: sql.includes("FOR UPDATE") ? [{ value: JSON.stringify({ ...defaultCoverConfig("owner"), version: 2 }) }] : [] }));
    const release = vi.fn();
    vi.mocked(requirePool).mockReturnValue({ connect: async () => ({ query, release }) } as never);
    await expect(saveCoverConfig(defaultCoverConfig("owner"), 1)).rejects.toThrow("版本冲突");
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO asset"))).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });
  it("完整快照与风格资产一起提交，输入对象不被改动", async () => {
    const query = vi.fn().mockImplementation(async (sql: string) => ({ rows: sql.includes("INSERT INTO asset(") ? [{ id: "42" }] : [] }));
    vi.mocked(requirePool).mockReturnValue({ connect: async () => ({ query, release: vi.fn() }) } as never);
    const config = defaultCoverConfig("owner");
    const saved = await saveCoverConfig(config, 0);
    expect(saved.version).toBe(1);
    expect(config.version).toBe(0);
    expect(query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO asset("))).toHaveLength(6);
    expect(query).toHaveBeenLastCalledWith("COMMIT");
    expect(query.mock.calls.some(([, values]) => values?.[0] === "tiangong.cover.legacy-snapshot")).toBe(true);
  });
});
