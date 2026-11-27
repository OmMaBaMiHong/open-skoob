import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";
import { requirePool } from "./pool.js";
import { GeneralAgentError } from "./general-agent-events.js";

export interface BookExecutionTransfer {
  id: string;
  direction: "incoming" | "outgoing";
  status: "preparing" | "importing" | "ready" | "away";
  origin: string;
  bookId: string;
  version?: number;
  expiresAt?: number;
  revision?: string;
  dataReady?: boolean;
  baseline?: unknown;
  error?: string;
  executionReady?: boolean;
  executionBaseline?: unknown;
  syncPending?: boolean;
  deletedObjects?: string[];
}

const importing = new AsyncLocalStorage<string>();
/** Only the verified transfer importer may write a staged, non-executable book. */
export const withBookTransferImport = <T>(bookId: string, action: () => Promise<T>): Promise<T> => importing.run(bookId, action);

export async function readBookExecutionTransfer(bookId: string, db: Pool | PoolClient = requirePool(), includeBaseline=true): Promise<BookExecutionTransfer | null> {
  const result = await db.query<{ execution_transfer: BookExecutionTransfer | null;pending:boolean }>(`SELECT ${includeBaseline?"execution_transfer":"execution_transfer - 'baseline' - 'executionBaseline'"} AS execution_transfer,cloud_sync_pending IS NOT NULL AS pending FROM book WHERE slug=$1${"release" in db ? " FOR SHARE" : ""}`, [bookId]);
  const row=result.rows[0];
  return row?.execution_transfer ? {...row.execution_transfer,syncPending:row.pending} : null;
}

export async function assertBookExecutionWritable(bookId: string, admission = false, db: Pool | PoolClient = requirePool()): Promise<void> {
  if (importing.getStore() === bookId) return;
  const transfer = await readBookExecutionTransfer(bookId, db, false);
  if(admission && transfer?.direction==="incoming" && transfer.syncPending)throw new GeneralAgentError("WORKSPACE_SYNC_PENDING","正在确认上一批修改已同步，请稍后继续。本地内容已保留。",409);
  if (admission && transfer?.direction === "incoming" && (transfer.expiresAt ?? 0)<=Date.now()) throw new GeneralAgentError("WORKSPACE_LEASE_EXPIRED","请在工作台继续任务，重新连接云端后即可执行。",409);
  if (transfer?.direction === "outgoing" && !transfer.syncPending && (transfer.expiresAt ?? 0) <= Date.now()) return;
  if (!transfer || transfer.status === "ready" || (!admission && transfer.status === "preparing")) return;
  throw new GeneralAgentError("BOOK_EXECUTION_TRANSFERRED", transfer.direction === "outgoing"
    ? "这本书正在另一台设备上执行，任务暂停或完成后即可在这里继续。"
    : "正在恢复本地作品，恢复完成后即可继续创作。", 409);
}
