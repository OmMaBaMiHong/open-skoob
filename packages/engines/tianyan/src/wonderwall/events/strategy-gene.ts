/**
 * StrategyGene — 策略基因系统
 *
 * 参考 EvoMap 的 GEP（Gene Expression Programming）：
 * 把失败教训压缩成四元组，新 Agent 开局就继承前人经验。
 * 「单点踩坑，全员免疫」。
 *
 * 与天衍的「写一本书沉淀一支专家团」天然同构：
 * - 仿真跑完 → 分析交互成败模式 → 提取策略基因 → 存入 agent 档案
 * - 新 agent 创建时 → 从同流派基因池加载高成功率基因 → 注入 systemMessage
 */

// ── 策略基因 ──

export interface StrategyGene {
  readonly id: string;
  readonly trigger: string;      // 触发条件
  readonly failure: string;      // 失败原因
  readonly solution: string;     // 处理路径
  readonly boundary: string;     // 适用边界
  readonly successRate: number;  // 历史成功率
  readonly usageCount: number;   // 使用次数
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly genre?: string;       // 所属流派
}

// ── 基因池 ──

export class StrategyGenePool {
  private genes: StrategyGene[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 1000) {
    this.maxSize = maxSize;
  }

  /**
   * 添加策略基因
   */
  addGene(gene: Omit<StrategyGene, 'id' | 'createdAt' | 'lastUsedAt' | 'usageCount'>): StrategyGene {
    const newGene: StrategyGene = {
      ...gene,
      id: `gene-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      usageCount: 0,
      createdAt: Date.now(),
      lastUsedAt: 0,
    };
    this.genes.push(newGene);
    this.evictIfNeeded();
    return newGene;
  }

  /**
   * 获取适用于当前场景的基因
   */
  getApplicableGenes(trigger: string, genre?: string, minSuccessRate = 0.5): StrategyGene[] {
    return this.genes
      .filter((g) => {
        if (g.successRate < minSuccessRate) return false;
        if (genre && g.genre && g.genre !== genre) return false;
        // 触发条件匹配（简单包含匹配，后续可升级为语义匹配）
        return this.triggerMatches(g.trigger, trigger);
      })
      .sort((a, b) => b.successRate * Math.log(b.usageCount + 1) - a.successRate * Math.log(a.usageCount + 1));
  }

  /**
   * 记录基因使用结果
   */
  recordUsage(geneId: string, success: boolean): void {
    const gene = this.genes.find((g) => g.id === geneId);
    if (!gene) return;

    // 更新成功率（指数移动平均）
    const alpha = 0.3;
    const newRate = gene.successRate * (1 - alpha) + (success ? 1 : 0) * alpha;

    const updated: StrategyGene = {
      ...gene,
      successRate: newRate,
      usageCount: gene.usageCount + 1,
      lastUsedAt: Date.now(),
    };
    const idx = this.genes.findIndex((g) => g.id === geneId);
    this.genes[idx] = updated;
  }

  /**
   * 获取基因池统计
   */
  getStats(): { total: number; avgSuccessRate: number; byGenre: Record<string, number> } {
    const byGenre: Record<string, number> = {};
    let totalRate = 0;
    for (const g of this.genes) {
      if (g.genre) {
        byGenre[g.genre] = (byGenre[g.genre] ?? 0) + 1;
      }
      totalRate += g.successRate;
    }
    return {
      total: this.genes.length,
      avgSuccessRate: this.genes.length > 0 ? totalRate / this.genes.length : 0,
      byGenre,
    };
  }

  /**
   * 导出基因（用于持久化）
   */
  export(): StrategyGene[] {
    return [...this.genes];
  }

  /**
   * 导入基因（用于从磁盘加载）
   */
  import(genes: ReadonlyArray<StrategyGene>): void {
    this.genes.push(...genes);
    this.evictIfNeeded();
  }

  // ── 内部 ──

  private triggerMatches(geneTrigger: string, scenario: string): boolean {
    // 简单关键词匹配
    const geneKeywords = geneTrigger.toLowerCase().split(/\s+/);
    const scenarioLower = scenario.toLowerCase();
    // 至少 50% 关键词匹配
    const matchCount = geneKeywords.filter((kw) => scenarioLower.includes(kw)).length;
    return matchCount >= geneKeywords.length * 0.5;
  }

  private evictIfNeeded(): void {
    if (this.genes.length <= this.maxSize) return;
    // 淘汰低成功率 + 低使用率的基因
    this.genes.sort((a, b) => {
      const scoreA = a.successRate * Math.log(a.usageCount + 1);
      const scoreB = b.successRate * Math.log(b.usageCount + 1);
      return scoreB - scoreA;
    });
    this.genes = this.genes.slice(0, this.maxSize);
  }
}

// ── 基因提取器 ──

export class StrategyGeneExtractor {
  /**
   * 从仿真结果中提取策略基因
   *
   * 分析交互成败模式，压缩成四元组
   */
  extractFromRound(
    events: ReadonlyArray<{ actor: number; action: string; targets: number[]; success: boolean; context: string }>,
    genre?: string,
  ): Omit<StrategyGene, 'id' | 'createdAt' | 'lastUsedAt' | 'usageCount'>[] {
    const genes: Omit<StrategyGene, 'id' | 'createdAt' | 'lastUsedAt' | 'usageCount'>[] = [];

    // 按 action 类型分组
    const byAction = new Map<string, Array<{ actor: number; action: string; targets: number[]; success: boolean; context: string }>>();
    for (const e of events) {
      const list = byAction.get(e.action) ?? [];
      list.push(e);
      byAction.set(e.action, list);
    }

    for (const [action, actionEvents] of byAction.entries()) {
      const successes = actionEvents.filter((e) => e.success);
      const failures = actionEvents.filter((e) => !e.success);

      if (successes.length > 0) {
        // 成功模式 → 正向基因
        const successContext = this.summarizeContext(successes.map((e) => e.context));
        genes.push({
          trigger: `${action} 场景`,
          failure: '',
          solution: `成功策略: ${successContext}`,
          boundary: `适用于 ${action} 场景`,
          successRate: successes.length / actionEvents.length,
          genre,
        });
      }

      if (failures.length > 0) {
        // 失败模式 → 负向基因
        const failureContext = this.summarizeContext(failures.map((e) => e.context));
        genes.push({
          trigger: `${action} 场景`,
          failure: `常见失败: ${failureContext}`,
          solution: `避免: ${failureContext}`,
          boundary: `适用于 ${action} 场景`,
          successRate: 1 - failures.length / actionEvents.length,
          genre,
        });
      }
    }

    return genes;
  }

  private summarizeContext(contexts: string[]): string {
    if (contexts.length === 0) return '无上下文';
    // 简单取最常见的上下文
    const counts = new Map<string, number>();
    for (const c of contexts) {
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  }
}
