import { resolve } from "node:path";
import { closePool, queryStrict } from "@skoob/core/db";
import { localH3DefaultBaseUrl, localH3Label, localH3Service, readLocalH3Profile } from "../src/api/production-h3-candidate.js";

const ownerId = process.argv[2]?.trim();
const legacyPath = process.argv[3]?.trim() || process.env.SKOOB_H3_CANDIDATE_CONFIG?.trim();
if (!ownerId || !legacyPath) {
  throw new Error("用法：import-h3-model-config.mts <账号 ID> [私有执行配置文件]。");
}

const runtimeProfilePath = resolve(legacyPath);
await readLocalH3Profile(runtimeProfilePath);

try {
  const services = [{ service: localH3Service, name: localH3Label, baseUrl: localH3DefaultBaseUrl, runtimeProfilePath }];
  const inserted = await queryStrict<{ user_id: string }>(
    `INSERT INTO user_model_config (user_id, services)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET
       services = user_model_config.services || EXCLUDED.services, updated_at = now()
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(user_model_config.services) entry
       WHERE entry->>'service' = $3
     )
     RETURNING user_id`,
    [ownerId, JSON.stringify(services), localH3Service],
  );
  console.log(inserted.length ? "已登记到该账号的模型配置。" : "该账号已有模型配置记录，保留现有登记。");
} finally {
  await closePool();
}
