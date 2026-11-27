#!/usr/bin/env bash
# 七牛 Kodo 存储迁移 —— MinIO → 七牛（S3 兼容端点，全量对象迁移 + 数量校验）。
#
# ⛔ 已停用（2026-10-08）：七牛账单事故（写放大两天 212GB）后，线上 S3 已切回
# 自建 MinIO（app.env → http://minio:9000）。禁止再向七牛发起任何请求。
# 如确需恢复七牛迁移：删除下方 exit 99 拦截行，并自备凭据环境变量。
echo "[qiniu-storage-migrate] 已停用：S3 已切回自建 MinIO，不再请求七牛。" >&2
exit 99
#
# 用法（在配置好以下环境变量的机器上执行，或 source 一份凭据文件）：
#   MINIO_ENDPOINT / MINIO_AK / MINIO_SK / MINIO_BUCKET   —— 源（现 MinIO）
#   QINIU_ENDPOINT / QINIU_AK / QINIU_SK / QINIU_BUCKET   —— 目标（七牛 S3 兼容）
#     七牛 S3 端点形如 https://s3.cn-east-1.qiniucs.com（华东 z0）
#     bucket 需与七牛控制台建的桶名一致
#   可选 DRYRUN=1 只统计不复制
#
# 前置：rclone（brew install rclone / apt install rclone）。
# 幂等：rclone copy 不会覆盖已存在且一致的对象，可反复跑做增量补齐。
set -euo pipefail

: "${MINIO_ENDPOINT:?需要 MINIO_ENDPOINT}" "${MINIO_AK:?需要 MINIO_AK}" "${MINIO_SK:?需要 MINIO_SK}" "${MINIO_BUCKET:=skoob-sources}"
: "${QINIU_ENDPOINT:?需要 QINIU_ENDPOINT}" "${QINIU_AK:?需要 QINIU_AK}" "${QINIU_SK:?需要 QINIU_SK}" "${QINIU_BUCKET:=skoob-sources}"

CONF=$(mktemp)
trap 'rm -f "$CONF"' EXIT
cat > "$CONF" <<EOF
[minio]
type = s3
provider = Minio
endpoint = ${MINIO_ENDPOINT}
access_key_id = ${MINIO_AK}
secret_access_key = ${MINIO_SK}

[qiniu]
type = s3
provider = Other
endpoint = ${QINIU_ENDPOINT}
access_key_id = ${QINIU_AK}
secret_access_key = ${QINIU_SK}
EOF

echo "── 源统计 ──"
SRC_N=$(rclone --config "$CONF" size "minio:${MINIO_BUCKET}" --json | python3 -c "import sys,json;print(json.load(sys.stdin)['count'])")
echo "源对象数: ${SRC_N}"

if [ "${DRYRUN:-0}" = "1" ]; then rclone --config "$CONF" lsd "qiniu:${QINIU_BUCKET}" && exit 0; fi

echo "── 全量复制（幂等，可重复跑补增量）──"
# 七牛有请求频率限制（实测 ListObjects 高并发触发 573 out of request quota），
# 大桶迁移必须压低并发/限速；小桶可用默认值。
rclone --config "$CONF" copy "minio:${MINIO_BUCKET}" "qiniu:${QINIU_BUCKET}" \
  --transfers "${TRANSFERS:-8}" --checkers "${CHECKERS:-16}" \
  --tpslimit "${TPSLIMIT:-0}" --tpslimit-burst "${TPSLIMIT_BURST:-0}" \
  --retries 5 --low-level-retries 20 \
  --s3-upload-concurrency 4 --stats-one-line -v

echo "── 校验 ──"
DST_N=$(rclone --config "$CONF" size "qiniu:${QINIU_BUCKET}" --json | python3 -c "import sys,json;print(json.load(sys.stdin)['count'])")
echo "源: ${SRC_N} / 目标: ${DST_N}"
[ "$SRC_N" = "$DST_N" ] && echo "✅ 对象数一致，可以切环境变量" || { echo "❌ 数量不一致，再跑一遍本脚本补齐"; exit 1; }
