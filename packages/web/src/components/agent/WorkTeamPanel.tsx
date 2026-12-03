import { useEffect, useRef, useState } from "react";
import { Users, RefreshCw } from "lucide-react";
import { fetchExpertTeams, type ExpertTeamView, type ExpertTeamTaskView } from "../../lib/general-agent-api";
import type { AgentConversationController } from "../../hooks/use-agent-conversation";
import { ArtifactRefSchema } from "../../lib/general-agent-contracts";
import { DeconstructionResource as AgentResourcePreview, type DeconstructionResourceRef } from "./DeconstructionResource";
import { workTeamPendingQuestion, type WorkTeamComposerSelection } from "../../lib/work-team-composer";
import "../../styles/work-team.css";

const taskStatus = { queued: "待执行", running: "执行中", completed: "已交稿", needs_input: "需要补充", failed: "执行失败", cancelled: "已停止" };

/** A projection of persisted work, in the existing conversation. The composer remains the only input. */
export function WorkTeamPanel({ conversation, selection, onSelectionChange }: {
  conversation: AgentConversationController; selection?: WorkTeamComposerSelection;
  onSelectionChange: (value?: WorkTeamComposerSelection) => void;
}) {
  const [open, setOpen] = useState(false), [teams, setTeams] = useState<ExpertTeamView[]>([]);
  const [error, setError] = useState(""), [loading, setLoading] = useState(false), [revision, setRevision] = useState(0);
  const [resource, setResource] = useState<DeconstructionResourceRef | null>(null);
  const panel = useRef<HTMLDetailsElement>(null);
  const sessionId = conversation.sessionId;
  useEffect(() => {
    setTeams([]); setError(""); setOpen(false); setResource(null);
  }, [sessionId]);
  const workTeamRevision = conversation.state?.workTeamRevision ?? 0;
  useEffect(() => {
    if (!open || !sessionId) return;
    const controller = new AbortController();
    let fetching = false;
    const refresh = async () => {
      if (fetching) return;
      fetching = true; setLoading(true);
      try { const result = await fetchExpertTeams(sessionId, controller.signal); if (!controller.signal.aborted) { setTeams(result.teams); setError(""); } }
      catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "专家团读取失败"); }
      finally { fetching = false; if (!controller.signal.aborted) setLoading(false); }
    };
    void refresh();
    const timer = open || conversation.activity?.running ? window.setInterval(() => { void refresh(); }, 20_000) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [open, sessionId, revision, workTeamRevision, conversation.activity?.running]);
  const stage = (text: string) => {
    const value = [text.trimEnd(), conversation.input?.text.trim()].filter(Boolean).join("\n\n");
    if (!conversation.changeText(value)) return false;
    panel.current?.closest("[data-agent-interaction]")?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    return true;
  };
  const stageFor = (value:WorkTeamComposerSelection,text:string) => { if(stage(text))onSelectionChange(value); };
  const continueTask = (team:ExpertTeamView,task:ExpertTeamTaskView,answer?:{text:string;option:number}) => stageFor({teamId:team.id,agentUid:task.agentUid,role:team.members.find(member=>member.agentUid===task.agentUid)?.role,
    inputTaskIds:selection?.teamId===team.id?selection.inputTaskIds:task.inputTaskIds??[],continuationTaskId:task.id,...(answer?{selectedOption:answer.option}:{})},
    `请继续「${task.instruction}」，保留原任务范围与已有交稿。${answer?`我的选择：${answer.text}`:"补充要求：\n"}`);
  const liveTeam = teams.find(team => team.tasks.some(task => task.status === "running" || task.status === "queued" || task.status === "needs_input")) ?? teams[0];
  return <details ref={panel} className="ga-work-team" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Users size={15}/><span>任务专家团</span>{selection&&<span className="ga-work-team-selected">{selection.role?`@${selection.role}`:"已选交稿"}{selection.inputTaskIds.length?` · ${selection.inputTaskIds.length} 份资料`:""}</span>}{liveTeam && <small>{liveTeam.tasks.filter(task => task.status === "completed").length}/{liveTeam.tasks.length} 项交稿</small>}</summary>
    <div className="ga-work-team-body">
      <button type="button" className="ga-work-team-refresh" disabled={loading || !sessionId} onClick={() => setRevision(value => value + 1)} aria-label="刷新专家团"><RefreshCw size={14}/></button>
      {error && <p role="alert">{error}</p>}
      {selection&&<div className="ga-work-team-selection" aria-label="本轮专家任务选择"><span>{selection.continuationTaskId?"续办原任务":"下一项专家任务"}{selection.role?` · ${selection.role}`:""}</span><button type="button" onClick={()=>onSelectionChange(undefined)}>清除选择</button></div>}
      {!teams.length && <><p>按当前作品和目标组建专业智能体团队，分工与交稿会保存在这里。</p><button type="button" disabled={!conversation.input} onClick={() => stage("请为当前作品启用任务专家团，沿用已有专业智能体，先列出成员职责和可交付内容；本次只建立团队，不提交图片、音频或视频生成。")}>在输入框启用专家团</button></>}
      {teams.map(team => <section key={team.id} aria-label={team.title}>
        <strong>{team.title}</strong><p>{team.objective}</p>
        <div className="ga-work-team-members">{team.members.map(member => <button type="button" key={member.agentUid} aria-pressed={selection?.teamId===team.id&&selection.agentUid===member.agentUid&&!selection.continuationTaskId} onClick={() => stageFor({teamId:team.id,agentUid:member.agentUid,role:member.role,inputTaskIds:selection?.teamId===team.id?selection.inputTaskIds:[]},`请由${member.role}处理以下任务：\n`)}>@{member.role}</button>)}</div>
        <ol className="ga-work-team-log">{team.messages.map(message => <li key={message.id}><span>{team.members.find(member => member.agentUid === message.agentUid)?.role ?? "协调员"}</span><p>{message.content}</p></li>)}</ol>
        {team.tasks.map(task => { const question=workTeamPendingQuestion(task);const role=team.members.find(member=>member.agentUid===task.agentUid)?.role;return <details key={task.id} className="ga-work-team-task"><summary><span>{[role,taskStatus[task.status]].filter(Boolean).join(" · ")}</span>{task.instruction}</summary>
          {Boolean(task.inputTaskIds?.length)&&<p className="ga-work-team-scope">输入交稿：{task.inputTaskIds!.map(id=>team.tasks.find(item=>item.id===id)?.instruction??"原任务交稿").join("；")}</p>}
          <p>{task.summary || "任务已登记，等待执行回执。"}</p>
          {question&&<div className="ga-work-team-question" aria-label="专家需要补充"><strong>{question.question}</strong>{question.options.length>0&&<div>{question.options.map((option,index)=><button type="button" key={index} onClick={()=>continueTask(team,task,{text:option,option:index})}>{option}</button>)}</div>}</div>}
          {task.artifacts.flatMap(value => {
            const raw = value as Record<string, unknown> | null;
            const parsed = ArtifactRefSchema.safeParse(raw && { id: raw.id, revision: raw.revision, kind: raw.kind, title: raw.title });
            return parsed.success && task.childSessionId ? [<button type="button" key={`${parsed.data.id}:${parsed.data.revision}`} onClick={() => setResource({ kind: "artifact", sessionId: task.childSessionId!, resource: parsed.data })}>{parsed.data.title} · v{parsed.data.revision}</button>] : [];
          })}
          {task.childSessionId && <a className="ga-work-team-record" href={`/agent/${encodeURIComponent(task.childSessionId)}`}>查看成员执行记录</a>}
          {task.status==="completed"&&<label className="ga-work-team-handoff"><input type="checkbox" checked={selection?.teamId===team.id&&selection.inputTaskIds.includes(task.id)} onChange={event=>{const ids=selection?.teamId===team.id?selection.inputTaskIds:[];onSelectionChange({...selection,teamId:team.id,...(selection?.teamId!==team.id?{agentUid:undefined,role:undefined,continuationTaskId:undefined,selectedOption:undefined}:{}),inputTaskIds:event.currentTarget.checked?[...new Set([...ids,task.id])]:ids.filter(id=>id!==task.id)});}}/>作为下一项任务资料</label>}
          <button type="button" onClick={() => continueTask(team,task)}>在输入框继续此任务</button>
        </details>;})}
      </section>)}
      {resource && <AgentResourcePreview selection={resource} onClose={() => setResource(null)}/>}
    </div>
  </details>;
}
