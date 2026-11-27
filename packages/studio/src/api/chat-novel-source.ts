import { createHash } from "node:crypto";

interface UploadedNovel { filename: string; storedPath?: string }
interface Source { sourceId: string; title: string }

/** Uploaded bytes are the user's selected source; a title is only a label. */
export async function resolveChatNovelSource(
  input: { title: string; fileName?: string },
  attachments: ReadonlyArray<UploadedNovel>,
  io: {
    findExisting: () => Promise<Source | undefined>;
    ingest: (input: { sourceId: string; uploaded: UploadedNovel & { storedPath: string } }) => Promise<void>;
    acquire: () => Promise<Source>;
  },
): Promise<Source> {
  const files = attachments.filter((file): file is UploadedNovel & { storedPath: string } =>
    !!file.storedPath && /\.(?:txt|md|markdown)$/iu.test(file.filename));
  const filename = input.fileName?.trim();
  const candidates = filename ? files.filter(file => file.filename === filename) : files;
  if (filename && !candidates.length) throw new Error(`未找到上传的小说文本：${filename}。请重新选择已上传的 TXT 或 Markdown 文件。`);
  if (candidates.length > 1) throw new Error("有多份小说原件，请明确要拆解哪一份；同名文件请分别命名后上传。");
  const uploaded = candidates[0];
  if (uploaded) {
    // The managed path includes conversation and upload identity, preventing
    // another upload from overwriting a catalog entry with the same title.
    const sourceId = `chat-upload-${createHash("sha256").update(uploaded.storedPath).digest("hex").slice(0, 40)}`;
    await io.ingest({ sourceId, uploaded });
    return { sourceId, title: input.title };
  }
  return await io.findExisting() ?? await io.acquire();
}
