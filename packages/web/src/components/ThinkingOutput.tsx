export function ThinkingOutput({ text }: { text: string }) {
  return <section className="so-block" data-chapter-thinking>
    <header className="so-block-head">模型思考</header>
    <p className="so-block-body">{text}</p>
  </section>;
}
