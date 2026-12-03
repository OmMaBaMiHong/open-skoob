/**
 * 客户端云端同步——统一上报组件（本地模式后端）。
 *
 * 挂载点唯一：server.ts 的 createLoopStatusBroadcast（创作循环所有事件的统一出口）。
 * 任何步骤（意图卡/世界观/大纲/卷纲/写章/审阅门…）完成都会流经这里，业务代码零感知。
 * 同步策略（老板 2026-10-06 拍板：做成开关由用户选择）：
 * - 开关关（默认）→ 直接返回，纯本地跑什么都不上传；
 * - 开 → 每次循环状态变化把「进度摘要 + 新完成章节的正文」上行云端，
 *   手机/网页端书库「云端同步」区块即可见。
 * 失败静默吞掉：同步是旁路，绝不阻塞、不影响创作主流程。
 * 调研依据：docs/research/2026-10-06-client-cloud-sync-research.md（出站 only、单写者、事件轻产出重）。
 */
import { readPreference, requirePool, type BookExecutionTransfer } from "@skoob/core/db";
import type { BookPersistence } from "@skoob/core";
import { isLocalRuntime } from "./local-runtime.js";
import { cloudOrigin } from "./local-cloud-proxy.js";

export interface ClientSyncChapter {
  readonly chapterNo: number;
  readonly title: string;
  readonly content: string;
  readonly words: number;
}

export interface ClientSyncProgress {
  readonly localBookId: string;
  readonly cloudBookId?: string;
  readonly transferId?: string;
  readonly version?: number;
  readonly bookTitle: string;
  readonly stepType: string;
  readonly stepStatus: string;
  readonly stepSummary: string;
  readonly chapters: ReadonlyArray<ClientSyncChapter>;
}

/** 循环事件 payload 里我们关心的形状（creation-loop:* 的 snapshot）。 */
export interface LoopSnapshotPayload {
  readonly bookId?: string;
  readonly loopId?: string;
  readonly status?: string;
  readonly error?: string;
  readonly snapshot?: {
    readonly status?: string;
    readonly version?: number;
    readonly steps?: ReadonlyArray<{
      readonly id: string;
      readonly type: string;
      readonly attempt: number;
      readonly status: string;
      readonly output?: Readonly<Record<string, unknown>> | null;
    }>;
  } | null;
}

const STEP_TYPE_ZH: Readonly<Record<string, string>> = {
  intent: "意图卡", worldview: "世界观", title_synopsis: "书名简介", outline: "大纲",
  character: "角色", volume_outline: "卷纲", chapter_write: "章节正文",
};

/** 云端同步开关（偏好域 client_sync；默认关——用户不打开就纯本地跑）。 */
export async function isCloudSyncEnabled(userId: string): Promise<boolean> {
  if (!userId) return false;
  const pref = await readPreference<{ cloudEnabled?: boolean }>(userId, "client_sync") as { cloudEnabled?: boolean };
  return pref.cloudEnabled === true;
}

async function resolveOwnerAndTitle(bookId: string): Promise<{ ownerId: string | null; title: string; transfer:BookExecutionTransfer | null }> {
  const { rows } = await requirePool().query<{ owner_user_id: string | null; title: string; execution_transfer:BookExecutionTransfer | null }>(
    "SELECT owner_user_id, title, execution_transfer FROM book WHERE slug = $1",
    [bookId],
  );
  return { ownerId: rows[0]?.owner_user_id ?? null, title: rows[0]?.title ?? "", transfer:rows[0]?.execution_transfer ?? null };
}

/** 从 snapshot 提炼人话进度摘要：已完成步骤 + 当前停在哪。 */
function buildStepSummary(snapshot: NonNullable<LoopSnapshotPayload["snapshot"]>): string {
  const steps = snapshot.steps ?? [];
  const done = steps.filter(step => step.status === "confirmed" || step.status === "completed");
  const doneText = [...new Set(done.map(step => STEP_TYPE_ZH[step.type] ?? step.type))].join("、");
  const current = steps.find(step => step.status === "awaiting_review");
  const currentText = current ? `；等待确认：${STEP_TYPE_ZH[current.type] ?? current.id}` : "";
  return `已完成 ${done.length} 步（${doneText || "尚无"}）${currentText}`;
}

/** 取 snapshot 里新确认、且本次会话还没上行过的章节（指纹去重；已瘦身的确认步按需从章节真相源取正文）。 */
async function collectConfirmedChapters(
  bookId: string,
  snapshot: NonNullable<LoopSnapshotPayload["snapshot"]>,
  syncedKeys: Set<string>,
): Promise<ReadonlyArray<ClientSyncChapter>> {
  const chapters: ClientSyncChapter[] = [];
  let chapterIndex: Promise<Awaited<ReturnType<BookPersistence["listChapters"]>>> | undefined;
  for (const step of snapshot.steps ?? []) {
    if (step.type !== "chapter_write" || step.status !== "confirmed") continue;
    const match = /^chapter_write-(\d+)$/.exec(step.id);
    if (!match) continue;
    const key = `${step.id}:${step.attempt}`;
    if (syncedKeys.has(key)) continue;
    const output = step.output ?? {};
    const chapterNo = Number(match[1]);
    let content = typeof output.content === "string" && output.content.trim() ? output.content : "";
    let fallbackTitle: string | undefined;
    let fallbackWords: number | undefined;
    if (!content) {
      try {
        const { getBookPersistence } = await import("@skoob/core");
        const persistence = getBookPersistence();
        const list = await (chapterIndex ??= persistence.listChapters(bookId));
        const found = list.find((ch) => ch.meta.number === chapterNo && ch.objectPath);
        if (found?.objectPath) {
          content = (await persistence.readFile(bookId, found.objectPath)) ?? "";
          fallbackTitle = found.meta.title;
          fallbackWords = found.meta.wordCount;
        }
      } catch {
        // 未挂载 persistence 时跳过本轮补读
      }
    }
    if (!content.trim()) continue;
    syncedKeys.add(key);
    const title = typeof output.title === "string" && output.title.trim()
      ? output.title.trim()
      : fallbackTitle?.trim() || `第${match[1]}章`;
    chapters.push({
      chapterNo,
      title,
      content,
      words: typeof output.wordCount === "number" ? output.wordCount : fallbackWords ?? content.length,
    });
  }
  return chapters;
}

/** 上行一次进度。失败静默吞掉——同步是旁路，绝不影响创作。 */
async function postProgress(userId: string, uploadToken: string, progress: ClientSyncProgress): Promise<{bookId?:string}> {
  const res = await fetch(`${await cloudOrigin()}/api/v1/client-sync/progress`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${uploadToken}`, "X-Skoob-User": userId },
    body: JSON.stringify(progress),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`[client-sync] 云端同步未成功（${res.status}），下个步骤完成时带上最新状态。`);
  return await res.json().catch(()=>({})) as {bookId?:string};
}

// 每个 loop 一份已上行章节指纹与步骤签名：不重复上行、步骤没变化不重复 POST。
const syncedChapterKeys = new Map<string, Set<string>>();
const lastStepSignature = new Map<string, string>();

/**
 * 统一上报入口：createLoopStatusBroadcast 在每次 creation-loop:* 事件落盘旁调用。
 * bookTitle 允许为空——内部自查 book 表。
 */
let linkWorkspace: ((localBookId:string,cloudBookId:string,userId:string,token:string)=>Promise<void>) | undefined;
export function setClientWorkspaceLinker(linker:typeof linkWorkspace):void {linkWorkspace=linker;}
const uploads = new Map<string,Promise<void>>();
type ReadSyncDirectory = (loopId: string) => Promise<LoopSnapshotPayload["snapshot"]>;
export function reportLoopEventToCloud(payload: LoopSnapshotPayload, readDirectory?: ReadSyncDirectory): Promise<void> {
  const key=payload.loopId ?? payload.bookId ?? "";
  const pending=(uploads.get(key) ?? Promise.resolve()).then(()=>uploadLoopEvent(payload, readDirectory));
  uploads.set(key,pending);
  void pending.finally(()=>{if(uploads.get(key)===pending)uploads.delete(key);}).catch(()=>undefined);
  return pending;
}
async function uploadLoopEvent(payload: LoopSnapshotPayload, readDirectory?: ReadSyncDirectory): Promise<void> {
  try {
    if (!isLocalRuntime()) return;
    const bookId = payload.bookId;
    let snapshot = payload.snapshot;
    if (!bookId || !snapshot || (!readDirectory && !snapshot.steps?.length)) return;

    const syncKey = payload.loopId ?? bookId;
    const signatureOf = (state: NonNullable<typeof snapshot>) => state.version !== undefined ? String(state.version)
      : (state.steps ?? []).map(step => `${step.id}:${step.status}:${step.attempt}`).join("|");
    if (lastStepSignature.get(syncKey) === signatureOf(snapshot)) return;
    const { ownerId, title, transfer } = await resolveOwnerAndTitle(bookId);
    if (!ownerId) return;
    if (!(await isCloudSyncEnabled(ownerId))) return;
    const pref = await readPreference<{ uploadToken?: string }>(ownerId, "client_sync") as { uploadToken?: string };
    const uploadToken = pref.uploadToken ?? "";
    if (!uploadToken) return;

    if (readDirectory && payload.loopId) snapshot = await readDirectory(payload.loopId);
    if (!snapshot?.steps?.length) return;
    const signature = signatureOf(snapshot);
    if (lastStepSignature.get(syncKey) === signature) return;
    const chapterSet = new Set(syncedChapterKeys.get(syncKey));
    const chapters = transfer?.direction === "incoming" ? [] : await collectConfirmedChapters(bookId, snapshot, chapterSet);
    const lastStep = [...snapshot.steps].reverse().find(step => step.status === "confirmed" || step.status === "awaiting_review");

    if(transfer?.direction!=="incoming")await requirePool().query("UPDATE book SET cloud_sync_pending=$2::jsonb WHERE slug=$1",[bookId,JSON.stringify({loopId:payload.loopId,version:snapshot.version??null})]);
    const receipt=await postProgress(ownerId, uploadToken, {
      localBookId: bookId,
      ...(transfer?.direction === "incoming" ? {cloudBookId:transfer.bookId,transferId:transfer.id} : {}),
      ...(snapshot.version === undefined ? {} : {version:snapshot.version}),
      bookTitle: title,
      stepType: lastStep?.type ?? "",
      stepStatus: lastStep?.status ?? "",
      stepSummary: buildStepSummary(snapshot),
      chapters,
    });
    if(!transfer && receipt.bookId)await linkWorkspace?.(bookId,receipt.bookId,ownerId,uploadToken);
    if(transfer?.direction!=="incoming")await requirePool().query("UPDATE book SET cloud_sync_pending=NULL WHERE slug=$1 AND cloud_sync_pending->'version'=$2::jsonb",[bookId,JSON.stringify(snapshot.version??null)]);
    lastStepSignature.set(syncKey, signature);
    syncedChapterKeys.set(syncKey, chapterSet);
  } catch (error) {
    console.warn(`[client-sync] 云端同步失败（不影响本地创作）：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Rehydrate failed uploads from the same durable workflow after a network outage or client restart. */
export function startClientSyncRetries(readSnapshot:(loopId:string)=>Promise<LoopSnapshotPayload["snapshot"]>):()=>void {
  if(!isLocalRuntime())return ()=>undefined;
  let busy=false,stopped=false;
  const retry=async()=>{
    if(busy||stopped)return;busy=true;
    try {
      const {rows}=await requirePool().query<{slug:string;cloud_sync_pending:{loopId?:string}}>("SELECT slug,cloud_sync_pending FROM book WHERE cloud_sync_pending IS NOT NULL ORDER BY id");
      for(const row of rows) {
        if(stopped)break;
        if(!row.cloud_sync_pending.loopId)continue;
        const snapshot=await readSnapshot(row.cloud_sync_pending.loopId);
        if(snapshot)await reportLoopEventToCloud({bookId:row.slug,loopId:row.cloud_sync_pending.loopId,snapshot});
      }
    } catch(error) { console.warn("[client-sync] 等待下次补传：",error instanceof Error?error.message:String(error)); }
    finally {busy=false;}
  };
  const timer=setInterval(()=>void retry(),30_000);timer.unref();void retry();
  return ()=>{stopped=true;clearInterval(timer);};
}
