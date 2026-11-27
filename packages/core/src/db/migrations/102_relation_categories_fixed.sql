-- 关系类别改为封闭的固定表（relation-categories.ts），模型不再往全站词表里提升新类型。
--
-- 上一代的自动提升让关系词表在 3 本书后涨到 248 个有效类型 + 555 个候选，
-- 大半是「询问」「提及」「病故」这类一次性动作。运行时已不再读库里的关系行，
-- 这里把它们停用，管理端看到的就是真实生效的那一份。行不删：保留来历，可追溯。
UPDATE deconstruction_vocabulary
   SET status = 'disabled', updated_at = now()
 WHERE kind = 'relation'
   AND status <> 'disabled'
   AND (source = 'discovered'
        OR name IN ('HELPS', 'RESCUES', 'HEALS', 'CAUSES', 'GOVERNED_BY'));

-- 固定表里的编码若早先被模型「发现」过（如 MEMBER_OF），收回为内置行，
-- 启动时的种子同步会把中文名、描述刷成固定表的口径。
UPDATE deconstruction_vocabulary
   SET source = 'builtin', status = 'active', updated_at = now()
 WHERE kind = 'relation'
   AND name IN ('KIN_OF','LOVES','MENTORS','FELLOW_OF','SUBORDINATE_TO','MEMBER_OF','ALLIED_WITH',
                'FRIEND_OF','HOSTILE_TO','TRADES_WITH','EXPLOITS','OWNS','LOCATED_IN','RELATED_TO');
