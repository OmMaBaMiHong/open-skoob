import { execFile } from "node:child_process";
import { runnerError } from "./workspace.mjs";

/** Arguments only, never a host shell. Helper input/output is bounded separately
 * from user logs; a transport failure remains an uncertain Docker operation. */
export function docker(args, maxBuffer = 1024 * 1024, encoding = "utf8", input) {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", args, { encoding, timeout: 30_000, maxBuffer }, (error, stdout, stderr) => {
      if (error) reject(runnerError(error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "LOG_LIMIT" : "RUNNER_DOCKER_FAILED", "执行器容器操作未成功，请核实任务状态"));
      else resolve({ stdout, stderr });
    });
    child.stdin.on("error", () => {}); // The exec callback reports an early-exit/EPIPE failure.
    child.stdin.end(input);
  });
}
