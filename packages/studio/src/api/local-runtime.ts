/**
 * 本地客户端模式（`SKOOB_RUNTIME=local`）。
 *
 * 客户端在用户电脑上跑整套后端：创作循环、推演、剧场、Agent 都在本机；
 * 关系库换成内嵌的 PGlite（数据目录下 `pglite/`），对象存储换成本机的 S3 兼容服务
 * （`objects/`），不需要 Docker。
 * 只属于平台的后台任务（爬榜、评测采集、脑洞批次、跨实例中继）不启动——
 * 那些数据由云端出接口（见 docs/plans/2026-10-06-desktop-local-runtime.md）。
 */
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { applyMigrations, requirePool, startLocalDatabase, startLocalObjectStore, type LocalDatabase, type LocalObjectStore } from "@skoob/core/db";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { resolveCloudOrigin, resolveStudioDataRoot } from "./runtime-env.js";
import { startLocalGraph, type LocalGraph } from "./local-graph.js";
import { loadMembership, syncMembershipPlans } from "./membership.js";

export function isLocalRuntime(env: Record<string, string | undefined> = process.env): boolean {
  return env.SKOOB_RUNTIME === "local";
}

/**
 * 个人客户端在没有外部业务库配置时走内嵌 PGlite + 本机对象存储（装好即用）；
 * 服务器部署要求显式 SKOOB_DATABASE_URL，开发机等已配置外部库的实例不进入内嵌模式。
 */
export function shouldPrepareEmbeddedRuntime(env: Record<string, string | undefined> = process.env): boolean {
  return env.SKOOB_EXECUTION_LOCATION !== "server" && !env.SKOOB_DATABASE_URL?.trim();
}

let localDatabase: LocalDatabase | null = null;
let localObjects: LocalObjectStore | null = null;
let localGraph: LocalGraph | null = null;

/** 安装包不带数据库加密密钥；macOS 每个本机数据目录在系统钥匙串中保留一把。 */
export function prepareLocalEncryption(dataRoot: string): void {
  // shortcut: 仅 macOS 自动准备密钥，发布 Windows/Linux 时接入对应系统密管。
  if (process.env.SKOOB_SECRET_KEY?.trim() || process.platform !== "darwin") return;
  const service = "com.skoob.desktop.database-encryption";
  const account = createHash("sha256").update(dataRoot).digest("hex");
  const args = ["find-generic-password", "-s", service, "-a", account, "-w"];
  try {
    let key: string;
    try {
      key = execFileSync("/usr/bin/security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
    } catch (error) {
      if ((error as { status?: number }).status !== 44) throw error;
      // stdin 不把密钥放进进程参数；不使用 -U，已有密钥绝不被覆盖。
      const result = spawnSync("/usr/bin/security", ["-i"], {
        input: `add-generic-password -s ${service} -a ${account} -w ${randomBytes(32).toString("base64")}\n`,
        encoding: "utf8", timeout: 10_000,
      });
      if (result.error || result.status !== 0) throw new Error("Keychain write failed");
      key = execFileSync("/usr/bin/security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
    }
    if (!key) throw new Error("Keychain entry empty");
    process.env.SKOOB_SECRET_KEY = key;
  } catch {
    // 子进程错误可能包含命令输出，不能把它带进日志。
    throw new Error("无法读取本机数据库加密密钥，请确认 macOS 登录钥匙串已解锁。");
  }
}

/**
 * 起内嵌库和本地对象存储，接到 `SKOOB_DATABASE_URL` / `SKOOB_S3_*`，必须在服务启动前调用。
 *
 * 本地模式**启动即迁移**：云端"只检查不迁移"是为了让生产 schema 的变更可追溯，
 * 用户电脑上的库只属于这一个客户端，升级安装包后自动补齐迁移才是对的。
 */
export async function prepareLocalRuntime(projectRoot: string): Promise<void> {
  // 客户端永远不是平台本身：开发机 .env 里常带 SKOOB_ROLE=platform（让本机充当官网），本地模式必须改掉，
  // 模板目录、拆书资产才会去云端合并。用赋值不用 delete——服务启动时会再读一遍 .env，只补缺失的键。
  process.env.SKOOB_ROLE = "local";
  process.env.SKOOB_CLOUD_ORIGIN = resolveCloudOrigin() ?? "";
  process.env.SKOOB_TIANWANG_ORIGIN = process.env.SKOOB_CLOUD_ORIGIN;
  // 授权登录的回调落在本机后端自己身上（和开发时 9002→4579 同一条中转站授权流程）；
  // 已有显式值（如桌面壳注入）优先，不覆盖
  process.env.SKOOB_PUBLIC_BASE_URL ||= `http://127.0.0.1:${process.env.SKOOB_STUDIO_PORT ?? "9002"}`;
  // 客户端首次启动：项目根（应用数据目录）还没有配置，拷安装包里的默认配置
  const bundledConfig = process.env.SKOOB_LOCAL_RESOURCES ? join(process.env.SKOOB_LOCAL_RESOURCES, "app", "skoob.json") : "";
  if (bundledConfig && existsSync(bundledConfig) && !existsSync(join(projectRoot, "skoob.json"))) copyFileSync(bundledConfig, join(projectRoot, "skoob.json"));
  // 授权登录用的 OAuth client_id 以安装包为准（用户目录里那份配置可能是旧版本拷过来的）。
  // **client_secret 不再读**（P0 密钥封堵，2026-10-12）：桌面登录交换已搬到云端，本机
  // 不认 secret；secret 仅保留 process.env.SKOOB_OAUTH_CLIENT_SECRET env 兜底
  // （本地开发机 .env 用，本机 /oauth/start→callback 直连流程才用得上）。
  // 用户数据目录里旧 skoob.json 含旧 secret 也不读——登录交换在云端完成，本机零 secret。
  if (bundledConfig && existsSync(bundledConfig)) {
    const account = (JSON.parse(readFileSync(bundledConfig, "utf8")) as { account?: { oauthClientId?: string } }).account;
    if (account?.oauthClientId) process.env.SKOOB_OAUTH_CLIENT_ID ||= account.oauthClientId;
  }
  const dataRoot = resolveStudioDataRoot({ projectRoot, env: process.env });
  prepareLocalEncryption(dataRoot);
  // The graph and relational stores use independent data directories.
  const results = await Promise.allSettled([prepareLocalStorage(dataRoot), prepareLocalGraph(dataRoot)]);
  for (const result of results) {
    if (result.status === "rejected") {
      await stopLocalRuntime();
      throw result.reason;
    }
  }
}

async function prepareLocalStorage(dataRoot: string): Promise<void> {
  const started = performance.now();
  const dataDir = join(dataRoot, "pglite");
  localObjects = await startLocalObjectStore({ dataDir: join(dataRoot, "objects") });
  process.env.SKOOB_S3_ENDPOINT = localObjects.endpoint;
  process.env.SKOOB_S3_ACCESS_KEY = localObjects.accessKeyId;
  process.env.SKOOB_S3_SECRET_KEY = localObjects.secretAccessKey;
  process.env.SKOOB_S3_BUCKET ??= "skoob-sources";
  localDatabase = await startLocalDatabase({ dataDir });
  process.env.SKOOB_DATABASE_URL = localDatabase.url;
  process.env.SKOOB_DATABASE_EMBEDDED = "1";
  // 查询本来就在一个会话里排队，连接开多了只是多占内存
  process.env.SKOOB_DB_POOL_MAX ??= "16";
  const ran = await applyMigrations(requirePool());
  console.log(`[local] 内嵌数据库就绪（${Math.round(performance.now() - started)}ms）：${dataDir}${ran ? `（补齐 ${ran} 个迁移）` : ""}`);
}

/**
 * 本地图谱：安装包附带的 Neo4j + Java 21（`SKOOB_LOCAL_RESOURCES/neo4j`、`/jre`），
 * 或开发时用 `SKOOB_LOCAL_NEO4J_HOME` / `SKOOB_LOCAL_JAVA_HOME` 指定。
 * 都没有时沿用 .env 里的图谱地址并告警——开发机常这样跑，安装包里不会缺。
 */
async function prepareLocalGraph(dataRoot: string): Promise<void> {
  const started = performance.now();
  const resources = process.env.SKOOB_LOCAL_RESOURCES?.trim();
  const neo4jHome = process.env.SKOOB_LOCAL_NEO4J_HOME?.trim() || (resources ? join(resources, "neo4j") : "");
  const javaHome = process.env.SKOOB_LOCAL_JAVA_HOME?.trim() || (resources ? join(resources, "jre") : "");
  if (!neo4jHome || !existsSync(neo4jHome)) {
    console.warn(`[local] 没有找到随包的 Neo4j，图谱沿用 ${process.env.SKOOB_NEO4J_URI ?? process.env.NEO4J_URI ?? "默认地址"}`);
    return;
  }
  const graphDir = join(dataRoot, "graph");
  localGraph = await startLocalGraph({ neo4jHome, ...(javaHome && existsSync(javaHome) ? { javaHome } : {}), dataDir: graphDir });
  for (const prefix of ["SKOOB_", ""]) {
    process.env[`${prefix}NEO4J_URI`] = localGraph.uri;
    process.env[`${prefix}NEO4J_USER`] = localGraph.user;
    process.env[`${prefix}NEO4J_PASSWORD`] = localGraph.password;
  }
  process.env.SKOOB_NEO4J_DATABASE = "neo4j"; // 社区版只有这一个库；赋值防 .env 重读补回别的库名
  console.log(`[local] 本地图谱就绪（${Math.round(performance.now() - started)}ms）：${localGraph.uri}（${graphDir}）`);
}

/** 退出时关库，让 PGlite 把数据写回磁盘。 */
export async function stopLocalRuntime(): Promise<void> {
  const db = localDatabase, objects = localObjects, graph = localGraph;
  localDatabase = null; localObjects = null; localGraph = null;
  await Promise.allSettled([db?.stop(), objects?.stop(), graph?.stop()]);
}

/**
 * 本地模式的首次认人：用户资料入库 + 中转站 Key 对账（模型用的就是这把 Key）
 * + 购买目录同步、云端会员镜像（会员认定的唯一来源）。
 * 云端这几步在 OAuth 回调里做；客户端的授权在云端完成，本地只拿到令牌，所以在
 * 令牌首次验证成功时补上。每个用户每个进程做一次，失败下次启动再试。
 */
export function createLocalLoginBootstrap(deps: {
  readonly sub2apiUrl: () => Promise<string>;
  readonly syncUser: (user: Record<string, unknown>) => Promise<void>;
  readonly syncKeys: (input: { userId: string; accessToken: string; sub2apiUrl: string }) => Promise<unknown>;
  /** 本机还没选模型时，沿用他在云端选的（只认中转站服务——他手填的外部 Key 不出云端）。 */
  readonly syncModel?: (input: { userId: string; accessToken: string }) => Promise<void>;
}): (accessToken: string, userId: string) => Promise<void> {
  const done = new Set<string>();
  /*
   * 套餐目录同步是**进程级 once**，不按 userId 去重：中转站在售套餐是全局数据，
   * 与谁登录无关，首个登录用户触发一次即可。
   *
   * 为什么登录引导必须补这一步：会员判定全链路读本地库——`evaluateSubscriptions`
   * 用本地 `membership_group` 匹配订阅快照，而建表迁移（055）不带种子行，唯一
   * 填充途径原是平台管理员在后台点「同步套餐」（platformAdminOnly）。客户端是
   * 普通用户的本机实例，永远没有管理员执行这个操作，本地表恒空 → 用户端看不到
   * 会员权益、天衍仿真等付费闸门一律 403（网页端走云端库所以正常）。
   *
   * `syncMembershipPlansFrom` 幂等：已有分组只补价格/plan_id，权益与启用状态
   * 一律不动（管理员手工配置不被覆盖）。失败只告警、不置位——下次启动、或换个
   * 用户登录时再试，绝不挡登录与创作。
   */
  let plansSynced = false;
  return async (accessToken, userId) => {
    if (done.has(userId)) return;
    const base = (await deps.sub2apiUrl()).replace(/\/$/u, "");
    const res = await fetch(`${base}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(5000) });
    const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown> };
    if (!res.ok || !json.data || String(json.data.id) !== userId) throw new Error(`读取中转站用户失败（${res.status}）`);
    const user = { ...json.data };
    if (typeof user.avatar_url === "string" && typeof user.avatar !== "string") user.avatar = user.avatar_url;
    await deps.syncUser(user);
    if (!plansSynced) {
      try {
        // 用当前登录用户自己的令牌拉在售套餐（授权 scope "profile membership keys"
        // 已含 membership 只读，/payment/plans 普通登录凭证即可读）并本机入库。
        const result = await syncMembershipPlans(accessToken, base);
        plansSynced = true;
        console.log(`[local] 套餐目录已同步：在售 ${result.synced} 个，新入表 ${result.created.length} 个`);
      } catch (error) {
        console.warn(`[local] 套餐目录同步失败（不影响登录与创作）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 先落会员快照：密钥对账失败或超过登录钩子时限，不应把真实会员显示成 FREE。
    await loadMembership(userId, accessToken, base, true);
    // 先定模型再挑钥匙：钥匙按"能不能用这个模型"挑
    await deps.syncModel?.({ userId, accessToken }).catch(error => console.warn(`[local] 模型选择同步失败：${error instanceof Error ? error.message : String(error)}`));
    await deps.syncKeys({ userId, accessToken, sub2apiUrl: base });
    done.add(userId);
    console.log(`[local] 用户 ${userId} 已同步到本机（资料 + 中转站 Key）`);
  };
}

/** 从云端读他的模型选择，本机没选过才写入。 */
export async function syncModelSelectionFromCloud(input: {
  readonly userId: string; readonly accessToken: string; readonly origin: string;
  readonly read: (userId: string) => Promise<{ serviceKey: string | null; defaultModel: string | null }>;
  readonly save: (userId: string, patch: { serviceKey: string; defaultModel: string }) => Promise<unknown>;
}): Promise<void> {
  const local = await input.read(input.userId);
  if (local.serviceKey && local.defaultModel) return;
  const res = await fetch(`${input.origin}/api/v1/project/default-model`, {
    headers: { Authorization: `Bearer ${input.accessToken}`, "X-Skoob-User": input.userId }, signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`云端返回 ${res.status}`);
  const cloud = await res.json() as { service?: string | null; defaultModel?: string | null };
  if (cloud.service !== "gaotk" || !cloud.defaultModel) return;
  await input.save(input.userId, { serviceKey: "gaotk", defaultModel: cloud.defaultModel });
}

/**
 * 客户端外壳（Tauri）托管时：stdin 收到 `stop` 就优雅退出；stdin 断开说明外壳没了，同样退出。
 * 走 SIGTERM 进同一条优雅关闭链路——PGlite 要靠它把数据写回磁盘，图谱进程也随之关掉。
 * 只在 `SKOOB_DESKTOP_SHELL=1` 时启用：开发时 stdin 常是 /dev/null，一开就会立刻退出。
 */
export function listenForShellStop(): void {
  installEarlyShutdown();
  if (process.env.SKOOB_DESKTOP_SHELL !== "1") return;
  let buffered = "";
  const stop = () => process.kill(process.pid, "SIGTERM");
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffered += chunk;
    if (buffered.split(/\r?\n/u).some(line => line.trim() === "stop")) stop();
    buffered = buffered.slice(-64);
  });
  process.stdin.once("end", stop);
  process.stdin.resume();
}

/**
 * 服务完全起来之前（server.ts 的优雅关闭还没注册）收到退出信号：Node 默认直接退出、不跑退出钩子，
 * 内嵌库来不及落盘、图谱进程变孤儿。这里兜底：只在没有别的处理器时接手，关掉本地库与图谱再退出。
 */
function installEarlyShutdown(): void {
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (process.listenerCount(signal) > 1 || stopping) return; // server.ts 已接管
      stopping = true;
      void stopLocalRuntime().finally(() => process.exit(0));
    });
  }
}
