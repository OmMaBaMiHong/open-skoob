import { chapterFileName } from "../utils/chapter-file.js";
import { BaseAgent } from "./base.js";
import type { BookConfig } from "../models/book.js";
import type { GenreProfile } from "../models/genre-profile.js";
import type { BookRules } from "../models/book-rules.js";
import { buildSettlerSystemPrompt, buildSettlerUserPrompt } from "./settler-prompts.js";
import { buildObserverSystemPrompt, buildObserverUserPrompt } from "./observer-prompts.js";
import { parseSettlerDeltaOutput } from "./settler-delta-parser.js";
import { parseSettlementOutput } from "./settler-parser.js";
import { readGenreProfile, readBookRules } from "./rules-reader.js";
import type { PostWriteViolation } from "./post-write-validator.js";
import type { ContextPackage, RuleStack } from "../models/input-governance.js";
import type { RuntimeStateDelta } from "../models/runtime-state.js";
import { countChapterLength } from "../utils/length-metrics.js";
import { workflowUsageFromLLMUsage } from "../llm/usage-cost.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { capContextBlock } from "../utils/context-filter.js";
import { buildGovernedMemoryEvidenceBlocks } from "../utils/governed-context.js";
import { mergeCharacterMatrixMarkdown, mergeTableMarkdownByKey } from "../utils/governed-working-set.js";
import { buildRuntimeStateArtifacts, saveRuntimeStateSnapshot, type RuntimeStateArtifacts } from "../state/runtime-state-store.js";
import type { RuntimeStateSnapshot } from "../state/state-reducer.js";
import type { ChapterCheckpoints } from "../creation-loop/chapter-checkpoints.js";
import type { AgentProfileChange } from "./agent-sync.js";
import { CHAPTER_OBSERVATION_PROTOCOL, CHAPTER_PROFILE_CHANGE_PROTOCOL, ChapterProfileChangeError,
  parseChapterObservation, parseChapterProfileChanges, renderProfileObservationContext,
  type ChapterObservation } from "./chapter-observation.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import type { LLMResponse } from "../llm/provider.js";
import { buildNarrativeIntentBrief, renderNarrativeSelectedContext } from "../utils/narrative-control.js";
import { bookFs, readFile, writeFile } from "../state/book-fs.js";
import { join } from "node:path";
import {
  readVolumeMap,
  readCharacterContext,
  readCurrentStateWithFallback,
} from "../utils/outline-paths.js";

const LEGACY_WRITER_CONTEXT_BUDGET = {
  // 每个 truth file 的**字符**预算：capLegacyContext 以 maxChars 做 head+tail 截断。
  storyBible: 14_000,
  currentState: 7_000,
  ledger: 6_000,
  hooks: 9_000,
  chapterSummaries: 9_000,
  subplotBoard: 7_000,
  emotionalArcs: 7_000,
  characterMatrix: 12_000,
  parentCanon: 12_000,
  volumeOutline: 12_000,
} as const;

export interface SettleChapterStateInput {
  readonly book: BookConfig;
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly allowReapply?: boolean;
  readonly chapterIntent?: string;
  readonly contextPackage?: ContextPackage;
  readonly ruleStack?: RuleStack;
  readonly validationFeedback?: string;
  readonly modelCheckpoints?: Pick<ChapterCheckpoints, "stage">;
  readonly readProfiles?: (entities: ReadonlyArray<{name:string;type?:string}>) => Promise<ReadonlyArray<Record<string,unknown>>>;
  readonly profileCandidates?: ReadonlyArray<Record<string,unknown>>;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface WriteChapterOutput {
  readonly chapterNumber: number;
  readonly title: string;
  readonly content: string;
  readonly wordCount: number;
  readonly preWriteCheck: string;
  readonly postSettlement: string;
  readonly runtimeStateDelta?: RuntimeStateDelta;
  readonly runtimeStateSnapshot?: RuntimeStateSnapshot;
  readonly updatedState: string;
  readonly updatedLedger: string;
  readonly updatedHooks: string;
  readonly chapterSummary: string;
  readonly updatedChapterSummaries?: string;
  readonly updatedSubplots: string;
  readonly updatedEmotionalArcs: string;
  readonly updatedCharacterMatrix: string;
  readonly postWriteErrors: ReadonlyArray<PostWriteViolation>;
  readonly postWriteWarnings: ReadonlyArray<PostWriteViolation>;
  readonly hookHealthIssues?: ReadonlyArray<{
    readonly severity: "critical" | "warning" | "info";
    readonly category: string;
    readonly description: string;
    readonly suggestion: string;
  }>;
  readonly tokenUsage?: TokenUsage;
  readonly workflowUsage?: WorkflowUsage;
  readonly observation?: ChapterObservation;
  readonly profileChanges?: ReadonlyArray<AgentProfileChange>;
  readonly profileSyncError?: string;
}

export class WriterAgent extends BaseAgent {
  get name(): string {
    return "writer";
  }

  private localize(language: "zh" | "en", messages: { zh: string; en: string }): string {
    return language === "en" ? messages.en : messages.zh;
  }

  private logInfo(language: "zh" | "en", messages: { zh: string; en: string }): void {
    this.ctx.logger?.info(this.localize(language, messages));
  }

  private logWarn(language: "zh" | "en", messages: { zh: string; en: string }): void {
    this.ctx.logger?.warn(this.localize(language, messages));
  }


  async settleChapterState(input: SettleChapterStateInput): Promise<WriteChapterOutput> {
    const [
      currentState,
      ledger,
      hooks,
      chapterSummaries,
      subplotBoard,
      emotionalArcs,
      characterMatrix,
      volumeOutline,
    ] = await Promise.all([
      // Phase 5 consolidation fallback: derive initial state when only seed on disk.
      readCurrentStateWithFallback(input.bookDir, "(文件尚未创建)"),
      this.readFileOrDefault(join(input.bookDir, "story/particle_ledger.md")),
      this.readFileOrDefault(join(input.bookDir, "story/pending_hooks.md")),
      this.readFileOrDefault(join(input.bookDir, "story/chapter_summaries.md")),
      this.readFileOrDefault(join(input.bookDir, "story/subplot_board.md")),
      this.readFileOrDefault(join(input.bookDir, "story/emotional_arcs.md")),
      readCharacterContext(input.bookDir, "(文件尚未创建)"),
      readVolumeMap(input.bookDir, "(文件尚未创建)"),
    ]);

    const { profile: genreProfile } = await readGenreProfile(this.ctx.projectRoot, input.book.genre);
    const parsedBookRules = await readBookRules(input.bookDir);
    const bookRules = parsedBookRules?.rules ?? null;
    const resolvedLanguage = input.book.language ?? genreProfile.language;
    const governedMemoryBlocks = input.contextPackage
      ? buildGovernedMemoryEvidenceBlocks(input.contextPackage, resolvedLanguage)
      : undefined;

    const settleResult = await this.settle({
      book: input.book,
      genreProfile,
      bookRules,
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      currentState,
      ledger: genreProfile.numericalSystem ? ledger : "",
      hooks,
      chapterSummaries,
      subplotBoard,
      emotionalArcs,
      characterMatrix,
      volumeOutline,
      selectedEvidenceBlock: governedMemoryBlocks
        ? this.joinGovernedEvidenceBlocks(governedMemoryBlocks)
        : undefined,
      chapterIntent: input.chapterIntent,
      contextPackage: input.contextPackage,
      ruleStack: input.ruleStack,
      validationFeedback: input.validationFeedback,
      originalHooks: hooks,
      originalSubplots: subplotBoard,
      originalEmotionalArcs: emotionalArcs,
      originalCharacterMatrix: characterMatrix,
      modelCheckpoints: input.modelCheckpoints,
      readProfiles: input.readProfiles,
      profileCandidates:input.profileCandidates,
    });
    const settlement = settleResult.settlement;
    const runtimeStateArtifacts = await this.buildRuntimeStateArtifactsIfPresent(
      input.bookDir,
      settlement.runtimeStateDelta,
      resolvedLanguage,
      input.chapterNumber,
      input.allowReapply,
    );
    // 章摘要行必须用纠偏后的 delta 渲染：结算师幻觉章号不得进摘要（与快照/钩子表同一口径）。
    const resolvedDelta = runtimeStateArtifacts?.resolvedDelta ?? settlement.runtimeStateDelta;

    return {
      chapterNumber: input.chapterNumber,
      title: input.title,
      content: input.content,
      wordCount: countChapterLength(
        input.content,
        resolvedLanguage === "en" ? "en_words" : "zh_chars",
      ),
      preWriteCheck: "",
      postSettlement: settlement.postSettlement,
      runtimeStateDelta: resolvedDelta,
      runtimeStateSnapshot: runtimeStateArtifacts?.snapshot ?? settlement.runtimeStateSnapshot,
      updatedState: runtimeStateArtifacts?.currentStateMarkdown ?? settlement.updatedState,
      updatedLedger: settlement.updatedLedger,
      updatedHooks: runtimeStateArtifacts?.hooksMarkdown ?? settlement.updatedHooks,
      chapterSummary: resolvedDelta
        ? this.renderDeltaSummaryRow(resolvedDelta)
        : settlement.chapterSummary,
      updatedChapterSummaries: runtimeStateArtifacts?.chapterSummariesMarkdown,
      updatedSubplots: settlement.updatedSubplots,
      updatedEmotionalArcs: settlement.updatedEmotionalArcs,
      updatedCharacterMatrix: settlement.updatedCharacterMatrix,
      postWriteErrors: [],
      postWriteWarnings: [],
      tokenUsage: settleResult.usage,
      workflowUsage: settleResult.workflowUsage,
      observation: settleResult.observation,
      profileChanges: settleResult.profileChanges,
      profileSyncError: settleResult.profileSyncError,
    };
  }

  /** Recover only missing profile facts; the paid prose and valid state candidates are reused. */
  async repairChapterProfiles(input: {
    book:BookConfig;chapterNumber:number;title:string;content:string;
    observation?:ChapterObservation;error?:string;guidance?:string;attempt:number;
    modelCheckpoints?:Pick<ChapterCheckpoints,'stage'|'readCompletedRecord'>;
    readProfiles:NonNullable<SettleChapterStateInput['readProfiles']>;
  }):Promise<{observation?:ChapterObservation;profileChanges:ReadonlyArray<AgentProfileChange>;profileSyncError?:string;workflowUsage:WorkflowUsage}> {
    let usage:WorkflowUsage={tokens:0,costUsd:0};
    const stage=async(name:string,dependency:unknown,generate:()=>Promise<LLMResponse>,validate:(response:LLMResponse)=>void)=>{
      const checked=(value:unknown)=>{const response=value as LLMResponse;validate(response);return response;};
      const generatePaid=async()=>{
        const response=await generate();
        usage=mergeWorkflowUsage(usage,workflowUsageFromLLMUsage(response.usage));
        return response;
      };
      const saved=input.modelCheckpoints ? await input.modelCheckpoints.stage(name,dependency,generatePaid,checked) : {value:checked(await generatePaid())};
      return saved.value;
    };
    let observation=input.observation;
    try {
      if(observation) observation=parseChapterObservation(`<CHAPTER_OBSERVATIONS_JSON>${JSON.stringify(observation)}</CHAPTER_OBSERVATIONS_JSON>`,input.content);
      const source={bookId:input.book.id,chapterNumber:input.chapterNumber,title:input.title,content:input.content};
      const recordObject=(value:unknown):Record<string,unknown>|undefined=>
        value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
      const sameSource=(value:unknown)=>{
        const saved=recordObject(value);
        return saved?.bookId===source.bookId&&saved.chapterNumber===source.chapterNumber&&saved.content===source.content;
      };
      const [originalObserver,repairedObserver,originalReflector,repairedReflector]=await Promise.all([
        input.modelCheckpoints?.readCompletedRecord<LLMResponse>('settlement-observer'),
        input.modelCheckpoints?.readCompletedRecord<LLMResponse>('profile-repair-observer'),
        input.modelCheckpoints?.readCompletedRecord<LLMResponse>('settlement-reflector'),
        input.modelCheckpoints?.readCompletedRecord<LLMResponse>('profile-repair-reflector'),
      ]);
      const originalObserverInput=recordObject(originalObserver?.input);
      const originalObserverMatches=originalObserverInput?.content===input.content
        &&originalObserverInput.observerUser===buildObserverUserPrompt(input.chapterNumber,input.title,input.content,input.book.language);
      const paidObservations=[sameSource(recordObject(repairedObserver?.input)?.source)?repairedObserver?.output:undefined,
        originalObserverMatches?originalObserver?.output:undefined].filter((value):value is LLMResponse=>value!==undefined);
      const previousObservation=paidObservations[0];
      for(const paid of paidObservations) {
        if(observation) break;
        try {observation=parseChapterObservation(paid.content,input.content);} catch { /* Correct only an invalid structured projection. */ }
      }
      if(!observation) {
        const {profile}=await readGenreProfile(this.ctx.projectRoot,input.book.genre);
        const messages=[{role:'system' as const,content:buildObserverSystemPrompt(input.book,profile,input.book.language)+CHAPTER_OBSERVATION_PROTOCOL},
          {role:'user' as const,content:[buildObserverUserPrompt(input.chapterNumber,input.title,input.content,input.book.language),
            previousObservation?.content?`已付费观察结果，优先保留其中有依据的事实：\n${previousObservation.content}`:'',input.error,input.guidance].filter(Boolean).join('\n\n')}];
        const response=await stage('profile-repair-observer',{source,messages,guidance:input.guidance??''},()=>this.chat(messages,{temperature:0.2}),response=>{
          if(!parseChapterObservation(response.content,input.content)) throw new Error('观察修正仍缺少结构化实体块，原始结果已保存');
        });
        observation=parseChapterObservation(response.content,input.content);
        if(!observation) throw new Error('观察修正仍缺少结构化实体块，原始结果已保存');
      }
      const profiles=observation.entities.length ? await input.readProfiles(observation.entities) : [];
      // Old paid targets keep the before values they observed. Rebasing them onto a
      // later author's edit would conceal the conflict from the existing write path.
      const reuseReflector=(response:LLMResponse,savedObservation:ChapterObservation,savedProfiles:ReadonlyArray<Record<string,unknown>>)=>{
        if(JSON.stringify(savedObservation)!==JSON.stringify(observation)) return undefined;
        try {
          const changes=parseChapterProfileChanges(response.content,savedObservation,savedProfiles,input.content);
          const current=parseChapterProfileChanges(response.content,observation!,profiles,input.content);
          if(!changes||!current||changes.length!==current.length) return undefined;
          const resolved:AgentProfileChange[]=[];
          for(let i=0;i<changes.length;i++) {
            const change=changes[i]!,now=current[i]!;
            if(change.name!==now.name||(change.uid&&change.uid!==now.uid)) return undefined;
            if(!change.uid&&now.uid) {
              const target=profiles.find(profile=>(profile.uid??profile.agent_uid)===now.uid);
              if(!target||Object.entries(change.fields).some(([field,value])=>JSON.stringify(target[field]??null)!==JSON.stringify(value??null))) return undefined;
              resolved.push(now); // Our new card was already applied; no stale field is rebased.
            } else resolved.push(change);
          }
          return resolved;
        } catch { return undefined; }
      };
      const repairedInput=recordObject(repairedReflector?.input);
      if(repairedReflector&&sameSource(repairedInput?.source)&&Array.isArray(repairedInput?.profiles)) {
        try {
          const savedObservation=parseChapterObservation(`<CHAPTER_OBSERVATIONS_JSON>${JSON.stringify(repairedInput.observation)}</CHAPTER_OBSERVATIONS_JSON>`,input.content);
          const savedProfiles=repairedInput.profiles.map(recordObject).filter((value):value is Record<string,unknown>=>value!==undefined);
          const changes=savedObservation&&reuseReflector(repairedReflector.output,savedObservation,savedProfiles);
          if(changes) return {observation,profileChanges:changes,workflowUsage:usage};
        } catch { /* Keep the paid result as evidence when its projection needs repair. */ }
      }
      const originalInput=recordObject(originalReflector?.input);
      const settlerBody=typeof originalInput?.settlerUser==='string'?originalInput.settlerUser.split('\n## 本章正文\n\n')[1]:undefined;
      const bodyEnd=settlerBody?.search(/\n## (?:本章控制输入|Chapter Control Inputs|观察日志（由 Observer 提取，包含本章所有事实变化）)/);
      const originalReflectorMatches=originalObserverMatches&&settlerBody!==undefined&&bodyEnd!==undefined&&bodyEnd>=0
        &&settlerBody.slice(0,bodyEnd).trimEnd()===input.content.trimEnd();
      if(originalReflector&&originalReflectorMatches&&typeof originalInput?.profileContext==='string') {
        try {
          const context:unknown=JSON.parse(originalInput.profileContext);
          if(Array.isArray(context)) {
            const savedObservation=parseChapterObservation(`<CHAPTER_OBSERVATIONS_JSON>${JSON.stringify({entities:context})}</CHAPTER_OBSERVATIONS_JSON>`,input.content);
            const savedProfiles=context.flatMap(value=>{
              const rows=recordObject(value)?.profiles;
              return Array.isArray(rows)?rows.map(recordObject).filter((row):row is Record<string,unknown>=>row!==undefined):[];
            });
            const changes=savedObservation&&reuseReflector(originalReflector.output,savedObservation,savedProfiles);
            if(changes) return {observation,profileChanges:changes,workflowUsage:usage};
          }
        } catch { /* Legacy output without verifiable source context remains prompt evidence. */ }
      }
      const previousReflector=sameSource(repairedInput?.source)?repairedReflector?.output:
        originalReflectorMatches?originalReflector?.output:undefined;
      const messages=[{role:'system' as const,content:'仅修正当前章节尚未保存的档案字段增量。正文和状态结算已经保存，不重写正文或状态文件。'+CHAPTER_PROFILE_CHANGE_PROTOCOL},
        {role:'user' as const,content:[`本章正文：\n${input.content}`,`观察与当前目标档案：\n${renderProfileObservationContext(observation,profiles)}`,
          previousReflector?.content?`已付费结算原始结果，可复用有依据的档案变化：\n${previousReflector.content}`:'',input.error,input.guidance].filter(Boolean).join('\n\n')}];
      const response=await stage('profile-repair-reflector',{source,observation,profiles,messages,guidance:input.guidance??''},()=>this.chat(messages,{temperature:0.2}),response=>{
        if(!parseChapterProfileChanges(response.content,observation!,profiles,input.content)) throw new Error('档案修正仍缺少字段增量块，原始结果已保存');
      });
      const changes=parseChapterProfileChanges(response.content,observation,profiles,input.content);
      if(!changes) throw new Error('档案修正仍缺少字段增量块，原始结果已保存');
      return {observation,profileChanges:changes,workflowUsage:usage};
    } catch(error) {
      this.ctx.signal?.throwIfAborted();
      if(error instanceof Error&&error.name==='AbortError') throw error;
      return {observation,profileChanges:error instanceof ChapterProfileChangeError?error.changes:[],
        profileSyncError:error instanceof Error?error.message:String(error),workflowUsage:usage};
    }
  }

  private async settle(params: {
    readonly book: BookConfig;
    readonly genreProfile: GenreProfile;
    readonly bookRules: BookRules | null;
    readonly chapterNumber: number;
    readonly title: string;
    readonly content: string;
    readonly currentState: string;
    readonly ledger: string;
    readonly hooks: string;
    readonly chapterSummaries: string;
    readonly subplotBoard: string;
    readonly emotionalArcs: string;
    readonly characterMatrix: string;
    readonly volumeOutline: string;
    readonly selectedEvidenceBlock?: string;
    readonly chapterIntent?: string;
    readonly contextPackage?: ContextPackage;
    readonly ruleStack?: RuleStack;
    readonly validationFeedback?: string;
    readonly originalHooks: string;
    readonly originalSubplots: string;
    readonly originalEmotionalArcs: string;
    readonly originalCharacterMatrix: string;
    readonly modelCheckpoints?: Pick<ChapterCheckpoints, "stage">;
    readonly readProfiles?: SettleChapterStateInput["readProfiles"];
    readonly profileCandidates?: SettleChapterStateInput["profileCandidates"];
  }): Promise<{
    settlement: ReturnType<typeof parseSettlementOutput> & {
      runtimeStateDelta?: RuntimeStateDelta;
      runtimeStateSnapshot?: RuntimeStateSnapshot;
    };
    usage: TokenUsage;
    workflowUsage: WorkflowUsage;
    observation?: ChapterObservation;
    profileChanges?: ReadonlyArray<AgentProfileChange>;
    profileSyncError?: string;
  }> {
    // Phase 2a: Observer — extract all facts from the chapter
    const resolvedLang = params.book.language ?? params.genreProfile.language;
    const observerSystem = buildObserverSystemPrompt(params.book, params.genreProfile, resolvedLang) + CHAPTER_OBSERVATION_PROTOCOL;
    const observerUser = buildObserverUserPrompt(params.chapterNumber, params.title, params.content, resolvedLang);

    this.logInfo(resolvedLang, {
      zh: `阶段 2a：提取第${params.chapterNumber}章事实`,
      en: `Phase 2a: observing facts for chapter ${params.chapterNumber}`,
    });
    let newUsage:WorkflowUsage={tokens:0,costUsd:0};
    let newTokens:TokenUsage={promptTokens:0,completionTokens:0,totalTokens:0};
    const modelStage = async (name:string,input:unknown,generate:()=>Promise<LLMResponse>) => {
      const result=params.modelCheckpoints ? await params.modelCheckpoints.stage(name,input,generate) : {value:await generate(),reused:false};
      if(!result.reused) {
        newUsage=mergeWorkflowUsage(newUsage,workflowUsageFromLLMUsage(result.value.usage));
        newTokens={promptTokens:newTokens.promptTokens+result.value.usage.promptTokens,
          completionTokens:newTokens.completionTokens+result.value.usage.completionTokens,totalTokens:newTokens.totalTokens+result.value.usage.totalTokens};
      }
      return result.value;
    };
    const observerResponse = await modelStage("settlement-observer",{content:params.content,observerSystem,observerUser},() => this.chat(
      [
        { role: "system", content: observerSystem },
        { role: "user", content: observerUser },
      ],
      { temperature: 0.5 },
    ));
    const observations = observerResponse.content;
    let observation:ChapterObservation|undefined;
    let profiles:ReadonlyArray<Record<string,unknown>>=[];
    let profileSyncError:string|undefined;
    try {
      observation=parseChapterObservation(observations,params.content);
      if (!observation) throw new Error('本章事实观察缺少结构化实体结果，原始输出已保留');
      if (observation.entities.length && params.readProfiles) profiles=await params.readProfiles(observation.entities);
    } catch(error) {
      this.ctx.signal?.throwIfAborted();
      profileSyncError=error instanceof Error?error.message:String(error);
    }

    // Phase 2b: Reflector — merge observations into truth files
    this.logInfo(resolvedLang, {
      zh: "阶段 2b：把观察结果回写到真相文件",
      en: "Phase 2b: reflecting observations into truth files",
    });
    const settlerSystem = buildSettlerSystemPrompt(
      params.book, params.genreProfile, params.bookRules, resolvedLang,
    ) + CHAPTER_PROFILE_CHANGE_PROTOCOL;
    const governedControlBlock = params.chapterIntent && params.contextPackage && params.ruleStack
      ? this.buildSettlerGovernedControlBlock(
          params.chapterIntent,
          params.contextPackage,
          params.ruleStack,
          resolvedLang,
        )
      : undefined;

    // 结算师不参与 V2/V3：它要在原表上增量更新（角色矩阵的信息边界、支线板…），
    // 丢表或只给摘要会让结算质量下降，非 governed 回落解析时还会拿空输入整表覆盖原文件。
    // 只做逐文件截断（与优化引入前一致）。
    const settlerUser = buildSettlerUserPrompt({
      chapterNumber: params.chapterNumber,
      title: params.title,
      content: params.content,
      currentState: this.capLegacyContext("current_state", params.currentState, LEGACY_WRITER_CONTEXT_BUDGET.currentState),
      ledger: this.capLegacyContext("particle_ledger", params.ledger, LEGACY_WRITER_CONTEXT_BUDGET.ledger),
      hooks: this.capLegacyContext("pending_hooks", params.hooks, LEGACY_WRITER_CONTEXT_BUDGET.hooks),
      chapterSummaries: this.capLegacyContext(
        "chapter_summaries",
        params.chapterSummaries,
        LEGACY_WRITER_CONTEXT_BUDGET.chapterSummaries,
      ),
      subplotBoard: this.capLegacyContext("subplot_board", params.subplotBoard, LEGACY_WRITER_CONTEXT_BUDGET.subplotBoard),
      emotionalArcs: this.capLegacyContext("emotional_arcs", params.emotionalArcs, LEGACY_WRITER_CONTEXT_BUDGET.emotionalArcs),
      characterMatrix: this.capLegacyContext(
        "character_matrix",
        params.characterMatrix,
        LEGACY_WRITER_CONTEXT_BUDGET.characterMatrix,
      ),
      volumeOutline: this.capLegacyContext("volume_outline", params.volumeOutline, LEGACY_WRITER_CONTEXT_BUDGET.volumeOutline),
      observations,
      selectedEvidenceBlock: params.selectedEvidenceBlock,
      governedControlBlock,
      validationFeedback: params.validationFeedback,
    });

    const profileContext=observation ? renderProfileObservationContext(observation,profiles,params.profileCandidates) : '事实观察尚未解析，不要猜测档案变化。';
    const response = await modelStage("settlement-reflector",{settlerSystem,settlerUser,profileContext},() => this.chat(
      [
        { role: "system", content: settlerSystem },
        { role: "user", content: `${settlerUser}\n\n本章实体观察及对应旧档案（引用由服务器提供）：\n${profileContext}` },
      ],
      // 结算输出（非 delta 模式含整表）是下游必需品：超预算只告警，不丢弃已付费结果。
      { temperature: 0.3 },
    ));
    let profileChanges:ReadonlyArray<AgentProfileChange>=[];
    if (observation && !profileSyncError) {
      try {
        const parsed=parseChapterProfileChanges(response.content,observation,profiles,params.content);
        if (!parsed) throw new Error('结算结果缺少档案字段增量，原始输出已保留');
        profileChanges=parsed;
      } catch(error) {
        if (error instanceof ChapterProfileChangeError) profileChanges=error.changes;
        profileSyncError=error instanceof Error?error.message:String(error);
      }
    }

    let mergedSettlement: ReturnType<typeof parseSettlementOutput> & {
      runtimeStateDelta?: RuntimeStateDelta;
      runtimeStateSnapshot?: RuntimeStateSnapshot;
    };
    try {
      const deltaOutput = parseSettlerDeltaOutput(response.content);
      mergedSettlement = {
        postSettlement: deltaOutput.postSettlement,
        runtimeStateDelta: deltaOutput.runtimeStateDelta,
        updatedState: "",
        updatedLedger: "",
        updatedHooks: "",
        chapterSummary: "",
        updatedSubplots: "",
        updatedEmotionalArcs: "",
        updatedCharacterMatrix: "",
      };
    } catch {
      const settlement = parseSettlementOutput(response.content, params.genreProfile);
      mergedSettlement = governedControlBlock
        ? {
            ...settlement,
            updatedHooks: mergeTableMarkdownByKey(params.originalHooks, settlement.updatedHooks, [0]),
            updatedSubplots: settlement.updatedSubplots
              ? mergeTableMarkdownByKey(params.originalSubplots, settlement.updatedSubplots, [0])
              : settlement.updatedSubplots,
            updatedEmotionalArcs: settlement.updatedEmotionalArcs
              ? mergeTableMarkdownByKey(params.originalEmotionalArcs, settlement.updatedEmotionalArcs, [0, 1])
              : settlement.updatedEmotionalArcs,
            updatedCharacterMatrix: settlement.updatedCharacterMatrix
              ? mergeCharacterMatrixMarkdown(params.originalCharacterMatrix, settlement.updatedCharacterMatrix)
              : settlement.updatedCharacterMatrix,
          }
        : settlement;
    }

    return {
      settlement: mergedSettlement,
      usage:newTokens,
      workflowUsage:newUsage,
      observation,profileChanges,profileSyncError,
    };
  }

  async saveChapter(
    bookDir: string,
    output: WriteChapterOutput,
    numericalSystem: boolean = true,
    language: "zh" | "en" = "zh",
    options?: { readonly skipStateFiles?: boolean },
  ): Promise<void> {
    const chaptersDir = join(bookDir, "chapters");
    const storyDir = join(bookDir, "story");
    await bookFs.mkdir(chaptersDir, { recursive: true });

    const paddedNum = String(output.chapterNumber).padStart(4, "0");
    const filename = chapterFileName(output.chapterNumber, output.title);
    const existingChapterFiles = await bookFs.readdir(chaptersDir).catch(() => []);
    await Promise.all(
      existingChapterFiles
        .filter((file) => file.startsWith(`${paddedNum}_`) && file.endsWith(".md") && file !== filename)
        .map((file) => bookFs.rm(join(chaptersDir, file), { force: true })),
    );

    const heading = language === "en"
      ? `# Chapter ${output.chapterNumber}: ${output.title}`
      : `# 第${output.chapterNumber}章 ${output.title}`;
    const chapterContent = [
      heading,
      "",
      output.content,
    ].join("\n");
    // 降级保存(结算未产出有效状态卡):只落正文,状态/伏笔/摘要档案一律不动——
    // 防止把垃圾状态写进权威档案,也绝不再拦用户的章(2026-10-15 老板裁决)。
    if (options?.skipStateFiles) {
      await bookFs.writeFile(join(chaptersDir, filename), chapterContent, "utf-8");
      return;
    }
    const runtimeStateArtifacts = await this.resolveRuntimeStateArtifactsForOutput(
      bookDir,
      output,
      language,
    );

    const writes: Array<Promise<void>> = [
      bookFs.writeFile(join(chaptersDir, filename), chapterContent, "utf-8"),
      bookFs.writeFile(join(storyDir, "current_state.md"), runtimeStateArtifacts?.currentStateMarkdown ?? output.updatedState, "utf-8"),
      bookFs.writeFile(join(storyDir, "pending_hooks.md"), runtimeStateArtifacts?.hooksMarkdown ?? output.updatedHooks, "utf-8"),
    ];

    if (runtimeStateArtifacts?.chapterSummariesMarkdown) {
      writes.push(
        bookFs.writeFile(join(storyDir, "chapter_summaries.md"), runtimeStateArtifacts.chapterSummariesMarkdown, "utf-8"),
      );
    }

    if (runtimeStateArtifacts?.snapshot ?? output.runtimeStateSnapshot) {
      writes.push(saveRuntimeStateSnapshot(bookDir, runtimeStateArtifacts?.snapshot ?? output.runtimeStateSnapshot!));
    }

    if (numericalSystem) {
      writes.push(
        bookFs.writeFile(join(storyDir, "particle_ledger.md"), output.updatedLedger, "utf-8"),
      );
    }

    await Promise.all(writes);
  }


  /** 逐文件字符截断（head+tail + 截断说明），入参是 LEGACY_WRITER_CONTEXT_BUDGET 的字符预算。 */
  private capLegacyContext(label: string, content: string, maxChars: number): string {
    return capContextBlock(content, { label, maxChars });
  }

  private joinGovernedEvidenceBlocks(blocks: ReturnType<typeof buildGovernedMemoryEvidenceBlocks> | undefined): string | undefined {
    if (!blocks) {
      return undefined;
    }

    const joined = [
      blocks.titleHistoryBlock,
      blocks.moodTrailBlock,
      blocks.canonBlock,
      blocks.hookDebtBlock,
      blocks.hooksBlock,
      blocks.summariesBlock,
      blocks.volumeSummariesBlock,
    ]
      .filter((block): block is string => Boolean(block))
      .join("\n");

    return joined || undefined;
  }

  private buildSettlerGovernedControlBlock(
    chapterIntent: string,
    contextPackage: ContextPackage,
    ruleStack: RuleStack,
    language: "zh" | "en",
  ): string {
    const selectedContext = renderNarrativeSelectedContext(contextPackage.selectedContext, language)
      .replace(/^### /gm, "- ");
    const overrides = ruleStack.activeOverrides.length > 0
      ? ruleStack.activeOverrides
        .map((override) => `- ${override.from} -> ${override.to}: ${override.reason} (${override.target})`)
        .join("\n")
      : "- none";
    const narrativeIntent = buildNarrativeIntentBrief(chapterIntent, language);

    if (language === "en") {
      return `\n## Chapter Control Inputs
${narrativeIntent || "(none)"}

### Selected Context
${selectedContext || "- none"}

### Rule Stack
- Hard guardrails: ${ruleStack.sections.hard.join(", ") || "(none)"}
- Soft constraints: ${ruleStack.sections.soft.join(", ") || "(none)"}
- Diagnostic rules: ${ruleStack.sections.diagnostic.join(", ") || "(none)"}

### Active Overrides
${overrides}\n`;
    }

    return `\n## 本章控制输入
${narrativeIntent || "(无)"}

### 已选上下文
${selectedContext || "- none"}

### 规则栈
- 硬护栏：${ruleStack.sections.hard.join("、") || "(无)"}
- 软约束：${ruleStack.sections.soft.join("、") || "(无)"}
- 诊断规则：${ruleStack.sections.diagnostic.join("、") || "(无)"}

### 当前覆盖
${overrides}\n`;
  }


  private async readFileOrDefault(path: string): Promise<string> {
    try {
      return await readFile(path, "utf-8");
    } catch {
      return "(文件尚未创建)";
    }
  }

  /** Save new truth files (summaries, subplots, emotional arcs, character matrix). */
  async saveNewTruthFiles(
    bookDir: string,
    output: WriteChapterOutput,
    language: "zh" | "en" = "zh",
  ): Promise<void> {
    const storyDir = join(bookDir, "story");
    const writes: Array<Promise<void>> = [];

    // Append chapter summary to chapter_summaries.md
    if (!output.runtimeStateDelta && output.updatedChapterSummaries) {
      writes.push(bookFs.writeFile(
        join(storyDir, "chapter_summaries.md"),
        output.updatedChapterSummaries,
        "utf-8",
      ));
    } else if (!output.runtimeStateDelta && output.chapterSummary) {
      writes.push(this.appendChapterSummary(storyDir, output.chapterSummary, language));
    }

    // Overwrite subplot board
    if (output.updatedSubplots) {
      writes.push(bookFs.writeFile(join(storyDir, "subplot_board.md"), output.updatedSubplots, "utf-8"));
    }

    // Overwrite emotional arcs
    if (output.updatedEmotionalArcs) {
      writes.push(bookFs.writeFile(join(storyDir, "emotional_arcs.md"), output.updatedEmotionalArcs, "utf-8"));
    }

    /* 角色状态**不再写 character_matrix.md**：角色档案是 roles/ 一人一卡，
       而读取侧（readCharacterContext）只认那个目录 —— 继续写这个文件只会
       产出一个没人读的孤儿。每章的角色变化由结算写进各自的角色卡。 */

    await Promise.all(writes);
  }

  private renderDeltaSummaryRow(delta: RuntimeStateDelta): string {
    if (!delta.chapterSummary) return "";
    const summary = delta.chapterSummary;
    const row = [
      summary.chapter,
      summary.title,
      summary.characters,
      summary.events,
      summary.stateChanges,
      summary.hookActivity,
      summary.mood,
      summary.chapterType,
    ].map((value) => String(value).replace(/\|/g, "\\|").trim()).join(" | ");

    return `| ${row} |`;
  }

  private normalizeRuntimeStateDeltaChapter(
    delta: RuntimeStateDelta,
    authoritativeChapterNumber: number,
  ): RuntimeStateDelta {
    const hookOps = delta.hookOps ?? {
      upsert: [],
      mention: [],
      resolve: [],
      defer: [],
    };
    let changed = delta.chapter !== authoritativeChapterNumber;
    const normalizedUpserts = hookOps.upsert.map((hook) => {
      const startChapter = Math.min(hook.startChapter, authoritativeChapterNumber);
      const lastAdvancedChapter = Math.min(hook.lastAdvancedChapter, authoritativeChapterNumber);
      if (startChapter !== hook.startChapter || lastAdvancedChapter !== hook.lastAdvancedChapter) {
        changed = true;
      }
      if (startChapter === hook.startChapter && lastAdvancedChapter === hook.lastAdvancedChapter) {
        return hook;
      }
      return {
        ...hook,
        startChapter,
        lastAdvancedChapter,
      };
    });

    if (delta.chapterSummary?.chapter !== undefined && delta.chapterSummary.chapter !== authoritativeChapterNumber) {
      changed = true;
    }
    if (!changed) {
      return delta;
    }

    return {
      ...delta,
      chapter: authoritativeChapterNumber,
      hookOps: {
        ...hookOps,
        upsert: normalizedUpserts,
      },
      chapterSummary: delta.chapterSummary
        ? {
            ...delta.chapterSummary,
            chapter: authoritativeChapterNumber,
          }
        : undefined,
    };
  }

  private async buildRuntimeStateArtifactsIfPresent(
    bookDir: string,
    delta: RuntimeStateDelta | undefined,
    language: "zh" | "en",
    authoritativeChapterNumber?: number,
    allowReapply?: boolean,
  ): Promise<RuntimeStateArtifacts | null> {
    if (!delta) return null;
    const safeDelta = authoritativeChapterNumber === undefined
      ? delta
      : this.normalizeRuntimeStateDeltaChapter(delta, authoritativeChapterNumber);
    return buildRuntimeStateArtifacts({
      bookDir,
      delta: safeDelta,
      language,
      allowReapply,
    });
  }

  private async resolveRuntimeStateArtifactsForOutput(
    bookDir: string,
    output: WriteChapterOutput,
    language: "zh" | "en",
  ): Promise<RuntimeStateArtifacts | null> {
    if (!output.runtimeStateDelta) return null;
    const safeDelta = this.normalizeRuntimeStateDeltaChapter(
      output.runtimeStateDelta,
      output.chapterNumber,
    );
    if (
      safeDelta === output.runtimeStateDelta
      && output.runtimeStateSnapshot
      && output.updatedChapterSummaries
      && output.updatedState
      && output.updatedHooks
    ) {
      return {
        snapshot: output.runtimeStateSnapshot,
        resolvedDelta: safeDelta,
        currentStateMarkdown: output.updatedState,
        hooksMarkdown: output.updatedHooks,
        chapterSummariesMarkdown: output.updatedChapterSummaries,
      };
    }

    return buildRuntimeStateArtifacts({
      bookDir,
      delta: safeDelta,
      language,
      // 结算步已按 allowReapply 语义放行；此处兜底重建是同一份结算产出的落盘渲染，
      // 语义必须一致（重写更早章节时这里若拦会把已结算的成果卡死在保存步）。
      allowReapply: true,
    });
  }

  private async appendChapterSummary(
    storyDir: string,
    summary: string,
    language: "zh" | "en",
  ): Promise<void> {
    const summaryPath = join(storyDir, "chapter_summaries.md");
    let existing = "";
    try {
      existing = await bookFs.readFile(summaryPath, "utf-8");
    } catch {
      // File doesn't exist yet — start with header
      existing = language === "en"
        ? "# Chapter Summaries\n\n| Chapter | Title | Characters | Key Events | State Changes | Hook Activity | Mood | Chapter Type |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n"
        : "# 章节摘要\n\n| 章节 | 标题 | 出场人物 | 关键事件 | 状态变化 | 伏笔动态 | 情绪基调 | 章节类型 |\n|------|------|----------|----------|----------|----------|----------|----------|\n";
    }

    // Extract only the data row(s) from the summary (skip header lines)
    const dataRows = summary
      .split("\n")
      .filter((line) =>
        line.startsWith("|")
        && !line.startsWith("| 章节")
        && !line.startsWith("| Chapter")
        && !line.startsWith("|--")
        && !line.startsWith("| ---"),
      )
      .join("\n");

    if (dataRows) {
      // Deduplicate: remove existing rows with the same chapter number before appending
      const newChapterNums = new Set(
        dataRows.split("\n")
          .map((line) => line.split("|")[1]?.trim())
          .filter((ch) => ch && /^\d+$/.test(ch)),
      );
      const deduped = existing
        .split("\n")
        .filter((line) => {
          if (!line.startsWith("|")) return true;
          const chNum = line.split("|")[1]?.trim();
          return !chNum || !newChapterNums.has(chNum);
        })
        .join("\n");
      await writeFile(summaryPath, `${deduped.trimEnd()}\n${dataRows}\n`, "utf-8");
    }
  }

}
