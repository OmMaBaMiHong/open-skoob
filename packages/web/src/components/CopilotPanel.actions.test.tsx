// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CopilotPanel } from "./CopilotPanel";
import type { AgentConversationController } from "../hooks/use-agent-conversation";
import type { Composer } from "./Composer";

const fixture = vi.hoisted(() => ({ composer: null as ComponentProps<typeof Composer> | null }));
vi.mock("../hooks/use-composer-data", () => ({ useComposerData: () => ({ skills: [], agents: [], genres: [], templates: [], installed: [], models: [], selected: null }), withInstalledSkills: (value: unknown) => value }));
vi.mock("./Composer", () => ({ Composer: (props: ComponentProps<typeof Composer>) => { fixture.composer = props; return <>{props.banner}<textarea aria-label="讨论草稿" value={props.value} onChange={event => props.onChange(event.target.value)} /></>; } }));
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
const confirm = vi.fn();
const conversation={scope:"writing",sessionId:"s",state:null,resources:[],runs:[],resourceLabels:{},connecting:false,error:null,ready:vi.fn(),controlReady:vi.fn(),sent:vi.fn(),sendText:vi.fn(),activity:{running:false,message:"待审"}} as unknown as AgentConversationController;
const props = { conversation, author: "执笔师", messages: [], busy: false, disabled: false, hint: "讨论本章", quickActions: ["对白多一点", "节奏再快"], onSend: async () => true };
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); Element.prototype.scrollTo = vi.fn(); confirm.mockClear(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("uses the quick-action position for pending actions and restores shortcuts without losing the draft", async () => {
  await act(async () => root.render(<MemoryRouter><CopilotPanel {...props} taskActions={<button onClick={confirm}>通过第 3 章，继续</button>} /></MemoryRouter>));
  expect(host.querySelector(".cop-in .cop-task-actions")?.textContent).toBe("通过第 3 章，继续");
  expect(host.querySelector(".cop-quick")).toBeNull();
  await act(async () => { fixture.composer!.onChange("保留讨论草稿"); host.querySelector<HTMLButtonElement>(".cop-task-actions button")!.click(); });
  expect(confirm).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<MemoryRouter><CopilotPanel {...props} /></MemoryRouter>));
  expect(host.querySelector(".cop-task-actions")).toBeNull();
  expect(host.querySelector(".cop-in .cop-quick")?.textContent).toContain("对白多一点");
  expect(fixture.composer!.value).toBe("保留讨论草稿");
});

it("also gives the shared review action priority over shortcuts and disables it while busy", async () => {
  await act(async () => root.render(<MemoryRouter><CopilotPanel {...props} conversation={{...conversation,activity:{running:true,message:"正在写作"}}} reviewAction={{ label: "意图卡", disabled: false, onConfirm: confirm }} /></MemoryRouter>));
  expect(host.querySelector(".cop-quick")).toBeNull();
  expect(host.querySelector(".agent-interaction-input .cop-review")).toBeNull();
  const button = host.querySelector<HTMLButtonElement>(".agent-interaction > .agent-interaction-actions button")!;
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(confirm).not.toHaveBeenCalled();
});

it("does not restore shortcuts until all pending actions are gone", async () => {
  await act(async () => root.render(<MemoryRouter><CopilotPanel {...props} taskActions={<button>查看评审 · 待表决</button>} /></MemoryRouter>));
  expect(host.querySelector(".cop-task-actions")?.textContent).toContain("待表决");
  expect(host.querySelector(".cop-quick")).toBeNull();
});
