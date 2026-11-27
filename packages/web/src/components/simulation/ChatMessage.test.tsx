import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatMessage } from "./ChatMessage";
import { PortraitProvider } from "./PortraitContext";
import { messageOfDto } from "../../lib/sim-theater";

const me = { id: "owner", name: "我", hue: 30 };
const message = { id: "1", sessionId: "group", senderId: "writer", senderName: "执笔师", kind: "agent" as const, action: "", content: "**故事**\n\n- 开场", round: -1, ts: 1 };
it("renders Markdown and an avatar even without a roster match", () => {
  const html = renderToStaticMarkup(<ChatMessage message={message} member={undefined} showHead me={me} onOpenProfile={() => {}} />);
  expect(html).toMatch(/<strong>.*故事.*<\/strong>/);
  expect(html).toMatch(/<li>.*开场.*<\/li>/);
  expect(html).toContain("sim-msg-avatar is-clickable");
  expect(html).toContain("执笔师");
});
it("keeps another author on the incoming side with their own name", () => {
  const html = renderToStaticMarkup(<ChatMessage message={{ ...message, kind: "user", senderId: "coauthor", senderName: "合作者" }} member={undefined} showHead me={me} onOpenProfile={() => {}} />);
  expect(html).toContain("合作者");
  expect(html).not.toContain('class="sim-msg is-user"');
  expect(html).not.toContain("我的智能体");
});
it("retains authenticated sender identity from history", () => {
  const restored = messageOfDto({ id: 1, seq: 1, meta: {}, senderKind: "user", senderRef: "coauthor", senderName: "合作者", content: "你好", action: "", round: null, createdAt: "2026-10-03T00:00:00Z" } as Parameters<typeof messageOfDto>[0], "group");
  expect(restored.senderId).toBe("coauthor");
});

it("uses the same six-master face for backend identities and preserves the shared portrait", () => {
  const live = renderToStaticMarkup(<ChatMessage message={{ ...message, senderId: "auditor", senderName: "审校师" }} />);
  const restored = renderToStaticMarkup(<ChatMessage message={{ ...message, senderId: "reviewer", senderName: "审校师" }} />);
  expect(live).toBe(restored);
  const shared = renderToStaticMarkup(<ChatMessage message={message} member={{ id: "writer", name: "执笔师", hue: 30, portraitUrl: "https://example.com/portrait.png" }} />);
  expect(shared).toContain('src="https://example.com/portrait.png"');
  expect(shared).not.toContain("is-clickable");
});

it("uses the original companion assignments for built-in Bots in local chat", () => {
  vi.stubGlobal("location", new URL("http://localhost:9002"));
  try {
    const arrangers = ["architect", "arranger"].map(senderId => renderToStaticMarkup(
      <ChatMessage message={{ ...message, senderId, senderName: "编排师" }} />,
    ));
    expect(arrangers[0]).toBe(arrangers[1]);
    expect(arrangers[0]).toContain("/brand/local-companions/jensen/waving.webp");

    const settler = renderToStaticMarkup(
      <ChatMessage message={{ ...message, senderId: "settler", senderName: "结算师" }} />,
    );
    expect(settler).toContain("/brand/local-companions/sam/waving.webp");

    const portraitUrl = "/custom-portrait.png";
    const custom = renderToStaticMarkup(
      <ChatMessage message={message} member={{ id: "writer", name: "执笔师", hue: 30, portraitUrl }} />,
    );
    expect(custom).toContain('data-portrait-source="portrait"');
    expect(custom).toContain(portraitUrl);

    const author = renderToStaticMarkup(
      <ChatMessage message={{ ...message, kind: "user", senderName: "编排师" }} />,
    );
    expect(author).toContain('data-portrait-source="avatar-art"');
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses a saved expert portrait for both the Agent UID and the legacy role", () => {
  const agents = [{ name: "改名后的建书架构师", portraitUrl: "/saved-expert.webp", identities: ["a_expert", "architect", "arranger", "编排师"] }];
  for (const senderId of ["a_expert", "architect", "arranger", "official"]) {
    const html = renderToStaticMarkup(<PortraitProvider agents={agents}>
      <ChatMessage message={{ ...message, senderId, senderName: "编排师" }} />
    </PortraitProvider>);
    expect(html).toContain('data-portrait-source="portrait"');
    expect(html).toContain('src="/saved-expert.webp"');
  }
});

it("keeps a tool-only author's row without an empty text bubble", () => {
  const html = renderToStaticMarkup(<ChatMessage message={{ ...message, content: "" }} footer={<div>建书意图卡</div>} />);
  expect(html).toContain("执笔师");
  expect(html).toContain("建书意图卡");
  expect(html).not.toContain('class="sim-msg-bubble"');
});
it("puts both agent and user names above the bubble beside their avatar", () => {
  for (const row of [message, { ...message, kind: "user" as const, senderId: "owner", senderName: "我" }]) {
    const html = renderToStaticMarkup(<ChatMessage message={row} me={me} onOpenProfile={() => {}} />);
    expect(html).toContain('class="sim-msg-head"');
    expect(html.indexOf('class="sim-msg-name"')).toBeLessThan(html.indexOf('class="sim-msg-bubble"'));
    expect(html).not.toContain('class="sim-msg-foot"');
    expect(html).toContain(row.kind === "user" ? '>我</span>' : '>执笔师</span>');
  }
});
