import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it("emits one browser audio segment after a pause, with time for the start of speech", () => {
  const postMessage = vi.fn<(audio: ArrayBuffer, transfer: ArrayBuffer[]) => void>();
  class WorkletPort {
    port = { postMessage };
  }
  let startProcessor: (() => { process(inputs: Float32Array[][]): boolean }) | undefined;
  const worklet = resolve(import.meta.dirname, "../../../public/audio/companion-capture.js");
  runInNewContext(readFileSync(worklet, "utf8"), {
    AudioWorkletProcessor: WorkletPort,
    sampleRate: 16_000,
    registerProcessor(_name: string, Processor: new () => { process(inputs: Float32Array[][]): boolean }) {
      startProcessor = () => new Processor();
    },
  });

  const processor = startProcessor!();
  const frame = (amplitude: number) => [ [new Float32Array(128).fill(amplitude)] ];
  for (let index = 0; index < 100; index++) processor.process(frame(0));
  expect(postMessage).not.toHaveBeenCalled();
  for (let index = 0; index < 70; index++) processor.process(frame(0.1));
  for (let index = 0; index < 70; index++) processor.process(frame(0));
  expect(postMessage).not.toHaveBeenCalled();
  for (let index = 0; index < 20; index++) processor.process(frame(0));

  expect(postMessage).toHaveBeenCalledTimes(1);
  const audio = new Int16Array(postMessage.mock.calls[0]![0]);
  expect(audio.filter(sample => sample !== 0)).toHaveLength(70 * 128);
  expect(audio[0]).toBe(0);
  expect(processor.process(frame(0))).toBe(false);
});
