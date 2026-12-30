#!/usr/bin/env bash
# 把静态备用页发布到公开仓库（GitHub Pages）：服务器停机省钱时，面试官打开这个地址看说明和真实截图。
# 公开仓库里只有备用页（说明页 + 截图 + 排查回放的构建产物），没有任何源码；每次发布都是一个全新的提交，强推覆盖，不留历史。
# 提交作者用 GitHub 的 noreply 邮箱，不把本机 git 配置里的邮箱带到公开仓库。
# 自定义域名：服务器关机时 deploy/dns 把主域名切到 Pages，Pages 要认这个域名，所以仓库里带 CNAME 文件
# （从分支发布时自定义域名就记在这个文件里，强推不带它会把域名设置清掉）。
# 用法（仓库根目录）：[FALLBACK_DOMAIN=marketpilotai.top] scripts/publish-fallback.sh [公开仓库，默认 <当前 gh 账号>/marketpilot-demo]
set -euo pipefail

LOGIN=$(gh api user -q .login)
REPO=${1:-$LOGIN/marketpilot-demo}
NOREPLY="$(gh api user -q .id)+$LOGIN@users.noreply.github.com"
DOMAIN="${FALLBACK_DOMAIN-marketpilotai.top}"

pnpm --filter @marketpilot/web build:replay
node scripts/build-fallback.mjs
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cp -R dist/fallback/. "$WORK"/
# 不让 Pages 走 Jekyll 处理
touch "$WORK/.nojekyll"
[ -n "$DOMAIN" ] && echo "$DOMAIN" > "$WORK/CNAME"
cat > "$WORK/README.md" <<'EOF'
# 抽奖平台 + MarketPilot 排查 Agent · 静态备用页

项目说明和真实运行截图：打开 GitHub Pages 地址查看。
EOF

cd "$WORK"
git init -q -b main
git -c user.name="$LOGIN" -c user.email="$NOREPLY" add -A
git -c user.name="$LOGIN" -c user.email="$NOREPLY" commit -q -m "更新备用页"
git push -q --force "https://github.com/$REPO.git" main
echo "已发布到 https://github.com/$REPO"
