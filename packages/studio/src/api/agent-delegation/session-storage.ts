import type { NativeSessionOperation } from "@skoob/core";

/** The table remains compatible with historical checkpoints; the host owns all fencing. */
export async function executeSessionStorageOperation(db: { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, any>[] }> }, operation: Exclude<NativeSessionOperation, { op: "checkpoint" }>): Promise<unknown> {
  switch (operation.op) {
    case "loadIndex": return (await db.query(`SELECT path,octet_length(content) AS size,mtime_ms AS "mtimeMs",title,title_source AS "titleSource",title_updated_at AS "titleUpdatedAt" FROM omp_session_files`)).rows.map(row => ({ ...row, size: Number(row.size), mtimeMs: Number(row.mtimeMs) }));
    case "readFull": return (await db.query("SELECT content FROM omp_session_files WHERE path=$1", [operation.path])).rows[0]?.content ?? null;
    case "readSlices": {
      const row = (await db.query("SELECT content FROM omp_session_files WHERE path=$1", [operation.path])).rows[0];
      if (!row) throw Object.assign(new Error("SESSION_FILE_NOT_FOUND"), { code: "ENOENT" });
      const bytes = Buffer.from(row.content, "utf8");
      return [bytes.subarray(0, operation.prefixBytes).toString("utf8"), bytes.subarray(Math.max(0, bytes.length - operation.suffixBytes)).toString("utf8")];
    }
    case "writeFull": {
      const values = [operation.path, operation.content, operation.mtimeMs, operation.title?.title ?? null, operation.title?.source ?? null, operation.title?.updatedAt ?? null];
      if (operation.expectedSize !== undefined) {
        const row = (await db.query("SELECT octet_length(content) AS size FROM omp_session_files WHERE path=$1 FOR UPDATE", [operation.path])).rows[0];
        if ((row ? Number(row.size) : null) !== operation.expectedSize) throw new Error("SESSION_WRITE_CONFLICT");
      }
      await db.query(`INSERT INTO omp_session_files(path,content,mtime_ms,title,title_source,title_updated_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(path) DO UPDATE SET content=EXCLUDED.content,mtime_ms=EXCLUDED.mtime_ms,title=EXCLUDED.title,title_source=EXCLUDED.title_source,title_updated_at=EXCLUDED.title_updated_at`, values);
      return;
    }
    case "append": await db.query(`INSERT INTO omp_session_files(path,content,mtime_ms) VALUES($1,$2,$3)
      ON CONFLICT(path) DO UPDATE SET content=omp_session_files.content || EXCLUDED.content,mtime_ms=EXCLUDED.mtime_ms`, [operation.path, operation.line, operation.mtimeMs]); return;
    case "updateSessionTitle": await db.query("UPDATE omp_session_files SET title=$1,title_source=$2,title_updated_at=$3,mtime_ms=$4 WHERE path=$5", [operation.title.title ?? null, operation.title.source ?? null, operation.title.updatedAt, operation.mtimeMs, operation.path]); return;
    case "truncate": await db.query(`INSERT INTO omp_session_files(path,content,mtime_ms) VALUES($1,'',$2) ON CONFLICT(path) DO UPDATE SET content='',mtime_ms=EXCLUDED.mtime_ms,title=NULL,title_source=NULL,title_updated_at=NULL`, [operation.path, operation.mtimeMs]); return;
    case "remove": for (const path of operation.paths) await db.query("DELETE FROM omp_session_files WHERE path=$1", [path]); return;
    case "move": {
      const row = (await db.query("SELECT path FROM omp_session_files WHERE path=$1 FOR UPDATE", [operation.src])).rows[0];
      if (!row) throw Object.assign(new Error("SESSION_FILE_NOT_FOUND"), { code: "ENOENT" });
      if (operation.src !== operation.dst) {
        await db.query("DELETE FROM omp_session_files WHERE path=$1", [operation.dst]);
        await db.query("UPDATE omp_session_files SET path=$1,mtime_ms=$2 WHERE path=$3", [operation.dst, operation.mtimeMs, operation.src]);
      }
      return;
    }
  }
}
