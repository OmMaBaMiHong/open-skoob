import { beforeAll, afterAll, expect, it } from "vitest";
import { queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { resolveBookGraphReference, assertGraphAccessForUser } from "./resource-access.js";

let pg: PgCatalogSchema;
beforeAll(async () => {
  pg = await createPgCatalogSchema("book_graph_reference");
  await queryStrict(`INSERT INTO asset(type,slug,graph_id,title,creator_user_id,visibility,review_status)
    VALUES ('book','mother-a','mother-a','《大道独行》（全本）作者：雾外江山','owner','private','pending'),
      ('book','mother-b','mother-b','《大道独行》（另一版本）','other','public','approved'),
      ('book','secret','secret','私密母本','other','private','approved')`);
}, 60_000);
afterAll(async () => { if (pg) await pg.cleanup(); });

it("书名、真实图谱 ID、资产 ID 都命中同一已绑定母本", async () => {
  const [asset] = await queryStrict<{ id: string }>("SELECT id::text FROM asset WHERE slug='mother-a'");
  for (const name of ["《大道独行》", "mother-a", asset!.id, "母本"]) {
    expect(await resolveBookGraphReference(name, "owner", ["mother-a"])).toBe("mother-a");
  }
});

it("未绑定时重名拒绝猜测，私有候选不泄露，精确 ID 仍执行原门禁", async () => {
  await expect(resolveBookGraphReference("大道独行", "owner")).rejects.toMatchObject({ code: "BOOK_REFERENCE_AMBIGUOUS" });
  expect(await resolveBookGraphReference("私密母本", "owner")).toBe("私密母本");
  expect(await resolveBookGraphReference("secret", "owner")).toBe("secret");
  await expect(assertGraphAccessForUser("secret", "owner", true)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
});
