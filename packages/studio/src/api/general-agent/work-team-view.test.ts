import { expect, it } from "vitest";
import type { WorkTeamTask } from "@skoob/core";
import { workTeamTaskView } from "./work-team-view.js";

const task = (context:unknown) => ({ id:"task",teamId:"team",context,instruction:"检查已选两句",result:null } as unknown as WorkTeamTask);
it("projects actual handoff IDs without exposing original inputs",()=>{
  const context={parentInput:{parts:[{type:"text",text:"原始全文不投影"}],model:{service:"private",model:"private"}},inputTaskIds:["real-report"],parentRunId:"run"};
  const view=workTeamTaskView(task(context));
  expect(view).toMatchObject({inputTaskIds:["real-report"]});
  expect(view).not.toHaveProperty("context");expect(view).not.toHaveProperty("parentInput");
});
it("keeps legacy tasks readable without fabricating a workspace range",()=>{
  expect(workTeamTaskView(task(null))).toMatchObject({inputTaskIds:[]});
  expect(workTeamTaskView(task({parentInput:{productionContext:{workspaceScope:{episodeId:"missing-arrays"}}}}))).not.toHaveProperty("workspaceScope");
});