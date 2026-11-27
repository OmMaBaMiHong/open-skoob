import { expect, it, vi } from "vitest";
import { GraphBuilderService } from "./graph-builder.js";

type Entity = { nodeId: string; graphId: string; name: string; uid?: string; extra?: string; refs?: string; memory?: string; relations?: string[] };
function fixture(nodes: Entity[]) {
  const executeRead = vi.fn(async (query: string, params: Record<string, unknown>) => query.includes("g:Graph")
    ? [{ rootId: `root-${String(params.graphId)}` }]
    : nodes.filter(node => node.graphId === params.graphId && (params.uid ? node.uid === params.uid : node.name === params.name)));
  const executeWrite = vi.fn(async (query: string, params: Record<string, unknown>) => {
    expect(query).not.toMatch(/DELETE|DETACH|n\.memory\s*=/u);
    let node = nodes.find(node => node.graphId === params.graphId && (params.nodeId ? node.nodeId === params.nodeId : params.uid ? node.uid === params.uid : node.name === params.name));
    if (node?.uid && params.uid && node.uid !== params.uid) return { records: [] };
    if (!node) {
      node = { nodeId: `node-${nodes.length}`, graphId: String(params.graphId), name: String(params.name) };
      nodes.push(node);
    }
    node.name = String(params.name);
    if (params.uid) node.uid = String(params.uid);
    if (params.profileExtra) node.extra = String(params.profileExtra);
    if (params.sourceAssetRefs) node.refs = String(params.sourceAssetRefs);
    return { records: [{ get: (key: string) => key === "uid" ? node!.uid : undefined }] };
  });
  return { service: new GraphBuilderService({ executeRead, executeWrite } as never), executeRead, executeWrite };
}

it("已知 UID 改名仍更新原节点，关系、记忆与来源引用保留", async () => {
  const nodes: Entity[] = [{ nodeId: "original", graphId: "book-1", name: "旧名", uid: "a_known", memory: "历史记忆", relations: ["KNOWS:同伴"], extra: '{"earlier":"fact"}', refs: '["source:old"]' }];
  const { service, executeWrite } = fixture(nodes);
  await service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "新名", persona: "果断", profileExtra: { later: "fact" }, sourceAssetRefs: ["source:new"] });
  await service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "新名", bio: "新经历" });
  expect(nodes).toHaveLength(1);
  expect(nodes[0]).toMatchObject({ nodeId: "original", uid: "a_known", name: "新名", memory: "历史记忆", relations: ["KNOWS:同伴"], extra: '{"earlier":"fact","later":"fact"}', refs: '["source:old","source:new"]' });
  expect(executeWrite.mock.calls.every(([query, params]) => query.includes("elementId(n) = $nodeId") && params.nodeId === "original")).toBe(true);
});

it("只承接当前图谱唯一旧同名节点，其他图谱同名身份保持不变", async () => {
  const nodes: Entity[] = [{ nodeId: "own", graphId: "book-1", name: "同名", memory: "own" }, { nodeId: "foreign", graphId: "book-2", name: "同名", uid: "a_other", memory: "foreign" }];
  const { service, executeRead, executeWrite } = fixture(nodes);
  await service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "同名", bio: "新经历" });
  expect(nodes).toHaveLength(2);
  expect(nodes[0]).toMatchObject({ uid: "a_known", nodeId: "own" });
  expect(nodes[1]).toMatchObject({ uid: "a_other", memory: "foreign" });
  expect(executeRead.mock.calls[0]?.[0]).toContain("MATCH (n:Entity {graph_id: $graphId}) WHERE n.agent_uid = $uid");
  expect(executeRead.mock.calls.every(([query]) => !/\bOR\b|HAS_ENTITY/u.test(query))).toBe(true);
  expect(executeWrite.mock.calls[0]?.[1]).toMatchObject({ graphId: "book-1", uid: "a_known", nodeId: "own" });
});

it("无 UID 的旧同名候选有歧义时只返回该实体错误", async () => {
  for (const nodes of [
    [{ nodeId: "one", graphId: "book-1", name: "同名" }, { nodeId: "two", graphId: "book-1", name: "同名" }],
  ]) {
    const { service, executeWrite } = fixture(nodes);
    await expect(service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "同名", persona: "新画像" })).rejects.toThrow(/身份不唯一|其他 UID/u);
    expect(executeWrite).not.toHaveBeenCalled();
  }
});

it("服务器确认的新 UID 可以同名创建，不覆盖已有其他 UID", async () => {
  const nodes: Entity[] = [{ nodeId: "other", graphId: "book-1", name: "同名", uid: "a_other", memory: "保留" }];
  const { service } = fixture(nodes);
  await service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "同名", persona: "新身份" });
  expect(nodes).toHaveLength(2);
  expect(nodes[0]).toMatchObject({ uid: "a_other", memory: "保留" });
  expect(nodes[1]).toMatchObject({ uid: "a_known", name: "同名" });
});

it("UID 优先于改名后的同名节点，新节点按图谱和 UID 创建", async () => {
  const nodes: Entity[] = [{ nodeId: "original", graphId: "book-1", name: "旧名", uid: "a_known" }, { nodeId: "other", graphId: "book-1", name: "新名", uid: "a_other" }];
  const { service, executeWrite } = fixture(nodes);
  await service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "新名" });
  expect(nodes[0]).toMatchObject({ nodeId: "original", uid: "a_known", name: "新名" });
  expect(nodes[1]).toMatchObject({ nodeId: "other", uid: "a_other", name: "新名" });
  await service.writeAgentProfileToGraph("book-2", { uid: "a_known", name: "另一本书" });
  expect(executeWrite.mock.calls[1]?.[0]).toContain("MERGE (n:Entity {graph_id: $graphId, agent_uid: $uid})");
  expect(nodes).toHaveLength(3);
});

it("并发认领丢失 UID 写入时报告失败", async () => {
  const { service, executeWrite } = fixture([{ nodeId: "legacy", graphId: "book-1", name: "同名" }]);
  executeWrite.mockResolvedValueOnce({ records: [] });
  await expect(service.writeAgentProfileToGraph("book-1", { uid: "a_known", name: "同名" })).rejects.toThrow("图谱 UID 未保存");
});
