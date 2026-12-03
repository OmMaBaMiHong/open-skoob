import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { queryStrict, upsertAgent, bindAgentToBook, setAgentParent } from "@skoob/core/db";
import { createTianyanRoutes } from "./tianyan-routes.js";

it("separates owned summaries, member cards and a complete single profile without loading the engine", async () => {
  const slug = `directory-${randomUUID()}`;
  const owner = `owner-${randomUUID()}`;
  await queryStrict("INSERT INTO book(slug,title,owner_user_id,config) VALUES ($1,'目录作品',$2,'{}'::jsonb)", [slug, owner]);
  const a = await upsertAgent({ name: "目录角色", origin: `book:${slug}`, ownerUserId: owner, persona: "人".repeat(1000), bio: "简".repeat(1000), goal: "完整目标", graphId: slug });
  const foreign = await upsertAgent({ name: "其他用户角色", origin: `book:foreign-${slug}`, ownerUserId: "stranger" });
  const app = createTianyanRoutes({ runsRoot: "/unused", getEngine: async () => { throw new Error("directory must not load the engine"); } });
  const get = (path: string, user = owner) => app.request(`/api/v1/tianyan/${path}`, { headers: { Authorization: "Bearer test-only", "X-Skoob-User": user } });
  const summary = await get("teams");
  expect(summary.status).toBe(200);
  expect((await summary.json()).teams).toContainEqual({ bookId: slug, title: "目录作品", agentCount: 1 });
  const cards = await get(`teams/${encodeURIComponent(slug)}/members`);
  expect(cards.status).toBe(200);
  const card = (await cards.json()).agents[0];
  expect(card).toMatchObject({ uid: a.uid, name: "目录角色" });
  expect(card.persona).toHaveLength(200); expect(card.bio).toHaveLength(300); expect(card.goal).toBeUndefined();
  const all = await get("agent-cards?limit=500");
  expect(all.status).toBe(200);
  expect((await all.json()).agents.map((row: { uid: string }) => row.uid)).toContain(a.uid);
  const detail = await get(`agents/${a.uid}`);
  expect(detail.status).toBe(200);
  expect((await detail.json()).agent).toMatchObject({ uid: a.uid, goal: "完整目标", persona: "人".repeat(1000) });
  expect((await get(`agents/${a.uid}`, "stranger")).status).toBe(404);
  expect((await get(`agents/${foreign.uid}`)).status).toBe(404);
  expect((await get(`teams/${slug}/members`, "stranger")).status).toBe(404);
  expect((await app.request("/api/v1/tianyan/agent-cards")).status).toBe(401);
  const legacy = await get(`agents?graphId=${slug}`);
  expect((await legacy.json()).agents[0]).toMatchObject({ goal: "完整目标" });
  const profiles = await get(`teams/${slug}/profiles`);
  expect((await profiles.json()).agents[0]).toMatchObject({ goal: "完整目标" });
});

it("pages tied bound members without duplicates, origin fallback or changing legacy complete reads", async () => {
  const slug = `pages-${randomUUID()}`, owner = `owner-${randomUUID()}`;
  await queryStrict("INSERT INTO book(slug,title,owner_user_id,config) VALUES ($1,'分页作品',$2,'{}'::jsonb)", [slug, owner]);
  const uids: string[] = [];
  for (let i = 0; i < 102; i++) {
    const a = await upsertAgent({ name: "分页同名角色", origin: `book:${slug}-${i}`, ownerUserId: owner, plotWeight: 40, goal: "完整目标", graphId: slug });
    await bindAgentToBook({ uid: a.uid, bookId: slug }); uids.push(a.uid);
  }
  await upsertAgent({ name: "不应回落的角色", origin: `book:${slug}`, ownerUserId: owner, plotWeight: 100 });
  const app = createTianyanRoutes({ runsRoot: "/unused", getEngine: async () => { throw new Error("no engine"); } });
  const get = (path: string) => app.request(`/api/v1/tianyan/${path}`, { headers: { Authorization: "Bearer test-only", "X-Skoob-User": owner } });
  const rows = async (path: string) => (await (await get(path)).json()).agents as { uid: string; goal?: string }[];
  const first = await rows(`teams/${slug}/members?limit=500`), second = await rows(`teams/${slug}/members?offset=100`);
  expect(first).toHaveLength(100); expect(second).toHaveLength(2);
  expect([...first, ...second].map(x => x.uid)).toEqual(uids.sort());
  expect(await rows(`teams/${slug}/members?offset=102`)).toEqual([]);
  expect(await rows(`agents?graphId=${slug}`)).toHaveLength(102);
  const full = await rows(`teams/${slug}/profiles?offset=100`);
  expect(full).toHaveLength(2); expect(full.every(x => x.goal === "完整目标")).toBe(true);
  const searched = await rows(`agent-cards?q=${encodeURIComponent("分页同名")}&offset=100`);
  expect(searched.map(x => x.uid)).toEqual(second.map(x => x.uid));
  expect((await rows(`agent-cards?q=${encodeURIComponent(slug)}`)).length).toBe(100);
  for (const query of ["offset=-1", "offset=0.5", "offset=NaN", "limit=1.5"]) expect((await get(`agent-cards?${query}`)).status).toBe(400);
});


it("does not expose other authors' private remix branches through the parent profile", async () => {
  const suffix = randomUUID(), owner = `owner-${suffix}`;
  const parentBook = `parent-${suffix}`, ownBook = `own-${suffix}`, privateBook = `private-${suffix}`, publicBook = `public-${suffix}`;
  for (const [slug, user] of [[parentBook, owner], [ownBook, owner], [privateBook, "stranger"], [publicBook, "stranger"]]) {
    await queryStrict("INSERT INTO book(slug,title,owner_user_id,config) VALUES ($1,$1,$2,'{}'::jsonb)", [slug, user]);
  }
  await queryStrict("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility,review_status) VALUES ('book',$1,$1,$1,'stranger','public','approved')", [publicBook]);
  const parent = await upsertAgent({ name: "母本角色", origin: `book:${parentBook}`, ownerUserId: owner });
  const children = [];
  for (const [book, user] of [[ownBook, owner], [privateBook, "stranger"], [publicBook, "stranger"]]) {
    const child = await upsertAgent({ name: book, origin: `book:${book}`, ownerUserId: user });
    await setAgentParent(child.uid, parent.uid); children.push(child);
  }
  const app = createTianyanRoutes({ runsRoot: "/unused", getEngine: async () => { throw new Error("no engine"); } });
  const response = await app.request(`/api/v1/tianyan/agents/${parent.uid}`, { headers: { Authorization: "Bearer test-only", "X-Skoob-User": owner } });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.agent.lineage.branches.map((child: { uid: string }) => child.uid).sort()).toEqual([children[0].uid, children[2].uid].sort());
  expect(JSON.stringify(body)).not.toContain(privateBook);
});

it("searches and filters both bound and origin member pages without falling back after an empty match", async () => {
  const owner = `owner-${randomUUID()}`;
  const app = createTianyanRoutes({ runsRoot: "/unused", getEngine: async () => { throw new Error("no engine"); } });
  for (const bound of [false, true]) {
    const slug = `search-${randomUUID()}`;
    await queryStrict("INSERT INTO book(slug,title,owner_user_id,config) VALUES ($1,'搜索作品',$2,'{}'::jsonb)", [slug, owner]);
    const person = await upsertAgent({ name: "克莱恩", kind: "character", agentType: "protagonist",
      flowTags: ["谨慎", "守密"], origin: `book:${slug}`, ownerUserId: owner });
    const place = await upsertAgent({ name: "贝克兰德", kind: "Location", origin: `book:${slug}`, ownerUserId: owner });
    if (bound) for (const a of [person, place]) await bindAgentToBook({ uid: a.uid, bookId: slug });
    const rows = async (q: string) => (await (await app.request(`/api/v1/tianyan/teams/${slug}/members?${q}`,
      { headers: { Authorization: "Bearer test-only", "X-Skoob-User": owner } })).json()).agents;
    expect(await rows(`q=${encodeURIComponent("克莱")}&kind=character`)).toMatchObject([{ uid: person.uid, kind: "character" }]);
    expect(await rows(`q=${encodeURIComponent("主角")}&kind=character`)).toMatchObject([{ uid: person.uid, agentType: "protagonist" }]);
    expect(await rows(`q=${encodeURIComponent("守密")}&kind=character`)).toMatchObject([{ uid: person.uid, flowTags: ["谨慎", "守密"] }]);
    expect(await rows(`q=${encodeURIComponent("贝克")}&kind=character`)).toEqual([]);
    expect(await rows("kind=Location")).toMatchObject([{ uid: place.uid, kind: "location" }]);
    expect(await rows(`q=${encodeURIComponent("克莱")}&offset=1`)).toEqual([]);
  }
});
