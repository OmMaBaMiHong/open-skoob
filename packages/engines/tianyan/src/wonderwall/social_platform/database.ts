// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// Licensed under the Apache License, Version 2.0 (the "License");

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'node:url';
const { dirname } = path;
const __dirname = dirname(fileURLToPath(import.meta.url));

const SCHEMA_DIR = path.join(__dirname, 'schema');

const ALL_SOCIAL_MEDIA_SCHEMAS = [
  'user.sql', 'post.sql', 'follow.sql', 'mute.sql',
  'like.sql', 'dislike.sql', 'report.sql', 'trace.sql',
  'rec.sql', 'comment.sql', 'comment_like.sql',
  'comment_dislike.sql', 'product.sql', 'chat_group.sql',
  'group_member.sql', 'group_message.sql', 'dm.sql',
];

const TABLE_NAMES = new Set([
  'user', 'post', 'follow', 'mute', 'like', 'dislike',
  'report', 'trace', 'rec', 'comment', 'comment_like',
  'comment_dislike', 'product', 'chat_group', 'group_member',
  'group_message', 'dm',
]);

export function createDb(
  dbPath: string,
  schemas: string[] = ALL_SOCIAL_MEDIA_SCHEMAS,
  schemaDir: string = SCHEMA_DIR,
): { db: Database.Database; dbCursor: Database.Database } {
  const db = new Database(dbPath);
  db.pragma('synchronous = OFF');
  db.pragma('journal_mode = WAL');

  for (const schemaFile of schemas) {
    const sqlPath = path.join(schemaDir, schemaFile);
    if (!fs.existsSync(sqlPath)) {
      throw new Error(`Social media schema missing: ${sqlPath} (build must copy social_platform/schema into dist)`);
    }
    // 幂等建表:表已存在则跳过(schema 用裸 CREATE TABLE,重复跑会报 table already exists
    // ——补跑/预演仿真复用同一 simDir 的库时必然重入)。
    const tableName = schemaFile.replace(/\.sql$/, '');
    const alreadyExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    if (alreadyExists) continue;
    const sqlScript = fs.readFileSync(sqlPath, 'utf-8');
    db.exec(sqlScript);
  }

  return { db, dbCursor: db };
}

export function fetchTableFromDb(
  db: Database.Database,
  tableName: string,
): Record<string, unknown>[] {
  const rows = db.prepare(`SELECT * FROM ${tableName}`).all() as Record<string, unknown>[];
  return rows;
}

export function fetchRecTableAsMatrix(db: Database.Database): number[][] {
  const userRows = db.prepare('SELECT user_id FROM user ORDER BY user_id').all() as { user_id: number }[];
  const userPosts = new Map<number, number[]>();
  for (const row of userRows) {
    userPosts.set(row.user_id, []);
  }
  const recRows = db.prepare('SELECT user_id, post_id FROM rec ORDER BY user_id, post_id').all() as { user_id: number; post_id: number }[];
  for (const row of recRows) {
    const list = userPosts.get(row.user_id);
    if (list) list.push(row.post_id);
  }
  return userRows.map((row) => userPosts.get(row.user_id) || []);
}

export function insertMatrixIntoRecTable(
  db: Database.Database,
  matrix: number[][],
): void {
  const insert = db.prepare('INSERT INTO rec (user_id, post_id) VALUES (?, ?)');
  const insertMany = db.transaction((data: number[][]) => {
    for (let userIdx = 0; userIdx < data.length; userIdx++) {
      const userId = userIdx + 1;
      for (const postId of data[userIdx]) {
        insert.run(userId, postId);
      }
    }
  });
  insertMany(matrix);
}

export function printDbTablesSummary(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
  for (const table of tables) {
    if (!TABLE_NAMES.has(table.name)) continue;
    console.log(`Table: ${table.name}`);
    const columns = db.prepare(`PRAGMA table_info(${table.name})`).all() as { name: string }[];
    console.log('- Columns:', columns.map((c) => c.name));
    const rows = db.prepare(`SELECT * FROM ${table.name} LIMIT 5`).all();
    for (const row of rows) {
      console.log(row);
    }
    console.log();
  }
  db.close();
}