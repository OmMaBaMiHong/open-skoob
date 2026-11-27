#!/usr/bin/env bash
# 把 GitHub 上的客户端发布包同步到国内镜像（MinIO 公开桶 skoob-downloads，经 files.skoob.cc 出网）。
#
# 用法：scripts/mirror-desktop-release.sh 0.2.1
# 前置：本机能连 GitHub（gh 已登录）；mc 已配好线上别名（默认 skoob-prod，可用 SKOOB_MC_ALIAS 改）：
#   mc alias set skoob-prod https://files.skoob.cc <MINIO_ROOT_USER> <MINIO_ROOT_PASSWORD>
#   （凭据从服务器 deploy/.env 读，用 shell 变量传，不要回显）
# 同步完再改 packages/web/src/pages/SiteHomePage.tsx 的 DESKTOP_VERSION，官网下载按钮才会指向新版。
set -euo pipefail

VERSION="${1:?用法: $0 <版本号，如 0.2.1>}"
TAG="desktop-v${VERSION}"
REPO="OmMaBaMiHong/open-skoob"
ALIAS="${SKOOB_MC_ALIAS:-skoob-prod}"
BUCKET="skoob-downloads"
DEST="${ALIAS}/${BUCKET}/desktop/v${VERSION}/"
PUBLIC="https://files.skoob.cc/${BUCKET}/desktop/v${VERSION}"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "→ 从 GitHub 拉取 ${REPO}@${TAG}"
gh release download "$TAG" -R "$REPO" -D "$WORK" --pattern '*.dmg' --pattern '*.exe' --pattern '*.msi' --pattern '*.AppImage' --pattern '*.deb'
(cd "$WORK" && shasum -a 256 -- * > SHA256SUMS.txt && cat SHA256SUMS.txt)

echo "→ 确保公开桶存在（匿名只读）"
mc mb --ignore-existing "${ALIAS}/${BUCKET}"
mc anonymous set download "${ALIAS}/${BUCKET}"

echo "→ 上传到 ${DEST}"
mc cp --recursive "$WORK"/ "$DEST"

echo "→ 公网校验"
for f in "$WORK"/*; do
  name="$(basename "$f")"
  code="$(curl -s -o /dev/null -w '%{http_code}' -I "${PUBLIC}/${name}")"
  echo "  ${code}  ${PUBLIC}/${name}"
  [ "$code" = "200" ] || { echo "✗ ${name} 公网不可下载" >&2; exit 1; }
done
echo "✓ 镜像完成"
