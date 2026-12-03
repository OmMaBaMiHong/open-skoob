import {join} from 'node:path';
import type {AgentContext} from './base.js';
import {WriterAgent, type WriteChapterOutput} from './writer.js';
import {StateValidatorAgent} from './state-validator.js';
import {getBookPersistence} from '../state/book-persistence.js';
import {readGenreProfile} from './rules-reader.js';
import { chapterSourceMaterials, chapterDigest, type ChapterCheckpoints } from '../creation-loop/chapter-checkpoints.js';
import { recordMemoryHookVersions } from '../db/memory-store.js';
import { saveChapterDraftArtifacts } from '../db/chapter-draft-store.js';
import { withLlmCallScope } from '../llm/call-log.js';
import { withChapterStageMaterials } from './chapter-stage-materials.js';
import { getAgentSync } from '../creation-loop/agent-sync-registry.js';
import { mergeWorkflowUsage } from '../workflow/usage.js';
import type {ChapterChanges} from './chapter-changes.js';
import {buildRuntimeStateArtifacts,saveRuntimeStateSnapshot} from '../state/runtime-state-store.js';
import {bookFs} from '../state/book-fs.js';

export interface CreationChapterSettlementRequest {bookId:string;chapterNumber:number;title:string;content:string;chapterIntent:string;generationRevision?:string;checkpoints?: ChapterCheckpoints;modelCheckpoints?:ChapterCheckpoints;assertActive?:()=>Promise<void>;profileCandidates?:ReadonlyArray<Record<string,unknown>>;recoveryAttempt?:number;repairGuidance?:string;changes?:ChapterChanges}

/** Default: project the already-paid response. Missing metadata never starts a model. */
export async function settleCreationChapter(context:AgentContext,request:CreationChapterSettlementRequest) {
  const persistence=getBookPersistence(),book=await persistence.loadBook(request.bookId);
  if(!book) throw new Error('保存失败：作品不存在');
  const bookDir=join(context.projectRoot,'books',request.bookId),writer=new WriterAgent(context);
  const prior=await request.checkpoints?.readCompleted<WriteChapterOutput>('settler');
  const priorValidation=await request.checkpoints?.readCompleted<{passed?:boolean}>('state-validator');
  const legacyState=Boolean(prior?.updatedState?.trim())&&!/状态卡未更新/.test(prior?.updatedState??'')&&priorValidation?.passed===true;
  const changes=request.changes;
  const warnings=[...(changes?.present ? changes.warnings : prior ? [] : changes?.warnings??['本章变化未返回；正文已保存，旧记录保持原样。'])];
  const priorRepair=!changes?.present&&prior ? await request.checkpoints?.readCompleted<{sourceDigest?:string;profileChanges?:WriteChapterOutput['profileChanges'];profileSyncError?:string}>('profile-repair') : undefined;
  const repaired=priorRepair&&!priorRepair.profileSyncError&&priorRepair.sourceDigest===chapterDigest({content:request.content,observation:prior?.observation??null,error:prior?.profileSyncError??'legacy-profile-result'}) ? priorRepair : undefined;
  const legacyProfiles=repaired?.profileChanges??prior?.profileChanges;
  const profileWarnings=[...(!changes?.present&&prior ? [] : changes?.profileWarnings??[])];
  const profileChanges=changes?.present ? changes.profileChanges : legacyProfiles??[];
  if(!changes?.present&&prior) {
    if(!legacyState) warnings.push('旧任务状态结算或校验未完成；保留正文和原记录，不自动付费重跑。');
    if(legacyProfiles===undefined) {const message='旧任务档案字段变化尚未补齐，原始付费结果已保留。';warnings.push(message);profileWarnings.push(message);}
    if(prior.profileSyncError&&!repaired) {warnings.push(prior.profileSyncError);profileWarnings.push(prior.profileSyncError);}
  }
  const output:WriteChapterOutput={...(prior??{}),chapterNumber:request.chapterNumber,title:request.title,content:request.content.replace(/^# .*\n/,'').trim(),wordCount:request.content.length,
    preWriteCheck:'',postSettlement:'',updatedState:prior?.updatedState??'',updatedLedger:prior?.updatedLedger??'',updatedHooks:prior?.updatedHooks??'',chapterSummary:prior?.chapterSummary??'',
    updatedSubplots:prior?.updatedSubplots??'',updatedEmotionalArcs:prior?.updatedEmotionalArcs??'',updatedCharacterMatrix:prior?.updatedCharacterMatrix??'',postWriteErrors:[],postWriteWarnings:[]};
  context.signal?.throwIfAborted();await request.assertActive?.();
  context.onExecutionProgress?.({stage:'save',status:'running',message:'正在保存正文与同次响应提供的章变化。'});
  const {profile}=await readGenreProfile(context.projectRoot,book.genre);
  const save=async()=>{
    let artifacts:Awaited<ReturnType<typeof buildRuntimeStateArtifacts>>|undefined;
    if(changes?.runtimeStateDelta) {
      try {artifacts=await buildRuntimeStateArtifacts({bookDir,delta:changes.runtimeStateDelta,language:book.language??'zh',allowReapply:true});}
      catch(error) {context.signal?.throwIfAborted();warnings.push(`本章状态变化暂未应用，原记录保留：${error instanceof Error?error.message:String(error)}`);}
    }
    // Prose is always saved. Incomplete metadata must not erase a ledger or truth file.
    await writer.saveChapter(bookDir,output,profile.numericalSystem,book.language,{skipStateFiles:!legacyState||Boolean(changes?.present)});
    if(artifacts) {
      const bundle:Record<string,string>={
        'story/current_state.md':artifacts.currentStateMarkdown,
        'story/pending_hooks.md':artifacts.hooksMarkdown,
        'story/chapter_summaries.md':artifacts.chapterSummariesMarkdown,
      };
      await saveChapterDraftArtifacts(request.bookId,request.chapterNumber,bundle);
      await Promise.all([
        bookFs.writeFile(join(bookDir,'story/current_state.md'),artifacts.currentStateMarkdown,'utf-8'),
        bookFs.writeFile(join(bookDir,'story/pending_hooks.md'),artifacts.hooksMarkdown,'utf-8'),
        bookFs.writeFile(join(bookDir,'story/chapter_summaries.md'),artifacts.chapterSummariesMarkdown,'utf-8'),
        saveRuntimeStateSnapshot(bookDir,artifacts.snapshot),
      ]);
      if (artifacts.snapshot.manifest.lastAppliedChapter === request.chapterNumber) {
        await recordMemoryHookVersions("book", request.bookId, request.chapterNumber, artifacts.snapshot.hooks.hooks);
      }
    } else if(legacyState&&!changes?.present) await writer.saveNewTruthFiles(bookDir,output,book.language);
  };
  // 草稿行机制(2026-10-29 老板裁决):结算渲染出的完整文件包先入 PG 草稿行,
  // 再无条件覆盖落盘。不做 before 比对、不做冲突检测——崩在任何一步,
  // 重试都是"读草稿行→整份重写",没有半新半旧(替代 commit-plan 检查点)。
  await save();
  context.onExecutionProgress?.({stage:'save',status:'done',message:warnings.length?'正文已保存；部分附带变化待补，原记录已保留。':'正文与本章变化已保存。'});
  return {settled:true,usage:{tokens:0,costUsd:0},validationUsage:undefined,profileChanges,profileSyncError:profileWarnings.length?profileWarnings.join('；'):undefined,warnings};
}

/** Retained for an explicit author-requested legacy settlement/review action only. */
export async function settleChapterOnAuthorRequest(context: AgentContext, request: CreationChapterSettlementRequest) {
  const { checkpoints,modelCheckpoints,assertActive,recoveryAttempt,repairGuidance,profileCandidates, ...input } = request;
  const persistence=getBookPersistence();
  const book=await persistence.loadBook(input.bookId);
  if (!book) throw new Error('结算失败：作品不存在');
  const bookDir=join(context.projectRoot,'books',input.bookId);
  const stageMaterials = checkpoints ? { projectRoot: context.projectRoot, genreId: book.genre, genre: await readGenreProfile(context.projectRoot, book.genre) } : undefined;
  const materials = checkpoints ? await chapterSourceMaterials(input.bookId, input.chapterNumber, checkpoints) : undefined;
  const [oldState,oldHooks]=materials ? [materials['story/current_state.md'], materials['story/pending_hooks.md']] : await Promise.all([
    persistence.readFile(input.bookId,'story/current_state.md'),persistence.readFile(input.bookId,'story/pending_hooks.md'),
  ]);
  const writer=new WriterAgent(context);
  const readProfiles:NonNullable<Parameters<WriterAgent['settleChapterState']>[0]['readProfiles']>=async entities=>
    getAgentSync()?.readProfilesForObservation(input.bookId,entities,{signal:context.signal,assertActive}) ?? [];
  context.onExecutionProgress?.({stage:"settler",status:"running",message:"正文已完成审校处理，正在提取本章状态变化、摘要与伏笔。"});
  const generateSettlement = async (): Promise<WriteChapterOutput> => {
    try {
      return await withLlmCallScope({ stage: "chapter.settle" }, () => withChapterStageMaterials(stageMaterials, () => writer.settleChapterState({...input,book,bookDir,allowReapply:true,modelCheckpoints,profileCandidates,
        readProfiles,
      })));
    } catch (error) {
      context.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      console.warn('[creation-loop] state extraction unavailable; preserving chapter prose', error);
      return { chapterNumber: input.chapterNumber, title: input.title, content: input.content,
        wordCount: input.content.length, preWriteCheck: '', postSettlement: '', updatedState: '',
        updatedLedger: '', updatedHooks: '', chapterSummary: '', updatedSubplots: '',
        updatedEmotionalArcs: '', updatedCharacterMatrix: '', postWriteErrors: [], postWriteWarnings: [],
        profileChanges:[],profileSyncError:error instanceof Error?error.message:String(error) };
    }
  };
  // 结算是智能体的记忆入账,不是闸门(2026-10-15 老板裁决):状态卡无效→正文照存、
  // 跳过状态入账并明示;校验 FAIL→只提示,不拦正文。
  const priorSettled=await checkpoints?.readCompleted<WriteChapterOutput>('settler');
  const settlementRecovery=priorSettled?.profileSyncError&&!priorSettled.updatedState?.trim()
    ? {recoveryAttempt:recoveryAttempt??1} : {};
  let settled = checkpoints ? (await checkpoints.stage("settler", { input, book, oldState: oldState ?? "", oldHooks: oldHooks ?? "", materials, stageMaterials,...settlementRecovery }, generateSettlement, undefined, value => value.workflowUsage)).value : await generateSettlement();
  const stateSettlement=settled;
  let repairUsage:WriteChapterOutput['workflowUsage'];
  if(checkpoints&&priorSettled&&(settled.profileChanges===undefined||settled.profileSyncError)&&!Object.keys(settlementRecovery).length) {
    const sourceDigest=chapterDigest({content:input.content,observation:settled.observation??null,error:settled.profileSyncError??'legacy-profile-result'});
    type Repair=Awaited<ReturnType<WriterAgent['repairChapterProfiles']>>&{sourceDigest:string};
    const previous=await checkpoints.readCompleted<Repair>('profile-repair');
    const repaired=previous?.sourceDigest===sourceDigest&&!previous.profileSyncError ? previous :
      (await checkpoints.stage('profile-repair',{sourceDigest,attempt:recoveryAttempt??1,guidance:repairGuidance??''},async()=>({
        ...await withLlmCallScope({stage:'chapter.profile-repair'},()=>writer.repairChapterProfiles({book,chapterNumber:input.chapterNumber,title:input.title,
          content:input.content,observation:settled.observation,error:settled.profileSyncError,guidance:repairGuidance,attempt:recoveryAttempt??1,
          modelCheckpoints,readProfiles})),sourceDigest,
      }),undefined,value=>value.workflowUsage)).value;
    if(repaired!==previous) repairUsage=repaired.workflowUsage;
    settled={...settled,observation:repaired.observation,profileChanges:repaired.profileChanges,profileSyncError:repaired.profileSyncError};
  }
  context.signal?.throwIfAborted();
  const settlementValid = Boolean(settled.updatedState?.trim()) && !/状态卡未更新/.test(settled.updatedState);
  if (settlementValid) {
    context.onExecutionProgress?.({stage:"settler",status:"done",message:"本章状态与伏笔更新已生成，尚待核对依据。"});
  } else {
    context.onExecutionProgress?.({stage:"settler",status:"skipped",message:"本章正文已生成；状态结算未完成，状态档案保持原样，可后续补齐。"});
  }
  context.onExecutionProgress?.({stage:"state-validator",status:settlementValid ? "running" : "skipped",message:settlementValid ? "正在对照正文核验状态与伏笔变化，防止无依据的剧情进入后续章节。" : "状态结算未完成，跳过核验（不影响正文）。"});
  const generateValidation = async () => {
    try {
      return await withLlmCallScope({ stage: "chapter.validate" }, () => new StateValidatorAgent(context).validate(input.content,input.chapterNumber,oldState ?? '',settled.updatedState,oldHooks ?? '',settled.updatedHooks,book.language));
    } catch (error) {
      context.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      console.warn('[creation-loop] state validation unavailable; preserving chapter prose', error);
      return { passed: false, unavailable:true, warnings: [{ category: 'unavailable', description: '状态核验暂不可用，正文照常保存，状态档案保持原样。' }] };
    }
  };
  const skipValidation = async () => ({ passed: true, warnings: [] });
  const priorValidation=await checkpoints?.readCompleted<{unavailable?:boolean;warnings?:ReadonlyArray<{category?:string}>}>('state-validator');
  const validationRecovery=priorValidation?.unavailable||priorValidation?.warnings?.some(w=>w.category==='unavailable')?{recoveryAttempt:recoveryAttempt??1}:{};
  const validation = settlementValid ? (checkpoints ? (await checkpoints.stage("state-validator", { content: input.content, chapterNumber: input.chapterNumber, oldState: oldState ?? "", oldHooks: oldHooks ?? "", settled:stateSettlement, language: book.language,...validationRecovery }, generateValidation, undefined, value => "workflowUsage" in value ? value.workflowUsage : undefined)).value : await generateValidation()) : await skipValidation();
  const stateCommitValid = settlementValid && validation.passed;
  if (!validation.passed) {
    context.onExecutionProgress?.({stage:"state-validator",status:"done",message:`状态核验未通过或未完成，正文将照常保存、状态档案保持原样：${validation.warnings.map(w=>w.description).join('；')}`});
  } else if (settlementValid) {
    context.onExecutionProgress?.({stage:"state-validator",status:"done",message:"状态与伏笔校验通过。"});
  }
  context.signal?.throwIfAborted();
  context.onExecutionProgress?.({stage:"save",status:"running",message:stateCommitValid ? "正在保存正文、章节索引及本章状态档案。" : "正在保存本章正文。"});
  const {profile}=stageMaterials?.genre ?? await readGenreProfile(context.projectRoot,book.genre);
  const save = async () => {
    await writer.saveChapter(bookDir,{...settled,content:input.content.replace(/^# .*\n/, '').trim()},profile.numericalSystem,book.language,{skipStateFiles:!stateCommitValid});
    if (stateCommitValid) await writer.saveNewTruthFiles(bookDir,settled,book.language);
  };
  // 草稿行机制(2026-10-29):直接渲染落盘,不再走 commit-plan 检查点(老板裁决)。
  await save();
  context.onExecutionProgress?.({stage:"save",status:"done",message:stateCommitValid ? "正文与状态档案已保存，正在完成章节收尾。" : "正文已保存；本次状态档案未更新，原档案已保留。"});
  return {settled:true,usage:mergeWorkflowUsage(settled.workflowUsage??{tokens:0,costUsd:0},repairUsage??{tokens:0,costUsd:0}),validationUsage:"workflowUsage" in validation ? validation.workflowUsage : undefined,
    observation:settled.observation,profileChanges:settled.profileChanges,profileSyncError:settled.profileSyncError};
}
