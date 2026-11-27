/** Remove generated workflow policy from stored mother-book Skills once.
 * Run against the intended database: node --env-file=.env --import tsx scripts/maintenance/repair-novel-source-policy.mts [--apply]
 * Keeps identity, facts, custom guidance and historic snapshots. No runtime rewriting.
 */
import { getPool, closePool } from "../../packages/core/dist/db/index.js";
import { createCapabilitySnapshot } from "../../packages/core/dist/db/capability-snapshot.js";
import { repairNovelSourceFiles } from "./novel-source-policy-repair.mjs";

const apply = process.argv.includes("--apply");
const pool = getPool();
if (!pool) throw new Error("Database is not configured");
const db = await pool.connect();
try {
  await db.query("BEGIN");
  const assets = (await db.query("SELECT id::text,version,type,slug,title,summary FROM asset WHERE type='skill' AND slug LIKE 'novel-source-%' ORDER BY id FOR UPDATE")).rows;
  let changed = 0;
  for (const asset of assets) {
    const files = (await db.query("SELECT path,content FROM asset_content WHERE asset_id=$1 ORDER BY path", [asset.id])).rows;
    const repaired = repairNovelSourceFiles(files);
    const edits = repaired.filter((file, i) => file.content !== files[i].content);
    if (!edits.length) continue;
    changed++;
    if (apply) {
      // Reuse the existing capability snapshot format and normal version progression.
      await db.query("INSERT INTO asset_version(asset_id,version,content,changelog) VALUES($1,$2,$3,$4) ON CONFLICT(asset_id,version) DO NOTHING",
        [asset.id,asset.version,createCapabilitySnapshot(asset,files),"Before generated source policy repair"]);
      for (const file of edits) await db.query("UPDATE asset_content SET content=$3 WHERE asset_id=$1 AND path=$2", [asset.id,file.path,file.content]);
      await db.query("UPDATE asset SET version=version+1,updated_at=now() WHERE id=$1", [asset.id]);
      await db.query("INSERT INTO asset_version(asset_id,version,content,changelog) VALUES($1,$2,$3,$4)",
        [asset.id,asset.version+1,createCapabilitySnapshot({...asset,version:asset.version+1},repaired),"Remove generated workflow policy; source facts unchanged"]);
    }
    console.log(JSON.stringify({ assetId:asset.id,slug:asset.slug,fromVersion:asset.version,toVersion:asset.version+1,files:edits.map(file=>file.path),applied:apply }));
  }
  await db.query(apply ? "COMMIT" : "ROLLBACK");
  console.log(JSON.stringify({changed,applied:apply}));
} catch(error) { await db.query("ROLLBACK"); throw error; }
finally { db.release(); await closePool(); }
