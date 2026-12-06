#!/usr/bin/env bash
# 在服务器上安装域名自动切换（design §部署）。代码已经用 git archive 放到 /opt/marketpilot。
# 密钥文件 /etc/marketpilot/dns.env 由人放进去（RAM 子账号，只给云解析权限），这里只检查它在不在。
set -euo pipefail
DIR=/opt/marketpilot/deploy/dns
install -m 644 "$DIR"/marketpilot-dns.service "$DIR"/marketpilot-dns-sync.service "$DIR"/marketpilot-dns-sync.timer /etc/systemd/system/
systemctl daemon-reload
python3 "$DIR"/mp-dns.py selftest
if [ ! -f /etc/marketpilot/dns.env ]; then
  echo "还没有 /etc/marketpilot/dns.env，先只装好单元文件；放好密钥后再跑一次本脚本"
  exit 0
fi
chmod 600 /etc/marketpilot/dns.env
set -a; . /etc/marketpilot/dns.env; set +a
python3 "$DIR"/mp-dns.py status
systemctl enable --now marketpilot-dns.service marketpilot-dns-sync.timer
systemctl --no-pager status marketpilot-dns.service | head -5
