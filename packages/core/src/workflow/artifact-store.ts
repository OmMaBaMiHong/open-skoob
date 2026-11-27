/**
 * 工作流产物写入器 —— 本体进对象存储，索引进 PG。
 *
 * ── 原来是什么样 ──
 *
 * 写本机文件，用 `writeFile(flag: "wx")` + rename 做原子发布，`verify()` 回读
 * 文件比对摘要。而 `ArtifactRef.path` 是**绝对路径**，还被原样写进了
 * workflow_events：换台机器、换个用户，事件里那 103 条 `step.output-written`
 * 指向的文件全都不存在。看起来是入库了的，其实正文在某个人的笔记本上。
 *
 * ── 现在 ──
 *
 * `ArtifactRef.key` 是对象键。同一套语义保留：
 *   · 同键同内容 → 幂等返回；
 *   · 同键不同内容 → 拒绝，除非显式 overwrite（reject/resume 后重跑同一步）；
 *   · verify() 回读对象比对 sha256 与字节数，对象不在就返回 false，
 *     调用方据此重跑那一步，而不是拿一份来路不明的产物往下走。
 */
import { createHash } from "node:crypto";
import {
  putWorkflowArtifact, readWorkflowArtifact, workflowArtifactKey,
} from "../db/workflow-artifact-store.js";
import type {
  ArtifactRef,
  ArtifactWriteRequest,
  WorkflowArtifactWriter,
} from "./contracts.js";

export class ArtifactStore implements WorkflowArtifactWriter {
  /**
   * @param _root 旧签名留着：调用方普遍还在传一个目录。这一层不再用它——
   *              产物不落盘了，键由 workflowId/stepId/相对路径拼出来。
   */
  constructor(_root?: string) {}

  async write(request: ArtifactWriteRequest): Promise<ArtifactRef> {
    assertIdentifier(request.workflowId, "workflowId");
    assertIdentifier(request.stepId, "stepId");
    assertIdentifier(request.artifactId, "artifactId");
    if (!request.kind.trim()) throw new Error("artifact kind is required.");
    if (!Number.isInteger(request.schemaVersion) || request.schemaVersion < 1) {
      throw new Error("artifact schemaVersion must be a positive integer.");
    }
    assertRelativePath(request.relativePath);

    const key = workflowArtifactKey(request.workflowId, request.stepId, request.relativePath);
    const bytes = typeof request.content === "string"
      ? Buffer.from(request.content, "utf-8")
      : Buffer.from(request.content);
    const sha256 = digest(bytes);
    const artifact: ArtifactRef = {
      id: request.artifactId,
      workflowId: request.workflowId,
      stepId: request.stepId,
      kind: request.kind,
      key,
      sha256,
      schemaVersion: request.schemaVersion,
      size: bytes.byteLength,
    };

    const existing = await readWorkflowArtifact(key);
    if (existing) {
      if (digest(existing) === sha256 && existing.byteLength === bytes.byteLength) return artifact;
      if (!request.overwrite) {
        throw new Error(`Artifact ${request.artifactId} already exists with different content.`);
      }
    }

    await putWorkflowArtifact({
      workflowId: request.workflowId,
      stepId: request.stepId,
      artifactId: request.artifactId,
      kind: request.kind,
      schemaVersion: request.schemaVersion,
      objectKey: key,
      bytes,
    });
    if (!await this.verify(artifact)) {
      throw new Error(`Artifact ${request.artifactId} failed persisted digest verification.`);
    }
    return artifact;
  }

  async verify(artifact: ArtifactRef): Promise<boolean> {
    const bytes = await readWorkflowArtifact(artifact.key);
    if (!bytes) return false;
    return bytes.byteLength === artifact.size && digest(bytes) === artifact.sha256;
  }

  /** 读回正文。校验不过返回 null——调用方不该拿一份对不上摘要的产物往下走。 */
  async read(artifact: ArtifactRef): Promise<string | null> {
    const bytes = await readWorkflowArtifact(artifact.key);
    if (!bytes || bytes.byteLength !== artifact.size || digest(bytes) !== artifact.sha256) return null;
    return Buffer.from(bytes).toString("utf-8");
  }
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 相对路径不能越界。
 *
 * 原来是 resolve 后比对根目录防目录穿越；键没有 `..` 归一化这回事，
 * 但 `a/../../b` 写进键里同样会撞到别的工作流的前缀，所以照样拦。
 */
function assertRelativePath(value: string): void {
  if (!value.trim() || value.startsWith("/") || value.includes("\\")) {
    throw new Error(`artifact path must name a file below the step directory: ${JSON.stringify(value)}.`);
  }
  for (const segment of value.split("/")) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`artifact path escapes its workflow step directory: ${value}.`);
    }
  }
}

function assertIdentifier(value: string, name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`${name} contains unsupported characters: ${JSON.stringify(value)}.`);
  }
}
