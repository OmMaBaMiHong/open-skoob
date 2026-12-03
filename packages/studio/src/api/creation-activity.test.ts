import {expect,it,vi} from "vitest";
const putFile=vi.hoisted(()=>vi.fn().mockResolvedValue(undefined));
vi.mock("@skoob/core",()=>({getBookPersistence:()=>({putFile})}));
import {createCreationActivity} from "./creation-activity.js";
it("publishes before completion and persists real per-chapter results and failure",async()=>{
 const broadcast=vi.fn();const activity=createCreationActivity("book","chapter_write-2","r2",broadcast);
 activity.report({stage:"writer",status:"done",message:"正文已生成"});
 activity.report({stage:"settler",status:"running",message:"正在结算"});
 expect(broadcast).toHaveBeenCalledTimes(2);
 expect(broadcast.mock.calls[1][1]).toMatchObject({bookId:"book",stepId:"chapter_write-2",requestId:"r2",revision:2,items:[{stage:"writer",status:"done"},{stage:"settler",status:"running"}]});
 activity.fail("状态结算校验失败"); await activity.flush();
 expect(putFile).toHaveBeenLastCalledWith("book",".runtime/creation-activity/chapter_write-2.json",expect.any(String));
 expect(JSON.parse(putFile.mock.calls.at(-1)![2]).items).toEqual([expect.objectContaining({stage:"writer",status:"done"}),expect.objectContaining({stage:"settler",status:"error",message:"状态结算校验失败"})]);
});

it("writes the next cumulative snapshot after a failed write and keeps the original chapter error", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    putFile.mockClear().mockRejectedValueOnce(new Error("storage unavailable"));
    const activity = createCreationActivity("book", "chapter_write-3", "retry", vi.fn());
    activity.report({ stage: "writer", status: "running", message: "正在写作" });
    activity.report({ stage: "writer", status: "done", message: "完成" });
    await activity.flush();
    expect(JSON.parse(putFile.mock.calls[1]![2])).toMatchObject({ revision: 2, items: [{ status: "done" }] });
    const chapterError = new Error("结算出错");
    putFile.mockRejectedValueOnce(new Error("storage still unavailable"));
    const execute = async () => {
      try { throw chapterError; }
      catch (error) { activity.fail(chapterError.message); await activity.flush(); throw error; }
    };
    await expect(execute()).rejects.toBe(chapterError);
    expect(warning).toHaveBeenCalledTimes(2);
  } finally { warning.mockRestore(); }
});
