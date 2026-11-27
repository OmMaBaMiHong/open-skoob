export class LoopStep {
  private constructor(
    public readonly value: string,
  ) {}

  static readonly MODE_SELECT = new LoopStep("mode_select");
  static readonly WORLDVIEW = new LoopStep("worldview");
  static readonly TITLE_SYNOPSIS = new LoopStep("title_synopsis");
  static readonly OUTLINE = new LoopStep("outline");
  static readonly CHARACTER = new LoopStep("character");
  static readonly CHAPTER_PLAN = new LoopStep("chapter_plan");
  static readonly CHAPTER_WRITE = new LoopStep("chapter_write");

  static readonly ALL = [
    LoopStep.MODE_SELECT,
    LoopStep.WORLDVIEW,
    LoopStep.TITLE_SYNOPSIS,
    LoopStep.OUTLINE,
    LoopStep.CHARACTER,
    LoopStep.CHAPTER_PLAN,
    LoopStep.CHAPTER_WRITE,
  ];

  static fromString(name: string | null | undefined): LoopStep | undefined {
    if (!name) {
      return undefined;
    }
    return LoopStep.ALL.find((step) => step.value === name.trim().toLowerCase());
  }

  toString(): string {
    return this.value;
  }
}

export class StepStatus {
  private constructor(public readonly value: string) {}

  static readonly PENDING = new StepStatus("pending");
  static readonly RUNNING = new StepStatus("running");
  static readonly AWAIT_CONFIRM = new StepStatus("await_confirm");
  static readonly CONFIRMED = new StepStatus("confirmed");
  static readonly REJECTED = new StepStatus("rejected");
  static readonly STALE = new StepStatus("stale");
  static readonly FAILED = new StepStatus("failed");

  static fromString(value: string): StepStatus {
    const found = StepStatus.ALL.find((status) => status.value === value);
    if (!found) {
      throw new Error(`未知步骤状态: ${value}`);
    }
    return found;
  }

  private static readonly ALL = [
    StepStatus.PENDING,
    StepStatus.RUNNING,
    StepStatus.AWAIT_CONFIRM,
    StepStatus.CONFIRMED,
    StepStatus.REJECTED,
    StepStatus.STALE,
    StepStatus.FAILED,
  ];

  toString(): string {
    return this.value;
  }
}

export class CreationMode {
  private constructor(
    public readonly value: string,
    public readonly label: string,
    public readonly description: string,
  ) {}

  static readonly A_SEQUEL = new CreationMode(
    "A_sequel",
    "A. 同人续写",
    "只读继承拆书图谱，在新的小说与图谱中写同宇宙续作",
  );
  static readonly B_REMOLD = new CreationMode(
    "B_remold",
    "B. 魔改参考",
    "只读拆书图谱作设定参考，新建独立图谱写魔改故事，不污染原图",
  );
  static readonly C_MIXED = new CreationMode(
    "C_mixed",
    "C. 混合多图谱",
    "融合多本拆书图谱的检索结果，新建独立图谱写融合故事",
  );
  static readonly D_FRESH = new CreationMode(
    "D_fresh",
    "D. 全新参考",
    "参考拆书图谱作 prompt 轻提示，凭灵感写全新故事",
  );

  static readonly ALL = [
    CreationMode.A_SEQUEL,
    CreationMode.B_REMOLD,
    CreationMode.C_MIXED,
    CreationMode.D_FRESH,
  ];

  static fromString(value: string): CreationMode {
    const found = CreationMode.ALL.find((mode) => mode.value === value);
    if (!found) {
      throw new Error(`未知创作模式: ${value}`);
    }
    return found;
  }

  get graphStrategy(): string {
    return {
      [CreationMode.A_SEQUEL.value]: "new_linked",
      [CreationMode.B_REMOLD.value]: "new_isolated",
      [CreationMode.C_MIXED.value]: "new_merged",
      [CreationMode.D_FRESH.value]: "new_light",
    }[this.value];
  }

  toString(): string {
    return this.value;
  }
}

export const AUTHOR_STEP_ORDER: readonly LoopStep[] = [
  LoopStep.WORLDVIEW,
  LoopStep.TITLE_SYNOPSIS,
  LoopStep.OUTLINE,
  LoopStep.CHARACTER,
  LoopStep.CHAPTER_PLAN,
  LoopStep.CHAPTER_WRITE,
];

export function nextStep(current: LoopStep): LoopStep | undefined {
  const index = AUTHOR_STEP_ORDER.indexOf(current);
  if (index < 0 || index + 1 >= AUTHOR_STEP_ORDER.length) {
    return undefined;
  }
  return AUTHOR_STEP_ORDER[index + 1];
}
