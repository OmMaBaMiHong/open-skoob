import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * 执行沙箱镜像的 ID（供需要真 Docker 沙箱的测试用）。
 *
 * 镜像在本机手工构建、tag 带日期，测试里写死某个日期必然漂——2026-09-11 那个 tag
 * 早就被 2026-09-28 取代，六份测试一起红。优先用 SKOOB_AGENT_EXECUTION_IMAGE 指定；
 * 否则取本机最新的 skoob-agent-execution:* tag；一个都没有就把缺什么说清楚。
 */
export async function agentExecutionImageId(): Promise<string> {
  const run = promisify(execFile);
  const named = process.env.SKOOB_AGENT_EXECUTION_IMAGE?.trim();
  const ref = named || await (async () => {
    const { stdout } = await run("docker", ["image", "ls", "skoob-agent-execution", "--format", "{{.Repository}}:{{.Tag}}"]);
    const tags = stdout.split("\n").map((line) => line.trim()).filter((line) => line && !line.endsWith(":<none>")).sort();
    if (!tags.length) throw new Error("本机没有 skoob-agent-execution 镜像：先构建执行沙箱镜像，或用 SKOOB_AGENT_EXECUTION_IMAGE 指定一个");
    return tags.at(-1)!;
  })();
  return (await run("docker", ["image", "inspect", ref, "--format", "{{.Id}}"])).stdout.trim();
}
