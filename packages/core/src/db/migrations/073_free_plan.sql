-- Free is granted through a verified official API Key, not a paid subscription.
-- Keep administrator edits, including an explicitly disabled plan.
INSERT INTO platform_config(key, value)
VALUES ('membership.free-plan.v1', '{"id":"free","name":"Free 免费套餐","enabled":true,"entitlements":["brainstorm.read","hotboard.read","templates.read"]}')
ON CONFLICT (key) DO NOTHING;
