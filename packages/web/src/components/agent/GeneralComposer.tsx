import type { ModelThinkingControl } from "../ModelPicker";
import { parseChapterSkillReference } from "../../../../engine-contracts/src/chapter-skill-reference";
import { fetchRequestModel, fetchSkill, fetchSkills, useTianwangBook, type UseBookPayload, type CapabilityRef } from "../../lib/api";
import { ModelErrorNotice } from "../ModelErrorNotice";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { AgentMessageInput, GeneralSkillSummary, PublicEvent } from "../../lib/general-agent-contracts";
import type { SkillCreationDomain } from "../../../../engine-contracts/src/skill-classification";
import { useGeneralDraft } from "../../hooks/use-general-draft";
import { useComposerData, type ComposerDirectory } from "../../hooks/use-composer-data";
import { chapterSkillTemplate, describePrompt, EMPTY_PROMPT_LIBRARY, isPromptRef, mergePromptRefs } from "../../lib/prompt-library";
import { fetchGeneralSkills } from "../../lib/general-agent-api";
import { readAuth } from "../../lib/auth-storage";
import type { GeneralAgentDraft, GeneralDraftTransport, GeneralMessageSelection } from "../../lib/general-agent-draft";
import { Composer, type ComposerMenuControl } from "../Composer";
import { EMPTY_SUMMON, skillSelectionKey, type ComposerAttachment, type ComposerSkill, type Summoned, type PendingFile } from "../../types/composer";
import "../../styles/general-agent.css";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { CreationQuestionCard } from "../CreationIntentCard";
import { buildAgentDirective } from "../../types/experts";
import { readThinkingChoice } from "../../lib/model-choice";
import { isSourceTeam } from "../../types/skills";
import type { GeneralAgentState } from "../../lib/general-agent-state";

const selectableResource = (ref: AgentMessageInput["capabilityRefs"][number]): ref is CapabilityRef => ["persona", "template-resource", "template", "genre", "book-team", "book-agent", "user-agent", "soul-bot"].includes(ref.kind);
const skillInfo = (skill: GeneralSkillSummary): ComposerSkill => ({ id: skill.id, assetId: skill.assetId, name: skill.title,
  description: skill.description, version: skill.version, catalogGroup: skill.catalogGroup, creatorName: skill.creatorName, subtype: skill.subtype });
/** Requested slugs and installed asset IDs are two references to the same skill.
 * Resolve metadata only for references still selected; never re-add a removed skill. */
const resolveSelectedSkills = (selected: Summoned["skills"], catalog: readonly ComposerSkill[]): Summoned["skills"] => {
  const resolved = new Map<string, ComposerSkill>();
  const directory = [...catalog, ...selected.filter(skill => skill.assetId && skill.id !== skill.assetId)];
  for (const skill of selected) {
    const info = directory.find(item => skill.assetId ? item.assetId === skill.assetId : item.id === skill.id || item.assetId === skill.id);
    const value = info ? { ...info, ...skill, id: info.id, assetId: info.assetId ?? skill.assetId, name: info.name, version: skill.version ?? info.version } : skill;
    const key = skillSelectionKey(value), previous = resolved.get(key);
    resolved.set(key, previous ? { ...previous, ...value, version: skill.version ?? previous.version ?? value.version } : value);
  }
  return [...resolved.values()];
};
type Question = Extract<PublicEvent, { type: "question" }>["payload"] & { runId: string };
export interface GeneralComposerControl { addSkills?: (skills:Summoned["skills"])=>boolean; addCapabilities: (references: Summoned["caps"], removed?: Summoned["caps"]) => boolean; sendText: (text: string, selection?: Partial<GeneralMessageSelection>, preserveDraft?: boolean, options?: { context?: string; preserveTextOnAccept?: boolean }) => Promise<boolean> }
export type GeneralComposerToolbar = ReactNode | ((input: { text: string; disabled: boolean; closeCapabilityMenu:()=>void }) => ReactNode);

/** Durable message/answer adapter. Composer owns the actual selection, menu,
 * attachment and input controls for every protocol. This adapter never owns an
 * independent menu, file picker, keyboard handler or selection renderer. */
export function GeneralComposer({ sessionId = null, conversationState, suggestion, strategy, capabilityRefs = [], resourceLabels = {}, banner, question, questionTarget, onSent, onAccepted, onRequireLogin, onReady, initialSelection, placeholder, officialPersonaId, context, skillDomain, execution, binding, onControl, toolbar, autoRun, onAutoRunChange, autoRunDisabled, thinkingControl, artifactScope, transport, bookContext, theater, initialSummoned, onSummonedChange, graphId, disabled, profileSelection, initialDistill, initialMessage, autoSendInitial, tools, attachmentButton, capabilityMenuKinds, presentation, homeToolStyle, videoModelOptions, onComposerMenuControl, onPromptCommand }: {
  tools?: boolean;
  conversationState?: GeneralAgentState | null;
  initialMessage?: { text: string; files: ReadonlyArray<PendingFile>; model?: {service:string;id:string}|null }; autoSendInitial?: boolean;
  transport?: GeneralDraftTransport;
  thinkingControl?: ModelThinkingControl;
  artifactScope?: AgentMessageInput["artifactScope"];
  bookContext?: AgentMessageInput["bookContext"]; theater?: AgentMessageInput["theater"];
  initialSummoned?: Summoned; onSummonedChange?: (value: Summoned) => void; graphId?: string; disabled?: boolean; profileSelection?: boolean;
  /** 初始即开启蒸馏模式（从专项流程跳转过来时带着）。 */
  initialDistill?: boolean;
  execution?: { running: boolean; onStop?: () => void };
  context?: string;
  videoModelOptions?: ComponentProps<typeof Composer>["videoModelOptions"];
  skillDomain?: SkillCreationDomain;
  attachmentButton?: boolean;
  capabilityMenuKinds?: ComponentProps<typeof Composer>["capabilityMenuKinds"];
  presentation?: "home";
  homeToolStyle?: "compact" | "expanded";
  questionTarget?: HTMLElement | null;
  officialPersonaId?: string;
  placeholder?: string;
  sessionId?: string | null; suggestion?: string; strategy?: AgentMessageInput["creationStrategy"]; capabilityRefs?: AgentMessageInput["capabilityRefs"];
  banner?: ReactNode; question?: Question; onSent: (sessionId: string) => void; onAccepted?: (sessionId: string) => void; onRequireLogin?: () => void; onReady?: (draft: GeneralAgentDraft | null) => void;
  resourceLabels?: Record<string, string>;
  initialSelection?: GeneralMessageSelection;
  binding?: AgentMessageInput["binding"];
  onControl?: (control: GeneralComposerControl | null) => void;
  onComposerMenuControl?: ComponentProps<typeof Composer>["onMenuControl"];
  onPromptCommand?: ComponentProps<typeof Composer>["onPromptCommand"];
  toolbar?: GeneralComposerToolbar;
  autoRun?: boolean; onAutoRunChange?: (on: boolean) => void; autoRunDisabled?: boolean;
}) {
  const { draft, state } = useGeneralDraft(sessionId, transport);
  const menuControl=useRef<ComposerMenuControl|null>(null);
  const navigate = useNavigate();
  const menuReady=useCallback((value:ComposerMenuControl|null)=>{
    menuControl.current=value;
    onComposerMenuControl?.(value);
  },[onComposerMenuControl]);
  const data = useComposerData({ preserveExplicitModel: true, lazyAgents: true, graphId });
  const dataRef = useRef(data); dataRef.current = data;
  const [error, setError] = useState<string | null>(null);
  const [modelLookupDraft, setModelLookupDraft] = useState<GeneralAgentDraft | null>(null);
  useEffect(() => {
    if (conversationState && draft.reconcileFailedIntent(conversationState)) setError(null);
  }, [conversationState, draft]);
  const [skills, setSkills] = useState<GeneralSkillSummary[]>([]), [selectionState, setSelection] = useState<Summoned>(EMPTY_SUMMON);
  const [selectedSkillMetadata, setSelectedSkillMetadata] = useState<readonly ComposerSkill[]>([]);
  const catalog = useMemo<ComposerSkill[]>(() => [...skills.map(skillInfo), ...(data.skills ?? []).filter(skill => (profileSelection || isSourceTeam(skill)) && (!skill.assetId || !skills.some(item => item.assetId === skill.assetId)))], [skills, data.skills, profileSelection]);
  const selectionCatalog = useMemo(() => [...selectedSkillMetadata, ...catalog], [selectedSkillMetadata, catalog]);
  const selection = useMemo<Summoned>(() => ({ ...selectionState, skills: resolveSelectedSkills(selectionState.skills, selectionCatalog) }), [selectionState, selectionCatalog]);
  const [skillsRequested, requestSkills] = useState(0), [skillsLoading, setSkillsLoading] = useState(false), [skillsError, setSkillsError] = useState<string | null>(null);
  const skillDirectory = useRef<"empty" | "loading" | "ready" | "failed">("empty");
  const [selectionDraft, setSelectionDraft] = useState<GeneralAgentDraft | null>(null);
  const selectionEdited = useRef(false);
  const restored = useRef<GeneralAgentDraft | null>(null), textarea = useRef<HTMLTextAreaElement>(null);
  const [sourceNames, setSourceNames] = useState<{ draft: GeneralAgentDraft; books: UseBookPayload[] } | null>(null);
  const sourceReferences = JSON.stringify([...new Set([
    ...selection.caps.map(item => item.ref), ...(initialSelection?.capabilityRefs ?? capabilityRefs),
    ...(state.pending?.capabilityRefs ?? []),
  ].filter(ref => ref.kind === "book-team").map(ref => ref.id))].sort());
  useEffect(() => {
    let active = true;
    // Resolve retained references directly: installed-skill menus need not contain
    // a mother book already bound to this conversation. This is metadata only.
    const ids = JSON.parse(sourceReferences) as string[];
    void Promise.allSettled(ids.map(id => useTianwangBook(id, true))).then(results => {
      if (active) setSourceNames({ draft, books: results.flatMap(result => result.status === "fulfilled" ? [result.value] : []) });
    });
    return () => { active = false; };
  }, [draft, sourceReferences]);
  const restoreSkills = Boolean(initialSelection?.selectedSkillAssetIds.length) || [...(initialSelection?.capabilityRefs ?? capabilityRefs), ...(state.promptSelections ?? []).map(p => p.ref)].some(ref => isPromptRef(ref) && parseChapterSkillReference(ref.id));
  const restoreSources = selection.skills.some(isSourceTeam) || (initialSelection?.requestedSkills ?? []).some(id => isSourceTeam({ id }));
  useEffect(() => {
    if (restoreSources) dataRef.current.loadDirectory("skills");
  }, [restoreSources]);
  useEffect(() => {
    setSkills([]); setSelectedSkillMetadata([]); requestSkills(0); setSkillsError(null); skillDirectory.current = "empty"; restored.current = null; selectionEdited.current = false;
    setSelectionDraft(draft);
    const caps = [...new Map([...(initialSummoned?.caps ?? []), ...capabilityRefs.filter(selectableResource).map(ref => ({ ref, label: resourceLabels[ref.id] ?? ref.id }))]
      .map(item => [`${item.ref.kind}:${item.ref.id}`, item])).values()];
    const seed = draft.getSnapshot().selectionPresentation ?? { ...(initialSummoned ?? EMPTY_SUMMON), caps };
    setSelection({...seed,caps:seed.caps.filter(item => !isPromptRef(item.ref))});
  }, [draft]);
  useEffect(() => {
    if (!readAuth() || (!skillsRequested && !restoreSkills)) return;
    const controller = new AbortController(); skillDirectory.current = "loading"; setSkillsLoading(true); setSkillsError(null);
    const request = skillDomain ? fetchSkills({ summary: true, domain: skillDomain }) : fetchGeneralSkills(controller.signal);
    void request.then(rows => { if (!controller.signal.aborted) { skillDirectory.current = "ready"; setSkills(rows.map(row => ({ assetId: row.assetId ?? row.id, id: row.id, title: "title" in row ? row.title : row.name,
      description: row.description ?? "", version: row.version ?? 1, creatorName: row.creatorName ?? ("source" in row ? row.source : "") ?? "", catalogGroup: row.catalogGroup }))); } })
      .catch(cause => { if (!controller.signal.aborted) { skillDirectory.current = "failed"; setSkillsError(cause instanceof Error ? cause.message : "技能目录读取失败"); } })
      .finally(() => { if (!controller.signal.aborted) setSkillsLoading(false); });
    return () => controller.abort();
  }, [draft, skillsRequested, restoreSkills, skillDomain]);
  const selectedSkillReferences = JSON.stringify([...new Map([
    ...selectionState.skills.flatMap(skill => skill.assetId ? [{ assetId: skill.assetId, version: skill.version }] : []),
    ...(state.pending?.selectedSkillAssetIds ?? []).map(assetId => ({ assetId, version: state.pending?.selectedSkillVersions?.[assetId] })),
  ].map(ref => [`${ref.assetId}:${ref.version ?? "current"}`, ref])).values()]);
  useEffect(() => {
    if (!readAuth()) return;
    let active = true;
    // A previously selected published skill need not be installed. Read its
    // exact version for identity/display; keep it out of the selectable catalog.
    const references = JSON.parse(selectedSkillReferences) as { assetId: string; version?: number }[];
    void Promise.allSettled(references.map(ref => fetchSkill({ id: ref.assetId, ...ref }))).then(results => {
      if (active) setSelectedSkillMetadata(results.flatMap(result => result.status === "fulfilled" ? [result.value] : []));
    });
    return () => { active = false; };
  }, [draft, selectedSkillReferences]);
  const loadDirectory = useCallback((kind: ComposerDirectory) => {
    if (kind === "skills") {
      if (skillDirectory.current === "empty" || skillDirectory.current === "failed") { skillDirectory.current = "loading"; requestSkills(value => value + 1); }
    } else dataRef.current.loadDirectory(kind);
    if (profileSelection && kind === "skills") dataRef.current.loadDirectory(kind);
  }, [profileSelection]);
  useEffect(() => {
    if (restored.current === draft || !initialSelection) return;
    restored.current = draft;
    const saved=draft.getSnapshot(),pending=saved.pendingHistorySelectionFields ?? [];
    if ((saved.selectionPresentation || selectionEdited.current) && !pending.length) return;
    const previous = initialSelection;
    const inheritedSkills=[...(previous.requestedSkills ?? []).filter(id => !(previous.selectedSkillAssetIds ?? []).includes(id)).map(id => initialSummoned?.skills.find(skill => skill.id === id) ?? { id, name: id }), ...(previous.selectedSkillAssetIds ?? []).map(id => ({ id, assetId: id, name: `技能 #${id}`, version: previous.selectedSkillVersions?.[id] }))];
    if(saved.selectionPresentation) {
      // A picker may have persisted only capabilities before history finished loading.
      // Restore just untouched fields; current capabilities and explicit removals remain authoritative.
      const next={...saved.selectionPresentation,agents:pending.includes("agents") ? initialSummoned?.agents ?? saved.selectionPresentation.agents : saved.selectionPresentation.agents,
        skills:pending.includes("skills") ? inheritedSkills : saved.selectionPresentation.skills};
      draft.setSelectionPresentation(next);setSelection({...next,caps:next.caps.filter(item=>!isPromptRef(item.ref))});return;
    }
    setSelection({ agents: initialSummoned?.agents ?? [], skills: inheritedSkills,
      caps: (previous.capabilityRefs ?? capabilityRefs).filter(selectableResource).map(ref => ({ ref, label: resourceLabels[ref.id] ?? ref.id })) });
  }, [draft, initialSelection]);
  const resolvingModel = modelLookupDraft === draft;
  const running = Boolean(execution?.running);
  const busy = resolvingModel || state.phase === "waiting_files" || state.phase === "sending";
  const frozen = state.phase !== "idle" || !!disabled;
  useEffect(() => onSummonedChange?.(selection), [selection, onSummonedChange]);
  useEffect(() => { onReady?.(draft); return () => onReady?.(null); }, [draft, onReady]);
  useEffect(() => { if (suggestion && draft.getSnapshot().phase === "idle") draft.setText(suggestion); }, [draft, suggestion]);
  useEffect(() => {
    if (state.promptSelections === null && !frozen) {
      // Never replay the previous message's one-time template override.
      draft.setPromptSelections([...capabilityRefs, ...(initialSummoned?.caps.map(item=>item.ref) ?? [])]
        .filter(isPromptRef).map(ref => describePrompt(ref, EMPTY_PROMPT_LIBRARY)));
    }
  }, [draft, state.promptSelections, frozen, capabilityRefs, initialSummoned]);
  const pendingHistoryFields=(edited:ReadonlyArray<"agents"|"skills">=[]):Array<"agents"|"skills">=>{
    const current=draft.getSnapshot();
    const pending=current.pendingHistorySelectionFields ?? (!current.selectionPresentation && !initialSelection ? (["agents","skills"] as const).filter(field=>!initialSummoned?.[field].length) : []);
    return pending.filter(field=>!edited.includes(field));
  };
  const perform = (action: () => void) => { try { action(); setError(null); } catch (cause) { setError(cause instanceof Error ? cause.message : "操作失败"); } };
  const send = async (answerOption?: number, override?: Partial<GeneralMessageSelection>, textOverride?: string, options?: Parameters<GeneralComposerControl["sendText"]>[3]) => {
    if (disabled) return false;
    if (!readAuth()) { onRequireLogin?.(); return false; }
    try {
      if (!state.pending) draft.setSelectionPresentation(selection);
      const thinking = thinkingControl ? thinkingControl.value ?? undefined : readThinkingChoice() !== false;
      let model = override?.model ? { service: override.model.service, id: override.model.model } : null;
      if (!state.pending && !model) {
        setModelLookupDraft(draft);
        try { model = await fetchRequestModel(); }
        finally { setModelLookupDraft(active => active === draft ? null : active); }
      }
      if (!state.pending && (!model?.service || !model.id)) throw new Error("请先选择一个已配置的模型");
      const selectedOption = answerOption ?? question?.options.indexOf(draft.getSnapshot().text.trim()) ?? -1;
      const imageChoice = dataRef.current.selectedImage;
      const selectedSkills = selection.skills.flatMap(skill => skill.assetId && !skill.sourceGraphId ? [skill.assetId] : []);
      const messageSelection = state.pending ?? { model: { service: model!.service, model: model!.id }, selectedSkillAssetIds: selectedSkills,
        ...(imageChoice ? { imageModel: { service: imageChoice.service, model: imageChoice.id } } : {}),
        ...(artifactScope ? { artifactScope } : {}),
        selectedSkillVersions: Object.fromEntries(selection.skills.flatMap(skill => skill.assetId && !skill.sourceGraphId && skill.version !== undefined ? [[skill.assetId, skill.version]] : [])),
        selectedAgentAssetIds: initialSelection?.selectedAgentAssetIds ?? [],
        capabilityRefs: mergePromptRefs([...(initialSelection?.capabilityRefs ?? capabilityRefs).filter(ref => !isPromptRef(ref) && !selectableResource(ref)), ...selection.caps.map(item => item.ref)], state.promptSelections ?? [], EMPTY_PROMPT_LIBRARY),
        requestedSkills: selection.skills.map(skill => skill.id), disabledSkills: initialSelection?.disabledSkills,
        creationStrategy: strategy ?? initialSelection?.creationStrategy ?? "fast",
        ...((state.bookContext ?? bookContext ?? initialSelection?.bookContext) ? { bookContext: state.bookContext ?? bookContext ?? initialSelection?.bookContext } : {}),
        ...((theater ?? initialSelection?.theater) ? { theater: theater ?? initialSelection?.theater } : {}),
        creationMode: initialSelection ? initialSelection.creationMode : "guided",
        ...((binding ?? initialSelection?.binding) ? { binding: binding ?? initialSelection?.binding } : {}),
        thinking,
        ...((initialSelection?.officialPersonaId ?? officialPersonaId) && !selection.caps.some(item => item.ref.kind === "soul-bot")
          ? { officialPersonaId: initialSelection?.officialPersonaId ?? officialPersonaId } : {}),
        ...override };
      const answer = question ? { runId: question.runId, questionId: question.questionId, revision: question.revision, ...(selectedOption >= 0 ? { selectedOption } : {}) } : undefined;
      const messageContext = [buildAgentDirective(selection.agents), options?.context ?? context].filter(Boolean).join("\n\n") || undefined;
      const result = textOverride === undefined ? await draft.send(messageSelection, answer, messageContext) : await draft.send(messageSelection, answer, messageContext, textOverride, options?.preserveTextOnAccept);
      setError(result.domainError ?? null); onSent(result.sessionId); if (!result.domainError) onAccepted?.(result.sessionId); return !result.domainError;
    } catch (cause) { setError(cause instanceof Error ? cause.message : "发送失败"); return false; }
  };
  const sendRef = useRef(send); sendRef.current = send;
  useEffect(() => {
    onControl?.({ addSkills:skills=>{
      if(frozen)return false;
      const values=new Map(selection.skills.map(skill=>[skillSelectionKey(skill),skill]));for(const skill of skills)values.set(skillSelectionKey(skill),skill);
      const next={...selection,skills:[...values.values()]};selectionEdited.current=true;draft.setSelectionPresentation(next,pendingHistoryFields(["skills"]));setSelection(next);setError(null);return true;
    }, addCapabilities: (references, removed = []) => {
      if (frozen) return false;
      const matches = (a:{kind:string;id:string},b:{kind:string;id:string}) => a.kind===b.kind&&a.id===b.id;
      const caps = new Map(selection.caps.filter(item => !isPromptRef(item.ref) && !removed.some(ref => matches(ref.ref,item.ref))).map(item => [`${item.ref.kind}:${item.ref.id}`, item]));
      for (const item of references.filter(item=>!isPromptRef(item.ref))) caps.set(`${item.ref.kind}:${item.ref.id}`, item);
      const prompts=(draft.getSnapshot().promptSelections??[]).filter(item=>!removed.some(ref=>matches(ref.ref,item.ref)));
      for(const item of references) if(isPromptRef(item.ref)) {
        const index=prompts.findIndex(prompt=>matches(prompt.ref,item.ref));
        const prompt={...describePrompt(item.ref,EMPTY_PROMPT_LIBRARY),label:item.label,...(item.prompt??{})};
        if(index<0)prompts.push(prompt);else prompts[index]=prompt;
      }
      const next = { ...selection, caps: [...caps.values()] };
      selectionEdited.current = true; draft.setSelectionPresentation(next,pendingHistoryFields());draft.setPromptSelections(prompts); setSelection(next); setError(null);
      return true;
    }, sendText: async (text, override, preserveDraft, options) => {
      const current = draft.getSnapshot();
      if (current.phase === "uncertain" && current.pending) return sendRef.current();
      if (current.phase !== "idle") return false;
      try { if (!preserveDraft) draft.setText(text); return await sendRef.current(undefined, override, preserveDraft ? text : undefined, options); }
      catch (cause) { setError(cause instanceof Error ? cause.message : "发送失败"); return false; }
    } });
    return () => onControl?.(null);
  }, [draft, onControl, frozen, selection]);
  const initialStarted = useRef<GeneralAgentDraft | null>(null);
  useEffect(() => {
    if (!initialMessage || selectionDraft !== draft || initialStarted.current === draft) return;
    initialStarted.current = draft;
    const saved = draft.getSnapshot();
    if (saved.pending || saved.text || saved.files.length || saved.references.length) return;
    // This entry has already sent its opening message; reload resumes that
    // retained conversation instead of submitting the route input again.
    if (transport?.retainSession && saved.sessionId) return;
    if (!initialMessage.text.trim() && !initialMessage.files.length) return;
    draft.setText(initialMessage.text);
    if (initialMessage.files.length) draft.addFiles(initialMessage.files.map(file => {
      const encoded = file.dataUrl.slice(file.dataUrl.indexOf(",") + 1), bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      return new File([bytes], file.filename, { type: file.mediaType });
    }));
    if (autoSendInitial) void sendRef.current(undefined, initialMessage.model ? {model:{service:initialMessage.model.service,model:initialMessage.model.id}} : undefined);
  }, [draft, initialMessage, autoSendInitial, selectionDraft, transport?.retainSession]);
  const displayedModel = state.pending ? data.models.find(model => model.service === state.pending!.model.service && model.id === state.pending!.model.model)
    ?? { service: state.pending.model.service, serviceLabel: state.pending.model.service, id: state.pending.model.model, name: state.pending.model.model } : data.selected;
  const presentSkill = (skill: ComposerSkill): ComposerSkill => {
    const info = catalog.find(item => skill.assetId ? item.assetId === skill.assetId : item.id === skill.id);
    const source = sourceNames?.draft === draft ? sourceNames.books.find(book => book.skillId === skill.id) : undefined;
    const name = source?.title ?? info?.name ?? skill.name;
    return { ...skill, ...(source ? { sourceGraphId: source.graphId } : {}), name: isSourceTeam(skill) && name === skill.id ? "名称暂不可用" : name };
  };
  const selected = state.pending ? {
    agents: selection.agents, skills: resolveSelectedSkills([...(state.pending.requestedSkills ?? []).filter(id => !state.pending!.selectedSkillAssetIds.includes(id)).map(id => selection.skills.find(skill => skill.id === id) ?? {id,name:id}), ...state.pending.selectedSkillAssetIds.map(id => ({ ...(selectionCatalog.find(skill => skill.assetId === id) ?? { id, assetId: id, name: `技能 #${id}` }), version: state.pending!.selectedSkillVersions?.[id] }))], selectionCatalog),
    caps: state.pending.capabilityRefs.filter(selectableResource).map(ref => ({ ref,
      label: resourceLabels[ref.id] ?? selection.caps.find(item => item.ref.kind === ref.kind && item.ref.id === ref.id)?.label ?? ref.id })),
  } : selection;
  const prompts = state.pending ? state.pending.capabilityRefs.filter(isPromptRef).map(ref =>
    state.promptSelections?.find(item => item.ref.id === ref.id && item.ref.kind === ref.kind) ?? describePrompt(ref, EMPTY_PROMPT_LIBRARY)) : state.promptSelections ?? [];
  const summoned: Summoned = { ...selected, skills: selected.skills.map(presentSkill), caps: [...selected.caps.filter(item => item.ref.kind !== "book-team" || !selected.skills.some(skill => presentSkill(skill).sourceGraphId === item.ref.id)).map(item => {
    const source = item.ref.kind === "book-team" && sourceNames?.draft === draft
      ? sourceNames.books.find(book => book.graphId === item.ref.id || book.slug === item.ref.id || book.sourceBookAssetId === item.ref.id) : undefined;
    return source ? { ...item, label: `专家团：${source.title}` } : item.ref.kind === "book-team" && item.label === item.ref.id
      ? { ...item, label: "专家团：名称暂不可用" } : resourceLabels[item.ref.id] ? { ...item,label:resourceLabels[item.ref.id]! } : item;
  }), ...prompts.map(item => ({ ref: item.ref, label: (() => {
    const ref = parseChapterSkillReference(item.ref.id);
    const skill = ref ? catalog.find(s => s.assetId === ref.assetId) : undefined;
    const template = skill ? chapterSkillTemplate({...skill,version:ref!.version}) : null;
    return template ? describePrompt(item.ref,{...EMPTY_PROMPT_LIBRARY,templates:[template]}).label : item.label;
  })(),
    ...(item.business && item.step ? { prompt: { business: item.business, step: item.step } } : {}) }))] };
  const onSelection = (next: Summoned) => perform(() => {
    if (frozen) return;
    const fields:Array<"agents"|"skills">=[];
    if(JSON.stringify(next.agents.map(agent=>agent.uid ?? `${agent.graphId}:${agent.name}`))!==JSON.stringify(selection.agents.map(agent=>agent.uid ?? `${agent.graphId}:${agent.name}`)))fields.push("agents");
    if(JSON.stringify(next.skills.map(skill=>[skillSelectionKey(skill),skill.version]))!==JSON.stringify(selection.skills.map(skill=>[skillSelectionKey(skill),skill.version])))fields.push("skills");
    selectionEdited.current = true; draft.setSelectionPresentation({...next,caps:next.caps.filter(item=>!isPromptRef(item.ref))},pendingHistoryFields(fields));
    const nextPrompts = next.caps.filter(item => isPromptRef(item.ref)).map(item => ({ ref: item.ref as typeof prompts[number]["ref"], label: item.label,
      ...(item.prompt ? { business: item.prompt.business, step: item.prompt.step } : {}) }));
    draft.setPromptSelections(nextPrompts);
    setSelection({ ...next, caps: next.caps.filter(item => !isPromptRef(item.ref)) });
  });
  const choices = displayedModel && !data.models.some(model => model.id === displayedModel.id && model.service === displayedModel.service) ? [displayedModel, ...data.models] : data.models;
  const hasChanges = Boolean(state.text.trim() && state.text.trim() !== question?.options[0] || state.files.length || state.references.length);
  const intentCard = question?.action && <CreationQuestionCard action={question.action} disabled={frozen} confirmDisabled={hasChanges}
    status={frozen ? state.phase === "uncertain" ? "确认结果待核对" : "正在确认" : "待确认"}
    note={hasChanges ? "输入区有待发送的补充，请先发送修改要求，更新意图卡后再确认。" : question.action.kind === "novel_creation" ? "确认后进入原有创作工作台，后续阶段仍按原模式审阅。" : "确认后在当前会话查看进度，短篇仍一次成篇。"}
    onModify={() => textarea.current?.focus()} onConfirm={() => {
      if (frozen || hasChanges) return;
      perform(() => draft.setText(question.options[0]!)); void send(0);
    }} />;
  const attachments: ComposerAttachment[] = state.files.map(file => ({ id: file.uploadId, filename: file.filename, size: file.size,
    status: file.status === "uploading" ? "正在上传" : file.status === "stored" ? file.attachment?.status === "ready" ? "可读取" : file.attachment?.status === "failed" ? "解析失败" : "已上传，等待解析" : file.status === "missing" ? "需要原文件" : "上传失败",
    error: file.error ?? file.attachment?.error?.message, ...(file.status === "missing" ? { retry: "replace" as const } : file.status === "failed" ? { retry: "retry" as const } : {}) }));
  attachments.push(...state.references.map((ref, index) => ({ id: `reference:${index}`, filename: `${resourceLabels[`${ref.kind}:${ref.id}:${ref.revision}`] ?? (ref.kind === "artifact" ? "产物" : "附件")} · 版本 ${ref.revision}` })));
  return <section className="ga-composer" aria-label="通用智能体输入">
    <Composer onMenuControl={menuReady}
      onPromptCommand={onPromptCommand} tools={tools} value={state.text} onChange={text => perform(() => draft.setText(text))} onSend={() => void send()}
      bookId={graphId}
      initialDistill={initialDistill}
      distillRedirect={bookContext?.sessionKind === "book" ? () => navigate("/create", { state: { distillMode: true } }) : undefined}
      onAbort={running ? execution?.onStop : undefined} busy={busy} readOnly={frozen} disabled={disabled} textareaRef={textarea} rows={3}
      inputLabel={question ? "回答问题" : running ? "发送补充或纠偏" : "发送给智能体"} placeholder={running && !question ? "运行中，可随时输入补充要求或纠偏…" : placeholder ?? "聊聊想法，上传小说拆书，或让我帮你写作、看图、编写代码…"}
      submitOn="enter" sendLabel={state.pending ? "重试确认" : question ? "回答并继续" : running ? "发送补充" : "发送"}
      toolbar={typeof toolbar === "function" ? toolbar({ text: state.text, disabled: frozen,closeCapabilityMenu:()=>menuControl.current?.close() }) : toolbar}
      autoRun={autoRun} onAutoRunChange={onAutoRunChange} autoRunDisabled={autoRunDisabled}
      allowEmpty={!!state.pending || !!state.references.length} showSourceHint={false}
      busyLabel={resolvingModel ? "正在读取模型…" : state.phase === "waiting_files" ? "等待附件上传…" : "正在发送…"}
      sendClassName={`ga-send${state.phase !== "idle" ? " is-busy" : ""}`}
      summoned={summoned} onSummonedChange={onSelection} skills={catalog} agents={profileSelection ? data.agents : []} genres={data.genres ?? []} templates={data.templates ?? []}
      agentSelection={profileSelection ? "profile" : "reference"} onLoadDirectory={loadDirectory} skillDirectoryLoading={skillsLoading} skillDirectoryError={skillsError}
      files={[]} onFilesChange={() => {}} attachmentButton={attachmentButton} capabilityMenuKinds={capabilityMenuKinds} presentation={presentation} homeToolStyle={homeToolStyle} attachmentControl={{ items: attachments,
        onPick: files => { if (!readAuth()) { onRequireLogin?.(); return; } perform(() => draft.addFiles(files)); },
        onRemove: id => perform(() => id.startsWith("reference:") ? draft.removeReference(Number(id.slice(10))) : draft.removeFile(id)),
        onRetry: (id, replacement) => perform(() => draft.retryFile(id, replacement)) }}
      thinkingWhileBusy thinkingControl={thinkingControl} imageModels={data.imageModels} selectedImage={data.selectedImage} onImageModelChange={data.selectImageModel} models={choices} selected={displayedModel ?? null} onModelChange={data.selectModel} videoModelOptions={videoModelOptions}
      modelNotice={state.pending ? null : data.modelNotice} modelsLoading={data.modelsLoading} onLoadModels={data.loadModels}
      banner={<>{banner}{intentCard ? questionTarget ? createPortal(intentCard, questionTarget) : intentCard : question && <div className="ga-question"><p>{question.question}</p><div>{question.options.map((option, index) => <button key={index} type="button" disabled={frozen} onClick={() => perform(() => draft.setText(option))}>{option}</button>)}</div></div>}</>} />
    {(error || state.error) && <ModelErrorNotice error={error ?? state.error} />}
    {state.storageWarning && <p className="ga-note">草稿无法保存在此浏览器，刷新前请复制输入内容。</p>}
    <p className="ga-composer-hint">/ 选择能力 · ⌘ / Ctrl + Enter 发送</p>
  </section>;
}
