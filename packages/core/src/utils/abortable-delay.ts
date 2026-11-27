/**
 * 可中断延时:退避等待期间收到 abort 立即抛出,不再空等到期。
 *
 * 死循环护栏依赖它——无论是 LLM 瞬时错误的重试退避,还是编排推进
 * (creation-loop advance)每轮之间的让步,都必须能被上层 AbortSignal
 * 立刻打断,否则「取消」只会在下一次超时后才生效。
 *
 * @param delayMs 等待毫秒数(0 表示只让出一次事件循环)。
 * @param signal  可选中断信号;已 aborted 时同步抛出 `signal.reason`。
 */
export async function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delayMs));
    return;
  }
  signal.throwIfAborted();
  await new Promise<void>((resolveDelay, rejectDelay) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveDelay();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(signal.reason ?? new Error("Operation aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
