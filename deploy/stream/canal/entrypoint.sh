#!/bin/bash
# 第二个 Canal 实例的启动包装：把覆盖项追加到底座的 instance.properties 和镜像自带的 canal.properties 后面（java.util.Properties 后写的键生效），
# 再交给镜像原来的启动脚本。底座的 instance.properties 只读挂进来，不改它
set -euo pipefail
CONF=/home/admin/canal-server/conf
cat /base-canal/instance.properties /stream-canal/instance-overrides.properties > "$CONF/example/instance.properties"
cat /stream-canal/canal-overrides.properties >> "$CONF/canal.properties"
chown admin:admin "$CONF/example/instance.properties" "$CONF/canal.properties"
exec /home/admin/app.sh
