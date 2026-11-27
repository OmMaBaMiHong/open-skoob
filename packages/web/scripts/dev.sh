#!/bin/bash
# studio-v2 前端开发服务器。
#
# 端口 9002 —— 必须与 vite.config.ts 的 server.port 一致。那里设了
# strictPort: true，被占用时 vite 直接退出、不会回退到 9003。所以这里得
# 真把端口清干净，清不掉就没得起。
#
# （本脚本此前守的是 5001，而 vite 绑的是 9002 —— 守错了端口，等于没守。）
#
# 只管前端。后端故意不代启：一个脚本管两个进程，Ctrl-C 只杀得掉前台那个，
# 后台的 tsx watch 会漏成孤儿进程，下次启动再撞端口。后端没起就打印命令，
# 由你在另一个终端起。

set -uo pipefail

PORT=9002
API_PORT=4579
MAX_WAIT=10

# ── 清理前端端口 ──────────────────────────────────────────────
if lsof -ti :${PORT} >/dev/null 2>&1; then
  echo "⚠️  端口 ${PORT} 被占用，正在清理..."
  lsof -ti :${PORT} | while read -r pid; do
    echo "   kill $pid"
    kill -9 "$pid" 2>/dev/null
  done

  waited=0
  while lsof -ti :${PORT} >/dev/null 2>&1; do
    sleep 1
    waited=$((waited + 1))
    if [ $waited -ge $MAX_WAIT ]; then
      echo "❌ 端口 ${PORT} 无法释放（strictPort 意味着 vite 起不来），请手动检查："
      echo "   lsof -nP -iTCP:${PORT} -sTCP:LISTEN"
      exit 1
    fi
    echo "   等待端口释放... ($waited/$MAX_WAIT)"
  done
  echo "✅ 端口 ${PORT} 已释放"
else
  echo "✅ 端口 ${PORT} 可用"
fi

# ── 后端预检（只提示，不代启）────────────────────────────────
# 前端不走 vite proxy，是绝对地址直连 4579（见 src/lib/api-origin.ts）。
# 后端没起的表现是页面能开、每个请求都失败——预检一句话省掉这轮排查。
if lsof -ti :${API_PORT} >/dev/null 2>&1; then
  echo "✅ 后端 API :${API_PORT} 在跑"
else
  echo "⚠️  后端 API :${API_PORT} 没在跑。页面能打开，但所有数据请求都会失败。"
  echo "   另开一个终端："
  echo "     cd packages/studio && pnpm run dev:server"
  echo
  # 后端启动硬依赖 Postgres：工作流事件存储走 requirePool()，连不上就直接
  # 退出（packages/core/src/db/pool.ts:46 —— "宁可起不来，也不能带着半个大脑跑"）。
  # 这个失败在后端日志里长得像一串 pg 栈，不像"你忘了开 Docker"。
  if ! nc -z 127.0.0.1 15433 >/dev/null 2>&1; then
    echo "   ⚠️  顺带一提：Postgres :15433 也没通，后端会启动失败而不是降级运行。"
    echo "      起它：docker compose up -d postgres（容器只由 docker-compose.yml 定义，见 CLAUDE.md）。"
    echo
  fi
fi

echo "🚀 启动 vite（http://localhost:${PORT}）..."
exec npx vite --config vite.config.ts
