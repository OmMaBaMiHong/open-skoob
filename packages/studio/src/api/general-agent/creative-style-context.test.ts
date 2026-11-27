import { expect, it, vi } from "vitest";
import type { readCreativeStyle } from "@skoob/core/db";
import { selectedCreativeStyles, selectedCreativeStyleGuidance } from "./creative-style-context.js";

const style = { assetId:"51",version:2,title:"复合风格",creationDomains:["general"],outputModalities:["text","image","video"],styleDimensions:["writing","visual"],
  consumption:{text:{guidance:"只供文字的句式规则"},image:{prompt:"只供图片的光影规则"},video:{prompt:"只供视频的运镜规则"}} };
const refs=[{assetId:"51",version:2}];

it("reads the exact authorized version and compiles only the requested output fragment", async()=>{
  const read=vi.fn(async()=>style) as unknown as typeof readCreativeStyle;
  const image=await selectedCreativeStyleGuidance("owner",[...refs,...refs],"image",read);
  expect(read).toHaveBeenCalledExactlyOnceWith("51",2,"owner");
  expect(image).toContain("只供图片的光影规则");expect(image).not.toContain("句式");expect(image).not.toContain("运镜");
});

it("does not treat a general text style or a video preview as an image style",async()=>{
  const read=vi.fn(async()=>({...style,outputModalities:["text"],consumption:{text:style.consumption.text},presentation:{media:[{type:"video",url:"https://example.test/demo.mp4"}]}})) as unknown as typeof readCreativeStyle;
  expect(await selectedCreativeStyleGuidance("owner",refs,"image",read)).toBe("");
  expect(await selectedCreativeStyles("owner",refs,"image",read)).toMatchObject([{applicable:false,outputModalities:["text"]}]);
});

it("preserves unreadable fixed-version errors for the Agent to correct before media submission",async()=>{
  const read=vi.fn(async()=>null) as typeof readCreativeStyle;
  await expect(selectedCreativeStyleGuidance("owner",refs,"video",read)).rejects.toMatchObject({code:"CREATIVE_STYLE_NOT_FOUND"});
});
