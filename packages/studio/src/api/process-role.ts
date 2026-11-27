/** Cloud may split API and execution; desktop keeps the existing combined host. */
export function studioProcessRole(env: NodeJS.ProcessEnv = process.env): "api" | "worker" | "combined" {
  const role = env.SKOOB_PROCESS_ROLE ?? "combined";
  if (role !== "api" && role !== "worker" && role !== "combined") throw new Error("SKOOB_PROCESS_ROLE must be api, worker or combined");
  return role;
}
export function runsBackgroundWork(env: NodeJS.ProcessEnv = process.env) { return studioProcessRole(env) !== "api"; }

/** A developer host executes its submitted jobs. Platform-wide schedules keep
 * running on the platform, even when the developer reads that same database. */
export function runsPlatformWork(env: NodeJS.ProcessEnv = process.env) {
  return runsBackgroundWork(env) && env.SKOOB_DATA_SOURCE !== "online";
}
