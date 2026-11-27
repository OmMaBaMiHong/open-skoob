import { resolveBookProfileUid, agentProfileExtra, observeExecutionSpan, ProfileReadCache, profileReadCache, profileDataSourceNamespace, invalidateProfileReads, type ProfileCacheScope, type AgentGraphSync, type AgentSyncExecution, type AgentCard } from '@skoob/core';
import { getAgent, listBookCast, readBookAgentProfiles, upsertAndBindBookProfile, agentUid, type AgentRecord } from '@skoob/core/db';
import type { TianyanEngine } from '@skoob/tianyan';
import { projectAgentRecordToGraph } from './agent-profile-projection.js';

type GraphBuilder=TianyanEngine['graphBuilder'];
type Context={graphId?:string;graph?:GraphBuilder};
const graphSources=new WeakMap<object,string>();
let graphSourceSequence=0;
function graphSource(graph:object):string{let value=graphSources.get(graph);if(!value){value=`graph-client:${++graphSourceSequence}`;graphSources.set(graph,value);}return value;}

/** One book batch owns its configuration and exact reads; PG and graph effects remain individually recoverable. */
export function createBookAgentSync(options:{
  load:(bookId:string)=>Promise<Context>;
  linkPrototype?:(bookId:string,uid:string,prototype:string)=>Promise<unknown>;
  onSaved?:(event:{bookId:string;uid:string;identityMs:number;pgMs:number;graphMs:number})=>void;
  store?:{read:typeof readBookAgentProfiles;get:typeof getAgent;list:typeof listBookCast;save:typeof upsertAndBindBookProfile};
  cache?:ProfileReadCache;
  /** Stable deployment + PG/graph/object-store datasource identity, supplied after existing configuration checks. */
  namespace?:string;
}):AgentGraphSync {
  const store=options.store ?? {read:readBookAgentProfiles,get:getAgent,list:listBookCast,save:upsertAndBindBookProfile};
  const cache=options.cache??profileReadCache;
  const namespace=options.namespace??profileDataSourceNamespace();
  const active=async(execution:AgentSyncExecution)=>{execution.signal?.throwIfAborted();await execution.assertActive?.();execution.signal?.throwIfAborted();};
  const fact=async(execution:AgentSyncExecution,key:string,value:unknown)=>execution.checkpoints?.appendFact?.(key,value);
  const create=(load:typeof options.load,batch?:ProfileReadCache):AgentGraphSync=>{
    const revisions=new Map<string,string>();
    const read=async<T>(scope:ProfileCacheScope,key:string,loader:()=>Promise<T>,fresh=false):Promise<T>=>{
      const scopeKey=JSON.stringify(scope),revision=cache.revision(scope);
      if(batch&&revisions.get(scopeKey)!==revision){batch.invalidate({bookId:scope.bookId,projection:scope.projection});revisions.set(scopeKey,revision);}
      const fromProcess=()=>cache.read(scope,key,loader,{fresh});
      return batch&&cache.reusable&&!cache.usesShared?batch.read(scope,key,fromProcess,{fresh}):fromProcess();
    };
    const targets=async(scope:ProfileCacheScope,items:{agentUids?:ReadonlyArray<string>;entityUids?:ReadonlyArray<string>;names?:ReadonlyArray<string>},loader:(missing:typeof items)=>Promise<ReadonlyArray<Record<string,unknown>>>,fresh=false)=>{
      const tokens=[...(items.agentUids??[]).map(value=>JSON.stringify(['uid',value])),...(items.entityUids??[]).map(value=>JSON.stringify(['entity',value])),...(items.names??[]).map(value=>JSON.stringify(['name',value]))];
      const load=async(missing:string[])=>{
        const decoded=missing.map(token=>JSON.parse(token) as [string,string]);
        const select=(type:string)=>decoded.filter(([kind])=>kind===type).map(([,value])=>value);
        const rows=await loader({agentUids:select('uid'),entityUids:select('entity'),names:select('name')});
        return new Map(missing.map(token=>{const [kind,value]=JSON.parse(token) as [string,string];return [token,rows.filter(row=>String(kind==='uid'?row.uid:kind==='entity'?row.entityUid??row.entity_uid??row.nodeId:row.name)===value)];}));
      };
      const scopeKey=JSON.stringify(scope),revision=cache.revision(scope);
      if(batch&&revisions.get(scopeKey)!==revision){batch.invalidate({bookId:scope.bookId,projection:scope.projection});revisions.set(scopeKey,revision);}
      const processRead=async(missing:string[])=>new Map((await cache.readMany(scope,missing,load,{fresh})).map((rows,index)=>[missing[index]!,rows]));
      const grouped=batch&&cache.reusable&&!cache.usesShared?await batch.readMany(scope,tokens,processRead,{fresh}):await cache.readMany(scope,tokens,load,{fresh});
      return [...new Map(grouped.flat().map(row=>[String(row.uid??row.entityUid??row.entity_uid??row.nodeId??row.name),row])).values()];
    };
    return {
    cacheScope:async({bookId,...execution})=>{await active(execution);const {graphId,graph}=await load(bookId);await active(execution);return JSON.stringify([namespace,graphId??'',options.namespace?'':graph?graphSource(graph):'']);},
    forBatch:async({bookId,...execution})=>{
      await active(execution);
      let context:Promise<Context>|undefined;
      return create(async id=>{
        if(id!==bookId) throw new Error('档案同步批次与当前作品不一致');
        context??=load(bookId);return context;
      },new ProfileReadCache({subscribe:false}));
    },
    listIdentities:async({bookId,...execution})=>{
      await active(execution);const {graphId,graph}=await load(bookId);await active(execution);
      const rows=graphId&&graph ? await read({namespace:options.namespace??`${namespace}:${graphSource(graph)}`,bookId,graphId,projection:'graph'},'identities',()=>observeExecutionSpan('profile.identity-directory',{bookId},()=>graph.listAgentIdentities({graphId})),execution.fresh) : [];
      await active(execution);return rows as unknown as Record<string,unknown>[];
    },
    listProfiles:async({bookId,...execution})=>{
      await active(execution);const {graphId,graph}=await load(bookId);await active(execution);
      const rows=graphId&&graph ? await read({namespace:options.namespace??`${namespace}:${graphSource(graph)}`,bookId,graphId,projection:'graph'},'profiles',()=>graph.listAgentProfiles({graphId}),execution.fresh) : [];
      await active(execution);return rows as unknown as Record<string,unknown>[];
    },
    readProfilesByIdentity:async({bookId,agentUids,entityUids,names,...execution})=>{
      if(!agentUids?.length&&!entityUids?.length&&!names?.length) return [];
      await active(execution);const {graphId,graph}=await load(bookId);await active(execution);
      const rows=graphId&&graph ? await targets({namespace:options.namespace??`${namespace}:${graphSource(graph)}`,bookId,graphId,projection:'graph'},{agentUids,entityUids,names},async missing=>observeExecutionSpan('profile.graph-read',{bookId,targets:(missing.agentUids?.length??0)+(missing.entityUids?.length??0)+(missing.names?.length??0)},()=>graph.readAgentProfiles({graphId,agentUids:missing.agentUids?.length?missing.agentUids:undefined,entityUids:missing.entityUids?.length?missing.entityUids:undefined,names:missing.names?.length?missing.names:undefined})) as unknown as Promise<ReadonlyArray<Record<string,unknown>>>,execution.fresh) : [];
      await active(execution);return rows as unknown as Record<string,unknown>[];
    },
    listBoundProfiles:async({bookId,agentUids,names,...execution})=>{
      await active(execution);
      const {graphId}=await load(bookId);await active(execution);
      const scope:ProfileCacheScope={namespace,bookId,graphId:`${graphId??''}:bound`,projection:'pg'};
      const records=agentUids!==undefined||names!==undefined
        ? await targets(scope,{agentUids,names},missing=>store.read(bookId,{uids:missing.agentUids,names:missing.names,boundOnly:true,...(execution.fresh?{fresh:true}:{})}) as unknown as Promise<Record<string,unknown>[]>,execution.fresh)
        : await read(scope,'cast',()=>store.list(bookId,'cast'),execution.fresh);
      await active(execution);
      return records.filter(r=>r.origin===`book:${bookId}`) as unknown as Record<string,unknown>[];
    },
    readRegisteredProfiles:async({bookId,agentUids,names,...execution})=>{
      await active(execution);
      const {graphId}=await load(bookId);await active(execution);
      const records=await targets({namespace,bookId,graphId:`${graphId??''}:registered`,projection:'pg'},{agentUids,names},missing=>observeExecutionSpan('profile.pg-read',{bookId,targets:(missing.agentUids?.length??0)+(missing.names?.length??0)},()=>store.read(bookId,{uids:missing.agentUids,names:missing.names,...(execution.fresh?{fresh:true}:{})})) as unknown as Promise<Record<string,unknown>[]>,execution.fresh);
      await active(execution);
      return records as unknown as Record<string,unknown>[];
    },
    writeProfile:async({bookId,name,card,...execution})=>{
      await active(execution);
      const start=performance.now();
      const {graphId,graph}=await load(bookId);await active(execution);
      let previous=card.uid ? await store.get(card.uid) : null;
      await active(execution);
      const graphProfiles=card.uid&&!previous&&graphId&&graph ? await graph.readAgentProfiles({graphId,agentUids:[card.uid]}) : [];
      await active(execution);
      const uid=await resolveBookProfileUid({bookId,uid:card.uid,graphProfiles:graphProfiles as unknown as Record<string,unknown>[],readAgent:async()=>previous});
      if(card.uid&&!uid) throw new Error('智能体身份未登记，保留原档案，先核对所属作品');
      const resolvedUid=uid ?? agentUid(`book:${bookId}`,name);
      previous??=await store.get(resolvedUid);
      if(previous&&previous.origin!==`book:${bookId}`) throw new Error('智能体身份与当前作品不一致');
      const identityAt=performance.now();
      await fact(execution,`profile-write-intent:${resolvedUid}`,{bookId,uid:resolvedUid,status:'prepared',before:previous,card});
      await active(execution);
      const metadata=agentProfileExtra(card);
      let record:AgentRecord;
      try {
        const bound=previous&&profileMatchesCard(previous,card) ? await store.read(bookId,{uids:[resolvedUid],boundOnly:true,fresh:true}) : [];
        await active(execution);
        record=previous&&bound.some(item=>item.uid===resolvedUid) ? previous : await observeExecutionSpan('profile.pg-and-binding',{bookId,uid:resolvedUid},()=>store.save({bookId,uid:resolvedUid,name,origin:`book:${bookId}`,assertActive:()=>active(execution),
          agentType:card.type,tier:card.tier,plotWeight:card.plot_weight,persona:card.persona,bio:card.bio,
          appearance:card.appearance,goal:card.goal,conflict:card.conflict,abilities:card.abilities,
          relationships:card.relationships,growth:card.growth,flowTags:card.flow_tags,
          kind:typeof card.kind==='string'?card.kind:undefined,profileExtra:metadata,
          fieldStates:object(card.fieldStates),sourceAssetRefs:Array.isArray(card.sourceAssetRefs)?card.sourceAssetRefs:undefined,
          sourceRevision:typeof card.sourceRevision==='string'?card.sourceRevision:undefined,graphId}));
      } catch(error) {
        invalidateProfileReads({bookId,uid:resolvedUid,projection:'pg'});
        await fact(execution,`profile-pg:${resolvedUid}`,{bookId,uid:resolvedUid,status:'unknown'});throw error;
      }
      invalidateProfileReads({bookId,uid:record.uid,projection:'pg'});
      await fact(execution,`profile-pg:${record.uid}`,{bookId,uid:record.uid,status:'applied',record});
      await active(execution);
      const pgAt=performance.now();
      if(graphId&&graph) {
        try {await observeExecutionSpan('profile.graph-write',{bookId,uid:record.uid},()=>graph.writeAgentProfileToGraph(graphId,{...projectAgentRecordToGraph(record),signal:execution.signal,assertActive:execution.assertActive}));}
        catch(error) {invalidateProfileReads({bookId,uid:record.uid,projection:'graph'});await fact(execution,`profile-graph:${record.uid}`,{bookId,uid:record.uid,status:'unknown'});throw error;}
        invalidateProfileReads({bookId,uid:record.uid,projection:'graph'});
        await fact(execution,`profile-graph:${record.uid}`,{bookId,uid:record.uid,status:'applied',graphId});
        await active(execution);
      }
      const prototype=typeof card.prototype==='string'?card.prototype:'';
      if(prototype&&options.linkPrototype) {await active(execution);await observeExecutionSpan('profile.prototype',{bookId,uid:record.uid},()=>options.linkPrototype!(bookId,record.uid,prototype));await fact(execution,`profile-prototype:${record.uid}`,{bookId,uid:record.uid,prototype,status:'applied'});await active(execution);}
      options.onSaved?.({bookId,uid:record.uid,identityMs:identityAt-start,pgMs:pgAt-identityAt,graphMs:performance.now()-pgAt});
      return {uid:record.uid};
    },
    writeBelongsTo:async({bookId,parentName,childName,...execution})=>{
      await active(execution);const {graphId,graph}=await load(bookId);await active(execution);
      if(!graphId||!graph) return;
      await graph.writeBelongsToEdge(graphId,parentName,childName,{signal:execution.signal,assertActive:execution.assertActive});
      invalidateProfileReads({bookId,projection:'graph'});
      await fact(execution,`profile-belongs-to:${parentName}:${childName}`,{bookId,graphId,parentName,childName,status:'applied'});
      await active(execution);
    },
    };
  };
  return create(options.load);
}
function object(value:unknown):Record<string,unknown>|undefined {return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;}
function profileMatchesCard(record:AgentRecord,card:AgentCard):boolean {
  const pairs:ReadonlyArray<readonly [unknown,unknown]>=[
    [card.name,record.name],[card.kind,record.kind],[card.type,record.agentType],[card.tier,record.tier],
    [card.plot_weight,record.plotWeight],[card.persona,record.persona],[card.bio,record.bio],
    [card.appearance,record.appearance],[card.goal,record.goal],[card.conflict,record.conflict],
    [card.abilities,record.abilities],[card.relationships,record.relationships],[card.growth,record.growth],
    [card.flow_tags,record.flowTags],
  ];
  return pairs.every(([input,current])=>input===undefined||input===''||Array.isArray(input)&&input.length===0||JSON.stringify(input)===JSON.stringify(current))
    && Object.entries(agentProfileExtra(card)).every(([key,value])=>JSON.stringify(record.profileExtra?.[key])===JSON.stringify(value))
    && Object.entries(object(card.fieldStates)??{}).every(([key,value])=>JSON.stringify(record.fieldStates?.[key])===JSON.stringify(value))
    && (!Array.isArray(card.sourceAssetRefs)||card.sourceAssetRefs.every(ref=>(record.sourceAssetRefs??[]).some(current=>JSON.stringify(current)===JSON.stringify(ref))))
    && (!(typeof card.sourceRevision==='string'&&card.sourceRevision)||card.sourceRevision===record.sourceRevision);
}
