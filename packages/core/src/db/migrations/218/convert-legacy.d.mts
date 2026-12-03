import type { PoolClient } from "pg";
export function convertLegacyPi(db: Pick<PoolClient, "query">): Promise<void>;
