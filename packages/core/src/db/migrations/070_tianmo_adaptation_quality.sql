-- Source evidence, stage checkpoints and rejected results share one scoped run record.
CREATE TABLE IF NOT EXISTS tianmo_adaptation_run (
  id text PRIMARY KEY,
  scope text NOT NULL,
  policy_version text NOT NULL,
  input jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('running','completed','failed')),
  stage text NOT NULL DEFAULT 'started',
  trace jsonb NOT NULL DEFAULT '[]'::jsonb,
  result jsonb,
  error text,
  lease_token text NOT NULL,
  lease_until timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tianmo_adaptation_run_scope_idx ON tianmo_adaptation_run(scope, updated_at DESC);

-- Extend existing strategy assets without replacing operator-authored fields.
DO $$
DECLARE row_data record; fields jsonb; defaults jsonb;
BEGIN
  FOR row_data IN SELECT c.asset_id,c.content,a.title FROM asset_content c JOIN asset a ON a.id=c.asset_id
    WHERE a.type='strategy' AND a.subtype='brainstorm' AND c.path='strategy.json'
  LOOP
    BEGIN fields := row_data.content::jsonb; EXCEPTION WHEN invalid_text_representation THEN CONTINUE; END;
    IF jsonb_typeof(fields)<>'object' THEN CONTINUE; END IF;
    defaults := jsonb_build_object(
      'applicability',CASE
        WHEN row_data.title LIKE '%悬疑%' THEN '有信息差、证据矛盾或隐瞒动机；设计主角如何主动追查及其代价。'
        WHEN row_data.title LIKE '%谍战%' THEN '存在身份、忠诚或任务与个人诉求的冲突；到达或出访消息本身不是潜伏剧情。'
        WHEN row_data.title LIKE '%情感%' THEN '有具体关系、承诺、信任或生活选择；通过人物行动推进，不要求异能。'
        WHEN row_data.title LIKE '%科%' THEN '有明确技术条件变化及受影响的人，推演一个变量改变后的选择和代价。'
        WHEN row_data.title LIKE '%历史%' THEN '提炼资源约束、制度或利益博弈，构造原创人物与选择，避免把时政消息换成古代专名。'
        ELSE '素材存在可转化的规则、冲突或关系；所选题材能自然承接主角目标和行动。' END,
      'counterexamples','仅有宣传或通报标题；只有概念拼接、没有人物选择；沿用原作情节只更换名字。',
      'synopsisRecipe','以本题材适用的顺序讲清楚主角目标、阻碍、关键选择和代价；一个最终书名对应同一个故事。现实题材不强加系统或非凡能力。',
      'rubricNotes','0不成立；1牵强空泛；2可用但薄弱；3具体合理；4充分具体。逐项附材料证据，区分原始材料与新构想；未知市场信息不得编造。'
    );
    UPDATE asset_content SET content=(defaults||fields)::text WHERE asset_id=row_data.asset_id AND path='strategy.json';
  END LOOP;
END $$;
