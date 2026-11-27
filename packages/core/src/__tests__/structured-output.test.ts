import { describe,expect,it,vi } from "vitest";
import { completeStructured,type StructuredCallFn } from "../llm/structured-output.js";

const parseSummary=(content: string) => {const value=JSON.parse(content);if(typeof value?.summary!=="string")throw new Error("summary must be a string");return value;};
const input={ stage: "source_analysis",model: "selected",systemPrompt: "JSON",userPrompt: "分析来源",parse: JSON.parse };
describe("shared structured output recovery",() => {
  it("continues a persisted partial JSON instead of regenerating its paid prefix",async () => {
    const call=vi.fn<StructuredCallFn>().mockResolvedValueOnce({content:'部分"}',finishReason:"stop"});
    const result=await completeStructured({...input,resumeContent:'{"summary":"未完',call});
    expect(result.output).toEqual({summary:"未完部分"});
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0]![0].at(-2)).toEqual({role:"assistant",content:'{"summary":"未完'});
    expect(call.mock.calls[0]![1].responseFormat).toBeUndefined();
  });
  it("accepts a fully persisted valid response without repeating model generation",async () => {
    const call=vi.fn<StructuredCallFn>(async()=>{throw new Error("must not regenerate");});
    expect((await completeStructured({...input,resumeContent:'{"summary":"完整已付费输出"}',call})).output).toEqual({summary:"完整已付费输出"});
    expect(call).not.toHaveBeenCalled();
  });
  it("preserves a 20000-character outline without adding a default size instruction or token cap",async () => {
    const outline="纲".repeat(20_000);
    const call=vi.fn<StructuredCallFn>(async () => ({ content: JSON.stringify({outline}),finishReason:"stop" }));
    const result=await completeStructured({ ...input,userPrompt:"输出两万字大纲",call });
    expect(result.output).toEqual({outline});
    expect(call.mock.calls[0]![0].at(-1)?.content).toBe("输出两万字大纲");
    expect(call.mock.calls[0]![1]).not.toHaveProperty("maxTokens");
  });
  it("passes an explicit output parameter unchanged through initial and continuation requests",async () => {
    const call=vi.fn<StructuredCallFn>().mockResolvedValueOnce({content:'{"summary":"未完',finishReason:"length"})
      .mockResolvedValueOnce({content:'部分"}',finishReason:"stop"});
    await completeStructured({...input,maxTokens:20_000,call});
    expect(call.mock.calls.map(([,options])=>options.maxTokens)).toEqual([20_000,20_000]);
  });
  it("requests an exact suffix without JSON-object mode and preserves the first fragment",async () => {
    const call=vi.fn<StructuredCallFn>(async (_messages,options) => options.responseFormat
      ? { content: '{"summary":"未完',finishReason: "length" }
      : { content: '部分"}',finishReason: "stop" });
    const result=await completeStructured({ ...input,call });
    expect(result.output).toEqual({ summary: "未完部分" });
    expect(call.mock.calls[0]![1].responseFormat).toEqual({ type: "json_object" });
    expect(call.mock.calls[1]![1].responseFormat).toBeUndefined();
  });
  it("does not accept an independently valid JSON object with the wrong schema",async () => {
    const call=vi.fn().mockResolvedValueOnce({ content: '{"summary":"未完',finishReason: "length" })
      .mockResolvedValueOnce({ content: '{"unrelated":"不能冒充结果"}',finishReason: "stop" })
      .mockResolvedValueOnce({ content: '{"summary":"完整修正"}',finishReason: "stop" });
    expect((await completeStructured({ ...input,parse:parseSummary,call })).output).toEqual({ summary: "完整修正" });
    expect(call.mock.calls[2]![1].responseFormat).toEqual({ type: "json_object" });
  });
  it.each(["stop","length"])("accepts a complete schema-valid object returned to a persisted-prefix continuation (%s)",async finishReason => {
    const prefix='{"summary":"已经付费保存的前半段';
    const response=Object.freeze({content:'{"summary":"已经付费保存的前半段与完整后半段","extra":"内部```围栏完整保留"}',finishReason});
    const call=vi.fn<StructuredCallFn>(async()=>{throw new Error("must not regenerate a complete schema-valid response");}).mockResolvedValueOnce(response);
    const result=await completeStructured({...input,parse:parseSummary,resumeContent:prefix,call});
    expect(result.output.summary).toBe("已经付费保存的前半段与完整后半段");
    expect(result.content).toBe(response.content);
    expect(result.outputChars).toBe(response.content.length);
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0]![0].at(-2)).toEqual({role:"assistant",content:prefix});
    expect(response.content).toContain("内部```围栏完整保留");
  });
  it.each(["stop","length"])("accepts a complete schema-valid object returned after a fresh truncated response (%s)",async finishReason => {
    const original=Object.freeze({content:'{"summary":"未完',finishReason:"length"});
    const full=Object.freeze({content:'{"summary":"完整对象"}',finishReason});
    const call=vi.fn<StructuredCallFn>(async()=>{throw new Error("must not regenerate a complete schema-valid response");}).mockResolvedValueOnce(original).mockResolvedValueOnce(full);
    const result=await completeStructured({...input,parse:parseSummary,call});
    expect(result.output).toEqual({summary:"完整对象"});
    expect(result.content).toBe(full.content);
    expect(call).toHaveBeenCalledTimes(2);
    // The caller's raw first response and the paid prefix sent back to the model survive unchanged.
    expect(original).toEqual({content:'{"summary":"未完',finishReason:"length"});
    expect(call.mock.calls[1]![0].at(-2)).toEqual({role:"assistant",content:original.content});
  });
  it("also accepts a complete schema-valid object returned while continuing a truncated format repair",async () => {
    const call=vi.fn<StructuredCallFn>().mockResolvedValueOnce({content:"invalid",finishReason:"stop"})
      .mockResolvedValueOnce({content:'{"summary":"修正未完',finishReason:"length"})
      .mockResolvedValueOnce({content:'{"summary":"修正完整对象"}',finishReason:"stop"})
      .mockResolvedValueOnce({content:'{"summary":"不应再次修正"}',finishReason:"stop"});
    const result=await completeStructured({...input,parse:parseSummary,call});
    expect(result.output).toEqual({summary:"修正完整对象"});
    expect(result.content).toBe('{"summary":"修正完整对象"}');
    expect(call).toHaveBeenCalledTimes(3);
    expect(call.mock.calls[2]![0].at(-2)).toEqual({role:"assistant",content:'{"summary":"修正未完'});
  });
  it("drops a response-format echo from the root object instead of rejecting a complete result",async () => {
    // deepseek-flash 在 JSON 模式下会回显 {"type":"json_object",...}；它不是业务字段，
    // strict schema 不该因此拒收整份已经完整的分集大纲（线上 screenplay-6 2026-10-18）。
    const call=vi.fn<StructuredCallFn>(async () => ({ content: '{"type":"json_object","summary":"完整"}',finishReason: "stop" }));
    const strict=(content: string) => { const value=JSON.parse(content);if("type" in value) throw new Error("Unrecognized key(s) in object: 'type'");return value; };
    expect((await completeStructured({ ...input,parse: strict,call })).output).toEqual({ summary: "完整" });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("continues a truncated repair instead of resending the whole object",async () => {
    // 修正输出也会撞上单次输出上限；续传补齐，而不是整段重发再截断。
    const call=vi.fn().mockResolvedValueOnce({ content: '{"summary":"未完',finishReason: "length" })
      .mockResolvedValueOnce({ content: '整',finishReason: "stop" })
      .mockResolvedValueOnce({ content: '{"summary":"修正',finishReason: "length" })
      .mockResolvedValueOnce({ content: '完整"}',finishReason: "stop" });
    expect((await completeStructured({ ...input,call })).output).toEqual({ summary: "修正完整" });
    expect(call.mock.calls[3]![1].responseFormat).toBeUndefined();
  });
  it("keeps the first validation error in the terminal message",async () => {
    let parses=0;
    const call=vi.fn<StructuredCallFn>(async () => ({ content: "invalid",finishReason: "stop" }));
    const parse=() => { parses+=1;throw new Error(parses===1 ? "最初错误" : "修正错误"); };
    await expect(completeStructured({ ...input,parse,call })).rejects.toThrow(/最初校验错误：最初错误/);
  });
  it("caps repairs and throws a terminal error instead of looping forever",async () => {
    // 修不好是确定性问题：非截断 1 段 + 2 次修正后必须停，不许无限循环烧 token。
    const call=vi.fn<StructuredCallFn>(async () => ({ content: "invalid",finishReason: "stop" }));
    await expect(completeStructured({ ...input,call })).rejects.toThrow(/连续 2 次自动修正/);
    expect(call).toHaveBeenCalledTimes(3);
    expect(call.mock.calls[2]![0].find(message => message.role==="assistant")?.content).toBe("invalid");
  });
  it("propagates the original provider failure while repairing",async () => {
    const error=new Error("余额不足"),call=vi.fn().mockResolvedValueOnce({ content: "invalid",finishReason: "stop" }).mockRejectedValueOnce(error);
    await expect(completeStructured({ ...input,call })).rejects.toBe(error);
    expect(call).toHaveBeenCalledTimes(2);
  });
  it("honors cancellation before another repair call",async () => {
    const controller=new AbortController(),error=new Error("用户取消"),call=vi.fn(async () => {
      controller.abort(error);return { content: "invalid",finishReason: "stop" };
    });
    await expect(completeStructured({ ...input,call,signal: controller.signal })).rejects.toBe(error);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
