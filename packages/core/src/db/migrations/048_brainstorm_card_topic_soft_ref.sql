-- 脑洞卡的 topic_id 允许"孤儿"（LLM 改写后的标题映射不回候选时，代码写入 topic-orphan-*），
-- 这是设计内行为；042 误加了外键会把单个孤儿放大成整批插入失败。删约束，保留软引用。
ALTER TABLE tianmo_brainstorm_card
  DROP CONSTRAINT IF EXISTS tianmo_brainstorm_card_topic_id_fkey;
