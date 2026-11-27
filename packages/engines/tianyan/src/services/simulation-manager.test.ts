import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { simulationProfilesDirectory } from "./simulation-manager.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("keeps desktop profiles in the writable project instead of the installed app", () => {
  vi.spyOn(process, "cwd").mockReturnValue("/Applications/焚诀.app/Contents/Resources/resources/app");
  vi.stubEnv("SKOOB_RUNTIME", "local");
  vi.stubEnv("SKOOB_PROJECT_ROOT", "/Users/作者/Library/Application Support/com.skoob.desktop");
  expect(simulationProfilesDirectory()).toBe(join(process.env.SKOOB_PROJECT_ROOT!, "simulations"));
  vi.stubEnv("SKOOB_RUNTIME", "cloud");
  expect(simulationProfilesDirectory()).toBe(join(process.cwd(), "simulations"));
});
