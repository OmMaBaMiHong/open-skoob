import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairNovelSourceFiles } from './novel-source-policy-repair.mjs';
test('repairs both stored representations without changing facts, identity or custom instructions; repeat is a no-op', () => {
  const body = 'graphId=mother-1\n母本事实：雾城有两本禁书。\n二创参考：\n- 混改至少需要两本已选择的小说 Skill；先确认每本分别参考世界、剧情、人物还是规则，以及权重和冲突处理。\n- 魔改：先确认要替换的原设定和目标设定；缺失时问：想把哪些设定魔改成什么？\n用户定制：只借写法。';
  const skill = { id:'mother',graphId:'mother-1',sourceRevision:'original',body,custom:{count:2} };
  const files = [{path:'SKILL.md',content:'---\nid: mother\n---\n'+body},{path:'novel-skill.json',content:JSON.stringify(skill)}, {path:'reference.md',content:body}];
  const result = repairNovelSourceFiles(files);
  assert.ok(!result[0].content.includes('至少需要两本'));
  assert.ok(!result[0].content.includes('缺失时问'));
  assert.ok(result[0].content.includes('雾城有两本禁书'));
  assert.ok(result[0].content.includes('用户定制：只借写法'));
  assert.deepEqual({...JSON.parse(result[1].content),body},skill);
  assert.equal(result[2],files[2]);
  assert.deepEqual(repairNovelSourceFiles(result),result);
  assert.deepEqual(repairNovelSourceFiles([{path:'SKILL.md',content:'完全自定义的资料'}]),[{path:'SKILL.md',content:'完全自定义的资料'}]);
});
