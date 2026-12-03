-- Populated installations convert their committed business state before retiring
-- the log. The offline conversion and this migration share one transaction.
DO $$
BEGIN
  IF to_regclass(format('%I.agent_durable_runtime', current_schema())) IS NULL THEN
    RETURN;
  END IF;
  LOCK TABLE agent_durable_runtime IN ACCESS EXCLUSIVE MODE;
  IF to_regclass(format('%I.agent_durable_commit', current_schema())) IS NOT NULL THEN
    LOCK TABLE agent_durable_commit IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF EXISTS (SELECT 1 FROM agent_durable_runtime) THEN
    IF to_regclass('pg_temp.pi_converted_scopes') IS NULL THEN
      RAISE EXCEPTION 'Migrate the Pi execution log to native state before applying 218';
    END IF;
    IF EXISTS (
      SELECT 1 FROM agent_durable_runtime r
      LEFT JOIN pg_temp.pi_converted_scopes c ON c.scope = r.scope AND c.revision = r.revision
      WHERE c.scope IS NULL
    ) THEN
      RAISE EXCEPTION 'The Pi execution log changed after conversion';
    END IF;
  END IF;
END $$;
UPDATE agent_run SET checkpoint = checkpoint - 'piDurableVersion' WHERE checkpoint ? 'piDurableVersion';
DROP TABLE IF EXISTS agent_durable_commit;
DROP TABLE IF EXISTS agent_durable_runtime;
