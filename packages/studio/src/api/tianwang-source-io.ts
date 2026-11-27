/**
 * 母本的读写后端：对象存储。
 *
 * 这是「存和查同一个真相源」的落点。母本正文（原件 / 归一 / 按章切开）此前
 * 摊在 `.skoob/tianwang/sources/<id>/` 里，同一份文本存三遍，而只有「按章
 * 切开」那份进过对象存储——存 MinIO、查磁盘，两个真相源。
 *
 * core 不认识 S3（让它连对象存储等于把 aws-sdk 拉进每一个 import 了它的
 * 地方），所以判断与实现都放在这层边界上。
 */
import {
  readAnalysisFile, putAnalysisFile, putOriginal, putCanonical, registerSource,
} from "@skoob/core/db";
import type { TianwangSourceWriter } from "@skoob/core";

/**
 * 与 `@skoob/tianwang` 的 `TianwangIndexIO` **结构一致**，但在这里独立声明。
 *
 * 不 import 引擎的类型：引擎边界那条规则（engine-boundary.test）是只减不增的
 * 白名单，不该为一个类型再开口子。TypeScript 是结构类型系统，形状对上就能用；
 * 而这个形状只有三个方法，真要漂了，注入点的类型检查当场就报。
 */
export interface TianwangIndexIO {
  readonly readIndex: () => Promise<string>;
  readonly writeIndex: (json: string) => Promise<void>;
  readonly readSource: (relPath: string) => Promise<string>;
}

/** 索引在工作副本里的相对路径——与本机布局保持一致，迁移过来的对象就是这个键。 */
const INDEX_PATH = "story/index/tianwang-index.v2.json";

export function sourceIndexIO(sourceId: string): TianwangIndexIO {
  return {
    async readIndex() {
      const raw = await readAnalysisFile(sourceId, INDEX_PATH);
      if (raw === null) {
        throw new Error(`母本 ${sourceId} 的检索索引不在对象存储里（${INDEX_PATH}）。`);
      }
      return raw;
    },
    async writeIndex(json) {
      await putAnalysisFile(sourceId, INDEX_PATH, json);
    },
    async readSource(relPath) {
      const raw = await readAnalysisFile(sourceId, relPath);
      if (raw === null) {
        throw new Error(`母本 ${sourceId} 的章节不在对象存储里：${relPath}`);
      }
      return raw;
    },
  };
}

/**
 * 母本入库的写入端：登记进 PG，正文进对象存储。
 *
 * 替代原来那套「往 `.skoob/tianwang/sources/<id>/` 铺目录」的写法。
 * 三个入库点（上传 / 服务端抓取 / Agent 工具）共用同一个，不各写各的。
 */
export function tianwangSourceWriter(sourceId: string): TianwangSourceWriter {
  return {
    putOriginal: async (fileName, bytes) => { await putOriginal(sourceId, fileName, bytes); },
    putCanonical: async (text) => { await putCanonical(sourceId, text); },
    putAnalysisFile: async (relPath, content) => { await putAnalysisFile(sourceId, relPath, content); },
    register: async (row) => { await registerSource(row); },
  };
}
