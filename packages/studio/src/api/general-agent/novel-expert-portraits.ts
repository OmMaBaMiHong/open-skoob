import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { saveAgentMediaOriginal } from "@skoob/core";
import { coverUrl, isSourceStoreEnabled, listAgentMedia, queryStrict } from "@skoob/core/db";
import { isLocalService } from "../runtime-env.js";

export const NOVEL_EXPERT_ORIGIN = "builtin:novel-experts";
const defaultSkins = new Map([
  ["architect", "jensen"], ["planner", "liang"], ["composer", "jensen"],
  ["writer", "claude"], ["auditor", "dario"], ["reviser", "musk"], ["settler", "sam"],
]);

/** Persist the reviewed portrait as an ordinary original and primary image for this Agent. */
export async function seedNovelExpertPortrait(agent: { uid: string; coverKey: string | null }, ownerId: string, role: string): Promise<void> {
  const skin = defaultSkins.get(role);
  if (!skin || agent.coverKey || !isLocalService() || !isSourceStoreEnabled()) return;
  const path = new URL(`../../../../web/public/brand/local-companions/${skin}/waving.webp`, import.meta.url);
  const body = await readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!body || (await listAgentMedia(agent.uid)).some(media => media.mediaType === "image")) return;
  const checksum = createHash("sha256").update("novel-expert-portrait:").update(skin).update(body).digest("hex");
  const recoveryId = `${checksum.slice(0, 8)}-${checksum.slice(8, 12)}-${checksum.slice(12, 16)}-${checksum.slice(16, 20)}-${checksum.slice(20, 32)}`;
  await saveAgentMediaOriginal({
    agentUid: agent.uid, body, recoveryId, contentType: "image/webp", mediaType: "image", source: "builtin-novel-portrait",
    fileName: `${skin}-waving.webp`, purpose: "默认头像", createdByUserId: ownerId, defaultCover: true,
  });
}

export async function listNovelExpertPortraits(ownerId: string) {
  const rows = await queryStrict<{ uid: string; name: string; role: string | null; cover_key: string }>(
    `SELECT uid, name, profile_extra->>'workRole' AS role, cover_key FROM agent
     WHERE owner_user_id=$1 AND origin=$2 AND status<>'archived' AND NULLIF(cover_key,'') IS NOT NULL`,
    [ownerId, NOVEL_EXPERT_ORIGIN],
  );
  return Promise.all(rows.map(async row => ({
    uid: row.uid, name: row.name, role: row.role, portraitUrl: await coverUrl(row.cover_key),
  })));
}
