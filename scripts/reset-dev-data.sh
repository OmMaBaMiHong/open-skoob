#!/usr/bin/env bash
#
# 开发/测试环境数据重置。
#
# 清掉**产出**：拆书结果、写的书、会话、工作流事件、图谱。
# 保留**输入与基础件**：
#   schema_migration   迁移账本（清了会让 db:migrate 重跑一遍已应用的迁移）
#   tianwang_source    母本登记 —— 母本是用户上传的**输入**，不是我们的产出；
#                      正文在对象存储里，清了登记就成了没人认领的孤儿对象
#   .skoob/skills/     基础模板
#   MinIO 的 skills/ 与 tianwang/sources/ 前缀
#
# 文件侧的清理（books/ .skoob/sessions/ 等）请单独执行，本脚本只碰数据库。
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env; set +a

echo "== PG：清空业务表（保留 schema_migration）=="
psql "$SKOOB_DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE list text;
BEGIN
  SELECT string_agg(quote_ident(table_name), ', ') INTO list
  FROM information_schema.tables
  WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    AND table_name NOT IN ('schema_migration', 'tianwang_source');
  IF list IS NOT NULL THEN
    EXECUTE 'TRUNCATE ' || list || ' RESTART IDENTITY CASCADE';
  END IF;
END $$;
SQL
psql "$SKOOB_DATABASE_URL" -c "select
  (select count(*) from schema_migration) as 迁移记录,
  (select count(*) from tianwang_source)  as 母本登记_应保留;"

echo "== Neo4j：删除全部节点与关系 =="
# 分批删，避免一次性事务把堆撑爆（10 万+ 节点时尤其明显）。
docker exec skoob-neo4j cypher-shell -u neo4j -p "${SKOOB_NEO4J_PASSWORD:-$NEO4J_PASSWORD}" \
  "MATCH (n) CALL { WITH n DETACH DELETE n } IN TRANSACTIONS OF 5000 ROWS"
docker exec skoob-neo4j cypher-shell -u neo4j -p "${SKOOB_NEO4J_PASSWORD:-$NEO4J_PASSWORD}" \
  --format plain "MATCH (n) RETURN count(n) AS 剩余节点_应为0"

echo
echo "完成。下次启动服务时会自动重新注册："
echo "  - 59 个技能镜像进图谱（[skills] ... mirrored to graph）"
echo "  - 8 位拆书专家团（[tianwang] 拆书专家团已入库）"
echo "  - 流派设定库（[tianyan] settings library registered）"
