import {expect,it} from "vitest";
import {novelItem} from "../hotboard/sources/fiction/template.js";
it("keeps structured ratings separate from ranking and never invents rating counts",()=>{
  const item=novelItem({id:"b",title:"书",url:"https://example.com",rating:9.2} as never);
  expect(item.meta).toMatchObject({rating:9.2});expect(item.meta?.ratingCount).toBeUndefined();
});
