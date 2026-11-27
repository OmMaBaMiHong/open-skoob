-- Production canvases use the existing owner-scoped durable Agent conversation.
ALTER TABLE agent_interaction_binding DROP CONSTRAINT IF EXISTS agent_interaction_binding_resource_kind_check;
ALTER TABLE agent_interaction_binding ADD CONSTRAINT agent_interaction_binding_resource_kind_check
  CHECK (resource_kind IN ('book','source','screenplay','production'));
