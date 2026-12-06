#!/usr/bin/env bash
# 在服务器上安装域名自动切换（design §部署）。代码已经用 git archive 放到 /opt/marketpilot。
# 凭证走实例 RAM 角色 MarketPilotDnsRole（只授了云解析权限，已绑定到这台 ECS），机器上不放长期密钥。
set -euo pipefail
DIR=/opt/marketpilot/deploy/dns
install -m 644 "$DIR"/marketpilot-dns.service "$DIR"/marketpilot-dns-sync.service "$DIR"/marketpilot-dns-sync.timer /etc/systemd/system/
systemctl daemon-reload
python3 "$DIR"/mp-dns.py selftest
# 先确认角色凭证能用、能读到解析记录，再启用
python3 "$DIR"/mp-dns.py status
systemctl enable --now marketpilot-dns.service marketpilot-dns-sync.timer
systemctl --no-pager status marketpilot-dns.service | head -5
