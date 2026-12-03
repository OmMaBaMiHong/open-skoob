/**
 * CastPanel — 引导向导左栏「已铸档案」。
 *
 * 设计沿用 studio 的 AB-v4 铸造向导（components/CastPanel.tsx），
 * 但步骤模型换成后端真实的六步。已确认的步骤可点击回顾。
 *
 * 「卷与循环」下面挂**章节目录**：目录生成后即可查看，正文步骤随后出现
 * （chapter_write-1 / -2 / …），但六步视图只显示最新那一个，写到第 2 章
 * 就再也点不回第 1 章。目录把每一章都列出来，点哪章看哪章、就地重写。
 */
import { Link } from "react-router-dom";
import type { ReactNode } from "react";
import { CreationDirectory, CreationDirectoryCatalog, CreationDirectoryItem, type DirectoryState } from "./CreationDirectory";
import {
  CREATION_LOOP_STEP_TYPES, CREATION_STEP_LABELS_ZH, STEP_ICON, STEP_BRIEF,
  type CreationLoopStepType,
} from "../types/creation-loop";

export type CastState = DirectoryState;

/** 章节目录的一行：来自编排步骤 + 章节索引（标题/字数）。 */
export interface CastChapter {
  readonly stepId: string;
  readonly number: number;
  readonly title: string;
  readonly wordCount: number | null;
  readonly state: CastState;
}

export function CastPanel({
  bookTitle, stepsDone, stateOf, attemptOf, activeType, activeStepId, onPick,
  chapters, onPickChapter, graphHref, onOpenGraph, viewingGraph, viewingSettings, settingsNavigation, headerActions, simulationEnabled = true, initialChaptersOpen = true,
}: {
  readonly simulationEnabled?: boolean;
  readonly initialChaptersOpen?: boolean;
  readonly bookTitle: string;
  readonly stepsDone: number;
  readonly stateOf: (t: CreationLoopStepType) => CastState;
  /** 该步生成过几次（>1 说明重铸过，展示成 v2/v3）。 */
  readonly attemptOf: (t: CreationLoopStepType) => number;
  readonly activeType: CreationLoopStepType;
  /** 正在看的具体步骤 id（章节目录靠它高亮到「第几章」）。 */
  readonly activeStepId: string | null;
  readonly onPick: (t: CreationLoopStepType) => void;
  /** 章节目录（按章号升序）。空数组时不显示目录。 */
  readonly chapters: ReadonlyArray<CastChapter>;
  readonly onPickChapter: (stepId: string) => void;
  /** 图谱档案入口（/workbench/:bookId/graph）。书还没建出来（preBook）时不传不显示。 */
  readonly graphHref?: string;
  readonly onOpenGraph?: () => void;
  readonly viewingGraph?: boolean;
  readonly viewingSettings?: boolean;
  readonly settingsNavigation?: ReactNode;
  readonly headerActions?: ReactNode;
}) {
  const total = CREATION_LOOP_STEP_TYPES.length;
  const pct = Math.round((stepsDone / total) * 100);
  return (
    <CreationDirectory title={bookTitle} summary={<>世界铸造中 · {stepsDone} / {total}</>} progress={pct} headerActions={headerActions}>
      <div className="cast-cap">已铸档案</div>
      {CREATION_LOOP_STEP_TYPES.map((type) => {
        const st = stateOf(type);
        const ver = Math.max(1, attemptOf(type));
        const clickable = st === "done" || st === "active" || st === "review" || st === "failed";
        return (
          <div key={type}>
            <CreationDirectoryItem title={CREATION_STEP_LABELS_ZH[type]} icon={STEP_ICON[type]} state={st}
              selected={activeType === type && !viewingGraph && !viewingSettings}
              onSelect={() => onPick(type)}
              disabled={!clickable}
              status={st === "done" ? `√ v${ver}`
                    : st === "review" ? "待审阅"
                    : st === "active" ? "铸造中"
                    : st === "failed" ? "失败"
                    : "待铸"}
              description={type === "chapter_write" && !simulationEnabled ? "按已确认章纲成文，完成审校与结算。" : STEP_BRIEF[type]}
            />

            {/* 图谱档案：紧跟意图卡下面的独立入口，点开进 /workbench/:bookId/graph */}
            {type === "intent" && graphHref && (
              <Link
                className={`cast-item cast-graph ${viewingGraph && !settingsNavigation ? "is-current" : ""}`}
                to={graphHref}
                title="全书实体与关系网"
                onClick={onOpenGraph ? (event) => { event.preventDefault(); onOpenGraph(); } : undefined}
              >
                <div className="cast-item-h">
                  <span className="cast-item-ico">脉</span>
                  <span className="cast-item-t">图谱档案</span>
                  <span className="cast-item-st">查看</span>
                </div>
                <div className="cast-item-d">全书实体与关系网，点开看整张图谱。</div>
              </Link>
            )}

            {type === "intent" && settingsNavigation}

            {type === "chapter_plan" && chapters.length > 0 && (
              <CreationDirectoryCatalog label="章节目录" initialOpen={initialChaptersOpen} items={chapters.map(ch => ({
                id: ch.stepId, number: ch.number, title: ch.title || `第 ${ch.number} 章`, state: ch.state,
                selected: activeStepId === ch.stepId && !viewingGraph && !viewingSettings, tooltip: `第 ${ch.number} 章 ${ch.title}`,
                onSelect: () => onPickChapter(ch.stepId),
                status: ch.state === "done" ? (ch.wordCount ? `${ch.wordCount}字` : "√")
                            : ch.state === "review" ? "待审阅"
                            : ch.state === "active" ? "写作中"
                            : ch.state === "failed" ? "失败"
                            : "待写",
              }))} />
            )}
          </div>
        );
      })}
    </CreationDirectory>
  );
}
