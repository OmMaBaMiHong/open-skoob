// @vitest-environment jsdom
import {act, useMemo} from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter, useNavigate, useLocation, type Location, type NavigateFunction} from 'react-router-dom';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {CreationDraftScope} from './CreationDraftScope';
import {GeneralAgentDraft} from '../lib/general-agent-draft';
vi.mock('../lib/auth-storage',()=>({readAuth:()=>({userId:'owner',token:'token'}),AUTH_CHANGED_EVENT:'auth'}));
vi.mock('../lib/general-agent-api',()=>({createGeneralSession:vi.fn(),sendGeneralMessage:vi.fn(),answerGeneralQuestion:vi.fn(),uploadGeneralAttachment:vi.fn()}));
const mounted:Array<{root:ReturnType<typeof createRoot>;host:HTMLDivElement}>=[];
let current:GeneralAgentDraft;
const selection={model:{service:'chosen',model:'model'},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[{kind:'book-team',id:'old-mother'}],creationStrategy:'fast' as const};
function Draft({id}:{id:string}) {
 const location=useLocation();
 current=useMemo(()=>new GeneralAgentDraft(null,localStorage,{key:`workbench:book-create:${id}`,retainSession:true,
   createSession:async()=>({sessionId:`session-${id}`}),submit:async()=>{throw new TypeError('receipt lost');}}),[id]);
 return <output>{location.state?.initialInput?.text}</output>;
}
function Page(){return <CreationDraftScope>{id=><Draft key={id} id={id}/>}</CreationDraftScope>}
async function mount(entry:string | Partial<Location>) {
 let location:Location, navigate:NavigateFunction;
 function Harness(){location=useLocation();navigate=useNavigate();return <Page/>;}
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);mounted.push({root,host});
 await act(async()=>root.render(<MemoryRouter initialEntries={[entry]}><Harness/></MemoryRouter>));
 return {get state(){return {location}},navigate: navigate!};
}
beforeEach(()=>{localStorage.clear();Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});});
afterEach(async()=>{for(const {root,host} of mounted.splice(0)){await act(async()=>root.unmount());host.remove();}});
it('keeps an uncertain send in its own entry while another idea starts fresh, including same-route navigation',async()=>{
 const router=await mount({pathname:'/workbench',state:{initialInput:{text:'旧母本二创',brainstormCardId:'old'}}});
 const original=current;const originalId=router.state.location.state.creationDraftId;
 original.setText('旧母本二创');original.setSelectionPresentation({agents:[],skills:[],caps:[{ref:{kind:'book-team',id:'old-mother'},label:'旧母本'}]});
 await expect(original.send(selection)).rejects.toThrow('receipt lost');const pending=original.getSnapshot().pending;
 await act(async()=>router.navigate('/workbench',{state:{initialInput:{text:'新脑洞写书',brainstormCardId:'new'}}}));
 expect(router.state.location.state.creationDraftId).not.toBe(originalId);
 expect(current.getSnapshot()).toMatchObject({text:'',pending:null,sessionId:null,selectionPresentation:null});
 expect(document.body.textContent).toContain('新脑洞写书');
 await act(async()=>router.navigate(-1));
 expect(current.getSnapshot()).toMatchObject({text:'旧母本二创',pending,phase:'uncertain'});
 expect(current.getSnapshot().selectionPresentation?.caps[0]?.label).toBe('旧母本');
 // A document reload restores only this history entry, including the exact receipt.
 await mount(router.state.location);
 expect(current.getSnapshot().pending).toEqual(pending);
});
it('isolates independent direct tabs and ignores the old shared workbench cache without deleting it',async()=>{
 const old=new GeneralAgentDraft(null,localStorage,{key:'workbench:book-create'});old.setText('旧共享草稿');
 const first=await mount('/workbench');current.setText('标签一草稿');
 const second=await mount('/workbench');
 expect(second.state.location.state.creationDraftId).not.toBe(first.state.location.state.creationDraftId);
 expect(current.getSnapshot().text).toBe('');
 expect(new GeneralAgentDraft(null,localStorage,{key:'workbench:book-create'}).getSnapshot().text).toBe('旧共享草稿');
 await mount(first.state.location);expect(current.getSnapshot().text).toBe('标签一草稿');
});
