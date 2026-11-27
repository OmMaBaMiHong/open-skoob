import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { SimulationRunConfig } from './wonderwall.service.js';

export function simulationFingerprint(config: SimulationRunConfig): string {
  const { checkpointKey, bookId, agentConfigs, simulationRequirement, platforms, roundsPerPlatform,
    seedMarkets, simulationGuidance, agentRelations, marketConfig, platformWeights, activation } = config;
  return createHash('sha256').update(JSON.stringify({ checkpointKey, bookId: config.checkpointBookId ?? bookId, agentConfigs, simulationRequirement,
    platforms, roundsPerPlatform, seedMarkets, simulationGuidance, agentRelations, marketConfig, platformWeights, activation })).digest('hex');
}

export class SimulationCheckpoint<T> {
  private readonly file: string;
  constructor(readonly dir: string, private readonly fingerprint: string) {
    this.file = join(dir, 'checkpoint.bin');
  }
  load(): T | undefined {
    if (!existsSync(this.file)) return undefined;
    // A damaged checkpoint must be reported, never silently erase progress.
    const saved = deserialize(readFileSync(this.file)) as { version: number; fingerprint: string; state: T };
    if (saved.version !== 1) throw new Error('仿真检查点版本不支持，请保留现场后检查。');
    if (saved.fingerprint !== this.fingerprint) return undefined;
    return saved.state;
  }
  save(state: T): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file + '.tmp', serialize({ version: 1, fingerprint: this.fingerprint, state }));
    renameSync(this.file + '.tmp', this.file);
  }
}
