-- 全库禁用外键（用户裁决 2026-09-09）：不允许外键约束，跨表关联一律按 ID 在应用层做。
-- 原 ON DELETE CASCADE 依赖的删除点，已在应用层改为显式删除子表（book/chat/agent_session/asset/tianwang_upload）。
ALTER TABLE agent DROP CONSTRAINT IF EXISTS agent_parent_id_fkey;
ALTER TABLE agent_book DROP CONSTRAINT IF EXISTS agent_book_agent_id_fkey;
ALTER TABLE agent_session_event DROP CONSTRAINT IF EXISTS agent_session_event_session_id_fkey;
ALTER TABLE asset DROP CONSTRAINT IF EXISTS asset_forked_from_fkey;
ALTER TABLE asset_content DROP CONSTRAINT IF EXISTS asset_content_asset_id_fkey;
ALTER TABLE asset_contribution DROP CONSTRAINT IF EXISTS asset_contribution_asset_id_fkey;
ALTER TABLE asset_usage DROP CONSTRAINT IF EXISTS asset_usage_asset_id_fkey;
ALTER TABLE asset_version DROP CONSTRAINT IF EXISTS asset_version_asset_id_fkey;
ALTER TABLE book_catalog DROP CONSTRAINT IF EXISTS book_catalog_asset_id_fkey;
ALTER TABLE book_chapter DROP CONSTRAINT IF EXISTS book_chapter_book_id_fkey;
ALTER TABLE chat_message DROP CONSTRAINT IF EXISTS chat_message_session_id_fkey;
ALTER TABLE chat_participant DROP CONSTRAINT IF EXISTS chat_participant_session_id_fkey;
ALTER TABLE chat_read_state DROP CONSTRAINT IF EXISTS chat_read_state_session_id_fkey;
ALTER TABLE deconstruction_gate DROP CONSTRAINT IF EXISTS deconstruction_gate_master_id_fkey;
ALTER TABLE tianmo_card_event DROP CONSTRAINT IF EXISTS tianmo_card_event_card_id_fkey;
ALTER TABLE tianmo_run DROP CONSTRAINT IF EXISTS tianmo_run_schedule_id_fkey;
ALTER TABLE tianwang_upload_part DROP CONSTRAINT IF EXISTS tianwang_upload_part_upload_id_fkey;
ALTER TABLE user_asset_subscription DROP CONSTRAINT IF EXISTS user_asset_subscription_asset_id_fkey;
ALTER TABLE workflow_artifact DROP CONSTRAINT IF EXISTS workflow_artifact_workflow_id_fkey;
ALTER TABLE workflow_events DROP CONSTRAINT IF EXISTS workflow_events_workflow_id_fkey;
ALTER TABLE workflow_leases DROP CONSTRAINT IF EXISTS workflow_leases_workflow_id_fkey;
