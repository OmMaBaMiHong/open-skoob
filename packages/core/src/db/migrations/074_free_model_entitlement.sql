-- Extend the existing Free plan without changing its enabled flag or display copy.
UPDATE platform_config
SET value = jsonb_set(value::jsonb, '{entitlements}',
  (value::jsonb->'entitlements') || '["models.use"]'::jsonb)::text
WHERE key = 'membership.free-plan.v1'
  AND jsonb_typeof(value::jsonb->'entitlements') = 'array'
  AND NOT (value::jsonb->'entitlements' ? 'models.use');
