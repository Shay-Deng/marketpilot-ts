#!/usr/bin/env python3
# 域名自动切换（design §部署）：
#   开机：等站点就绪后，把主域名和子域名的 A 记录指回本机公网 IP（节省停机后再开机，IP 会变）
#   关机：主域名指到 GitHub Pages 备用页，子域名暂停解析
# 由 systemd 调用（见同目录 *.service / *.timer）。只用标准库，服务器上不用装别的东西。
#
# 用法：mp-dns.py up [--wait 秒]   就绪后指回本机；已有 hold 标记时跳过
#       mp-dns.py down [--hold]   指到备用页；--hold 让定时同步先别指回来（重启后自动失效）
#       mp-dns.py release         去掉 hold 并立刻指回本机
#       mp-dns.py status          列出当前解析
#       mp-dns.py selftest        用阿里云文档里的固定参数校验签名算法
# 凭证：用实例 RAM 角色（默认 MarketPilotDnsRole，只授了云解析权限），从实例元数据拿临时凭证，机器上不放长期密钥。
#      不在 ECS 上跑时，也可以用环境变量 ALIDNS_ACCESS_KEY_ID / ALIDNS_ACCESS_KEY_SECRET。
# 环境变量：MP_ECS_RAM_ROLE（默认 MarketPilotDnsRole）、MP_DOMAIN（默认 marketpilotai.top）、
#          MP_SUBDOMAINS（默认 "raffle grafana"；运营后台 erp 已下线，它的记录停用，不再指回本机）
import hashlib
import hmac
import ipaddress
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone

ENDPOINT = "alidns.aliyuncs.com"
API_VERSION = "2015-01-09"
ALGORITHM = "ACS3-HMAC-SHA256"
EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()
# GitHub Pages 给根域名用的 4 个地址（docs.github.com：Managing a custom domain for your GitHub Pages site）
PAGES_IPS = ["185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"]
# ECS 实例元数据（加固模式：先 PUT 拿 token 再读）
METADATA = "http://100.100.100.200/latest"
# 这台机器分到的公网 IP（非 EIP 的公网地址也在 eipv4 下）
METADATA_IPS = ["meta-data/eipv4", "meta-data/public-ipv4"]
ROLE = os.environ.get("MP_ECS_RAM_ROLE", "MarketPilotDnsRole")
HOLD_FILE = "/run/marketpilot-dns.hold"
TTL = "600"

DOMAIN = os.environ.get("MP_DOMAIN", "marketpilotai.top")
SUBDOMAINS = os.environ.get("MP_SUBDOMAINS", "raffle grafana").split()


def log(msg: str) -> None:
    print(msg, flush=True)


# ---- V3 签名（help.aliyun.com/zh/sdk/product-overview/v3-request-structure-and-signature）----

def _enc(s: str) -> str:
    # RFC 3986：只保留字母数字和 -_.~，空格是 %20，* 是 %2A
    return urllib.parse.quote(s, safe="-_.~")


def sign(method: str, host: str, action: str, version: str, query: dict, key_id: str, secret: str,
         date: str, nonce: str, token: str = "") -> dict:
    headers = {
        "host": host,
        "x-acs-action": action,
        "x-acs-content-sha256": EMPTY_SHA256,
        "x-acs-date": date,
        "x-acs-signature-nonce": nonce,
        "x-acs-version": version,
    }
    # 临时凭证要带 STS token，且参与签名
    if token:
        headers["x-acs-security-token"] = token
    names = sorted(headers)
    canonical_query = "&".join(f"{_enc(k)}={_enc(str(query[k]))}" for k in sorted(query))
    canonical_headers = "".join(f"{n}:{headers[n].strip()}\n" for n in names)
    signed_headers = ";".join(names)
    canonical_request = "\n".join(
        [method, "/", canonical_query, canonical_headers, signed_headers, EMPTY_SHA256])
    string_to_sign = f"{ALGORITHM}\n{hashlib.sha256(canonical_request.encode()).hexdigest()}"
    signature = hmac.new(secret.encode(), string_to_sign.encode(), hashlib.sha256).hexdigest()
    headers["Authorization"] = f"{ALGORITHM} Credential={key_id},SignedHeaders={signed_headers},Signature={signature}"
    return headers


class ApiError(Exception):
    pass


def metadata(path: str) -> str:
    tok = urllib.request.Request(f"{METADATA}/api/token", method="PUT",
                                 headers={"X-aliyun-ecs-metadata-token-ttl-seconds": "60"})
    with urllib.request.urlopen(tok, timeout=3) as res:
        token = res.read().decode()
    req = urllib.request.Request(f"{METADATA}/{path}", headers={"X-aliyun-ecs-metadata-token": token})
    with urllib.request.urlopen(req, timeout=3) as res:
        return res.read().decode().strip()


_creds: dict = {}


def credentials() -> tuple:
    """返回 (AccessKeyId, AccessKeySecret, SecurityToken)；临时凭证快过期时重新取"""
    if os.environ.get("ALIDNS_ACCESS_KEY_ID") and os.environ.get("ALIDNS_ACCESS_KEY_SECRET"):
        return os.environ["ALIDNS_ACCESS_KEY_ID"], os.environ["ALIDNS_ACCESS_KEY_SECRET"], ""
    exp = _creds.get("Expiration", "")
    if not exp or datetime.strptime(exp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp() - time.time() < 300:
        try:
            d = json.loads(metadata(f"meta-data/ram/security-credentials/{ROLE}"))
        except (OSError, ValueError):
            raise ApiError(f"从实例元数据拿不到 RAM 角色 {ROLE} 的临时凭证（实例绑定角色了吗？）") from None
        if d.get("Code") != "Success":
            raise ApiError(f"RAM 角色 {ROLE} 的临时凭证不可用：{d.get('Code')}")
        _creds.clear()
        _creds.update(d)
    return _creds["AccessKeyId"], _creds["AccessKeySecret"], _creds["SecurityToken"]


def call(action: str, **params) -> dict:
    key_id, secret, token = credentials()
    date = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    headers = sign("GET", ENDPOINT, action, API_VERSION, params, key_id, secret, date, uuid.uuid4().hex, token)
    url = f"https://{ENDPOINT}/?" + "&".join(f"{_enc(k)}={_enc(str(v))}" for k, v in sorted(params.items()))
    req = urllib.request.Request(url, headers={k: v for k, v in headers.items() if k != "host"})
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")
        try:
            j = json.loads(body)
            raise ApiError(f"{action} 失败：HTTP {e.code} {j.get('Code')} {j.get('Message')}") from None
        except ValueError:
            raise ApiError(f"{action} 失败：HTTP {e.code} {body[:300]}") from None


# ---- 解析记录 ----

def a_records() -> dict:
    """返回 {主机记录: [A 记录, ...]}，只看 A 记录"""
    out: dict = {}
    page = 1
    while True:
        r = call("DescribeDomainRecords", DomainName=DOMAIN, PageNumber=str(page), PageSize="500", Type="A")
        for rec in r.get("DomainRecords", {}).get("Record", []):
            if rec.get("Type") == "A":
                out.setdefault(rec["RR"], []).append(rec)
        if page * 500 >= int(r.get("TotalCount", 0)):
            return out
        page += 1


def ensure(rr: str, values: list, recs: list) -> bool:
    """把主机记录 rr 的 A 记录调成恰好 values 这几条、全部启用；返回是否有改动"""
    changed = False
    have = {r["Value"]: r for r in recs}
    spare = [r for r in recs if r["Value"] not in values]
    for v in values:
        if v in have:
            continue
        if spare:
            r = spare.pop(0)
            call("UpdateDomainRecord", RecordId=r["RecordId"], RR=rr, Type="A", Value=v, TTL=TTL)
            have[v] = {**r, "Value": v}
        else:
            r = call("AddDomainRecord", DomainName=DOMAIN, RR=rr, Type="A", Value=v, TTL=TTL)
            have[v] = {"RecordId": r["RecordId"], "Value": v, "Status": "ENABLE"}
        changed = True
    for r in spare:
        call("DeleteDomainRecord", RecordId=r["RecordId"])
        changed = True
    for v in values:
        if str(have[v].get("Status", "ENABLE")).upper() != "ENABLE":
            call("SetDomainRecordStatus", RecordId=have[v]["RecordId"], Status="Enable")
            changed = True
    return changed


def pause(recs: list) -> bool:
    changed = False
    for r in recs:
        if str(r.get("Status", "")).upper() != "DISABLE":
            call("SetDomainRecordStatus", RecordId=r["RecordId"], Status="Disable")
            changed = True
    return changed


def fqdn(rr: str) -> str:
    return DOMAIN if rr == "@" else f"{rr}.{DOMAIN}"


# ---- 本机状态 ----

def public_ip() -> str:
    for path in METADATA_IPS:
        try:
            ip = metadata(path)
            if isinstance(ipaddress.ip_address(ip), ipaddress.IPv4Address) and ipaddress.ip_address(ip).is_global:
                return ip
        except (OSError, ValueError):
            continue
    raise ApiError("从实例元数据拿不到公网 IP")


def site_ready() -> bool:
    # 走本机 Caddy，用正式域名做 SNI，确认证书和 gateway 都已就绪再切过来
    r = subprocess.run(
        ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "8",
         "--resolve", f"{DOMAIN}:443:127.0.0.1", f"https://{DOMAIN}/healthz/ready"],
        capture_output=True, text=True)
    return r.stdout.strip() == "200"


# ---- 命令 ----

def cmd_up(wait: int) -> int:
    if os.path.exists(HOLD_FILE):
        log("有 hold 标记，保持指向备用页（mp-dns.py release 取消）")
        return 0
    deadline = time.time() + wait
    while not site_ready():
        if time.time() >= deadline:
            log("站点还没就绪，这次先不切；定时同步会再试")
            return 0
        time.sleep(10)
    ip = public_ip()
    recs = a_records()
    changed = False
    for rr in ["@", *SUBDOMAINS]:
        if ensure(rr, [ip], recs.get(rr, [])):
            log(f"{fqdn(rr)} → {ip}")
            changed = True
    if not changed:
        log(f"解析已经指向本机 {ip}，不用改")
    return 0


def cmd_down(hold: bool) -> int:
    if hold:
        open(HOLD_FILE, "w").close()
    recs = a_records()
    if ensure("@", PAGES_IPS, recs.get("@", [])):
        log(f"{DOMAIN} → GitHub Pages 备用页")
    for rr in SUBDOMAINS:
        if pause(recs.get(rr, [])):
            log(f"{fqdn(rr)} 暂停解析")
    log("已切到备用页（TTL 10 分钟内生效）")
    return 0


def cmd_status() -> int:
    recs = a_records()
    for rr in ["@", *SUBDOMAINS]:
        vals = ", ".join(f"{r['Value']}({str(r.get('Status', '')).lower()})" for r in recs.get(rr, [])) or "无"
        log(f"{fqdn(rr)}: {vals}")
    at_pages = {r["Value"] for r in recs.get("@", [])} <= set(PAGES_IPS) and recs.get("@")
    log("当前：" + ("备用页" if at_pages else "服务器") + ("（hold）" if os.path.exists(HOLD_FILE) else ""))
    return 0


def cmd_selftest() -> int:
    # 文档"固定参数示例"：POST RunInstances，期望签名 06563a9e…3283c0
    h = sign("POST", "ecs.cn-shanghai.aliyuncs.com", "RunInstances", "2014-05-26",
             {"ImageId": "win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd", "RegionId": "cn-shanghai"},
             "YourAccessKeyId", "YourAccessKeySecret", "2023-10-26T10:22:32Z", "3156853299f313e23d1673dc12e1703d")
    want = "06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0"
    ok = h["Authorization"].endswith("Signature=" + want)
    log("签名自检" + ("通过" if ok else f"失败：{h['Authorization']}"))
    return 0 if ok else 1


def main(argv: list) -> int:
    if not argv:
        log(__doc__ or "用法：mp-dns.py up|down|release|status|selftest")
        return 2
    cmd = argv[0]
    try:
        if cmd == "up":
            wait = int(argv[argv.index("--wait") + 1]) if "--wait" in argv else 0
            return cmd_up(wait)
        if cmd == "down":
            return cmd_down("--hold" in argv)
        if cmd == "release":
            if os.path.exists(HOLD_FILE):
                os.remove(HOLD_FILE)
            return cmd_up(0)
        if cmd == "status":
            return cmd_status()
        if cmd == "selftest":
            return cmd_selftest()
    except ApiError as e:
        log(str(e))
        return 1
    log(f"未知命令 {cmd}")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
