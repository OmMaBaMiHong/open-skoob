/**
 * 本地客户端的知识图谱：随安装包附带的 Neo4j 社区版，作为本机后台进程运行。
 *
 * 为什么不换嵌入式图库：全仓约 360 处直接写 Cypher（含 apoc），换方言等于重写
 * 图谱层；带上与云端同版本的 Neo4j（5.26）则一行查询不改，云端/本地行为一致，
 * 跑完上传时图谱也能原样导入云端。
 *
 * 只绑 127.0.0.1、端口随机、密码随机（首次生成后存在数据目录，0600）。
 * 关掉 HTTP 控制台，内存按桌面机收着用。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";

export interface LocalGraph {
  readonly uri: string;
  readonly user: string;
  readonly password: string;
  stop(): Promise<void>;
}

/**
 * 起本地图谱。数据目录**从没成功启动过**（没有 ready 标记）时启动失败，说明是一次没做完的初始化
 * （实测：首次启动因中文路径失败，留下"事务日志缺失、无法恢复"的半截库），清空重建再试一次；
 * 成功用过的目录绝不自动清空——那里是用户的图谱。
 */
export async function startLocalGraph(options: LocalGraphOptions): Promise<LocalGraph> {
  const ready = join(options.dataDir, "ready");
  try {
    const graph = await launchLocalGraph(options);
    if (!existsSync(ready)) await writeFile(ready, new Date().toISOString());
    return graph;
  } catch (error) {
    if (existsSync(ready)) throw error;
    console.warn(`[local] 图谱首次初始化没完成，清空重建：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    for (const sub of ["data", "logs", "run", "secret", "neo4j.pid"]) await rm(join(options.dataDir, sub), { recursive: true, force: true });
    const graph = await launchLocalGraph(options);
    await writeFile(ready, new Date().toISOString());
    return graph;
  }
}

export interface LocalGraphOptions {
  /** Neo4j 社区版解压目录（含 bin/neo4j）。 */
  readonly neo4jHome: string;
  /** Java 21 运行时目录（含 bin/java）；不传就用系统的 JAVA_HOME。 */
  readonly javaHome?: string;
  /** 图谱数据、日志、配置都放这里。 */
  readonly dataDir: string;
  readonly startTimeoutMs?: number;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

async function portOpen(port: number): Promise<boolean> {
  return await new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    child.on("close", code => resolve({ code, output }));
    child.on("error", error => resolve({ code: -1, output: String(error) }));
  });
}

async function launchLocalGraph(input: LocalGraphOptions): Promise<LocalGraph> {
  // Neo4j 启动器会把非 ASCII 路径转义成 \uXXXX 再当路径用（"焚诀.app" → u711A/u8BC0.app），
  // 安装在中文目录、Windows 中文用户名都会起不来。给它的路径一律换成纯 ASCII 的链接（实测可行）。
  const options: LocalGraphOptions = {
    ...input,
    neo4jHome: await asciiPath(input.neo4jHome),
    dataDir: await asciiPath(input.dataDir),
    ...(input.javaHome ? { javaHome: await asciiPath(input.javaHome) } : {}),
  };
  const home = options.neo4jHome;
  const bin = join(home, "bin", process.platform === "win32" ? "neo4j.bat" : "neo4j");
  if (!existsSync(bin)) throw new Error(`本地图谱缺少 Neo4j：${bin}`);
  const conf = join(options.dataDir, "conf");
  await mkdir(conf, { recursive: true });
  for (const sub of ["data", "logs", "run", "import"]) await mkdir(join(options.dataDir, sub), { recursive: true });

  const secretFile = join(options.dataDir, "secret");
  let password: string;
  const firstRun = !existsSync(secretFile);
  if (firstRun) {
    password = randomBytes(18).toString("base64url");
    await writeFile(secretFile, password, { mode: 0o600 });
  } else {
    password = (await readFile(secretFile, "utf8")).trim();
  }
  await chmod(secretFile, 0o600).catch(() => undefined);

  // 上次后端被强杀（SIGKILL 不跑任何退出钩子）留下的图谱进程：确认它就是这个数据目录的，先清掉
  const pidFile = join(options.dataDir, "neo4j.pid");
  await reapStale(pidFile, options.dataDir);
  // Neo4j 自己也记 pid：上一个进程还在收尾（关闭要近 10 秒）时立刻重开，会报 "already running"
  await reapStale(join(options.dataDir, "run", "neo4j.pid"), options.dataDir);

  const port = await freePort();
  // apoc 核心包随社区版附在 labs/，直接把插件目录指过去（云端用到了 apoc 的 JSON 函数）
  await writeFile(join(conf, "neo4j.conf"), [
    `server.directories.data=${join(options.dataDir, "data")}`,
    `server.directories.logs=${join(options.dataDir, "logs")}`,
    `server.directories.run=${join(options.dataDir, "run")}`,
    `server.directories.import=${join(options.dataDir, "import")}`,
    `server.directories.plugins=${join(home, "labs")}`,
    "server.default_listen_address=127.0.0.1",
    `server.bolt.listen_address=127.0.0.1:${port}`,
    `server.bolt.advertised_address=127.0.0.1:${port}`,
    "server.http.enabled=false",
    "server.https.enabled=false",
    "server.memory.heap.initial_size=256m",
    "server.memory.heap.max_size=1g",
    "server.memory.pagecache.size=256m",
    "dbms.security.auth_enabled=true",
    "dbms.security.procedures.unrestricted=apoc.*",
    "dbms.security.procedures.allowlist=apoc.*",
    "dbms.usage_report.enabled=false",
    "",
  ].join("\n"));

  // 从访达启动的应用没有 LANG：Java 不按 UTF-8 处理路径，"焚诀.app" 会被读成 u711A/u8BC0.app 而找不到目录
  const utf8 = process.env.LANG?.toUpperCase().includes("UTF-8") ? process.env.LANG! : "en_US.UTF-8";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LANG: utf8,
    LC_ALL: utf8,
    JAVA_TOOL_OPTIONS: `${process.env.JAVA_TOOL_OPTIONS ?? ""} -Dfile.encoding=UTF-8 -Dsun.jnu.encoding=UTF-8`.trim(),
    NEO4J_CONF: conf,
    NEO4J_HOME: home,
    ...(options.javaHome ? { JAVA_HOME: options.javaHome, PATH: `${join(options.javaHome, "bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` } : {}),
  };
  if (firstRun) {
    const admin = join(home, "bin", process.platform === "win32" ? "neo4j-admin.bat" : "neo4j-admin");
    const result = await run(admin, ["dbms", "set-initial-password", password], env);
    if (result.code !== 0) throw new Error(`本地图谱初始化密码失败：${result.output.slice(-400)}`);
  }

  const child: ChildProcess = spawn(bin, ["console"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let tail = "";
  const keep = (chunk: unknown) => { tail = (tail + String(chunk)).slice(-4000); };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  if (child.pid) await writeFile(pidFile, String(child.pid));
  let exited = false;
  // 后端进程无论怎么退出（含崩溃），都把图谱进程一起带走，不留孤儿
  const reap = () => { if (!exited) child.kill("SIGTERM"); };
  process.once("exit", reap);
  child.on("exit", () => { exited = true; process.off("exit", reap); rmSync(pidFile, { force: true }); });

  const deadline = Date.now() + (options.startTimeoutMs ?? 90_000);
  // 端口通了还不算好：要等日志出现 Started，库才真正能接查询
  while (!(/Started\./u.test(tail) && await portOpen(port))) {
    if (exited) throw new Error(`本地图谱启动失败：${tail.slice(-600)}`);
    if (Date.now() > deadline) { child.kill("SIGTERM"); throw new Error(`本地图谱启动超时：${tail.slice(-600)}`); }
    await new Promise(resolve => setTimeout(resolve, 300));
  }

  return {
    uri: `bolt://127.0.0.1:${port}`,
    user: "neo4j",
    password,
    stop: async () => {
      if (exited) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 20_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.kill("SIGTERM");
      });
    },
  };
}

/** 只清"确实是这个数据目录的 Neo4j"：pid 可能已被系统复用给别的进程，按命令行核对。 */
async function reapStale(pidFile: string, dataDir: string): Promise<void> {
  if (!existsSync(pidFile)) return;
  const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
  await rm(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(pid, 0); } catch { return; }
  const command = process.platform === "win32"
    ? (await run("wmic", ["process", "where", `ProcessId=${pid}`, "get", "CommandLine"], process.env)).output
    : (await run("ps", ["-o", "command=", "-p", String(pid)], process.env)).output;
  if (!command.includes(join(dataDir, "conf")) && !command.includes(dataDir)) return;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100; i += 1) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
}

/** 含非 ASCII 字符的目录：在纯 ASCII 的位置建一个指过去的链接（Windows 用目录联接，无需管理员权限）。 */
async function asciiPath(path: string): Promise<string> {
  if (/^[\x20-\x7e]*$/u.test(path)) return path;
  await mkdir(path, { recursive: true }); // 链接要指向已存在的目录（数据目录首次启动时还没有）
  const base = process.platform === "win32" ? join(process.env.PUBLIC || "C:\\Users\\Public", "SkoobLinks") : "/tmp/skoob-links";
  await mkdir(base, { recursive: true });
  const ascii = basename(path).replace(/[^\w.-]/gu, "") || "dir";
  const link = join(base, `${createHash("sha256").update(path).digest("hex").slice(0, 12)}-${ascii}`);
  const current = await lstat(link).then(() => readlink(link).catch(() => null), () => undefined);
  if (current === path || (current && current.replace(/[\\/]$/u, "") === path)) return link;
  if (current !== undefined) await rm(link, { force: true, recursive: false });
  await symlink(path, link, process.platform === "win32" ? "junction" : "dir");
  return link;
}
