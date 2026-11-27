/**
 * 「这次调用该用谁的 key、谁的模型」——core 定义问题，宿主回答。
 *
 * core 不能自己去查库：它不认识请求、不认识 HTTP，也不该把 pg 拖进主 barrel
 * （engine-boundary 那条线）。所以这里只留一个端口，studio 在边界上注入实现，
 * 由实现去看当前请求是谁（AsyncLocalStorage）再查 user_credential。
 *
 * 没注入时返回 null，调用方回落到环境变量——CLI、单测、离线脚本走的就是这条。
 * 注意回落里**没有**「读某个全局文件」这一档：那正是被删掉的东西。
 */

/** Opaque immutable reference; no plaintext or encrypted secret leaves the credential store. */
export interface CredentialReference {
  readonly id: string; readonly credentialId: string; readonly serviceKey: string;
}
export interface CredentialConnectionSnapshot {
  readonly reference: CredentialReference;
  /** User model-service URL, then credential URL; null leaves preset resolution to the host. */
  readonly configuredBaseUrl: string | null;
}

export interface CredentialResolver {
  /**
   * 这次调用**有没有调用者**。
   *
   * 必须和「这个人没配 key」分开：
   *   有身份、没配   → 不回落环境变量（那把是平台的，用了记不到他头上）
   *   压根没身份     → 回落环境变量（服务启动、后台工厂、定时任务——
   *                    这些本来就是平台自己在跑，用平台的 key 是对的）
   * 把两者混成一个 null，服务就会在启动时因为「没配 key」直接起不来。
   */
  hasIdentity(): boolean;
  /**
   * 当前调用者是谁（sub2api 用户 id）。没有身份时返回 null。
   *
   * core 里需要它做**归属过滤**——会话列表要按人给，而这一层拿不到请求上下文。
   * 与 hasIdentity 分开：有身份但取不到 id 是配置错误，不该被当成匿名。
   */
  userId?(): string | null;
  /** 当前调用者在这家服务商下的明文 key；没有返回 null。 */
  apiKey(serviceKey: string, reference?: CredentialReference): Promise<string | null>;
  /** Capture only an opaque reference to the current encrypted version. */
  captureReference?(serviceKey: string): Promise<CredentialReference | null>;
  /** Capture the encrypted version and its endpoint settings in one database snapshot. */
  captureConnection?(serviceKey: string): Promise<CredentialConnectionSnapshot | null>;
  /** 当前调用者为服务保存的端点；不包含密钥。 */
  baseUrl?(serviceKey: string): Promise<string | null>;
  /** 当前调用者的模型选择；没有返回 null（用平台默认）。 */
  models?(): Promise<UserModelSelection | null>;
}

export interface UserModelSelection {
  readonly serviceKey: string | null;
  readonly defaultModel: string | null;
  readonly bulkModel: string | null;
  /**
   * 按用途路由。取值是模型 id，或**连服务商一起指定**的 `{model, service}`。
   *
   * 对象形态才是完整的：模型自带它该走哪家。裸字符串走默认服务商——那正是
   * 会飘的老形状（在 A 家列表里选的模型配着 B 家的服务商）。
   */
  readonly overrides: Readonly<Record<string, string | { readonly model: string; readonly service?: string }>>;
  readonly services: ReadonlyArray<{
    readonly service: string;
    readonly name?: string;
    readonly baseUrl?: string;
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly apiFormat?: "chat" | "responses";
    readonly stream?: boolean;
  }>;
}

let resolver: CredentialResolver | null = null;

/** 宿主在启动时注入。传 null 卸载（单测用）。 */
export function setCredentialResolver(next: CredentialResolver | null): void {
  resolver = next;
}

export function hasCredentialResolver(): boolean {
  return resolver !== null;
}

/** 这次调用是不是某个具体用户发起的。没装解析器时恒为 false。 */
export function callerHasIdentity(): boolean {
  try {
    return resolver?.hasIdentity() ?? false;
  } catch {
    return false;
  }
}

/**
 * 当前调用者的用户 id。
 *
 * 给 core 里那些要按人过滤的地方用（会话列表等）。没装解析器、没身份、
 * 或解析器没实现这个方法，一律返回 null —— 调用方据此走「无主/全部」的分支。
 */
export function currentUserId(): string | null {
  try {
    return resolver?.userId?.() ?? null;
  } catch {
    return null;
  }
}

export async function resolveUserApiKey(serviceKey: string, reference?: CredentialReference): Promise<string | null> {
  if (!resolver) return null;
  if (reference) {
    if (!resolver.captureReference && !resolver.captureConnection) return null;
    // Durable callers must distinguish a failed read from a confirmed missing/revoked key.
    return resolver.apiKey(serviceKey,reference);
  }
  try {
    return await resolver.apiKey(serviceKey);
  } catch (error) {
    // 查库失败不该表现成「这个人没配 key」——那会让调用方去用平台默认，
    // 把账记错人。说清楚再返回 null，让上层的「找不到 key」错误带上下文。
    console.warn(
      `[credential] 解析用户 key 失败（service=${serviceKey}）：`
      + `${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export async function resolveUserCredentialReference(serviceKey: string): Promise<CredentialReference | null> {
  return await resolver?.captureReference?.(serviceKey) ?? null;
}
export async function resolveUserCredentialConnection(serviceKey: string): Promise<CredentialConnectionSnapshot | null> {
  return await resolver?.captureConnection?.(serviceKey) ?? null;
}

export async function resolveUserModels(): Promise<UserModelSelection | null> {
  if (!resolver?.models) return null;
  try {
    return await resolver.models();
  } catch {
    return null;
  }
}

export async function resolveUserServiceBaseUrl(serviceKey: string): Promise<string | null> {
  return (await resolver?.baseUrl?.(serviceKey))?.trim() || null;
}
