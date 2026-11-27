import { beforeEach,describe,it,expect,vi } from "vitest";
const {query}=vi.hoisted(()=>({query:vi.fn()}));
vi.mock("../db/pool.js",()=>({queryStrict:query}));
import {getCachedAssets,loadAssetCache,invalidateAssetCache} from "../db/asset-cache.js";
beforeEach(()=>{query.mockReset();invalidateAssetCache();});
describe("shared asset cache applicability projection",()=>{
 it("retains typed multi-value metadata in the same cached asset without changing directory filters",async()=>{
   query.mockResolvedValueOnce([{id:"7",type:"genre",subtype:"",source:"builtin",slug:"science-cultivation",title:"科学修仙",creatorUserId:null,visibility:"public",reviewStatus:"approved",tags_col:[],summary:"",agentCount:0,outputModalities:["text"],styleDimensions:["narrative"],themeIds:["科学修仙","乡村"],visualFamilies:[]}]).mockResolvedValueOnce([]);
   await loadAssetCache();
   expect((await getCachedAssets({type:"genre",enabled:true}))[0]).toMatchObject({id:"7",outputModalities:["text"],styleDimensions:["narrative"],themeIds:["科学修仙","乡村"],visualFamilies:[]});
   expect(await getCachedAssets({type:"skill"})).toEqual([]);
   expect(query.mock.calls[0]![0]).toContain('output_modalities AS "outputModalities"');
 });
 it("defaults omitted or null classifications to empty arrays without guessing from display content",async()=>{
   query.mockResolvedValueOnce([{id:"8",type:"book",subtype:"",source:"user",visibility:"private",reviewStatus:"pending",tags_col:null,summary:"视频封面",outputModalities:null}]).mockResolvedValueOnce([]);
   expect((await getCachedAssets())[0]).toMatchObject({tags:[],outputModalities:[],styleDimensions:[],themeIds:[],visualFamilies:[]});
 });
});
