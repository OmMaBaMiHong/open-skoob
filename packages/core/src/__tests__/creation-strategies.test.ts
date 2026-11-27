import { expect, it } from "vitest";
import { usesOrchestration, usesSimulation } from "../creation-loop/creation-strategies.js";
import { orchestrationStrategyFor } from "../creation-loop/orchestration-strategies.js";
it("both strategies preserve six-agent orchestration and differ only in simulation", () => {
  for (const strategy of ["fast", "simulate"] as const) {
    expect(usesOrchestration(strategy)).toBe(true);
    expect(orchestrationStrategyFor(strategy).sevenStepPlan).toBe(true);
    expect(Object.values(orchestrationStrategyFor(strategy).governance).every(Boolean)).toBe(true);
    expect(usesSimulation(strategy)).toBe(strategy === "simulate");
  }
});
