import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { archiveFormatFromPath, listArchiveRoot, readArchive, sniffArchiveFormat, type ArchiveFormat } from "./archive/index.js";
import { crc32 } from "./archive/checksums.js";
import { DEFAULT_ARCHIVE_LIMITS } from "./archive/limits.js";
import { formatReaderFor } from "./archive/registry.js";
import { memoryByteSource } from "./archive/source.js";

// Original upstream fixture bytes, independently unpacked with Node gzip/JSON.
const fixtures = JSON.parse(gunzipSync(readFileSync(new URL("./archive/__fixtures__/pinned-readers.json.gz", import.meta.url))).toString()) as Record<string, string>;
const fixture = (name: string) => Buffer.from(fixtures[name]!, "base64");
const cases: Array<[string, ArchiveFormat, string[]]> = [
  ["zip-basic.zip", "zip", ["nested/", "plain.txt"]],
  ["zip-zip64.zip", "zip", ["zip64.txt"]],
  ["tar-ustar.tar", "tar", ["nested/", "hello.txt"]],
  ["asar-valid.asar", "asar", ["docs/", "empty.bin"]],
  ["rar4-default.rar", "rar", ["input/"]],
  ["rar5-default.rar", "rar", ["input/"]],
  ["sevenzip-default.7z", "7z", ["nested/", "empty.txt"]],
  ["sevenzip-solid.7z", "7z", ["alpha.txt", "beta.txt"]],
  ["rock-ridge-joliet.iso", "iso", ["empty-dir/", "hello.txt", "nested/"]],
  ["cab-mszip.cab", "cab", ["root.txt", "nested/"]],
  ["cab-lzx-e8.cab", "cab", ["e8.bin"]],
  ["cpio-newc.cpio", "cpio", ["root.txt", "dir/"]],
  ["cpio-bin-be.cpio", "cpio", ["root.txt", "dir/"]],
  ["unix-gnu.a", "ar", ["short.txt", "nested/"]],
  ["tiny.deb", "deb", ["control/", "debian-binary", "usr/"]],
  ["tiny-bz2.deb", "deb", ["control/", "usr/"]],
  ["tiny-xz.deb", "deb", ["control/", "usr/"]],
  ["tiny-zst.deb", "deb", ["control/", "usr/"]],
  ["tiny-lzma.deb", "deb", ["control/", "usr/"]],
  ...["gzip", "bzip2", "lzma", "xz", "zstd"].map(codec => [`minimal-${codec}.rpm`, "rpm", ["root.txt", "dir/"]] as [string, ArchiveFormat, string[]]),
  ["lzh-level2-lh7.lzh", "lzh", ["hello.txt", "nested/"]],
  ["arj-method1.arj", "arj", ["hello.txt", "nested/"]],
];

describe("original archive format coverage", () => {
  it.each(cases)("%s keeps format detection and root directory output", async (name, format, names) => {
    const bytes = fixture(name);
    expect(sniffArchiveFormat(bytes)).toBe(format);
    expect(archiveFormatFromPath(name)).toBe(format);
    const result = await readArchive(bytes);
    expect(result?.format).toBe(format);
    for (const name of names) expect(result?.content).toContain(name);
    expect(result?.content).not.toContain("nested/message.txt");
  });

  it("retains gzip and zstd wrappers around full tar directories", async () => {
    const tar = fixture("tar-ustar.tar");
    for (const [bytes, format] of [[gzipSync(tar), "tar.gz"], [zstdCompressSync(tar), "tar.zst"]] as const) {
      expect(await readArchive(bytes)).toEqual({ format, content: await listArchiveRoot(tar, "tar") });
    }
  });

  it.each([
    ["xz-sha256.xz", "tar.xz"], ["codecs/bzip-level-1.txt.bz2", "tar.bz2"], ["codecs/ncompress.bin.Z", "tar.Z"],
  ] as const)("%s keeps standalone compressed streams as one data member", async (name, format) => {
    const result = await readArchive(fixture(name));
    expect(result?.format).toBe(format);
    expect(result?.content).toMatch(/^data \(.+\)$/);
  });

  it("uses the original path hint for magic-less LZMA and retains archive aliases", async () => {
    expect((await readArchive(fixture("lzma-alone.lzma"), "lzma"))?.content).toMatch(/^data \(/);
    for (const path of ["book.cbz", "app.jar", "wheel.whl", "plugin.vsix"]) expect(archiveFormatFromPath(path)).toBe("zip");
    expect(archiveFormatFromPath("book.cbr")).toBe("rar");
    expect(archiveFormatFromPath("archive.tgz")).toBe("tar.gz");
    expect(archiveFormatFromPath("archive.tar.Z")).toBe("tar.Z");
  });

  it("preserves the 500-entry URL limit, sorted root entries and explicit smaller limits", async () => {
    // ASAR's length-prefixed JSON index needs no archive writer or payload files.
    const files = Object.fromEntries(Array.from({ length: 510 }, (_, i) => [`file-${String(i).padStart(3, "0")}`, { size: 0, offset: "0" }]));
    const json = Buffer.from(JSON.stringify({ files }));
    const padded = Math.ceil(json.length / 4) * 4;
    const bytes = Buffer.alloc(16 + padded);
    bytes.writeUInt32LE(4, 0); bytes.writeUInt32LE(8 + padded, 4);
    bytes.writeUInt32LE(4 + padded, 8); bytes.writeUInt32LE(json.length, 12); json.copy(bytes, 16);
    const result = await readArchive(bytes);
    expect(result?.content.split("\n")).toHaveLength(500);
    expect(result?.content.split("\n")[499]).toBe("file-499");
    expect((await listArchiveRoot(bytes, "asar", { limit: 2 })).split("\n")).toEqual(["file-000", "file-001"]);
  });

  it("keeps empty archives, unknown binary and recognized corruption distinct", async () => {
    expect(await readArchive(Buffer.from("not an archive"))).toBeUndefined();
    const emptyZip = Buffer.alloc(22); emptyZip.writeUInt32LE(0x06054b50, 0);
    expect(await readArchive(emptyZip)).toEqual({ format: "zip", content: "(empty archive directory)" });
    await expect(readArchive(fixture("tar-truncated.tar"), "tar")).rejects.toThrow();
    await expect(readArchive(fixture("asar-oversized-header.asar"), "asar")).rejects.toThrow(/large|header/i);
  });

  it.each(["rar4-header-password.rar", "sevenzip-encrypted.7z"])("%s retains encrypted-header failure", async name => {
    await expect(readArchive(fixture(name))).rejects.toThrow(/encrypt|password/i);
  });

  it("retains traversal filtering and existing indexing resource limits", async () => {
    expect((await readArchive(fixture("zip-traversal.zip")))?.content).toBe("(empty archive directory)");
    expect((await readArchive(fixture("tar-traversal.tar")))?.content).toContain("safe.txt");
    const limits = { ...DEFAULT_ARCHIVE_LIMITS, maxEntries: 1 };
    await expect(formatReaderFor("tar")(memoryByteSource(fixture("tar-ustar.tar")), { limits })).rejects.toThrow(/too many entries/);
    expect(DEFAULT_ARCHIVE_LIMITS).toEqual({ maxEntries: 1_000_000, maxInMemorySize: 256 * 1024 * 1024, maxIndexSize: 64 * 1024 * 1024, maxMemberSize: 64 * 1024 * 1024, maxPathBytes: 4096, maxLinkDepth: 40 });
  });

  it("Node CRC32 preserves standard and incremental values", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(Buffer.from("56789"), crc32(Buffer.from("1234")))).toBe(0xcbf43926);
  });

  it("older Node imports retain normal archives when native CRC32 or Zstandard is unavailable", async () => {
    vi.resetModules();
    vi.doMock("node:zlib", async importOriginal => ({ ...await importOriginal<typeof import("node:zlib")>(), crc32: undefined, zstdDecompress: undefined }));
    try {
      const compatibility = await import("./archive/index.js");
      const checksums = await import("./archive/checksums.js");
      expect(checksums.crc32(Buffer.from("56789"), checksums.crc32(Buffer.from("1234")))).toBe(0xcbf43926);
      expect((await compatibility.readArchive(fixture("sevenzip-default.7z")))?.format).toBe("7z");
      await expect(compatibility.readArchive(fixture("tiny-zst.deb"))).rejects.toThrow(/Zstandard decoding is unavailable/);
    } finally {
      vi.doUnmock("node:zlib");
      vi.resetModules();
    }
  });
});
