import { z } from "zod";

export const TianwangSourceEncodingSchema = z.enum(["utf-8", "gb18030"]);
export type TianwangSourceEncoding = z.infer<typeof TianwangSourceEncodingSchema>;

export const TianwangUploadStatusSchema = z.enum(["uploading", "completed"]);
export type TianwangUploadStatus = z.infer<typeof TianwangUploadStatusSchema>;

export const TianwangOriginalSourceSchema = z.object({
  sourceId: z.string().min(1),
  title: z.string().min(1),
  author: z.string().min(1),
  fileName: z.string().min(1),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  storagePath: z.string().min(1),
});
export type TianwangOriginalSource = z.infer<typeof TianwangOriginalSourceSchema>;

export interface TianwangUpload {
  readonly id: string;
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly partSize: number;
  readonly status: TianwangUploadStatus;
  readonly receivedParts: ReadonlyArray<number>;
}

export interface TianwangUploadPart {
  readonly partNumber: number;
  readonly start: number;
  readonly endExclusive: number;
  readonly total: number;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface TianwangCanonicalChapter {
  readonly number: number;
  readonly title: string;
  readonly sourcePath: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contentSha256: string;
}

export interface TianwangIngestedSource {
  readonly sourceId: string;
  readonly sourceEncoding: TianwangSourceEncoding;
  readonly normalizedEncoding: "utf-8";
  readonly originalSha256: string;
  readonly canonicalSha256: string;
  /** 上传时的原文件名。对象键要用它，不能丢。 */
  readonly originalFileName: string;
  readonly chapters: ReadonlyArray<TianwangCanonicalChapter>;
}

export const TianwangSourceRecordSchema = z.object({
  sourceId: z.string().min(1),
  title: z.string().min(1),
  author: z.string().min(1),
  state: z.enum(["undeconstructed", "deconstructed"]),
  sourceEncoding: TianwangSourceEncodingSchema,
  normalizedEncoding: z.literal("utf-8"),
  originalSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  canonicalSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  /*
   * canonicalPath / analysisBookDir 这两个**本机路径**字段已删。
   * 它们是「母本摊在磁盘上」那套形状的残留——现在正文在对象存储，
   * 键由 sourceId 推出来（见 db/tianwang-source-store 的 canonicalKey 等），
   * 留着只会让人以为磁盘上还有一份。
   */
  originalFileName: z.string().min(1),
  chapterCount: z.number().int().positive(),
  createdAt: z.string().datetime(),
}).strict();
export type TianwangSourceRecord = z.infer<typeof TianwangSourceRecordSchema>;
