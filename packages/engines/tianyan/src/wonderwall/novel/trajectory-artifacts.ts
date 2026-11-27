/**
 * Phase 3 Task 7 — trajectory 推演产物持久化与合并。
 *
 * 大纲推演(outline-simulate)产物落盘为 outline_paths.json + skeleton_index.json,
 * 合并进 trajectory.json 的 outline_paths / foreshadows 字段
 * (Phase 4 注入契约,见 Phase 3 计划附录 C)。
 *
 * 消费链:
 *   outline-simulate 端点 → persistOutlineArtifacts + refreshTrajectoryArtifacts
 *   仿真收尾(wonderwall.service) → applyTrajectoryArtifacts(产物已存在时)
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ForeshadowSnapshot } from '../agent/round-analyzer.js';
import type { HarvestPath, SkeletonIndex } from './outline-engine.js';

/** 大纲路径产物文件(非正史 artifact,作者选择写不写正文)。 */
export const OUTLINE_PATHS_ARTIFACT = 'outline_paths.json';

/** 骨架索引 JSON 产物文件(skill「输出格式」结构)。 */
export const SKELETON_INDEX_ARTIFACT = 'skeleton_index.json';

/** 大纲推演落盘产物。 */
export interface OutlineArtifacts {
  paths: HarvestPath[];
  skeleton: SkeletonIndex | null;
}

/** 把大纲推演产物写入 sim 目录(skeleton 为 null 时清理旧骨架文件)。 */
export function persistOutlineArtifacts(
  simDir: string,
  paths: readonly HarvestPath[],
  skeleton: SkeletonIndex | null,
): void {
  fs.mkdirSync(simDir, { recursive: true });
  fs.writeFileSync(
    path.join(simDir, OUTLINE_PATHS_ARTIFACT),
    JSON.stringify({ paths, generated_at: new Date().toISOString() }, null, 2),
    'utf-8',
  );
  const skeletonPath = path.join(simDir, SKELETON_INDEX_ARTIFACT);
  if (skeleton) {
    fs.writeFileSync(skeletonPath, JSON.stringify(skeleton, null, 2), 'utf-8');
  } else if (fs.existsSync(skeletonPath)) {
    fs.unlinkSync(skeletonPath);
  }
}

/** 读取 sim 目录中的大纲推演产物(文件缺失或损坏时回退为空)。 */
export function loadOutlineArtifacts(simDir: string): OutlineArtifacts {
  const paths = readJsonFile<{ paths?: HarvestPath[] }>(simDir, OUTLINE_PATHS_ARTIFACT);
  const skeleton = readJsonFile<SkeletonIndex>(simDir, SKELETON_INDEX_ARTIFACT);
  return { paths: paths?.paths ?? [], skeleton };
}

function readJsonFile<T>(simDir: string, file: string): T | null {
  const filePath = path.join(simDir, file);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/**
 * 骨架索引 payoff_ledger → ForeshadowSnapshot(附录 C 伏笔回收条目快照)。
 * payoff_round 仅在 status=paid_off 时取 expected_resolve_chapter,否则 null(未兑现)。
 */
export function foreshadowSnapshotsFromSkeleton(
  skeleton: SkeletonIndex,
): ForeshadowSnapshot[] {
  return skeleton.payoff_ledger.map((item) => ({
    id: item.id,
    foreshadow_text: item.content,
    set_round: item.planted_chapter,
    payoff_round: item.status === 'paid_off' ? item.expected_resolve_chapter : null,
    status: item.status,
  }));
}

/**
 * 把大纲产物合并进 trajectory 数据(就地修改并返回 data)。
 * 产物存在时覆盖 outline_paths / foreshadows,不存在则保持 data 原值。
 */
export function applyTrajectoryArtifacts(
  data: Record<string, unknown>,
  simDir: string,
): Record<string, unknown> {
  const { paths, skeleton } = loadOutlineArtifacts(simDir);
  if (paths.length > 0) data.outline_paths = paths;
  if (skeleton) data.foreshadows = foreshadowSnapshotsFromSkeleton(skeleton);
  return data;
}

/**
 * 若 sim 目录的 trajectory.json 已存在,用大纲产物刷新其
 * outline_paths / foreshadows 字段(outline-simulate 在仿真收尾后调用)。
 */
export function refreshTrajectoryArtifacts(simDir: string): void {
  const trajectoryPath = path.join(simDir, 'trajectory.json');
  if (!fs.existsSync(trajectoryPath)) return;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fs.readFileSync(trajectoryPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return;
  }
  applyTrajectoryArtifacts(data, simDir);
  fs.writeFileSync(trajectoryPath, JSON.stringify(data, null, 2), 'utf-8');
}
