/**
 * Ported from oh-my-pi packages/ai/test/tool-call-loop-guard.test.ts and
 * packages/coding-agent/test/task/result-summary.test.ts at d49918fab2dba3986927f2d46721629ed0f3a02c.
 * Local additions cover meaningful intent parameters, explicit host results and scheduling.
 *
 * MIT License
 *
 * Copyright (c) 2025 Mario Zechner
 * Copyright (c) 2025-2026 Can Bölük
 * Copyright (c) 2026 Stencil Labs, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { describe, expect, test } from "vitest";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { ToolCallLoopGuard } from "../agent/interaction/tool-call-loop-guard.js";
import { formatResultOutputFallback, formatTaskResultSummary } from "../agent/interaction/result-summary.js";
import { createToolScheduler } from "../agent/interaction/tool-scheduler.js";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

describe("ToolCallLoopGuard", () => {
	test("detects the fifth consecutive identical tool call", () => {
		const guard = new ToolCallLoopGuard({ threshold: 5, exemptTools: ["job", "irc"] });
		let detection = null;
		for (let index = 0; index < 5; index++) {
			const toolCallId = `call-${index}`;
			detection = guard.recordTurn({
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "pytest -q", timeout: 120 } },
					],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId,
						toolName: "bash",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			});
		}

		expect(detection).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 5,
			resultSummary: "1263 passed, 4 skipped",
			argumentsSummary: '{"command":"pytest -q","timeout":120}',
		});
	});

	test("canonicalizes argument key order with stable ordinary i fields", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "first", name: "read", arguments: { path: "a.ts", i: "same" } },
					],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "first",
						toolName: "read",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "second",
							name: "read",
							arguments: { i: "same", path: "a.ts" },
						},
					],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "second",
						toolName: "read",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toMatchObject({ toolName: "read", count: 2 });
	});

	test("resets the consecutive count on a different call", () => {
		const guard = new ToolCallLoopGuard({ threshold: 3, exemptTools: [] });
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "first", name: "bash", arguments: { command: "pytest -q" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "first",
						toolName: "bash",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "second", name: "read", arguments: { path: "src/index.ts" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "second",
						toolName: "read",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "third", name: "bash", arguments: { command: "pytest -q" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "third",
						toolName: "bash",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
	});

	test("ignores exempt polling tools", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: ["job"] });
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "first", name: "job", arguments: { poll: ["abc"] } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "first",
						toolName: "job",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "second", name: "job", arguments: { poll: ["abc"] } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "second",
						toolName: "job",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
	});
});

describe('Skoob guard boundaries', () => {
  const turn = (args: Record<string, unknown>) => ({
    message: {
      role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'read', arguments: args }],
      api: 'openai-responses', provider: 'openai', model: 'test', usage: zeroUsage,
      stopReason: 'toolUse', timestamp: 0,
    } satisfies AssistantMessage,
    toolResults: [],
  });
  test.each(['i', '__intent'])('preserves meaningful %s parameters, including nested fields', (field) => {
    const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
    expect(guard.recordTurn(turn({ nested: [{ [field]: 1 }] }))).toBeNull();
    expect(guard.recordTurn(turn({ nested: [{ [field]: 2 }] }))).toBeNull();
  });
  test('preserves an own __proto__ JSON argument instead of treating it as an object setter', () => {
    const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
    expect(guard.recordTurn(turn(JSON.parse('{"__proto__":1}')))).toBeNull();
    expect(guard.recordTurn(turn(JSON.parse('{"__proto__":2}')))).toBeNull();
  });
  test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid threshold %s', (threshold) => {
    expect(() => new ToolCallLoopGuard({ threshold, exemptTools: [] })).toThrow(RangeError);
  });
  test('reports only once at the threshold, preserving upstream advisory behavior', () => {
    const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
    expect(guard.recordTurn(turn({ path: 'a' }))).toBeNull();
    expect(guard.recordTurn(turn({ path: 'a' }))).toMatchObject({ count: 2 });
    expect(guard.recordTurn(turn({ path: 'a' }))).toBeNull();
  });
});

describe('explicit result summary', () => {
  const result = (output: string, persistentRef?: string) => ({
    status: 'completed' as const, output, stderr: '', requests: 2, persistentRef,
  });
  test('inlines short output and does not mutate the raw result', () => {
    const input = Object.freeze(result(' done '));
    expect(formatTaskResultSummary(input)).toMatchObject({ status: 'completed', preview: 'done', truncated: false });
    expect(input.output).toBe(' done ');
  });
  test('falls back to stderr or the real request count', () => {
    expect(formatResultOutputFallback({ output: '', stderr: ' failure ', requests: 2 })).toBe('failure');
    expect(formatResultOutputFallback(result(''))).toBe('(no output) after 2 req');
    expect(formatResultOutputFallback({ output: '', stderr: '', requests: 0 })).toBe('(no output)');
  });
  test.each(['failed', 'cancelled', 'partial'] as const)('preserves explicit %s and errors', (status) => {
    expect(formatTaskResultSummary({ ...result('partial evidence'), status, error: 'stopped' }))
      .toMatchObject({ status, error: 'stopped', preview: 'partial evidence' });
  });
  test('previews a pretty-printed structured yield past its opening brace', () => {
    const report = '# Port table\n\n| tool | file |\n|---|---|\n'.repeat(400);
    const output = JSON.stringify({ summary: 'Audit of 37 tools', report }, null, 2);
    const summary = formatTaskResultSummary(result(output, 'receipt://Scout'));
    expect(summary.persistentRef).toBe('receipt://Scout');
    expect(summary.truncated).toBe(true);
    expect(summary.preview).toContain('"summary": "Audit of 37 tools"');
    expect(summary.preview.length).toBeGreaterThan(2000);
    expect(summary.preview.length).toBeLessThanOrEqual(5000);
  });
  test('keeps a markdown preview on a line boundary when one is in range', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `- item ${i} ${'x'.repeat(20)}`);
    const summary = formatTaskResultSummary(result(lines.join('\n'), 'receipt://Scout'));
    expect(summary.preview.endsWith('\n')).toBe(false);
    expect(lines).toContain(summary.preview.split('\n').at(-1));
  });
  test.each([undefined, '', '   '])('keeps full output without a usable durable reference (%s)', (ref) => {
    const output = 'x'.repeat(6000);
    expect(formatTaskResultSummary(result(output, ref))).toMatchObject({ preview: output, truncated: false });
  });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('tool scheduler', () => {
  test('overlaps at most two shared calls and enforces both sides of an exclusive barrier', async () => {
    const scheduler = createToolScheduler();
    const gates = Array.from({ length: 5 }, () => deferred());
    const started = Array.from({ length: 5 }, () => deferred());
    const order: number[] = [];
    const modes = ['shared', 'shared', 'shared', 'exclusive', 'shared'] as const;
    const jobs = modes.map((mode, index) => scheduler.run(mode, async () => {
      order.push(index); started[index]!.resolve(); await gates[index]!.promise; return index;
    }));
    await Promise.all([started[0]!.promise, started[1]!.promise]);
    expect(order).toEqual([0, 1]);
    gates[0]!.resolve(); await started[2]!.promise;
    expect(order).toEqual([0, 1, 2]);
    gates[1]!.resolve(); await jobs[1];
    expect(order).toEqual([0, 1, 2]);
    gates[2]!.resolve(); await started[3]!.promise;
    expect(order).toEqual([0, 1, 2, 3]);
    gates[3]!.resolve(); await started[4]!.promise;
    gates[4]!.resolve();
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4]);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });
  test('defaults to exclusive and retains other results after rejection', async () => {
    const scheduler = createToolScheduler();
    const first = deferred(); const started = deferred(); const order: number[] = [];
    const a = scheduler.run(undefined, async () => { order.push(1); started.resolve(); await first.promise; throw new Error('failed'); });
    const b = scheduler.run('shared', async () => { order.push(2); return 'kept'; });
    const results = Promise.allSettled([a, b]);
    await started.promise; expect(order).toEqual([1]);
    first.resolve();
    expect(await results).toEqual([{ status: 'rejected', reason: new Error('failed') }, { status: 'fulfilled', value: 'kept' }]);
    expect(order).toEqual([1, 2]);
  });
  test('cancellation stops queued work while active work drains with the original signal', async () => {
    const scheduler = createToolScheduler(); const controller = new AbortController();
    const gate = deferred(); const started = deferred(); let calls = 0;
    const a = scheduler.run('exclusive', async (signal) => {
      expect(signal).toBe(controller.signal); calls++; started.resolve(); await gate.promise; return 'drained';
    }, controller.signal);
    const b = scheduler.run('shared', async () => { calls++; return 'unexpected'; }, controller.signal);
    const settled = Promise.allSettled([a, b]);
    await started.promise; controller.abort();
    await expect(b).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1); gate.resolve();
    expect((await settled)[0]).toEqual({ status: 'fulfilled', value: 'drained' });
    expect(await scheduler.run(undefined, async () => 'next')).toBe('next');
  });
  test('never starts a pre-aborted job', async () => {
    const controller = new AbortController(); controller.abort(); let calls = 0;
    await expect(createToolScheduler().run('shared', async () => { calls++; }, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(0);
  });
  test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid concurrency %s', (concurrency) => {
    expect(() => createToolScheduler(concurrency)).toThrow(RangeError);
  });
});

describe("ToolCallLoopGuard multi-call turns", () => {
	let nextId = 0;

	function toolCall(name: string, args: Record<string, unknown>): ToolCall {
		return { type: "toolCall", id: `tc_${nextId++}`, name, arguments: args };
	}

	function turn(calls: ToolCall[], toolResults: ToolResultMessage[] = []) {
		const message = {
			role: "assistant",
			content: calls,
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			usage: zeroUsage,
			stopReason: "toolUse",
			timestamp: Date.now(),
		} satisfies AssistantMessage;
		return { message, toolResults };
	}

	test("counts consecutive identical multi-call batches toward the threshold", () => {
		const guard = new ToolCallLoopGuard({ threshold: 3, exemptTools: [] });
		const batch = () => [toolCall("bash", { command: "echo a" }), toolCall("read", { path: "a.ts" })];
		expect(guard.recordTurn(turn(batch()))).toBeNull();
		expect(guard.recordTurn(turn(batch()))).toBeNull();
		expect(guard.recordTurn(turn(batch()))).toMatchObject({ toolName: "bash", count: 3 });
	});

	test("resets on a turn with no tool calls", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		const batch = () => [toolCall("bash", { command: "echo a" }), toolCall("read", { path: "a.ts" })];
		expect(guard.recordTurn(turn(batch()))).toBeNull();
		expect(guard.recordTurn(turn([]))).toBeNull();
		expect(guard.recordTurn(turn(batch()))).toBeNull();
	});

	test("resets when every call in a multi-call turn is exempt", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: ["read"] });
		const batch = () => [toolCall("bash", { command: "echo a" }), toolCall("read", { path: "a.ts" })];
		expect(guard.recordTurn(turn(batch()))).toBeNull();
		expect(
			guard.recordTurn(turn([toolCall("read", { path: "x.ts" }), toolCall("read", { path: "y.ts" })])),
		).toBeNull();
		expect(guard.recordTurn(turn(batch()))).toBeNull();
	});

	test("counts a mixed batch and reports the first non-exempt call", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: ["read"] });
		const mixed = () => [toolCall("read", { path: "a.ts" }), toolCall("bash", { command: "echo a" })];
		expect(guard.recordTurn(turn(mixed()))).toBeNull();

		const repeated = mixed();
		expect(
			guard.recordTurn(
				turn(repeated, [
					{
						role: "toolResult",
						toolCallId: repeated[0]!.id,
						toolName: "read",
						content: [{ type: "text", text: "file contents" }],
						isError: false,
						timestamp: Date.now(),
					},
					{
						role: "toolResult",
						toolCallId: repeated[1]!.id,
						toolName: "bash",
						content: [{ type: "text", text: "command output" }],
						isError: false,
						timestamp: Date.now(),
					},
				]),
			),
		).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 2,
			resultSummary: "command output",
			argumentsSummary: '{"command":"echo a"}',
		});
	});

	test("treats reordered parallel calls as the same batch", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		expect(
			guard.recordTurn(turn([toolCall("bash", { command: "echo a" }), toolCall("read", { path: "a.ts" })])),
		).toBeNull();
		expect(
			guard.recordTurn(turn([toolCall("read", { path: "a.ts" }), toolCall("bash", { command: "echo a" })])),
		).toMatchObject({ count: 2 });
	});

	test("does not count alternating distinct batches", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		const a = () => [toolCall("bash", { command: "echo a" }), toolCall("read", { path: "a.ts" })];
		const b = () => [toolCall("bash", { command: "echo b" })];
		expect(guard.recordTurn(turn(a()))).toBeNull();
		expect(guard.recordTurn(turn(b()))).toBeNull();
		expect(guard.recordTurn(turn(a()))).toBeNull();
		expect(guard.recordTurn(turn(b()))).toBeNull();
	});
});
