/** Shared entity entry for creation and deconstruction asset lists. */
export function StoryEntityCard({ name, summary, actionLabel = "完整档案 →", onOpen }: {
  readonly name: string;
  readonly summary?: string;
  readonly actionLabel?: string;
  readonly onOpen: () => void;
}) {
  return <button type="button" className="dcw-ecard" onClick={onOpen}>
    <span className="dcw-ecard-top">
      <span className="dcw-ecard-a">{name.charAt(0)}</span>
      <span className="dcw-ecard-n">{name}</span>
    </span>
    {summary && <span className="dcw-ecard-s">{summary}</span>}
    <span className="dcw-ecard-go">{actionLabel}</span>
  </button>;
}
