#!/usr/bin/env python3
# classifieds8 proof harness — synthetic isolated stack only.
# Backend http://127.0.0.1:3788, PG 127.0.0.1:5588/diarbnegm_c8p
# Closes adv8 NOT RUN items: Devanagari receipt dup (ad + cross
# reference), ledger pending/orphan exclusion, creator self-dealing
# on reports, dup-report + ledger-heal races, listAds team shape,
# activeAds truncation signal (header + unified body + frontend).
import concurrent.futures as cf
import datetime
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

BASE = "http://127.0.0.1:3788"
PSQL = "/var/tmp/pg16-c8p/bin/psql"
DB = "postgresql://diarbnegm@127.0.0.1:5588/diarbnegm_c8p"
ENV = dict(os.environ, LD_LIBRARY_PATH="/var/tmp/pg16-c8p/lib")
WT = os.path.expanduser("~/workspace/diarb-negm-classifieds8-proof-20261222")

REQ = 0
RACES = 0
RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), str(detail)[:400]))
    print(("PASS " if cond else "FAIL ") + name + (" | " + str(detail)[:300] if detail else ""), flush=True)
    return bool(cond)


def req(method, path, token=None, body=None, headers=False):
    global REQ
    REQ += 1
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    if token:
        r.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            raw = resp.read().decode()
            try:
                out = json.loads(raw) if raw else {}
            except Exception:
                out = {"_raw": raw}
            return (resp.status, out, dict(resp.headers)) if headers else (resp.status, out)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            out = json.loads(raw) if raw else {}
        except Exception:
            out = {"_raw": raw}
        return (e.code, out, dict(e.headers)) if headers else (e.code, out)


def sql(q):
    out = subprocess.run([PSQL, DB, "-v", "ON_ERROR_STOP=1", "-tA", "-F", "|", "-c", q],
                         capture_output=True, text=True, env=ENV, timeout=300)
    if out.returncode != 0:
        raise RuntimeError("SQL failed: " + q[:200] + " :: " + out.stderr[:500])
    return out.stdout.strip()


def sql1(q):
    s = sql(q)
    return s.splitlines()[0] if s else ""


def esc(s):
    return str(s).replace("'", "''")


def race(fn_list):
    global RACES
    RACES += 1
    with cf.ThreadPoolExecutor(max_workers=len(fn_list)) as ex:
        return list(ex.map(lambda f: f(), fn_list))


# ---------- setup ----------
env = {}
for line in open("/var/tmp/pg16-c8p-run/env.sh"):
    if "=" in line:
        k, v = line.strip().split("=", 1)
        env[k] = v
st, owner_body = req("POST", "/auth/login", body={"phone": "01000000000", "password": env["OWNER_PASSWORD"]})
OWNER = owner_body.get("token")
check("setup owner login", st in (200, 201) and OWNER, st)

seq = [0]


def fresh_user(name):
    seq[0] += 1
    phone = "0118%07d" % ((int(uuid.uuid4().int % 8000000) + seq[0] * 149) % 9000000 + 1000000)
    st, b = req("POST", "/auth/register", body={"phone": phone, "password": "ProofPass12345", "fullName": name})
    assert st == 201, (st, b)
    st, v = req("POST", "/auth/verify-phone", body={"phone": phone, "code": b["code"]})
    assert st in (200, 201), (st, v)
    st, me = req("GET", "/auth/me", v["token"])
    return {"id": me["id"], "token": v["token"], "phone": phone, "name": name}


advertiser = fresh_user("معلن إثبات ثمانية تجريبي")
reporter = fresh_user("مبلغ إثبات ثمانية تجريبي")
team_view = fresh_user("عضو فريق عرض ثمانية تجريبي")

CAT = {r.split("|")[0]: r.split("|")[1] for r in sql("select slug,id from categories").splitlines()}
REST = sql1("select id from vendors where \"nameAr\" like '%الشيف%' limit 1")
MERGED = sql1("select id from vendors where \"nameAr\"='الإعلانات المبوبة' limit 1")
today = datetime.date.today()
d0 = (today - datetime.timedelta(days=1)).isoformat()
d1 = (today + datetime.timedelta(days=30)).isoformat()


def insert_vendor(name, cat_slug, owner_id, status="approved", activation="active"):
    return sql1(
        "insert into vendors (\"ownerId\",\"nameAr\",\"categoryId\",status,\"activationState\",\"revenueModel\") "
        f"values ('{owner_id}','{esc(name)}','{CAT[cat_slug]}','{status}','{activation}','subscription') returning id")


def insert_ad(vendor, title, status="pending", paid=100, price=100, pay_status="receipt_submitted",
              created_by=None, kind="campaign", receipt=None, receipt_norm="__auto__", method="vodafone_cash",
              ad_type=None):
    receipt = receipt or ("RCPT-" + uuid.uuid4().hex[:10])
    cb = f"'{created_by}'" if created_by else "null"
    rn = "null" if receipt_norm is None else f"'{esc(receipt_norm)}'"
    if receipt_norm == "__auto__":
        rn = f"'{esc(receipt)}'"
    at = f"'{esc(ad_type)}'" if ad_type else "null"
    return sql1(
        "insert into ad_campaigns (\"vendorId\",package,\"titleAr\",price,kind,status,\"paidAmount\",\"receiptNumber\","
        f"\"receiptNumberNorm\",\"paymentMethod\",\"paymentStatus\",\"createdById\",\"adType\",\"startsAt\",\"endsAt\",\"paidAt\","
        "\"idempotencyKey\",\"reviewNote\",\"reviewedBy\") "
        f"values ('{vendor}','monthly','{esc(title)}',{price},'{kind}','{status}',{paid},'{esc(receipt)}',{rn},"
        f"'{method}','{pay_status}',{cb},{at},'{d0}','{d1}',now(),'idem-{uuid.uuid4().hex[:8]}','ملاحظة مراجعة سرية','{advertiser['id']}') returning id")


def ad_state(ad):
    r = sql1(f"select status,\"paymentStatus\" from ad_campaigns where id='{ad}'")
    led = sql1(f"select count(*)||':'||coalesce(sum(amount),0) from ad_payments where \"adId\"='{ad}'")
    return r, led


def create_listing(title, receipt, method="vodafone_cash", token=None):
    return req("POST", "/ads", token or advertiser["token"], {
        "kind": "listing", "package": "monthly", "titleAr": title,
        "price": 200, "paidAmount": 200, "itemPrice": 500,
        "receiptNumber": receipt, "paymentMethod": method,
        "contactPhone": advertiser["phone"],
    })


# ---------- 1. Devanagari receipt: ad path ----------
_base = "%010d" % (int(uuid.uuid4().int % 9000000000) + 1000000000)
def _script(digits, zero):
    return "".join(chr(zero + int(c)) for c in digits)
DEVA = _script(_base, 0x0966)   # Devanagari digits
WEST = _base
st, ad_a = create_listing("إعلان ديوناغري أول إثبات", DEVA)
check("P1-1 create ad with Devanagari receipt 201", st in (200, 201) and ad_a.get("id"), (st, ad_a))
norm = sql1(f"select coalesce(\"receiptNumberNorm\",'NULL') from ad_campaigns where id='{ad_a.get('id')}'")
check("P1-1 stored receiptNumberNorm folds Devanagari", norm == WEST, norm)
st, dup = create_listing("إعلان ديوناغري مكرر إثبات", WEST)
check("P1-1 same owner western-digit dup rejected 409 (ad path)",
      st == 409 and "مستخدم" in json.dumps(dup, ensure_ascii=False), (st, dup))
st, dup2 = create_listing("إعلان ديوناغري مكرر ثان", DEVA)
check("P1-1 same owner Devanagari dup rejected 409 (ad path)", st == 409, (st, dup2))
n_ads = sql1(f"select count(*) from ad_campaigns where \"receiptNumberNorm\"='{WEST}'")
check("P1-1 exactly one ad carries the reference", n_ads == "1", n_ads)

# legacy NULL-norm row (pre-column, exotic digits) still scanned in JS
legacy = insert_ad(MERGED, "إعلان قديم بلا norm إثبات", created_by=advertiser["id"],
                   receipt=_script("%010d" % (int(_base) + 1), 0x0966), receipt_norm=None)
st, dup3 = create_listing("إعلان يصطدم بقديم إثبات", "%010d" % (int(_base) + 1))
check("P1-1 legacy NULL-norm Devanagari row blocks western dup 409", st == 409, (st, dup3))

# ---------- 2. cross-reference path (subscription receipt vs ad) ----------
own_v = insert_vendor("نشاط معلن إثبات ثمانية تجريبي", "restaurants", advertiser["id"])
plan = sql1(f"insert into subscription_plans (\"nameAr\",\"categoryId\",\"priceMonthly\") "
            f"values ('باقة إثبات ثمانية','{CAT['restaurants']}',200) returning id")
sql(f"insert into subscriptions (\"vendorId\",\"planId\",\"startsAt\",\"endsAt\",status) "
    f"values ('{own_v}','{plan}','{d0}','{d1}','active')")
st, cross = req("POST", f"/subscriptions/vendor/{own_v}/submit-receipt", advertiser["token"],
                {"method": "wallet", "amount": 200, "receiptNumber": WEST})
check("P1-1 cross-reference: subscription receipt reusing ad reference rejected 409",
      st == 409, (st, cross))
# reverse direction: subscription first (Devanagari), then ad (western)
own_v2 = insert_vendor("نشاط معلن ثان إثبات", "shops", advertiser["id"])
sql(f"insert into subscriptions (\"vendorId\",\"planId\",\"startsAt\",\"endsAt\",status) "
    f"values ('{own_v2}','{plan}','{d0}','{d1}','active')")
st, sub_ok = req("POST", f"/subscriptions/vendor/{own_v2}/submit-receipt", advertiser["token"],
                 {"method": "wallet", "amount": 200, "receiptNumber": _script("%010d" % (int(_base) + 2), 0x0966)})
check("P1-1 subscription receipt Devanagari accepted first", st in (200, 201), (st, sub_ok))
st, dup4 = create_listing("إعلان يصطدم باشتراك إثبات", "%010d" % (int(_base) + 2))
check("P1-1 cross-reference: ad reusing subscription reference rejected 409", st == 409, (st, dup4))

# concurrent creates, same reference in mixed digit scripts: one winner
_race_base = "%010d" % (int(_base) + 3)
scripts = [_race_base, _script(_race_base, 0x0966), _script(_race_base, 0x0660), _script(_race_base, 0xFF10)]
res = race([(lambda r=r: create_listing("إعلان سباق إيصال إثبات", r)) for r in scripts])
codes = [r[0] for r in res]
wins = sum(1 for c in codes if c in (200, 201))
check("RACE ad create same reference x4 scripts: one winner, losers 409, no 500",
      wins == 1 and all(c in (200, 201, 409) for c in codes), codes)

# ---------- 3. ledger excludes pending / orphan / rejected ----------
st, led0 = req("GET", "/finance/ledger?limit=1", OWNER)
tot0 = led0.get("totals", {})
pend_ad = insert_ad(REST, "إعلان معلق دفتر إثبات", status="pending", created_by=advertiser["id"])
rej_ad = insert_ad(REST, "إعلان مرفوض دفتر إثبات", status="rejected", created_by=advertiser["id"])
orphan_id = str(uuid.uuid4())
for ad_id, amt in ((pend_ad, 777), (rej_ad, 888), (orphan_id, 999)):
    sql(f"insert into ad_payments (\"adId\",\"vendorId\",amount,\"paidAt\",source) "
        f"values ('{ad_id}','{REST}',{amt},now(),'live')")
st, led1 = req("GET", "/finance/ledger?limit=500", OWNER)
rows = led1.get("rows") or led1.get("items") or []
amounts = [float(r.get("amount", 0)) for r in rows if isinstance(r, dict)]
check("P1-2 ledger rows exclude pending/rejected/orphan ad payments",
      all(a not in amounts for a in (777.0, 888.0, 999.0)), amounts[:20])
tot1 = led1.get("totals", {})
check("P1-2 ledger totals unchanged by pending/orphan rows",
      tot0 == tot1, (tot0, tot1))
# control: approved ad payment DOES count
appr_ad = insert_ad(REST, "إعلان معتمد دفتر إثبات", status="approved", pay_status="verified",
                    created_by=advertiser["id"])
sql(f"insert into ad_payments (\"adId\",\"vendorId\",amount,\"paidAt\",source) "
    f"values ('{appr_ad}','{REST}',666,now(),'live')")
st, led2 = req("GET", "/finance/ledger?limit=500", OWNER)
rows2 = led2.get("rows") or led2.get("items") or []
amounts2 = [float(r.get("amount", 0)) for r in rows2 if isinstance(r, dict)]
check("P1-2 control: approved ad payment appears in ledger", 666.0 in amounts2, amounts2[:20])
sql(f"delete from ad_payments where \"adId\" in ('{pend_ad}','{rej_ad}','{orphan_id}','{appr_ad}')")

# ---------- 4. creator cannot decide report on own ad ----------
st, role = req("POST", "/admin/roles", OWNER,
               {"name": "c8p-reports-" + uuid.uuid4().hex[:6], "permissions": ["user_reports.manage", "user_reports.view"]})
assert st in (200, 201) and role.get("id"), (st, role)
st, asg = req("POST", f"/admin/users/{advertiser['id']}/assign-role", OWNER, {"customRoleId": role["id"]})
assert st in (200, 201), (st, asg)
own_ad = insert_ad(MERGED, "إعلان منشئ بلاغ إثبات", status="approved", pay_status="verified",
                   created_by=advertiser["id"])
sql(f"insert into ad_payments (\"adId\",\"vendorId\",amount,\"paidAt\",source) values ('{own_ad}','{MERGED}',100,now(),'live')")
st, rep = req("POST", "/reports", reporter["token"], {"kind": "ad", "targetId": own_ad, "reason": "بلاغ على إعلان المنشئ"})
assert st in (200, 201) and rep.get("id"), (st, rep)
for action in ("dismiss", "ban"):
    st, act = req("POST", f"/reports/{rep['id']}/action", advertiser["token"], {"action": action})
    check(f"P1-3 creator cannot {action} report on own ad (403)", st == 403, (st, act))
rep_status = sql1(f"select status from user_reports where id='{rep['id']}'")
check("P1-3 report still open after creator attempts", rep_status == "new", rep_status)
st, act = req("POST", f"/reports/{rep['id']}/action", OWNER, {"action": "dismiss"})
check("P1-3 control: owner can dismiss the same report", st in (200, 201), (st, act))

# ---------- 5. races: dup report + ledger heal ----------
race_ad = insert_ad(REST, "إعلان سباق بلاغ ثمانية", status="approved", pay_status="verified",
                    created_by=advertiser["id"])
res = race([lambda: req("POST", "/reports", reporter["token"],
                        {"kind": "ad", "targetId": race_ad, "reason": "سباق تكرار ثمانية"}) for _ in range(6)])
codes = [r[0] for r in res]
open_n = sql1(f"select count(*) from user_reports where \"targetId\"='{race_ad}' and status='new' and \"reporterId\"='{reporter['id']}'")
ids = {r[1].get("id") for r in res}
check("RACE dup reports x6: exactly one open, same id, no 500",
      open_n == "1" and len(ids) == 1 and all(c < 500 for c in codes), (codes, open_n, ids))

heal_ad = insert_ad(REST, "إعلان سباق شفاء ثمانية", status="approved", pay_status="receipt_submitted",
                    created_by=advertiser["id"])
res = race([lambda: req("POST", f"/ads/{heal_ad}/review", OWNER, {"status": "approved"}) for _ in range(8)])
codes = [r[0] for r in res]
check("RACE ledger heal x8: one winner row, no 500 (savepoint)",
      ad_state(heal_ad) == ("approved|verified", "1:100.00") and all(c < 500 for c in codes),
      (codes, ad_state(heal_ad)))

# ---------- 6. listAds team shape sanitized ----------
sql("insert into vendor_team_members (\"vendorId\",\"userId\",role,permissions,status) values "
    f"('{REST}','{team_view['id']}','employee','[\"ads.view\"]'::jsonb,'active')")
team_ad = insert_ad(REST, "إعلان فريق منقى إثبات", created_by=advertiser["id"],
                    receipt="TEAMSECRET" + _base, receipt_norm="TEAMSECRET" + _base)
st, lst = req("GET", "/ads?limit=100", team_view["token"])
items = lst.get("items", lst) if isinstance(lst, dict) else lst
row = next((a for a in items if a.get("id") == team_ad), None) if isinstance(items, list) else None
hidden = ["receiptNumber", "receiptNumberNorm", "idempotencyKey", "reviewNote",
          "reviewedBy", "createdById", "paidAmount", "paidAt"]
check("P2-10 listAds team reader sees ad without payment/review fields",
      row is not None and all(k not in row for k in hidden),
      (st, sorted(row.keys()) if row else None))
check("P2-10 team payload carries no receipt secret anywhere",
      ("TEAMSECRET" + _base) not in json.dumps(lst), st)
st, lst_o = req("GET", "/ads?limit=100", OWNER)
items_o = lst_o.get("items", lst_o) if isinstance(lst_o, dict) else lst_o
row_o = next((a for a in items_o if a.get("id") == team_ad), None) if isinstance(items_o, list) else None
check("P2-10 control: owner listAds row keeps receipt fields",
      row_o is not None and row_o.get("receiptNumber") == "TEAMSECRET" + _base, st)

# ---------- 7. activeAds truncation announced ----------
sql("delete from ad_campaigns where \"adType\"='c8p-trunc'")
weak_v = insert_vendor("نشاط غير مفعل ثمانية", "restaurants", advertiser["id"], activation="pending_payment")
sql("insert into ad_campaigns (\"vendorId\",package,\"titleAr\",price,kind,status,\"paidAmount\",\"receiptNumber\","
    "\"paymentMethod\",\"paymentStatus\",\"adType\",\"startsAt\",\"endsAt\",\"paidAt\") "
    f"select '{weak_v}','monthly','إعلان قطع ثمانية '||g,100,'campaign','approved',100,'RCPT-C8P-'||g,"
    f"'vodafone_cash','verified','c8p-trunc','{d0}','{d1}',now() from generate_series(1,20100) g")
st, act, hdrs = req("GET", "/ads/active?limit=1&type=c8p-trunc", headers=True)
trunc_hdr = hdrs.get("X-Ads-Scan-Truncated") or hdrs.get("x-ads-scan-truncated")
check("P2-9 GET /ads/active truncation header true past cap",
      st == 200 and str(trunc_hdr).lower() == "true", (st, trunc_hdr, len(act) if isinstance(act, list) else act))
st, uni = req("GET", "/ads/unified?limit=1&type=c8p-trunc")
check("P2-9 GET /ads/unified body scanTruncated true + cap",
      st == 200 and uni.get("scanTruncated") is True and uni.get("candidateScanCap") == 20001,
      (st, uni.get("scanTruncated"), uni.get("candidateScanCap")))
st, act2, hdrs2 = req("GET", "/ads/active?limit=1&type=%D8%A8%D9%8A%D8%B9", headers=True)
trunc2 = hdrs2.get("X-Ads-Scan-Truncated") or hdrs2.get("x-ads-scan-truncated")
check("P2-9 control: untruncated scan header false",
      st == 200 and str(trunc2).lower() == "false", (st, trunc2))
# CORS preflight exposes the header cross-origin
r = urllib.request.Request(BASE + "/ads/active", method="OPTIONS")
r.add_header("Origin", "https://ahmed99220022-create.github.io")
r.add_header("Access-Control-Request-Method", "GET")
try:
    with urllib.request.urlopen(r, timeout=30) as resp:
        expose = resp.headers.get("Access-Control-Expose-Headers", "")
        pre_status = resp.status
except urllib.error.HTTPError as e:
    expose = e.headers.get("Access-Control-Expose-Headers", "")
    pre_status = e.code
check("P2-9 CORS exposes X-Ads-Scan-Truncated",
      "X-Ads-Scan-Truncated" in expose, (pre_status, expose))
sql(f"delete from ad_campaigns where \"vendorId\"='{weak_v}'")

# ---------- 8. frontend static: warning renders ar/en ----------
fe = open(os.path.join(WT, "frontend/index.html"), encoding="utf-8").read()
check("FE header+body capture wired",
      "res.headers.get('X-Ads-Scan-Truncated')" in fe and "data.scanTruncated" in fe, "")
check("FE warning placed home/category/classifieds",
      fe.count("dnAdsTruncatedHTML()") >= 5, fe.count("dnAdsTruncatedHTML()"))
start = fe.index("function dnAdsTruncatedHTML()")
end = fe.index("\nfunction adsHomeHTML()", start)
helper = fe[start:end]
node_src = (
    "global.window={__dnAdsScanTruncated:true};"
    "global.icon=()=>'[i]';"
    "let lang='ar';global.dnLang=()=>lang;"
    + helper +
    "console.log(dnAdsTruncatedHTML());lang='en';console.log(dnAdsTruncatedHTML());"
    "window.__dnAdsScanTruncated=false;console.log(JSON.stringify(dnAdsTruncatedHTML()));"
)
out = subprocess.run(["node", "-e", node_src], capture_output=True, text=True, timeout=60)
lines = out.stdout.strip().splitlines()
check("FE warning renders Arabic in place",
      len(lines) == 3 and "قائمة غير كاملة" in lines[0] and 'data-dn-ads-truncated="1"' in lines[0],
      lines[0][:200] if lines else out.stderr[:200])
check("FE warning renders English in place",
      len(lines) == 3 and "Partial list" in lines[1], lines[1][:200] if len(lines) > 1 else "")
check("FE no warning when not truncated",
      len(lines) == 3 and lines[2] == '""', lines[2] if len(lines) > 2 else "")

fails = [r for r in RESULTS if not r[1]]
print(json.dumps({"checks": len(RESULTS), "pass": len(RESULTS) - len(fails), "fail": len(fails),
                  "http_requests": REQ, "race_groups": RACES,
                  "fails": [f[0] for f in fails]}, ensure_ascii=False))
sys.exit(1 if fails else 0)
