-- Keep already connected custom endpoints discoverable through model settings.
-- Credentials, defaults and existing service configurations keep their original values.
WITH legacy AS (
  SELECT user_id, jsonb_agg(jsonb_build_object(
    'service', 'custom', 'name', substring(service_key FROM 8), 'baseUrl', btrim(base_url)
  ) ORDER BY service_key) AS services
  FROM user_credential
  WHERE status = 'active' AND service_key LIKE 'custom:%'
    AND length(service_key) > 7 AND btrim(base_url) <> ''
  GROUP BY user_id
)
INSERT INTO user_model_config (user_id, services)
SELECT user_id, services FROM legacy
ON CONFLICT (user_id) DO UPDATE SET services = user_model_config.services || (
  SELECT COALESCE(jsonb_agg(incoming.entry ORDER BY incoming.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(EXCLUDED.services) WITH ORDINALITY incoming(entry, ordinality)
  WHERE NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(user_model_config.services) existing
    WHERE existing->>'service' = 'custom' AND existing->>'name' = incoming.entry->>'name'
  )
);
