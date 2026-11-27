/**
 * 建书意图卡的书名字段 —— 候选点选 + 手写自定义，一处实现两处用。
 *
 * 意图卡出现在两个入口（对话模式的卡片、建书向导的草案阶段），原来各写一份
 * 候选按钮，改一处漏一处。这里只做这一件事：把候选和输入框绑在同一个 title 上，
 * 点候选即填入输入框，改字即脱选；候选之外作者随时可以自己写。
 */
export function BookTitleField({
  candidates, title, onChange, disabled, variant,
}: {
  readonly candidates: ReadonlyArray<string>;
  readonly title: string;
  readonly onChange: (title: string) => void;
  readonly disabled: boolean;
  /** 两个入口的视觉不同，只差类名前缀。 */
  readonly variant: "idraft" | "conv-card";
}) {
  return (
    <>
      <div className={`${variant}-titles`}>
        {candidates.map((candidate) => (
          <button
            key={candidate}
            className={`${variant}-title ${title === candidate ? "is-on" : ""}`}
            onClick={() => onChange(candidate)}
            disabled={disabled}
          >
            {candidate}
          </button>
        ))}
      </div>
      <input
        className={`${variant}-title-input`}
        value={title}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        maxLength={60}
        placeholder="或自己写一个书名"
        aria-label="书名"
      />
    </>
  );
}
