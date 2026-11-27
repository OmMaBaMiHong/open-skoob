// vitest 3 + Node 26 的 jsdom 环境不把 localStorage/sessionStorage 暴露到
// 全局（populateGlobal 拿不到 Window.prototype 上的访问器）。组件与 hook
// 大量直接引用 localStorage（模型选择等窗口级状态），这里补一个内存版
// Storage：API 语义与浏览器一致，进程内持久——对单测足够。
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.has(key) ? this.map.get(key)! : null; }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
}

const globalScope = globalThis as unknown as Record<string, unknown>;
// 用 defineProperty 强制定义：Node 22+ 在无 --localstorage-file 时给 globalThis 挂了
// 只读 getter（ ExperimentalWarning: localStorage is not available ），普通赋值静默失效
// （2026-10-06 实测：vitest 意外落到 node 环境时组件的 localStorage 全线报 undefined）。
for (const key of ["localStorage", "sessionStorage"] as const) {
  Object.defineProperty(globalScope, key, { value: new MemoryStorage(), configurable: true, writable: true });
}
