import { expect, it } from "vitest";
import { workTeamComposerContext, workTeamPendingQuestion } from "./work-team-composer";

it("carries actual task identities and selected handoffs separately from author text",()=>{
  const context=workTeamComposerContext({teamId:"team-1",agentUid:"original-agent",role:"分镜导演",inputTaskIds:["report-task-2"],continuationTaskId:"task-3",selectedOption:1});
  expect(context).toContain('"agentUid":"original-agent"');expect(context).toContain('"inputTaskIds":["report-task-2"]');expect(context).toContain('"selectedOption":1');
  expect(workTeamComposerContext()).toBe("");
});
it("shows only the real unanswered question and its original option order",()=>{
  expect(workTeamPendingQuestion({status:"needs_input",result:{questions:[{question:"选择镜头语言",options:["同框","正反打"],state:"pending"}]}})).toEqual({question:"选择镜头语言",options:["同框","正反打"]});
  expect(workTeamPendingQuestion({status:"completed",result:{questions:[{question:"旧问题",options:[]}]}})).toBeUndefined();
  expect(workTeamPendingQuestion({status:"needs_input",result:{questions:[{question:"旧问题",options:[],state:"pending"},{question:"已回答",state:"answered"}]}})).toBeUndefined();
});
