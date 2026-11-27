import { describe, expect, it } from "vitest";
import { decodeDocumentText, DocumentError } from "../agent/general/document-parser.js";

/** 站点注水容错（2026-10-27 吞噬星空事故）：抓取站 txt 头/尾塞少量二进制
 * 垃圾防盗扒，正文是干净文本。垃圾有界内应剥掉解析，真二进制照旧拒收。 */
describe("decodeDocumentText junk tolerance", () => {
  const junk32 = Buffer.from([0xca, 0x65, 0x93, 0x5a, 0xff, 0x1f, 0x1b, 0xcf, 0xf7, 0xa8, 0xad, 0x19, 0xf0, 0xba, 0x54, 0xdb,
    0xbd, 0xec, 0x7e, 0x34, 0xe5, 0x4a, 0xef, 0xbd, 0x8c, 0x2a, 0x7e, 0x12, 0x12, 0x31, 0x5a, 0x54]);

  const body = "第一章 星空\n宇宙浩瀚。\n".repeat(200);
  const clean = Buffer.from(body, "utf8");

  it("decodes a clean UTF-8 novel unchanged", () => {
    const result = decodeDocumentText(clean);
    expect(result.encoding).toBe("utf-8");
    expect(result.text.startsWith("第一章 星空")).toBe(true);
  });

  it("salvages a UTF-8 file with a leading binary junk prefix", () => {
    // 真实事故样本形态：32 字节随机二进制 + 干净 UTF-8 正文。首个可用切点可能
    // 在垃圾尾留几个 ASCII 字节（如 "1ZT"），正文完整即可，不追求字节级干净。
    const result = decodeDocumentText(Buffer.concat([junk32, clean]));
    expect(result.encoding).toBe("utf-8");
    expect(result.text).toContain("第一章 星空\n宇宙浩瀚。");
    expect(result.text.length).toBeGreaterThan(body.length - 1);
    expect(result.text.length).toBeLessThanOrEqual(body.length + 8);
  });

  it("salvages a file with a trailing binary junk suffix", () => {
    const junk = Buffer.from([0x00, 0xff, 0x9c, 0x3e, 0xd1, 0x88, 0x02, 0x7b]);
    const result = decodeDocumentText(Buffer.concat([clean, junk]));
    expect(result.encoding).toBe("utf-8");
    expect(result.text.endsWith("宇宙浩瀚。\n")).toBe(true);
  });

  it("salvages periodic interior junk (real-world 仙逆.txt shape)", () => {
    // 每 ~4KB 塞 8 字节随机垃圾：非严格解码清洗后应还原正文。
    const chunks: Buffer[] = [];
    const junk = Buffer.from([0x2d, 0x83, 0x60, 0x00, 0xc7, 0xff, 0x1c, 0x51]);
    for (let round = 0; round < 60; round++) {
      chunks.push(Buffer.from("第一章 星空\n宇宙浩瀚。\n".repeat(200), "utf-8"), junk);
    }
    const result = decodeDocumentText(Buffer.concat(chunks));
    expect(result.text).toContain("第一章 星空\n宇宙浩瀚。");
    expect(result.text).not.toContain("\uFFFD");
  });

  it("still rejects pervasive binary content", () => {
    const random = Buffer.alloc(8192);
    for (let i = 0; i < random.length; i++) random[i] = (i * 131 + 17) % 256;
    expect(() => decodeDocumentText(random)).toThrow(DocumentError);
  });

  it("salvages a strictly decodable novel with scattered legal-encoding control chars (real 吞噬星空 shape)", () => {
    // 真实形态：严格 UTF-8 全文可解，只有极少量游离控制符（0x1E 等），密度 0.0002%。
    // 合法编码没有替换符，不能依赖 FFFD 门槛——按密度直接清洗。
    const novel = "战刀出鞘！\n　　……\n　　“哈哈。”\n".repeat(5000);
    const parts = novel.split("\n");
    parts.splice(9000, 0, "\u001e");
    parts.splice(21000, 0, "\u001e");
    parts.splice(45000, 0, "\u001e");
    const result = decodeDocumentText(Buffer.from(parts.join("\n"), "utf-8"));
    expect(result.encoding).toBe("utf-8");
    expect(result.text).not.toContain("\u001e");
    expect(result.text).toContain("战刀出鞘！");
  });

  it("still rejects the NUL-heavy no-BOM UTF-16 ambiguity by density", () => {
    // 无 BOM UTF-16 被当 UTF-8 读出高密度 NUL（50%）：密度闸挡下，走显式选码。
    const u16as8 = Buffer.from([0x74, 0x00, 0x65, 0x00, 0x78, 0x00, 0x74, 0x00]);
    expect(() => decodeDocumentText(u16as8)).toThrow(DocumentError);
  });

  it("keeps honoring an explicitly requested encoding", () => {
    const gb = Buffer.from("第一章 星空\n宇宙浩瀚。\n", "utf-16le");
    const result = decodeDocumentText(gb, "utf-16le");
    expect(result.text.startsWith("第一章 星空")).toBe(true);
  });

  it("never silently salvages under an explicitly requested wrong encoding", () => {
    // 显式选错编码（UTF-8 文件选 UTF-16）必须失败走选码重试，
    // 绝不静默改判成乱码成功（2026-10-27 真实回归）。
    const utf8 = Buffer.from(body, "utf-8");
    expect(() => decodeDocumentText(Buffer.concat([junk32, utf8]), "utf-16le")).toThrow(DocumentError);
  });
});
