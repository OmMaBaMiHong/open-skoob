/** Named native-storage operations. Executable children never receive SQL or database credentials. */
export interface NativeSessionTitle { title?: string; source?: "user" | "auto"; updatedAt: string }
export type NativeSessionOperation =
  | { op: "loadIndex" }
  | { op: "readFull"; path: string }
  | { op: "readSlices"; path: string; prefixBytes: number; suffixBytes: number }
  | { op: "writeFull"; path: string; content: string; mtimeMs: number; title?: NativeSessionTitle; expectedSize?: number | null }
  | { op: "append"; path: string; line: string; mtimeMs: number }
  | { op: "updateSessionTitle"; path: string; title: NativeSessionTitle; mtimeMs: number }
  | { op: "truncate"; path: string; mtimeMs: number }
  | { op: "remove"; paths: string[] }
  | { op: "move"; src: string; dst: string; mtimeMs: number }
  | { op: "checkpoint" };

export interface NativeSessionBinding {
  id: string;
  logicalSessionId: string;
  epoch: number;
  path: string;
  restoredCheckpoint?: string;
}

export interface NativeSessionCheckpoint {
  reference: string;
  contentHash: string;
  leafId: string | null;
}
