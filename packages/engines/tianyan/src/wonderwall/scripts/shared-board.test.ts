import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SharedBoard } from './shared-board.js';

function makeBoardDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shared-board-'));
}

describe('SharedBoard', () => {
  it('append 校验:非法 kind/空文本返回 null 且不落盘', () => {
    const board = new SharedBoard(makeBoardDir());
    expect(board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'NOTE', text: 'x' })).toBeNull();
    expect(board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'FACT', text: '   ' })).toBeNull();
    expect(board.exportAll()).toHaveLength(0);
  });

  it('scope 规则:FACT 上公共榜,FAIL/CLAIM 仅本人日志', () => {
    const board = new SharedBoard(makeBoardDir());
    board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'FACT', text: '物价话题已引爆' });
    board.append({ round: 2, agentId: 1, agentName: '张三', kind: 'FAIL', text: '煽动边军哗变无水花' });
    board.append({ round: 2, agentId: 2, agentName: '李四', kind: 'CLAIM', text: '正在推进夺嫡线' });

    const own = board.renderFor(1);
    expect(own).toContain('[FAIL·第2轮]');
    expect(own).toContain('[FACT·第1轮]');
    // 公共榜只含 FACT,且标注来源
    expect(own).toContain('物价话题已引爆');
    // 李四的 CLAIM 不出现在张三的观察区
    expect(own).not.toContain('夺嫡线');
    // 张三的 FAIL 也不该出现在李四的观察区(私有教训)
    const other = board.renderFor(2);
    expect(other).not.toContain('哗变');
    expect(other).toContain('物价话题已引爆');
  });

  it('同 agent 同文本复读被拒,不同 agent 同文本放行', () => {
    const board = new SharedBoard(makeBoardDir());
    expect(board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'FACT', text: 'A 已死' })).not.toBeNull();
    expect(board.append({ round: 2, agentId: 1, agentName: '张三', kind: 'FACT', text: 'A 已死' })).toBeNull();
    expect(board.append({ round: 2, agentId: 2, agentName: '李四', kind: 'FACT', text: 'A 已死' })).not.toBeNull();
  });

  it('正文截断到上限', () => {
    const board = new SharedBoard(makeBoardDir());
    const entry = board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'CLAIM', text: '长'.repeat(500) });
    expect(entry?.text).toHaveLength(120);
  });

  it('重启后从 jsonl 恢复;checkpoint 回滚同步回滚落盘', () => {
    const dir = makeBoardDir();
    const board = new SharedBoard(dir);
    board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'FACT', text: '第一卷结论' });
    const committed = board.checkpoint();
    board.append({ round: 2, agentId: 1, agentName: '张三', kind: 'CLAIM', text: '未提交的新线' });

    // checkpoint 回滚:未提交条目消失,且落盘文件同步回滚
    board.restore(committed);
    expect(board.renderFor(1)).not.toContain('未提交的新线');
    const reborn = new SharedBoard(dir);
    expect(reborn.renderFor(1)).not.toContain('未提交的新线');
    expect(reborn.renderFor(1)).toContain('第一卷结论');
  });

  it('公共榜按文本去重,只保留最新一条', () => {
    const board = new SharedBoard(makeBoardDir());
    board.append({ round: 1, agentId: 1, agentName: '张三', kind: 'FACT', text: '粮价飞涨' });
    board.append({ round: 2, agentId: 2, agentName: '李四', kind: 'FACT', text: '粮价飞涨' });
    const rendered = board.renderFor(3);
    expect(rendered.match(/粮价飞涨/g)).toHaveLength(1);
    expect(rendered).toContain('李四');
  });

  it('超过全量上限时裁掉最旧条目', () => {
    const dir = makeBoardDir();
    const board = new SharedBoard(dir);
    for (let i = 0; i < 1010; i++) {
      board.append({ round: i, agentId: 1, agentName: '张三', kind: 'FACT', text: `事实${i}` });
    }
    expect(board.exportAll()).toHaveLength(1000);
    expect(board.exportAll()[0]!.text).toBe('事实10');
  });
});
