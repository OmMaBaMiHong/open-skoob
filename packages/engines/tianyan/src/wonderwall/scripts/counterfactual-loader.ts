/**
 * Counterfactual injection spec loader — 反事实注入规范加载器。
 * 1:1 翻译自 backend/scripts/counterfactual_loader.py
 *
 * Flask API 在用户通过 ``POST /api/simulation/branch-counterfactual`` 分叉
 * 仿真时写入 ``counterfactual_injection.json``。runner 在每轮开始时加载它，
 * 当 ``round_num >= trigger_round`` 时，将 ``injection_text`` 前置到每个
 * agent 的 observation prompt —— 将静态分叉变为 MiroJiang 式的反事实场景。
 *
 * 缺失/格式错误的文件返回 null，因此 runner 的行为与未分叉的仿真完全相同。
 * 永不抛出异常。
 */
import * as fs from 'fs';
import * as path from 'path';

// ── 类型定义（1:1 翻译自 Python CounterfactualSpec TypedDict）──────────

export interface CounterfactualSpec {
  trigger_round?: number;
  injection_text?: string;
  label?: string;
  parent_simulation_id?: string;
  branch_id?: string | null;
  created_at?: string;
  consumed?: boolean;
  consumed_at_round?: number;
}

// ── CounterfactualLoader 类 ─────────────────────────────────────

export class CounterfactualLoader {
  /**
   * 反事实注入规范加载器。
   *
   * Python 原始模块只有函数，没有类。
   * 这里包装成类，同时保留所有原始函数的 1:1 翻译。
   */

  /**
   * 读取 ``<simDir>/counterfactual_injection.json`` 或返回 null。
   *
   * 1:1 翻译自 Python load_counterfactual(sim_dir)。
   */
  loadInjection(simDir: string): CounterfactualSpec | null {
    if (!simDir || !fs.existsSync(simDir) || !fs.statSync(simDir).isDirectory()) {
      return null;
    }
    const filePath = path.join(simDir, 'counterfactual_injection.json');
    if (!fs.existsSync(filePath)) {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      return null;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return null;
    }
    // 最小验证 —— runner 应该容忍额外字段。
    const dict = raw as Record<string, unknown>;
    if (typeof dict.trigger_round !== 'number' || !Number.isInteger(dict.trigger_round)) {
      return null;
    }
    if (typeof dict.injection_text !== 'string' || (dict.injection_text as string).trim() === '') {
      return null;
    }
    return dict as unknown as CounterfactualSpec;
  }

  /**
   * 验证反事实注入规范合法性。
   *
   * 1:1 翻译自 Python load_counterfactual 中的验证逻辑：
   * - trigger_round 必须是整数
   * - injection_text 必须是非空字符串
   */
  validateInjection(spec: CounterfactualSpec | null | undefined): boolean {
    if (!spec) {
      return false;
    }
    if (typeof spec.trigger_round !== 'number' || !Number.isInteger(spec.trigger_round)) {
      return false;
    }
    if (typeof spec.injection_text !== 'string' || spec.injection_text.trim() === '') {
      return false;
    }
    return true;
  }

  /**
   * 为本轮的 agent 返回 prompt-ready 前缀，或返回 ""。
   *
   * 前缀是 ALL-CAPS 横幅加上注入文本，因此 LLM agent 会可靠地将其
   * 视为突发新闻而非仿真背景。
   *
   * 1:1 翻译自 Python injection_prefix_for_round(spec, round_num)。
   */
  injectionPrefixForRound(spec: CounterfactualSpec | null, roundNum: number): string {
    if (!spec) {
      return '';
    }
    const trigger = Number(spec.trigger_round ?? 0);
    if (roundNum < trigger) {
      return '';
    }
    const label = spec.label || 'counterfactual event';
    const text = (spec.injection_text || '').trim();
    return (
      '\n[BREAKING COUNTERFACTUAL EVENT — this supersedes prior context]\n' +
      `[${label}]\n` +
      `${text}\n` +
      '[END BREAKING]\n'
    );
  }

  /**
   * 将反事实注入应用到一组 agent。
   *
   * 当 ``round >= trigger_round`` 时，将注入前缀注入到每个 agent 的
   * system message 中（使用 marker-replace 模式）。
   *
   * 这是 runner 在每轮调用时使用的便捷方法：
   * Python 中 runner 自己拼装 injection_prefix_for_round + 注入逻辑，
   * 这里封装成类方法便于使用。注入使用与 director events 相同的
   * marker-replace 模式。
   */
  applyInjection(
    agents: Array<any>,
    injectionSpec: CounterfactualSpec | null,
    round: number,
  ): string {
    const prefix = this.injectionPrefixForRound(injectionSpec, round);
    if (!prefix) {
      return '';
    }
    // 使用与 prefix 内容匹配的 marker（prefix 以 [BREAKING COUNTERFACTUAL EVENT 开头）
    const COUNTERFACTUAL_MARKER = '[BREAKING COUNTERFACTUAL EVENT';
    const END_MARKER = '[END BREAKING]';
    for (const agent of agents) {
      try {
        const content: string = agent.systemMessage.content;
        let cleaned = content;
        // 移除之前的 counterfactual 注入块（从 marker 到 END BREAKING）
        const markerPos = content.indexOf(COUNTERFACTUAL_MARKER);
        if (markerPos !== -1) {
          const endPos = content.indexOf(END_MARKER, markerPos);
          if (endPos !== -1) {
            // 移除从 markerPos 前的换行到 END BREAKING 后的换行
            const startTrim = markerPos > 0 && content[markerPos - 1] === '\n'
              ? markerPos - 1
              : markerPos;
            const endTrim = endPos + END_MARKER.length;
            // 跳过末尾的换行
            const afterEnd = endTrim < content.length && content[endTrim] === '\n'
              ? endTrim + 1
              : endTrim;
            cleaned = content.slice(0, startTrim) + content.slice(afterEnd);
          } else {
            cleaned = content.slice(0, markerPos);
          }
        }
        agent.systemMessage.content = cleaned + prefix;
      } catch {
        // best-effort：单个 agent 注入失败不影响其他 agent
        continue;
      }
    }
    return prefix;
  }
}

// ── 模块级导出：1:1 翻译自 Python 模块级函数 ──────────────────────

/**
 * 读取 ``<simDir>/counterfactual_injection.json`` 或返回 null。
 * 1:1 翻译自 Python load_counterfactual(sim_dir)。
 */
/**
 * 为本轮的 agent 返回 prompt-ready 前缀，或返回 ""。
 * 1:1 翻译自 Python injection_prefix_for_round(spec, round_num)。
 */
export function injectionPrefixForRound(
  spec: CounterfactualSpec | null,
  roundNum: number,
): string {
  return new CounterfactualLoader().injectionPrefixForRound(spec, roundNum);
}
