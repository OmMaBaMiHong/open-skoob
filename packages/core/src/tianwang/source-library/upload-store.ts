/**
 * 母本上传的存储**端口**。
 *
 * 原来这里是一个自带 SQLite 的 `TianwangUploadStore`（`.skoob/tianwang/
 * source-library.sqlite` 记分片登记 + 分片文件躺在本机磁盘）。两者一起搬到了
 * 「Postgres 登记 + 对象存储多段上传」（见 `@skoob/core/db` 的 upload-store）。
 *
 * 这一层只留接口，理由和天魔队列一样：**这个包的主 barrel 不该拉进 pg 与
 * S3 客户端**。谁需要真实现，谁在边界上注入。
 */
import type { TianwangOriginalSource, TianwangUpload, TianwangUploadPart } from "./model.js";

export interface CreateTianwangUploadInput {
  readonly sourceId: string;
  readonly title: string;
  readonly author: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly partSize: number;
}

export interface TianwangUploadStorePort {
  create(input: CreateTianwangUploadInput): Promise<TianwangUpload>;
  read(uploadId: string): Promise<TianwangUpload>;
  writePart(uploadId: string, part: TianwangUploadPart): Promise<void>;
  /**
   * 收尾。`expectedSha256` 可省 —— 续传时那一端算不出整份文件的摘要
   * （分片交给对象存储后读不回来），省掉即以拼出来的对象为准。
   */
  complete(uploadId: string, expectedSha256?: string): Promise<TianwangOriginalSource>;
  /**
   * 把已收尾的原件整个读回来 —— 入库要拿全部字节做编码归一与分章。
   * 原件在对象存储里，`storagePath` 不再是本机路径，所以得由存储侧提供读法。
   */
  readOriginal(sourceId: string): Promise<Uint8Array>;
}
