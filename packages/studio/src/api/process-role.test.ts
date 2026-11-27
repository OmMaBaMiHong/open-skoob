import { expect, it } from "vitest";
import { studioProcessRole,runsBackgroundWork,runsPlatformWork } from "./process-role.js";
it("keeps desktop combined and only starts consumers in worker/combined",()=>{
  expect(studioProcessRole({})).toBe("combined");
  expect(runsBackgroundWork({SKOOB_PROCESS_ROLE:"api"})).toBe(false);
  expect(runsBackgroundWork({SKOOB_PROCESS_ROLE:"worker"})).toBe(true);
  expect(()=>studioProcessRole({SKOOB_PROCESS_ROLE:"typo"})).toThrow("SKOOB_PROCESS_ROLE");
});

it("runs developer jobs without consuming platform-wide schedules",()=>{
  expect(runsBackgroundWork({SKOOB_DATA_SOURCE:"online"})).toBe(true);
  expect(runsPlatformWork({SKOOB_DATA_SOURCE:"online"})).toBe(false);
  expect(runsPlatformWork({})).toBe(true);
});
