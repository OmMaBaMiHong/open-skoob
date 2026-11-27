/**
 * Action types for Wonderwall environment.
 * Translated from wonderwall/environment/env_action.py
 */

export interface ActionArgs {
  [key: string]: unknown;
}

export class ManualAction {
  actionType: string;
  actionArgs: ActionArgs;

  constructor(actionType: string, actionArgs: ActionArgs = {}) {
    this.actionType = actionType;
    this.actionArgs = actionArgs;
  }
}

export class LLMAction {
  // Marker class — represents an LLM-generated action
}
