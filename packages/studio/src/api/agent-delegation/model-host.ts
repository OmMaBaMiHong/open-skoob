/** Compatibility entrypoint; physical request accounting is shared by Skoob runtimes. */
export { createNativeModelHost, type NativeModelHost, type NativeModelCallResult, type NativeModelBudget,
  type NativeModelBudgetOutcome, type NativeModelHostOptions } from "@skoob/core";
