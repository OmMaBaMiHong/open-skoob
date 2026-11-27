/**
 * Action logger — records each agent's actions during simulation.
 * Translated from backend/scripts/action_logger.py
 */
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

export class PlatformActionLogger {
  private platform: string;
  private baseDir: string;
  private logDir: string;
  private logPath: string;

  constructor(platform: string, baseDir: string) {
    this.platform = platform;
    this.baseDir = baseDir;
    this.logDir = path.join(baseDir, platform);
    this.logPath = path.join(this.logDir, 'actions.jsonl');
    this.ensureDir();
  }

  private ensureDir(): void {
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  logAction(
    roundNum: number,
    agentId: number,
    agentName: string,
    actionType: string,
    actionArgs: Record<string, unknown> = {},
    result?: string,
    success = true,
  ): void {
    const entry = {
      round: roundNum,
      timestamp: new Date().toISOString(),
      agent_id: agentId,
      agent_name: agentName,
      action_type: actionType,
      action_args: actionArgs,
      result,
      success,
    };
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf-8');
  }

  logRoundStart(roundNum: number, simulatedHour: number): void {
    const entry = {
      round: roundNum,
      timestamp: new Date().toISOString(),
      event_type: 'round_start',
      simulated_hour: simulatedHour,
    };
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf-8');
  }

  logRoundEnd(roundNum: number, actionsCount: number): void {
    const entry = {
      round: roundNum,
      timestamp: new Date().toISOString(),
      event_type: 'round_end',
      actions_count: actionsCount,
    };
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf-8');
  }

  logSimulationStart(config: Record<string, unknown>): void {
    const timeConfig = (config.time_config || {}) as Record<string, unknown>;
    const entry = {
      timestamp: new Date().toISOString(),
      event_type: 'simulation_start',
      platform: this.platform,
      total_rounds: (Number(timeConfig.total_simulation_hours) || 72) * 2,
      agents_count: ((config.agent_configs as any[]) || []).length,
    };
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf-8');
  }

  logSimulationEnd(totalRounds: number, totalActions: number): void {
    const entry = {
      timestamp: new Date().toISOString(),
      event_type: 'simulation_end',
      platform: this.platform,
      total_rounds: totalRounds,
      total_actions: totalActions,
    };
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf-8');
  }
}

export class SimulationLogManager {
  private simulationDir: string;
  twitterLogger?: PlatformActionLogger;
  redditLogger?: PlatformActionLogger;
  polymarketLogger?: PlatformActionLogger;

  constructor(simulationDir: string) {
    this.simulationDir = simulationDir;
    fs.mkdirSync(simulationDir, { recursive: true });
  }

  getTwitterLogger(): PlatformActionLogger {
    if (!this.twitterLogger) {
      this.twitterLogger = new PlatformActionLogger('twitter', this.simulationDir);
    }
    return this.twitterLogger;
  }

  getRedditLogger(): PlatformActionLogger {
    if (!this.redditLogger) {
      this.redditLogger = new PlatformActionLogger('reddit', this.simulationDir);
    }
    return this.redditLogger;
  }

  getPolymarketLogger(): PlatformActionLogger {
    if (!this.polymarketLogger) {
      this.polymarketLogger = new PlatformActionLogger('polymarket', this.simulationDir);
    }
    return this.polymarketLogger;
  }
}

// ===== SimulationLogManager main logger (from action_logger.py lines 142-203) =====

export class SimulationLogManagerFull extends SimulationLogManager {
  private mainLogPath: string;
  private mainLogStream: fs.WriteStream | null = null;

  constructor(simulationDir: string) {
    super(simulationDir);
    this.mainLogPath = path.join(simulationDir, 'simulation.log');
    this.setupMainLogger();
  }

  private setupMainLogger(): void {
    try {
      this.mainLogStream = fs.createWriteStream(this.mainLogPath, {
        flags: 'w',
        encoding: 'utf-8',
      });
    } catch {
      // best-effort
    }
  }

  private formatLog(level: string, message: string): string {
    const now = new Date();
    const timestamp = now.toISOString().replace('T', ' ').slice(0, 19);
    return `${timestamp} - ${level.toUpperCase()} - ${message}`;
  }

  log(message: string, level: string = 'info'): void {
    const formatted = this.formatLog(level, message);
    console.log(`[${now().toISOString().slice(11, 19)}] ${message}`);

    if (this.mainLogStream) {
      try {
        this.mainLogStream.write(formatted + '\n');
      } catch {
        // best-effort
      }
    }
  }

  info(message: string): void { this.log(message, 'info'); }
  warning(message: string): void { this.log(message, 'warning'); }
  error(message: string): void { this.log(message, 'error'); }
  debug(message: string): void { this.log(message, 'debug'); }

  close(): void {
    if (this.mainLogStream) {
      try {
        this.mainLogStream.end();
      } catch {
        // best-effort
      }
    }
  }
}

function now(): Date {
  return new Date();
}
