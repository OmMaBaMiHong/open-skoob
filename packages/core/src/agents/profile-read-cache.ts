import { createHash } from 'node:crypto';

export type ProfileProjection = 'pg' | 'graph' | 'snapshot' | 'combined';
export interface ProfileCacheScope { namespace: string; bookId: string; projection: ProfileProjection; graphId?: string; }
export interface ProfileCacheChange { bookId?: string; uid?: string; projection?: ProfileProjection; }
export interface SharedProfileCache {
  get(scope: ProfileCacheScope, key: string): Promise<{ value?: unknown; version?: string }>;
  set(scope: ProfileCacheScope, key: string, value: unknown, version?: string): Promise<void>;
  invalidate(change: ProfileCacheChange): Promise<void>;
}
const listeners = new Set<(change: ProfileCacheChange) => void>();
/** Invalidation carries identities only, never profile data or authorization. */
export function invalidateProfileReads(change: ProfileCacheChange = {}): void {
  for (const listener of listeners) listener(change);
}
export function onProfileReadInvalidation(listener: (change: ProfileCacheChange) => void): () => void {
  listeners.add(listener); return () => listeners.delete(listener);
}
export function profileDataSourceNamespace(source = process.env.SKOOB_DATABASE_URL ?? 'unconfigured'): string {
  return createHash('sha256').update(source).digest('hex');
}
export function profileCacheScopeKey(scope: ProfileCacheScope): string { return JSON.stringify([scope.namespace, scope.bookId, scope.projection, scope.graphId ?? '']); }
const clone = <T>(value: T): T => structuredClone(value);

/** Resource defaults match the existing catalog response cache; eviction never rejects a read. */
export class ProfileReadCache {
  private readonly entries = new Map<string, { scope: ProfileCacheScope; value: unknown; bytes: number }>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly revisions = new Map<string, number>();
  private epoch = 0;
  private coherent: boolean;
  private bytes = 0;
  private shared?: SharedProfileCache;
  private sharedInvalidation:Promise<void>=Promise.resolve();
  private readonly unsubscribe: () => void;
  constructor(options: { coherent?: boolean; shared?: SharedProfileCache; subscribe?: boolean } = {}) {
    this.coherent = options.coherent ?? true; this.shared = options.shared;
    this.unsubscribe = options.subscribe === false ? () => undefined : onProfileReadInvalidation(change => this.invalidate(change));
  }
  setCoherent(value: boolean): void { this.coherent = value; this.invalidate(); }
  setShared(shared?: SharedProfileCache): void { this.shared = shared; this.invalidate(); }
  async resetShared(): Promise<void> { await this.sharedInvalidation;await this.shared?.invalidate({}); }
  get reusable(): boolean { return this.coherent; }
  /** The tracked Redis client already owns the local tier; task Maps must not shadow its invalidations. */
  get usesShared(): boolean { return this.shared !== undefined; }
  revision(scope: ProfileCacheScope): string {
    const key = profileCacheScopeKey(scope); this.revisions.set(key, this.revisions.get(key) ?? 0);
    return `${this.epoch}:${this.revisions.get(key) ?? 0}`;
  }
  invalidate(change: ProfileCacheChange = {}): void {
    const affected = (scope: ProfileCacheScope) => (!change.bookId || scope.bookId === change.bookId)
      && (!change.projection || scope.projection === change.projection || scope.projection === 'combined');
    // Also invalidates not-yet-completed reads: they may return to their original caller but cannot seed a later read.
    for (const key of this.revisions.keys()) {
      const [namespace, bookId, projection, graphId] = JSON.parse(key) as string[];
      if (affected({ namespace: namespace!, bookId: bookId!, projection: projection as ProfileProjection, graphId })) this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    }
    for (const [key, entry] of this.entries) if (affected(entry.scope)) { this.entries.delete(key); this.bytes -= entry.bytes; }
    if (!change.bookId && !change.projection) { this.epoch++; this.revisions.clear(); this.pending.clear(); }
    const shared=this.shared;
    if(shared)this.sharedInvalidation=this.sharedInvalidation.then(()=>shared.invalidate(change)).catch(()=>undefined);
  }
  async read<T>(scope: ProfileCacheScope, target: string, load: () => Promise<T>, options: { fresh?: boolean } = {}): Promise<T> {
    if (options.fresh) return load();
    const scopeKey = profileCacheScopeKey(scope); this.revisions.set(scopeKey, this.revisions.get(scopeKey) ?? 0);
    const revision = this.revision(scope), key = JSON.stringify([scopeKey, target, revision]);
    // Redis's tracking cache is the process tier while Redis is enabled; a second untracked Map must not shadow it.
    const hit = !this.shared && this.coherent ? this.entries.get(key) : undefined;
    if (hit) { this.entries.delete(key); this.entries.set(key, hit); return clone(hit.value as T); }
    let promise = this.pending.get(key) as Promise<T> | undefined;
    if (!promise) {
      promise = (async () => {
        let sharedVersion: string | undefined;
        if (this.coherent && this.shared) {
          await this.sharedInvalidation;
          try { const hit = await this.shared.get(scope, target); sharedVersion = hit.version; if (hit.value !== undefined) return hit.value as T; } catch { /* Cache loss falls back to the same authoritative loader. */ }
        }
        const value = await load();
        if (this.coherent && this.revision(scope) === revision) {
          if (this.shared) { try { await this.shared.set(scope, target, value, sharedVersion); } catch { /* Committed data is not a cache failure. */ } }
          else {
            const bytes = Buffer.byteLength(JSON.stringify(value));
            if (bytes <= 2_000_000) {
              this.entries.set(key, { scope, value: clone(value), bytes }); this.bytes += bytes;
              for (const [oldKey, entry] of this.entries) {
                if (this.entries.size <= 64 && this.bytes <= 8_000_000) break;
                this.entries.delete(oldKey); this.bytes -= entry.bytes;
              }
            }
          }
        }
        return value;
      })();
      this.pending.set(key, promise);
      void promise.finally(() => { if (this.pending.get(key) === promise) this.pending.delete(key); }).catch(() => undefined);
    }
    return clone(await promise);
  }
  /** Same-UID reads share a promise even when callers ask for overlapping target sets. */
  async readMany<T>(scope: ProfileCacheScope, targets: ReadonlyArray<string>, load: (missing: string[]) => Promise<Map<string, T>>, options: { fresh?: boolean } = {}): Promise<T[]> {
    const unique = [...new Set(targets)];
    if (options.fresh) { const values = await load(unique); return unique.map(key => values.get(key)!); }
    let scheduled = false;
    const waiting = new Map<string, { resolve: (value: T) => void; reject: (error: unknown) => void }>();
    const batch = (target: string) => new Promise<T>((resolve, reject) => {
      waiting.set(target, { resolve, reject });
      if (scheduled) return; scheduled = true;
      queueMicrotask(() => {
        const entries = [...waiting]; waiting.clear(); scheduled = false;
        void load(entries.map(([key]) => key)).then(values => {
          for (const [key, pending] of entries) pending.resolve(values.get(key)!);
        }, error => { for (const [, pending] of entries) pending.reject(error); });
      });
    });
    return Promise.all(unique.map(target => this.read(scope, target, () => batch(target))));
  }
  close(): void { this.unsubscribe(); this.invalidate(); }
}

/** Cross-request retention starts only after the database invalidation listener is healthy. */
export const profileReadCache = new ProfileReadCache({ coherent: false });
