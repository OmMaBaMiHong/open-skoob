import { GeneralAgentError } from "@skoob/core/db";
import type { GeneralSkillPackageRef, SkillPackageInput } from "@skoob/core";
import type { RunnerScope } from "./runner-client.js";
import type { WorkspaceCheckpoints } from "./workspace-checkpoints.js";

/** Read only the named immutable, owned checkpoint. No live filesystem paths
 * or caller-supplied bytes stand in for the candidate being validated/tested. */
export async function readGeneralSkillWorkspace(checkpoints: Pick<WorkspaceCheckpoints, "read">, scope: RunnerScope, ref: GeneralSkillPackageRef): Promise<SkillPackageInput> {
  const directory = ref.path ?? "";
  if (directory && (/[\\:\x00-\x1f\x7f]/.test(directory) || directory.split("/").some(part => !part || part === "." || part === ".."))) {
    throw new GeneralAgentError("INVALID_SKILL_PATH", "技能目录必须位于当前工作区内", 400);
  }
  const snapshot = await checkpoints.read(scope, ref.workspaceId, ref.revision);
  const prefix = directory ? directory + "/" : "";
  const files = snapshot.files.filter(file => file.path.startsWith(prefix)).map(file => {
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(file.data, "base64")); }
    catch { throw new GeneralAgentError("SKILL_ENCODING_UNSUPPORTED", `技能文件 ${file.path.slice(prefix.length)} 不是UTF-8文本，未忽略该资源`, 400); }
    return { path: file.path.slice(prefix.length), content };
  });
  return { files };
}
