// @vitest-environment jsdom
import {act} from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {useNovelReferenceRecommendations} from "./use-novel-reference-recommendations";
import {AUTH_CHANGED_EVENT} from "../lib/auth-storage";
const fixture=vi.hoisted(()=>({fetch:vi.fn()}));
vi.mock("../lib/api",()=>({fetchNovelReferenceRecommendations:fixture.fetch}));
it("discards previous-user responses immediately when identity changes and does not query outside fusion",async()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div"),root=createRoot(host);let resolveOld!:(data:unknown)=>void;
  fixture.fetch.mockImplementationOnce(()=>new Promise(resolve=>{resolveOld=resolve;})).mockResolvedValueOnce({sources:[{title:"当前用户的书"}]});
  function View({enabled}:{enabled:boolean}){const result=useNovelReferenceRecommendations(enabled,"session");return <div>{JSON.stringify(result.data)}</div>;}
  try {
    await act(async()=>root.render(<View enabled={false}/>));expect(fixture.fetch).not.toHaveBeenCalled();
    await act(async()=>root.render(<View enabled/>));const signal=fixture.fetch.mock.calls[0]![0] as AbortSignal;
    await act(async()=>window.dispatchEvent(new Event(AUTH_CHANGED_EVENT)));expect(signal.aborted).toBe(true);
    await act(async()=>resolveOld({sources:[{title:"上个用户的书"}]}));
    expect(host.textContent).toContain("当前用户的书");expect(host.textContent).not.toContain("上个用户");
  } finally {await act(async()=>root.unmount());vi.unstubAllGlobals();}
});
