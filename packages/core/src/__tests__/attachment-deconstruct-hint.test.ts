/**
 * 上传一本小说后，Agent 必须知道「怎么用它」。
 *
 * 长篇 TXT 是故意不内联的（整本书塞进提示词会撑爆上下文），但此前这种情况和
 * 「不支持的 MIME」共用一句「暂未配置文本抽取器」—— Agent 读到会以为文件用不了，
 * 于是不去调 tianwang_deconstruct_source，用户扔进来的小说石沉大海。
 */
import { describe, it, expect } from "vitest";
import { buildAttachmentUserBlock } from "../agent/agent-session.js";

const attachmentBlockOf = (attachments: unknown): string =>
  buildAttachmentUserBlock(attachments as never, "zh");

const LONG_NOVEL = {
  id: "a1", filename: "无限恐怖.txt", mimeType: "text/plain",
  size: 3_500_000, storedPath: ".skoob/uploads/s1/无限恐怖.txt",
  // 没有 text：宿主判定过长，只落盘
};

describe("长篇 TXT（拆书原件）的提示", () => {
  it("告诉 Agent 全文已落盘，并点名 tianwang_deconstruct_source + fileName", () => {
    const block = attachmentBlockOf([LONG_NOVEL]);
    expect(block).toContain("无限恐怖.txt");
    expect(block).toContain("tianwang_deconstruct_source");
    expect(block).toContain("fileName");
    // 关键：不能再说「暂未配置文本抽取器」——那是劝退 Agent 的话
    expect(block).not.toContain("暂未配置文本抽取器");
  });

  it("真正不支持的 MIME 仍然如实说明，不冒充可拆书", () => {
    const block = attachmentBlockOf([{
      id: "b1", filename: "封面.psd", mimeType: "image/vnd.adobe.photoshop",
      size: 900_000, storedPath: ".skoob/uploads/s1/封面.psd",
    }]);
    expect(block).toContain("暂未配置文本抽取器");
    expect(block).not.toContain("tianwang_deconstruct_source");
  });

  it("短文本已内联的不提拆书 —— 那是素材，不是母本", () => {
    const block = attachmentBlockOf([{
      id: "c1", filename: "设定.md", mimeType: "text/markdown",
      size: 400, storedPath: ".skoob/uploads/s1/设定.md",
      text: "主角叫沈砚。",
    }]);
    expect(block).toContain("主角叫沈砚。");
    expect(block).not.toContain("tianwang_deconstruct_source");
  });
});
