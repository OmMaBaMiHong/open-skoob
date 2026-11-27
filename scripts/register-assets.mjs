#!/usr/bin/env node
/**
 * 一次性脚本 —— 建库/铺数据时跑，不参与运行时。
 *
 * 把内置模板（211 本天王模板 + 10 个智能体模板）注册进 asset 表。
 *
 * 把内置模板注册到asset表
 * 1. 211本天王模板（type='book'）
 * 2. 10个智能体模板（type='agent'）
 */
import fs from 'node:fs';
import { loadEnvFile } from 'node:process';
import pg from 'pg';
loadEnvFile();
const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.SKOOB_DATABASE_URL,
});

// 智能体模板（前端硬编码的）
const AGENT_TEMPLATES = [
  { id: "agent-protagonist", name: "热血主角", role: "主角", tags: ["热血", "成长", "逆袭"], description: "废柴觉醒，逆天改命，一路成长变强。" },
  { id: "agent-dark", name: "黑暗主角", role: "主角", tags: ["黑暗", "复仇", "冷酷"], description: "背负血海深仇，以杀证道，不择手段。" },
  { id: "agent-mentor", name: "智慧导师", role: "导师", tags: ["智慧", "引导", "隐世"], description: "隐世高人，指点迷津，关键时刻给予帮助。" },
  { id: "agent-rival", name: "宿敌镜像", role: "宿敌", tags: ["宿敌", "镜像", "对立"], description: "与主角同源却走向极端，互相映照。" },
  { id: "agent-love", name: "红颜知己", role: "恋爱", tags: ["恋爱", "羁绊", "守护"], description: "与主角有深厚情感羁绊，互相扶持。" },
  { id: "agent-villain", name: "终极反派", role: "反派", tags: ["反派", "强大", "阴谋"], description: "幕后黑手，强大而神秘，推动剧情关键。" },
  { id: "agent-comic", name: "搞笑担当", role: "配角", tags: ["搞笑", "轻松", "日常"], description: "团队的开心果，调节气氛，缓解紧张。" },
  { id: "agent-mascot", name: "萌宠伙伴", role: "伙伴", tags: ["萌宠", "可爱", "忠诚"], description: "可爱忠诚的伙伴，关键时刻有惊喜能力。" },
  { id: "agent-leader", name: "势力领袖", role: "领袖", tags: ["领袖", "势力", "权谋"], description: "一方势力首领，有野心和手腕。" },
  { id: "agent-trickster", name: "诡诈者", role: "配角", tags: ["诡诈", "神秘", "不可信"], description: "立场不明，言行难测，可能是敌是友。" },
];

async function registerBook(novel) {
  const { rows } = await pool.query(
    `INSERT INTO asset (type, slug, title, author, creator_user_id, creator_name,
                        visibility, graph_id, blob_key, summary, tags, team_kind, review_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (slug) WHERE type = 'book' DO UPDATE SET
       title = EXCLUDED.title,
       author = COALESCE(EXCLUDED.author, asset.author),
       visibility = EXCLUDED.visibility,
       summary = CASE WHEN EXCLUDED.summary <> '' THEN EXCLUDED.summary ELSE asset.summary END,
       tags = EXCLUDED.tags,
       review_status = EXCLUDED.review_status,
       version = asset.version + 1
     RETURNING id, slug, title`,
    [
      'book', novel.slug, novel.title, novel.author || null,
      'system', '平台', 'public', null, null,
      novel.short_desc || '', novel.tags || [], '', 'approved'
    ]
  );
  return rows[0];
}

async function registerAgent(agent) {
  const { rows } = await pool.query(
    `INSERT INTO asset (type, slug, title, author, creator_user_id, creator_name,
                        visibility, graph_id, blob_key, summary, tags, team_kind, review_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (type, slug, creator_user_id) DO UPDATE SET
       title = EXCLUDED.title,
       visibility = EXCLUDED.visibility,
       summary = CASE WHEN EXCLUDED.summary <> '' THEN EXCLUDED.summary ELSE asset.summary END,
       tags = EXCLUDED.tags,
       review_status = EXCLUDED.review_status,
       version = asset.version + 1
     RETURNING id, slug, title`,
    [
      'agent', agent.id, agent.name, null,
      null, null, 'public', null, null,
      agent.description, agent.tags, '', 'approved'
    ]
  );
  return rows[0];
}

async function main() {
  // 注册天王模板
  const novels = JSON.parse(fs.readFileSync('/tmp/novels_list.json', 'utf8'));
  console.log(`开始注册 ${novels.length} 本天王模板...`);
  
  let bookSuccess = 0;
  const bookIds = {};
  for (const novel of novels) {
    try {
      const result = await registerBook(novel);
      bookIds[novel.slug] = result.id;
      bookSuccess++;
      if (bookSuccess % 50 === 0) console.log(`  已注册 ${bookSuccess} 本...`);
    } catch (e) {
      console.log(`  注册失败: ${novel.title} - ${e.message}`);
    }
  }
  console.log(`天王模板注册完成: ${bookSuccess}/${novels.length}`);

  // 注册智能体模板
  console.log(`\n开始注册 ${AGENT_TEMPLATES.length} 个智能体模板...`);
  let agentSuccess = 0;
  const agentIds = {};
  for (const agent of AGENT_TEMPLATES) {
    try {
      const result = await registerAgent(agent);
      agentIds[agent.id] = result.id;
      agentSuccess++;
    } catch (e) {
      console.log(`  注册失败: ${agent.name} - ${e.message}`);
    }
  }
  console.log(`智能体模板注册完成: ${agentSuccess}/${AGENT_TEMPLATES.length}`);

  // 保存ID映射
  const idMap = { books: bookIds, agents: agentIds };
  fs.writeFileSync('/tmp/asset_id_map.json', JSON.stringify(idMap, null, 2));
  console.log('\nID映射已保存到 /tmp/asset_id_map.json');

  await pool.end();
}

main().catch(console.error);
