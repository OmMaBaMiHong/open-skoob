// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { EMPTY_SUMMON } from "../types/composer";

vi.mock("../hooks/use-composer-personas", () => ({ useComposerPersonas: () => ({ items: [], loading: false, error: null }) }));
vi.mock("../hooks/use-composer-teams", () => ({ useComposerTeams: () => ({ teams: [], agentCards: [], setTeam: vi.fn(), setAgentCards: vi.fn() }) }));
vi.mock("../lib/prompt-library", async original => ({ ...await original<object>(), usePromptLibrary: () => ({ loading: false, error: null, library: { templates: [], steps: {} } }) }));

it("locks every input control while executing and restores the same draft node after stopping", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host), send = vi.fn(), stop = vi.fn(); document.body.append(host);
  const render = (busy: boolean) => act(async () => root.render(<Composer value="原始草稿" onChange={vi.fn()} onSend={send} onAbort={stop}
    busy={busy} summoned={EMPTY_SUMMON} onSummonedChange={vi.fn()} skills={[]} agents={[]} genres={[]} templates={[]}
    files={[]} onFilesChange={vi.fn()} />));
  try {
    await render(false); const input = host.querySelector('textarea')!;
    await render(true);
    expect(input.readOnly || input.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[aria-label="添加附件"]')!.disabled).toBe(true);
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(send).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="停止生成"]')!.click()); expect(stop).toHaveBeenCalledOnce();
    await render(false); expect(host.querySelector('textarea')).toBe(input); expect(input.value).toBe("原始草稿");
    expect(input.readOnly || input.disabled).toBe(false);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
