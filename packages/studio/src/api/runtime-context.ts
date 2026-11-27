/**
 * 运行时上下文 —— 会员 / 模型配置的**唯一来源**。
 *
 * （身份不在这里：它是**每个请求**的属性，由 auth-context 从请求头解析，
 * 进程里不该有「当前用户」这种全局缓存——那正是单用户假设的根。）
 *
 * 此前这些各处各读各的：
 *   会员    每次关键操作都打一次 sub2api（下载、上传、创作各来一发）
 *   模型    对话走 resolveAgentLLM、拆书走 createLLMClient(config.llm)
 *           —— 两条路径配置不一致，实测「对话能用、拆书连不上」
 *
 * 现在统一从这里取，带 TTL 缓存：
 *   - 模型：进程内缓存，改配置时显式失效
 *   - 会员：短 TTL（用户可能刚在中转站续费，不能缓存太久）
 *
 * 缓存不是为了省那点 IO，而是为了**一致性**：同一次创作流程里，
 * 会员判定与模型选择不该因为多调了几次接口而在中途变化。
 */

/** 会员状态 TTL：用户刚续费不该等太久，但也不必每次都打远程。 */
const MEMBERSHIP_TTL_MS = 60_000;
/** 身份与模型配置 TTL：本地文件，变更走显式失效，兜底给一个短过期。 */
const LOCAL_TTL_MS = 30_000;


export interface MembershipState {
  readonly isMember: boolean;
  readonly plan: string | null;
  readonly expiresAt: string | null;
}

export interface ModelSelection {
  /** 服务标识（deepseek / gaotk / custom:…）。 */
  readonly service: string | undefined;
  /** 主力模型：正文、编排、意图卡。 */
  readonly model: string | undefined;
  /**
   * 批量作业模型：拆书、索引、批处理。
   *
   * 拆书一本书要跑上百个批次、几百万 token，用主力模型是烧钱——
   * 这类任务对文笔无要求，只做结构化抽取，用便宜的快模型即可。
   */
  readonly bulkModel: string | undefined;
}

interface Cached<T> { value: T; at: number }

const NO_MEMBER: MembershipState = { isMember: false, plan: null, expiresAt: null };

export class RuntimeContext {
  private membership: Cached<MembershipState> | null = null;
  private models: Cached<ModelSelection> | null = null;

  constructor(private readonly projectRoot: string) {}

  /** 登录/登出/改配置后调用，让下一次读取拿到新值。 */
  invalidate(what: "identity" | "membership" | "models" | "all" = "all"): void {
    if (what === "identity" || what === "all") this.membership = null;
    if (what === "membership" || what === "all") this.membership = null;
    if (what === "models" || what === "all") this.models = null;
  }

  /**
   * 会员状态。
   *
   * `refresh` 注入实际的远程校验（user-routes 的 refreshMembershipFromSub2api），
   * 这里只管缓存策略——避免一次创作流程里打十几次 sub2api。
   */
  async getMembership(
    refresh: (projectRoot: string) => Promise<MembershipState>,
  ): Promise<MembershipState> {
    if (this.membership && Date.now() - this.membership.at < MEMBERSHIP_TTL_MS) {
      return this.membership.value;
    }
    let value = NO_MEMBER;
    try {
      value = await refresh(this.projectRoot);
    } catch {
      // 网络不通时按非会员处理，但**不缓存**——避免把一次网络抖动
      // 变成一分钟的「你不是会员」。
      return NO_MEMBER;
    }
    this.membership = { value, at: Date.now() };
    return value;
  }

  /** 模型选择（skoob.json 的 llm 段）。 */
  async getModels(
    loadRawConfig: (root: string) => Promise<Record<string, unknown>>,
  ): Promise<ModelSelection> {
    if (this.models && Date.now() - this.models.at < LOCAL_TTL_MS) return this.models.value;
    let value: ModelSelection = { service: undefined, model: undefined, bulkModel: undefined };
    try {
      const raw = await loadRawConfig(this.projectRoot);
      const llm = raw.llm && typeof raw.llm === "object" && !Array.isArray(raw.llm)
        ? raw.llm as Record<string, unknown>
        : {};
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim() ? v.trim() : undefined;
      value = {
        service: str(llm.service),
        model: str(llm.defaultModel) ?? str(llm.model),
        // 未单独配置时回落主力模型——宁可贵一点也不能不跑。
        bulkModel: str(llm.bulkModel) ?? str(process.env.SKOOB_BULK_MODEL)
          ?? str(llm.defaultModel) ?? str(llm.model),
      };
    } catch {
      // 配置读不到时留空，由调用方回落项目默认。
    }
    this.models = { value, at: Date.now() };
    return value;
  }
}

let instance: RuntimeContext | null = null;

/** 进程内单例：所有读取点共用同一份缓存，才谈得上「一致」。 */
export function getRuntimeContext(projectRoot: string): RuntimeContext {
  if (!instance) instance = new RuntimeContext(projectRoot);
  return instance;
}

/** 仅测试用。 */
export function __resetRuntimeContext(): void {
  instance = null;
}
