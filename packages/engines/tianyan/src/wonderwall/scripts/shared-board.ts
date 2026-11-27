/**
 * SharedBoard — 角色认知板(simulations/<id>/shared_board.jsonl,append-only)。
 *
 * 机制源自 Agensh(arXiv:2609.26781,微软研究院)的 typed shared context:
 * 三类条目——FACT(已确认)/FAIL(已证伪)/CLAIM(占坑),跨轮保留,随
 * checkpoint 恢复;换卷(指纹变更、目录归档)时 FACT/FAIL 经 carryOverBoard 带进新目录,
 * CLAIM 只在当卷有效不带。跨章/跨场的底账另由角色记忆摘要(profile_extra.memoryDigest)携带——角色重启不失忆、不重复踩同一条死剧情线(FAIL 即止血:
 * 上一卷试过且无效的写法,这一卷直接换线,不再烧 token 重新推演)。
 *
 * 与 Agensh 的关键差异(设计翻译,不是照抄):Agensh 是同质工人共享同一目标,
 * 事实公有;我们是角色仿真,「谁知道什么」本身就是剧情——所以:
 * - FAIL/CLAIM 只进本人认知日志(失败教训与行动线是私有信息,公开=泄密);
 * - FACT 额外进「公共事实榜」(仿真本体是公共舆论场,舆情定论可共享)。
 *
 * 落盘为 jsonl 不建新表;文件小(全量上限裁剪),每次 append 全量重写。
 */
import * as fs from 'fs';
import * as path from 'path';

export type SharedBoardKind = 'FACT' | 'FAIL' | 'CLAIM';

export interface SharedBoardEntry {
  id: number;
  round: number;
  agent_id: number;
  agent_name: string;
  kind: SharedBoardKind;
  /** 正文(≤MAX_TEXT 字)。 */
  text: string;
  /** personal=仅本人认知日志可见;public=同时上公共事实榜。 */
  scope: 'personal' | 'public';
  created_at: string;
}

const BOARD_FILE = 'shared_board.jsonl';
/** 全量条目上限(超过裁掉最旧的)——防长仿真/多卷累积膨胀。 */
const MAX_ENTRIES = 1000;
/** 单条正文上限(对齐 Agensh 100 字量级;板子是索引不是正文)。 */
const MAX_TEXT = 120;
/** 渲染:本人认知日志最近条数。 */
const JOURNAL_ITEMS = 6;
/** 渲染:公共事实榜最近条数(按文本去重)。 */
const PUBLIC_ITEMS = 6;

export interface SharedBoardAppendInput {
  round: number;
  agentId: number;
  agentName: string;
  kind: string;
  text: string;
}

export function isSharedBoardKind(kind: string): kind is SharedBoardKind {
  return kind === 'FACT' || kind === 'FAIL' || kind === 'CLAIM';
}

export class SharedBoard {
  private readonly filePath: string;
  private entries: SharedBoardEntry[] = [];

  constructor(simulationDir: string) {
    this.filePath = path.join(simulationDir, BOARD_FILE);
    this.entries = this.readFile();
  }

  private readFile(): SharedBoardEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed: unknown = JSON.parse(`[${fs.readFileSync(this.filePath, 'utf-8')
        .split('\n').filter((line) => line.trim()).join(',')}]`);
      return Array.isArray(parsed) ? (parsed as SharedBoardEntry[]) : [];
    } catch {
      // 损坏的板子不阻断仿真:当作空板重新开始。
      return [];
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(
        this.filePath,
        this.entries.map((entry) => JSON.stringify(entry)).join('\n') + (this.entries.length > 0 ? '\n' : ''),
        'utf-8',
      );
    } catch {
      // 落盘失败不中断仿真:内存态仍在,下一轮会再写。
    }
  }

  /**
   * 追加一条认知。非法 kind/空文本/同 agent 同文本复读 → 拒绝(返回 null)。
   * scope 规则:FACT → public+本人;FAIL/CLAIM → 仅本人。
   */
  append(input: SharedBoardAppendInput): SharedBoardEntry | null {
    const kind = String(input.kind ?? '').toUpperCase();
    if (!isSharedBoardKind(kind)) return null;
    const text = String(input.text ?? '').trim().slice(0, MAX_TEXT);
    if (!text) return null;
    const duplicate = this.entries.some((entry) =>
      entry.agent_id === input.agentId && entry.kind === kind && entry.text === text);
    if (duplicate) return null;

    const entry: SharedBoardEntry = {
      id: (this.entries[this.entries.length - 1]?.id ?? 0) + 1,
      round: Math.max(0, Math.floor(Number(input.round) || 0)),
      agent_id: input.agentId,
      agent_name: String(input.agentName ?? ''),
      kind,
      text,
      scope: kind === 'FACT' ? 'public' : 'personal',
      created_at: new Date().toISOString(),
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries = this.entries.slice(-MAX_ENTRIES);
    }
    this.persist();
    return entry;
  }

  /** 渲染给指定 agent 的观察区:本人认知日志 + 公共事实榜。空板返回空串。 */
  renderFor(agentId: number): string {
    const own = this.entries.filter((entry) => entry.agent_id === agentId).slice(-JOURNAL_ITEMS);
    const seenTexts = new Set<string>();
    const publicFacts: SharedBoardEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && publicFacts.length < PUBLIC_ITEMS; i--) {
      const entry = this.entries[i]!;
      if (entry.scope !== 'public' || seenTexts.has(entry.text)) continue;
      seenTexts.add(entry.text);
      publicFacts.push(entry);
    }
    publicFacts.reverse();
    if (own.length === 0 && publicFacts.length === 0) return '';

    const lines: string[] = [];
    if (own.length > 0) {
      lines.push('## 你的认知底账(你自己的记录,跨天保留)');
      for (const entry of own) {
        lines.push(`- [${entry.kind}·第${entry.round}轮] ${entry.text}`);
      }
    }
    if (publicFacts.length > 0) {
      lines.push('## 舆情定论(众人已确认的事实,不必再验证)');
      for (const entry of publicFacts) {
        lines.push(`- [第${entry.round}轮·${entry.agent_name}] ${entry.text}`);
      }
    }
    return lines.join('\n');
  }

  /** checkpoint 存取:条目数组直接序列化(随 checkpoint.bin)。返回拷贝——
   * 若返回活引用,checkpoint 之后的 append 会污染「已提交」快照,回滚失效。 */
  checkpoint(): SharedBoardEntry[] {
    return [...this.entries];
  }

  /** 恢复到已提交状态(回滚被截断轮次的条目)并同步落盘;缺省=清空。 */
  restore(entries?: ReadonlyArray<SharedBoardEntry>): void {
    this.entries = entries ? [...entries] : [];
    this.persist();
  }

  /** 全量导出(trajectory.board_log——写作管线可读角色行动线)。 */
  exportAll(): ReadonlyArray<SharedBoardEntry> {
    return this.entries;
  }
}

/**
 * 换卷时把旧板的 FACT/FAIL 带进新目录(CLAIM 不带:占坑只在当卷有效)。
 * agent_id 是按出场名单下标编的,每场可能不同——按角色名重新对应,名单里没有的角色丢弃。
 */
export function carryOverBoard(fromDir: string, toDir: string, idByName: ReadonlyMap<string, number>): number {
  const previous = new SharedBoard(fromDir).exportAll();
  const kept = previous
    .filter((entry) => entry.kind === 'FACT' || entry.kind === 'FAIL')
    .flatMap((entry) => {
      const agentId = idByName.get(entry.agent_name);
      return agentId === undefined ? [] : [{ ...entry, agent_id: agentId }];
    })
    .slice(-MAX_ENTRIES)
    .map((entry, index) => ({ ...entry, id: index + 1 }));
  if (kept.length) fs.writeFileSync(path.join(toDir, BOARD_FILE), `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf-8');
  return kept.length;
}
