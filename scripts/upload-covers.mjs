#!/usr/bin/env node
/**
 * 一次性脚本 —— 建库/铺数据时跑，不参与运行时。
 *
 * 批量把本地封面图上传到封面接口。
 *
 * 用数字主键批量上传封面到API
 * 1. 211本小说封面（kind=book）
 * 2. 10个智能体封面（kind=asset）
 */
const fs = require('fs');
const http = require('http');

const API_BASE = 'http://127.0.0.1:4579/api/v1';
const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyX2lkIjoyLCJlbWFpbCI6IjE2NTEwNTU2ODRAcXEuY29tIiwicm9sZSI6InVzZXIiLCJ0b2tlbl92ZXJzaW9uIjo0OTA4NTA5NTA5NTU4MjQyMDEwLCJzaWQiOiI5YTY0NzAyMWRjN2E5YjUxZjZkYmYwNThmMGM1YWNmZSIsImJuZCI6ImNjN2NjNjU4NmMwNTZhODMwYTFkOWYyYjE2YTkxNjA0IiwiZXhwIjoxNzg4Nzk5MDI5LCJuYmYiOjE3ODg3MTI2MjksImlhdCI6MTc4ODcxMjYyOX0.ygG1kXbZdMDSL2lDnX2mlKPbVRsuK-hKiDda10jjls4';
const USER_ID = '2';

// 智能体模板ID映射
const AGENT_ID_MAP = {
  '热血主角': '306',
  '黑暗主角': '307',
  '智慧导师': '308',
  '宿敌镜像': '309',
  '红颜知己': '310',
  '终极反派': '311',
  '搞笑担当': '312',
  '萌宠伙伴': '313',
  '势力领袖': '314',
  '诡诈者': '315',
};

function uploadCover(kind, id, filePath) {
  return new Promise((resolve, reject) => {
    const boundary = '----WebKitFormBoundary' + Math.random().toString(16).slice(2);
    const fileData = fs.readFileSync(filePath);
    const fileName = require('path').basename(filePath);
    
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: image/jpeg\r\n\r\n`
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Buffer.concat([preamble, fileData, epilogue]);

    const url = new URL(`${API_BASE}/covers/${kind}/${encodeURIComponent(id)}`);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'X-Skoob-User': USER_ID,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode === 200 && json.ok) {
            resolve({ success: true, url: json.url });
          } else {
            resolve({ success: false, status: res.statusCode, error: json.message || json.error || data });
          }
        } catch (e) {
          resolve({ success: false, status: res.statusCode, error: data });
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function main() {
  // 读取小说assetId映射
  const bookIdLines = fs.readFileSync('/tmp/book_asset_ids.txt', 'utf8').trim().split('\n');
  const titleToId = {};
  bookIdLines.forEach(line => {
    const parts = line.split('|').map(s => s.trim());
    if (parts.length >= 3) {
      titleToId[parts[2]] = parts[0];
    }
  });

  // 上传小说封面
  const booksDir = '/Users/wade/work-space/skoob/covers/books';
  const bookFiles = fs.readdirSync(booksDir).filter(f => f.endsWith('.jpg')).sort();
  
  console.log(`开始上传 ${bookFiles.length} 本小说封面...`);
  let bookSuccess = 0, bookFailed = 0, bookSkipped = 0;
  
  for (const file of bookFiles) {
    const title = file.replace('.jpg', '').replace(/^\d+-/, '');
    const id = titleToId[title];
    
    if (!id) {
      console.log(`  ⏭ 跳过（未找到ID）: ${title}`);
      bookSkipped++;
      continue;
    }

    const filePath = `${booksDir}/${file}`;
    process.stdout.write(`  上传: ${title} (ID:${id})... `);
    
    try {
      const result = await uploadCover('book', id, filePath);
      if (result.success) {
        console.log('✅');
        bookSuccess++;
      } else {
        console.log(`❌ ${result.status}: ${result.error}`);
        bookFailed++;
      }
    } catch (e) {
      console.log(`❌ ${e.message}`);
      bookFailed++;
    }
    
    if ((bookSuccess + bookFailed + bookSkipped) % 50 === 0) {
      console.log(`  进度: ${bookSuccess + bookFailed + bookSkipped}/${bookFiles.length}`);
    }
  }

  console.log(`\n小说封面上传完成: 成功${bookSuccess}, 失败${bookFailed}, 跳过${bookSkipped}`);

  // 上传智能体封面
  console.log(`\n开始上传 10 个智能体封面...`);
  const agentsDir = '/Users/wade/work-space/skoob/packages/web/public/covers/agents';
  let agentSuccess = 0, agentFailed = 0;
  
  for (const [name, id] of Object.entries(AGENT_ID_MAP)) {
    // 查找对应的文件
    const files = fs.readdirSync(agentsDir).filter(f => f.includes(name) || f.includes(name.replace('主角', '')));
    const file = files[0];
    
    if (!file) {
      console.log(`  ⏭ 跳过（未找到文件）: ${name}`);
      continue;
    }

    const filePath = `${agentsDir}/${file}`;
    process.stdout.write(`  上传: ${name} (ID:${id})... `);
    
    try {
      const result = await uploadCover('asset', id, filePath);
      if (result.success) {
        console.log('✅');
        agentSuccess++;
      } else {
        console.log(`❌ ${result.status}: ${result.error}`);
        agentFailed++;
      }
    } catch (e) {
      console.log(`❌ ${e.message}`);
      agentFailed++;
    }
  }

  console.log(`\n智能体封面上传完成: 成功${agentSuccess}, 失败${agentFailed}`);
  console.log('\n=== 全部完成 ===');
}

main().catch(console.error);
