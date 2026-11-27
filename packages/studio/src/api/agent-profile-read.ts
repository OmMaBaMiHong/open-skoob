import { readCurrentAgentProfile, readAgentMediaLibrary, type AgentProfileFields } from "@skoob/core";
import { getAgent, queryStrict } from "@skoob/core/db";
import { currentIdentity } from "./auth-context.js";
import { assertAgentAccessForUser } from "./resource-access.js";

/** Page, KB, MCP and production readers share the original UID ownership rule and PG/media projection. */
export function readCurrentCharacterProfile(uid: string, fallback?: AgentProfileFields, userId = currentIdentity().userId ?? "") {
  return readCurrentAgentProfile(uid, {
    authorize: value => assertAgentAccessForUser(value, userId),
    readAgent: getAgent,
    readMedia: value => readAgentMediaLibrary(value, userId || null),
  }, fallback);
}
export type CurrentCharacterProfileReader = typeof readCurrentCharacterProfile;

/** Locate only stable UIDs by the current PG name; the shared reader still applies ACL before profile/media reads. */
export async function resolveCurrentCharacterUids(graphId: string, names: ReadonlyArray<string>): Promise<string[]> {
  if (!names.length) return [];
  const rows = await queryStrict<{ uid: string }>(
    "SELECT uid FROM agent WHERE origin=$1 AND name=ANY($2::text[])", [`book:${graphId}`, [...names]]);
  return rows.map(row => row.uid);
}

/** A share-token graph view may expose graph facts without granting the full current Agent. */
export async function readCurrentCharacterProfileForGraph(...args: Parameters<typeof readCurrentCharacterProfile>) {
  try { return await readCurrentCharacterProfile(...args); }
  catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "RESOURCE_NOT_FOUND" || code === "CAPABILITY_FORBIDDEN") return null;
    throw error;
  }
}
