import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import type { Pool } from "pg";
import { z } from "zod";
import { bookFs, type BookFs } from "../../state/book-fs.js";
import { GeneralAgentStore, GeneralAgentError, type GeneralRun, type GeneralRunLease, type StoredGeneralArtifact } from "../../db/general-agent-store.js";
import { GENERAL_ATTACHMENT_MAX_BYTES, IdSchema, type ArtifactRef, type ResourceRef } from "./contracts.js";

const FileRef = z.object({ kind: z.literal("managed_file"), key: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().nonnegative().max(GENERAL_ATTACHMENT_MAX_BYTES), mimeType: z.string(), filename: z.string() }).strict();
function hash(value: string | Uint8Array) { return createHash("sha256").update(value).digest("hex"); }
interface ArtifactInput {
  kind: ArtifactRef["kind"]; title: string; filename: string; mimeType: string;
  bytes: Uint8Array; sourceRefs: ResourceRef[]; metadata?: Record<string, unknown>;
}

/** Binary content is verified first; the worker commits its metadata and receipt together. */
export class GeneralArtifactService {
  readonly store: GeneralAgentStore;
  constructor(readonly pool: Pool, readonly root: string, private readonly files: BookFs = bookFs) { this.store = new GeneralAgentStore(pool); }
  private directory(sessionId: string) { return resolve(this.root, "uploads", `general-artifacts-${hash(sessionId)}`); }

  async stage(lease: GeneralRunLease, callId: string, input: ArtifactInput): Promise<StoredGeneralArtifact> {
    return this.stageFile(lease, callId, input, async () => { await this.store.readRun(lease); });
  }

  async stageExternal(run: GeneralRun, stepKey: string, logicalArtifactId: string, input: ArtifactInput): Promise<StoredGeneralArtifact> {
    IdSchema.parse(stepKey);
    IdSchema.parse(logicalArtifactId);
    return this.stageFile(run, `external-${hash(JSON.stringify([stepKey, logicalArtifactId]))}`, input,
      () => this.store.assertExternalArtifactActive(run, stepKey));
  }

  private async stageFile(lease: Pick<GeneralRun, "id" | "ownerId" | "sessionId">, callId: string, input: ArtifactInput,
    assertActive: () => Promise<void>): Promise<StoredGeneralArtifact> {
    await assertActive();
    IdSchema.parse(callId);
    if ((!input.bytes.length && !["code", "file"].includes(input.kind)) || input.bytes.length > GENERAL_ATTACHMENT_MAX_BYTES) throw new GeneralAgentError("RESOURCE_LIMIT", "产物为空或超过 80 MiB 限制");
    if (!input.filename || input.filename.length > 512 || /[\r\n\0/\\]/.test(input.filename)) throw new GeneralAgentError("INVALID_FILENAME", "产物文件名无效");
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(input.mimeType)) throw new GeneralAgentError("INVALID_ARTIFACT", "产物媒体类型无效");
    const id = `artifact-${hash(`${lease.ownerId}:${lease.sessionId}:${lease.id}:${callId}`).slice(0, 48)}`;
    const sha256 = hash(input.bytes);
    const domainId = `general-artifacts-${hash(lease.sessionId)}`;
    const workspace = await this.pool.query(`INSERT INTO workspace_root(domain,domain_id,owner_user_id,title)
      VALUES('uploads',$1,$2,'智能体产物') ON CONFLICT(domain,domain_id) DO UPDATE SET updated_at=now()
      WHERE workspace_root.owner_user_id=EXCLUDED.owner_user_id RETURNING domain_id`, [domainId, lease.ownerId]);
    if (!workspace.rowCount) throw new GeneralAgentError("FORBIDDEN_RESOURCE", "产物存储空间不可访问", 403);
    const key = join(this.directory(lease.sessionId), id, sha256);
    await this.files.mkdir(join(key, ".."), { recursive: true });
    await this.files.writeFileBinary(key, input.bytes);
    const saved = await this.files.readFileBinary(key);
    if (hash(saved) !== sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "产物保存校验失败");
    await assertActive();
    return { id, revision: 1, kind: input.kind, title: input.title, sourceRefs: input.sourceRefs, metadata: input.metadata ?? {},
      storageRef: { kind: "managed_file", key, sha256, byteLength: saved.length, mimeType: input.mimeType, filename: input.filename } };
  }

  async read(ownerId: string, sessionId: string, id: string, revision: number) {
    const artifact = await this.store.readArtifact(ownerId, id, revision, sessionId);
    const ref = FileRef.safeParse(artifact.storageRef);
    if (!ref.success) throw new GeneralAgentError("ARTIFACT_CONTENT_UNAVAILABLE", "产物尚无可读取的文件内容");
    const file = ref.data;
    if (file.key !== join(this.directory(sessionId), artifact.id, file.sha256)) throw new GeneralAgentError("STORAGE_INTEGRITY", "产物内容位置校验失败");
    const bytes = await this.files.readFileBinary(file.key);
    if (bytes.length !== file.byteLength || hash(bytes) !== file.sha256) throw new GeneralAgentError("STORAGE_INTEGRITY", "产物文件已损坏或丢失");
    return { artifact, bytes, mimeType: file.mimeType, filename: file.filename, sha256: file.sha256 };
  }
}
