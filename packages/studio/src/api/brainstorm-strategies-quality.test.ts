import {expect,it,vi} from "vitest";
const m=vi.hoisted(()=>({assets:vi.fn()}));
vi.mock("@skoob/core/db",()=>({getCachedAssets:m.assets,getCachedContent:async()=>JSON.stringify({focus:"素材",hook:"方向",synopsisStyle:"清楚"})}));
import {loadStrategies} from "./brainstorm-strategies.js";
it("never activates a disabled asset merely because it exists in the registry",async()=>{
  m.assets.mockResolvedValue([{id:"disabled",title:"停用策略",visibility:"private",reviewStatus:"approved"}]);
  expect((await loadStrategies()).some(s=>s.id==="disabled")).toBe(false);
});
