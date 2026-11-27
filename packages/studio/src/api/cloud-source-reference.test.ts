import { describe, expect, it, vi } from "vitest";
import type { SourceReferenceRequest } from "@skoob/core";
import { createCloudSourceReferencePort } from "./cloud-source-reference.js";

const request = (templateIds: string[] = ["cloud:moon", "novel-source-local-0123456789ab", "remold-policy"]): SourceReferenceRequest => ({
  bookId: "new-book", templateIds, stage: "chapter", query: "主角第一次背叛师门",
  chapterStart: 17, chapterEnd: 17, targetChapters: 500, direction: "保留背叛的代价，人物与事件重构",
});

describe("云端母本创作阶段取材", () => {
  it("融合母本不能以另一母本的非空资料掩盖本地母本空结果", async () => {
    const readReference = vi.fn(async () => ({ skillId: "remote", text: "远端资料" }));
    const port = createCloudSourceReferencePort({ resolveOwner: () => "owner", readReference, renderLocal: async () => "" });
    await expect(port(request())).rejects.toThrow(/本地母本没有返回/);
    expect(readReference).not.toHaveBeenCalled();
  });
  it("把同进度云端参考原样并入上下文，同时保留本地和云端母本选择", async () => {
    const localText = "本地母本：本章对应循环与章卡";
    const remoteText = "同进度循环：第 17-18 章，冲突升级后兑现伏笔。\n章卡：完整的事件链与写法。\n循环尾部：保留到最后一项。";
    const readReference = vi.fn(async () => ({ skillId: "novel-source-moon-0123456789ab", text: remoteText }));
    const local = vi.fn(async () => localText);
    const port = createCloudSourceReferencePort({
      resolveOwner: () => "trusted-user",
      readReference,
      renderLocal: local,
    });

    const selected = request();
    const rendered = await port(selected);

    expect(local).toHaveBeenCalledWith({ ...selected, templateIds: ["novel-source-local-0123456789ab", "remold-policy"] });
    expect(readReference).toHaveBeenCalledWith("trusted-user", "cloud:moon", selected);
    expect(rendered).toContain(localText);
    expect(rendered).toContain("[source:cloud:moon; skill:novel-source-moon-0123456789ab]");
    expect(rendered).toContain(remoteText);
  });

  it("云端检索缺可信 owner 时失败，远端权限错误原样传播", async () => {
    const readReference = vi.fn(async () => ({ skillId: "novel-source-moon-0123456789ab", text: "云端循环" }));
    const noOwner = createCloudSourceReferencePort({ resolveOwner: () => null, readReference });
    await expect(noOwner(request(["cloud:moon", "remold-policy"]))).rejects.toThrow(/可信登录身份/u);
    expect(readReference).not.toHaveBeenCalled();

    const denied = new Error("云端母本使用权限已撤回");
    readReference.mockRejectedValueOnce(denied);
    const authorized = createCloudSourceReferencePort({ resolveOwner: () => "trusted-user", readReference });
    await expect(authorized(request(["cloud:moon", "remold-policy"]))).rejects.toBe(denied);
  });

  it("本地母本仍走本地实现，未选母本时完全跳过取材", async () => {
    const local = vi.fn(async () => "本地章卡");
    const readReference = vi.fn(async () => ({ skillId: "novel-source-moon-0123456789ab", text: "云端循环" }));
    const resolveOwner = vi.fn(() => "trusted-user");
    const port = createCloudSourceReferencePort({ resolveOwner, readReference, renderLocal: local });

    await expect(port(request(["novel-source-local-0123456789ab", "remold-policy"]))).resolves.toBe("本地章卡");
    await expect(port(request(["remold-policy"]))).resolves.toBe("");
    expect(local).toHaveBeenCalledTimes(1);
    expect(resolveOwner).not.toHaveBeenCalled();
    expect(readReference).not.toHaveBeenCalled();
  });
});
