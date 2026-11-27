import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useParams } from "react-router-dom";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { OpenBookPage } from "./OpenBookPage";
import { BookDetailPage } from "./BookDetailPage";
const {request,readBook}=vi.hoisted(()=>({request:vi.fn(),readBook:vi.fn()}));
vi.mock("../lib/api",async original=>({...await original<object>(),fetchJson:request,fetchBook:readBook}));
vi.mock("../lib/ui-shell",()=>({useUiShell:()=>"desktop"}));
vi.mock("../hooks/use-features",()=>({useFeatureAllowed:()=>false}));
let host:HTMLDivElement,root:Root;
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});request.mockReset();readBook.mockReset().mockReturnValue(new Promise(()=>{}));host=document.createElement("div");document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
function Workbench(){return <div data-workbench>{useParams().bookId}</div>;}
async function render(entry="/library/cloud%3Aoriginal/open"){await act(async()=>root.render(<MemoryRouter initialEntries={[entry]} future={{v7_startTransition:true,v7_relativeSplatPath:true}}><Routes><Route path="/library/:bookId/open" element={<OpenBookPage/>}/><Route path="/library/:bookId" element={<BookDetailPage/>}/><Route path="/workbench/:bookId" element={<Workbench/>}/></Routes></MemoryRouter>));}
it("waits for verified local preparation before mounting the existing workbench",async()=>{
 let finish!:(v:unknown)=>void;request.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));await render();
 expect(host.querySelector("[data-workbench]")).toBeNull();expect(host.querySelector('[role="status"]')).not.toBeNull();
 expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({bookId:"cloud:original"});
 await act(async()=>finish({bookId:"local-copy",creationMode:"guided"}));expect(host.querySelector("[data-workbench]")?.textContent).toBe("local-copy");
 expect(request).toHaveBeenCalledTimes(1);
});
it("keeps recoverable failures on the preparation screen and retries the same book",async()=>{
 request.mockRejectedValueOnce(new Error("云端暂时无法连接")).mockResolvedValueOnce({bookId:"original",creationMode:"guided"});await render();
 expect(host.querySelector('[role="alert"]')?.textContent).toBe("云端暂时无法连接");expect(host.querySelector("[data-workbench]")).toBeNull();
 await act(async()=>host.querySelector("button")!.click());expect(host.querySelector("[data-workbench]")?.textContent).toBe("original");
});
it("opens old cloud library links in the original workbench without loading file details",async()=>{
 request.mockResolvedValue({bookId:"original",creationMode:"guided"});await render("/library/cloud%3Aoriginal");
 expect(host.querySelector("[data-workbench]")?.textContent).toBe("original");expect(readBook).not.toHaveBeenCalled();
});
it("preserves explicit cover and chapter navigation",async()=>{
 await render("/library/cloud%3Aoriginal?tab=chapters&chapter=3");
 expect(request).not.toHaveBeenCalled();expect(readBook).toHaveBeenCalledWith("cloud:original");
});
