import {
  BookCopy,
  BookPlus,
  Clapperboard,
  Feather,
  FileInput,
  Film,
  Gamepad2,
  Languages,
  Rows3,
  ScrollText,
  Sparkles,
  Wand2,
} from "lucide-react";

export type ChatCreationMode =
  | "novel"
  | "novel-simulate"
  | "short"
  | "script"
  | "storyboard"
  | "interactive-film"
  | "play"
  | "fanfic"
  | "spinoff"
  | "imitation"
  | "continuation"
  | "translation";

export interface CreationModeOption {
  readonly value: ChatCreationMode;
  readonly zh: string;
  readonly en: string;
  /** 会员档位:世界模拟引擎(simulate)需要会员;普通 fast 免费。 */
  readonly memberOnly?: boolean;
}

export const CREATION_MODE_OPTIONS: ReadonlyArray<CreationModeOption> = [
  { value: "novel", zh: "长篇小说", en: "Novel" },
  // 策略前置:长篇创作模式决定生成策略(确认卡不再选择)。
  // 世界模拟引擎 = 天衍仿真 + 七步编排(会员)。
  { value: "novel-simulate", zh: "长篇小说·世界模拟引擎", en: "World Simulation Engine", memberOnly: true },
  { value: "short", zh: "短篇小说", en: "Short fiction" },
  { value: "script", zh: "剧本创作", en: "Script" },
  { value: "storyboard", zh: "分镜创作", en: "Storyboard" },
  { value: "interactive-film", zh: "互动影游", en: "Interactive film" },
  { value: "play", zh: "分支互动", en: "Branching story" },
  { value: "fanfic", zh: "同人创作", en: "Fan fiction" },
  { value: "spinoff", zh: "番外创作", en: "Spinoff" },
  { value: "imitation", zh: "仿写创作", en: "Imitation" },
  { value: "continuation", zh: "续写创作", en: "Continuation" },
  { value: "translation", zh: "翻译译介", en: "Translation" },
];

export const CREATION_MODE_ICONS: Record<ChatCreationMode, typeof BookPlus> = {
  novel: BookPlus,
  "novel-simulate": Sparkles,
  short: ScrollText,
  script: Clapperboard,
  storyboard: Rows3,
  "interactive-film": Film,
  play: Gamepad2,
  fanfic: Feather,
  spinoff: BookCopy,
  imitation: Wand2,
  continuation: FileInput,
  translation: Languages,
};
