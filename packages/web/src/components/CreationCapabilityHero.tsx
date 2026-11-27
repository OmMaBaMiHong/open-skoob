import { useEffect, useState } from "react";

const capabilities = [
  ['小说创作','让每一个脑洞，','长成一本小说','从想法、大纲到章节正文，在同一个工作台逐步创作。'],
  ['长篇创作','从一个想法，','写到整本故事','按意图、世界观、大纲、卷与循环、正文逐步推进。'],
  ['短篇创作','一口气入戏，','写一篇好短篇','围绕核心冲突和结局，组织紧凑的短篇故事。'],
  ['拆书入库','读一本好书，','拆出创作的门道','提炼结构、人物与写法，让阅读成为可检索的创作参考。'],
  ['四大引擎','四大引擎，','一起推动故事','天魔找灵感、天王拆写法、天衍做推演、天工供工具。'],
  ['天魔脑洞','天魔找灵感，','脑洞从这里开始','从热点与故事素材中找方向，把灵感带进创作。'],
  ['天魔扫榜','看见题材趋势，','写出自己的选题','浏览榜单与选题参考，发现题材、钩子和故事切入点。'],
  ['天王引擎','天王拆写法，','好书成为好参考','用拆书、模板、流派与知识检索，为新故事提供参考。'],
  ['天衍引擎','让角色先行动，','天衍推演下一步','让人物在世界规则中互动，带着推演素材继续创作。'],
  ['天工引擎','给故事一张脸，','天工设计好封面','按题材策划、生成与排版封面，也提供文本检测等工具。'],
  ['智能体画像与记忆','角色有画像，','经历有记忆','沿用角色画像与可用记忆，让设定和关系有据可查。'],
  ['上下文会话','讨论接着聊，','前情接着用','保留会话记录，结合当前任务上下文继续讨论和创作。'],
  ['记忆资产','记忆有出处，','灵感有来路','将重要事实与经历沉淀为记忆资产，按需检索、回看来源。'],
];

export function CreationCapabilityHero({ initialTopic = 0 }: { initialTopic?: number }) {
  const [frame, setFrame] = useState(() => ({ topic: initialTopic, length: Infinity, paused: false }));
  useEffect(() => {
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let topic = initialTopic, timer: ReturnType<typeof setTimeout>;
    const paused = () => Boolean(motion?.matches || document.hidden);
    const paint = (length: number) => setFrame({ topic, length, paused: paused() });
    const schedule = (action: () => void, delay: number) => {
      clearTimeout(timer);
      if (!paused()) timer = setTimeout(action, delay);
    };
    const next = () => {
      topic = (topic + 1) % capabilities.length;
      const fullLength = capabilities[topic]![1]!.length + capabilities[topic]![2]!.length;
      let length = 0;
      const type = () => { paint(++length); schedule(length < fullLength ? type : next, length < fullLength ? 55 : 3600); };
      type();
    };
    const resume = () => { paint(Infinity); schedule(next, 3600); };
    resume();
    document.addEventListener("visibilitychange", resume);
    motion?.addEventListener("change", resume);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", resume); motion?.removeEventListener("change", resume); };
    // Initial intent seeds the first headline; changing modes keeps the same rotation.
  }, []);
  const [, lead, emphasis, detail] = capabilities[frame.topic]!;
  return <div className="ch-hero creation-capability-hero">
    <h1 className="ch-hero-title" aria-label={lead! + emphasis!} data-topic={frame.topic} data-phase={frame.length < lead!.length + emphasis!.length ? "typing" : "hold"} data-paused={frame.paused}>
      <span className="capability-lead" aria-hidden="true">{lead!.slice(0, frame.length)}</span><span className="capability-emphasis" aria-hidden="true">{emphasis!.slice(0, Math.max(0, frame.length - lead!.length))}</span><span className="capability-caret" aria-hidden="true" />
    </h1><p className="capability-detail">{detail}</p>
  </div>;
}
