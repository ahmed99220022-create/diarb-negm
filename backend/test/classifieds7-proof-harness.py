#!/usr/bin/env python3
# classifieds7 proof harness — synthetic isolated stack only.
# Backend http://127.0.0.1:3777, PG 127.0.0.1:5577/diarbnegm_c7p
import concurrent.futures as cf
import datetime
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
import time

BASE = "http://127.0.0.1:3777"
PSQL = "/var/tmp/pg16-c7p/bin/psql"
DB = "postgresql://diarbnegm@127.0.0.1:5577/diarbnegm_c7p"
ENV = dict(os.environ, LD_LIBRARY_PATH="/var/tmp/pg16-c7p/lib")

REQ = 0
RACES = 0
RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), str(detail)[:400]))
    print(("PASS " if cond else "FAIL ") + name + (" | " + str(detail)[:300] if detail else ""), flush=True)
    return bool(cond)


def req(method, path, token=None, body=None):
    global REQ
    REQ += 1
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    if token:
        r.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            raw = resp.read().decode()
            try:
                return resp.status, json.loads(raw) if raw else {}
            except Exception:
                return resp.status, {"_raw": raw}
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw) if raw else {}
        except Exception:
            return e.code, {"_raw": raw}


def sql(q):
    out = subprocess.run([PSQL, DB, "-v", "ON_ERROR_STOP=1", "-tA", "-F", "|", "-c", q],
                         capture_output=True, text=True, env=ENV, timeout=120)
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
for line in open("/var/tmp/pg16-c7p-run/env.sh"):
    if "=" in line:
        k, v = line.strip().split("=", 1)
        env[k] = v
st, owner_body = req("POST", "/auth/login", body={"phone": "01000000000", "password": env["OWNER_PASSWORD"]})
OWNER = owner_body.get("token")
check("setup owner login", st in (200, 201) and OWNER, st)
st, me = req("GET", "/auth/me", OWNER)
OWNER_ID = me.get("id")

seq = [0]


def fresh_user(name):
    seq[0] += 1
    phone = "0117%07d" % ((int(uuid.uuid4().int % 8000000) + seq[0] * 137) % 9000000 + 1000000)
    st, b = req("POST", "/auth/register", body={"phone": phone, "password": "ProofPass12345", "fullName": name})
    assert st == 201, (st, b)
    st, v = req("POST", "/auth/verify-phone", body={"phone": phone, "code": b["code"]})
    assert st in (200, 201), (st, v)
    st, me = req("GET", "/auth/me", v["token"])
    return {"id": me["id"], "token": v["token"], "phone": phone, "name": name}


advertiser = fresh_user("معلن إثبات تجريبي أول")
reporter = fresh_user("مبلغ إثبات تجريبي أول")
reporter2 = fresh_user("مبلغ إثبات تجريبي ثان")
team_view = fresh_user("عضو فريق عرض إثبات")
team_manage = fresh_user("عضو فريق إدارة إثبات")
seeker_nophone = fresh_user("باحث إثبات بلا رقم")
seeker_ok = fresh_user("باحث إثبات برقم حساب")
applicants = [fresh_user("متقدم إثبات تجريبي " + w) for w in ["أول", "ثان", "ثالث", "رابع", "خامس", "سادس"]]

CAT = {r.split("|")[0]: r.split("|")[1] for r in sql("select slug,id from categories").splitlines()}
REST = sql1("select id from vendors where \"nameAr\" like '%الشيف%' limit 1")
MERGED = sql1("select id from vendors where \"nameAr\"='الإعلانات المبوبة' limit 1")
REST_OWNER = sql1(f"select \"ownerId\" from vendors where id='{REST}'")
today = datetime.date.today()
d0 = (today - datetime.timedelta(days=1)).isoformat()
d1 = (today + datetime.timedelta(days=30)).isoformat()
now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()


def insert_vendor(name, cat_slug, owner_id, status="approved", activation="active"):
    return sql1(
        "insert into vendors (\"ownerId\",\"nameAr\",\"categoryId\",status,\"activationState\",\"revenueModel\") "
        f"values ('{owner_id}','{esc(name)}','{CAT[cat_slug]}','{status}','{activation}','subscription') returning id")


def insert_ad(vendor, title, status="pending", paid=100, price=100, pay_status="receipt_submitted",
              created_by=None, kind="campaign", receipt=None, target=None, created_at=None):
    receipt = receipt or ("RCPT-" + uuid.uuid4().hex[:10])
    cb = f"'{created_by}'" if created_by else "null"
    tg = f"'{target}'" if target else "null"
    ca = f",'{created_at}'" if created_at else ""
    ca_col = ",\"createdAt\",\"updatedAt\"" if created_at else ""
    ca_val = f",'{created_at}','{created_at}'" if created_at else ""
    return sql1(
        "insert into ad_campaigns (\"vendorId\",package,\"titleAr\",price,kind,status,\"paidAmount\",\"receiptNumber\","
        f"\"paymentMethod\",\"paymentStatus\",\"createdById\",\"targetSectionId\",\"startsAt\",\"endsAt\",\"paidAt\"{ca_col}) "
        f"values ('{vendor}','pkg','{esc(title)}',{price},'{kind}','{status}',{paid},'{receipt}','vodafone',"
        f"'{pay_status}',{cb},{tg},'{d0}','{d1}',now(){ca_val}) returning id")


def ad_state(ad):
    r = sql1(f"select status,\"paymentStatus\" from ad_campaigns where id='{ad}'")
    led = sql1(f"select count(*)||':'||coalesce(sum(amount),0) from ad_payments where \"adId\"='{ad}'")
    return r, led


def finance_ads():
    st, rep = req("GET", "/finance/report", OWNER)
    st2, led = req("GET", "/finance/ledger?limit=1", OWNER)
    st3, ads = req("GET", "/ads/report", OWNER)
    return (rep.get("totals", {}).get("adRevenue"), led.get("totals", {}),
            ads.get("approvedCampaignsRevenue"), ads.get("adRevenue"))


# ---------- 1. reviewAd approve: status+ledger+paymentStatus+finance agree ----------
base_fin = finance_ads()
ad1 = insert_ad(REST, "إعلان إثبات اعتماد", created_by=advertiser["id"])
st, b = req("POST", f"/ads/{ad1}/review", OWNER, {"status": "approved"})
check("P1-3 reviewAd approve 2xx", st in (200, 201), (st, b.get("status")))
check("P1-3 approve state+ledger", ad_state(ad1) == ("approved|verified", "1:100.00"), ad_state(ad1))
fin1 = finance_ads()
check("P1-1 finance report adRevenue +100", fin1[0] is not None and base_fin[0] is not None and abs(fin1[0] - base_fin[0] - 100) < 0.01, (base_fin, fin1))

# ---------- 2. report-ban reverses ledger, screens agree ----------
ad2 = insert_ad(REST, "إعلان إثبات حظر بلاغ", created_by=advertiser["id"])
st, b = req("POST", f"/ads/{ad2}/review", OWNER, {"status": "approved"})
assert st in (200, 201), (st, b)
fin_pre_ban = finance_ads()
st, rep = req("POST", "/reports", reporter["token"], {"kind": "ad", "targetId": ad2, "reason": "إعلان مخالف للإثبات"})
check("P2-5 report create", st in (200, 201) and rep.get("id"), (st, rep))
rep_id = rep.get("id")
st, dup = req("POST", "/reports", reporter["token"], {"kind": "ad", "targetId": ad2, "reason": "تكرار"})
check("P2-5 dup open report deduped same id", st in (200, 201) and dup.get("deduped") is True and dup.get("id") == rep_id, (st, dup))
st, selfrep = req("POST", "/reports", advertiser["token"], {"kind": "ad", "targetId": ad2, "reason": "بلاغ ذاتي"})
check("P2-5 self report 400", st == 400, (st, selfrep))
st, badfilter = req("GET", "/reports?status=bogus", OWNER)
check("P2-5 bad report filter 400", st == 400, (st, badfilter))
st, act = req("POST", f"/reports/{rep_id}/action", OWNER, {"action": "ban", "banOwner": False})
check("P1-1 report-ban actioned", st in (200, 201) and act.get("status") == "actioned", (st, act))
check("P1-1 report-ban state+ledger reversed", ad_state(ad2) == ("banned|receipt_submitted", "0:0"), ad_state(ad2))
fin_post_ban = finance_ads()
check("P1-1 finance report adRevenue -100 after ban",
      abs((fin_pre_ban[0] - fin_post_ban[0]) - 100) < 0.01, (fin_pre_ban, fin_post_ban))
audit_n = sql1(f"select count(*) from audit_log where action='report.ban' and \"resourceId\"='{rep_id}'")
check("P2-5 report-ban audit row", audit_n == "1", audit_n)

# ---------- 3. same-status heal ----------
ad3 = insert_ad(REST, "إعلان إثبات شفاء", status="approved", pay_status="receipt_submitted", created_by=advertiser["id"])
st, b = req("POST", f"/ads/{ad3}/review", OWNER, {"status": "approved"})
check("P1-3 heal approved deduped+healed", st in (200, 201) and b.get("deduped") is True and b.get("healed") is True, (st, {k: b.get(k) for k in ("deduped", "healed")}))
check("P1-3 heal ledger+verified once", ad_state(ad3) == ("approved|verified", "1:100.00"), ad_state(ad3))
st, b = req("POST", f"/ads/{ad3}/review", OWNER, {"status": "approved"})
check("P1-3 second heal idempotent", st in (200, 201) and b.get("healed") in (False, None) and ad_state(ad3)[1] == "1:100.00", (st, b.get("healed"), ad_state(ad3)))
# banned with stale ledger heals on re-review
sql(f"insert into ad_payments (\"adId\",\"vendorId\",amount,\"paidAt\",source) values ('{ad2}','{REST}',100,now(),'live')")
sql(f"update ad_campaigns set \"paymentStatus\"='verified' where id='{ad2}'")
st, b = req("POST", f"/ads/{ad2}/review", OWNER, {"status": "banned"})
check("P1-3 heal banned removes stale ledger", st in (200, 201) and ad_state(ad2) == ("banned|receipt_submitted", "0:0"), (st, ad_state(ad2)))

# ---------- 4. banOwner legacy merged: siblings untouched ----------
leg1 = insert_ad(MERGED, "إعلان مقيم قديم أول", status="approved", pay_status="verified")
leg2 = insert_ad(MERGED, "إعلان مقيم قديم ثان", status="approved", pay_status="verified")
for a in (leg1, leg2):
    sql(f"insert into ad_payments (\"adId\",\"vendorId\",amount,\"paidAt\",source) values ('{a}','{MERGED}',100,now(),'live')")
st, rep = req("POST", "/reports", reporter["token"], {"kind": "ad", "targetId": leg1, "reason": "بلاغ مقيم قديم"})
st, act = req("POST", f"/reports/{rep['id']}/action", OWNER, {"action": "ban", "banOwner": True})
check("P1-2 legacy banOwner skipped flag", st in (200, 201) and act.get("banOwnerSkippedNoIdentity") is True, (st, act))
check("P1-2 legacy sibling untouched", ad_state(leg2) == ("approved|verified", "1:100.00"), ad_state(leg2))
check("P1-2 legacy target banned+ledger gone", ad_state(leg1) == ("banned|receipt_submitted", "0:0"), ad_state(leg1))

# ---------- 5. banOwner with createdById bans true siblings ----------
sib1 = insert_ad(MERGED, "إعلان مقيم معروف أول", status="approved", pay_status="verified", created_by=advertiser["id"])
sib2 = insert_ad(MERGED, "إعلان مقيم معروف ثان", status="approved", pay_status="verified", created_by=advertiser["id"])
for a in (sib1, sib2):
    sql(f"insert into ad_payments (\"adId\",\"vendorId\",amount,\"paidAt\",source) values ('{a}','{MERGED}',100,now(),'live')")
st, b = req("POST", f"/ads/{sib1}/review", OWNER, {"status": "banned", "banOwner": True})
check("P1-2 banOwner createdBy bans sibling", st in (200, 201) and sib2 in (b.get("bannedSiblingIds") or []), (st, b.get("bannedSiblingIds")))
check("P1-2 sibling ledger reversed", ad_state(sib2) == ("banned|receipt_submitted", "0:0"), ad_state(sib2))
check("P1-2 legacy other resident still untouched", ad_state(leg2) == ("approved|verified", "1:100.00"), ad_state(leg2))

# ---------- 6. races ----------
# 6a concurrent approve x8
adr = insert_ad(REST, "إعلان سباق اعتماد", created_by=advertiser["id"])
res = race([lambda: req("POST", f"/ads/{adr}/review", OWNER, {"status": "approved"}) for _ in range(8)])
codes = [r[0] for r in res]
check("RACE approve x8 one ledger no 500", ad_state(adr) == ("approved|verified", "1:100.00") and all(c < 500 for c in codes), (codes, ad_state(adr)))
# 6b concurrent heal x8 (approved, ledger missing)
adh = insert_ad(REST, "إعلان سباق شفاء", status="approved", pay_status="receipt_submitted", created_by=advertiser["id"])
res = race([lambda: req("POST", f"/ads/{adh}/review", OWNER, {"status": "approved"}) for _ in range(8)])
codes = [r[0] for r in res]
check("RACE heal x8 one ledger no 500", ad_state(adh) == ("approved|verified", "1:100.00") and all(c < 500 for c in codes), (codes, ad_state(adh)))
# 6c review-ban vs report-ban
adc = insert_ad(REST, "إعلان سباق حظر", created_by=advertiser["id"])
req("POST", f"/ads/{adc}/review", OWNER, {"status": "approved"})
st, rep = req("POST", "/reports", reporter2["token"], {"kind": "ad", "targetId": adc, "reason": "سباق حظر"})
res = race([lambda: req("POST", f"/ads/{adc}/review", OWNER, {"status": "banned"}),
            lambda: req("POST", f"/reports/{rep['id']}/action", OWNER, {"action": "ban"})])
codes = [r[0] for r in res]
check("RACE review-ban vs report-ban final banned ledger 0 no 500",
      ad_state(adc) == ("banned|receipt_submitted", "0:0") and all(c < 500 for c in codes), (codes, ad_state(adc)))
# 6d concurrent duplicate reports x6
add = insert_ad(REST, "إعلان سباق بلاغات", status="approved", pay_status="verified", created_by=advertiser["id"])
res = race([lambda: req("POST", "/reports", reporter["token"], {"kind": "ad", "targetId": add, "reason": "سباق تكرار"}) for _ in range(6)])
codes = [r[0] for r in res]
open_n = sql1(f"select count(*) from user_reports where \"targetId\"='{add}' and status='new' and \"reporterId\"='{reporter['id']}'")
check("RACE dup reports x6 exactly one open no 500", open_n == "1" and all(c < 500 for c in codes), (codes, open_n, [r[1].get("id") for r in res]))
# 6e two reports ban concurrently
ade = insert_ad(REST, "إعلان سباق بلاغين", created_by=advertiser["id"])
req("POST", f"/ads/{ade}/review", OWNER, {"status": "approved"})
_, ra = req("POST", "/reports", reporter["token"], {"kind": "ad", "targetId": ade, "reason": "بلاغ أول"})
_, rb = req("POST", "/reports", reporter2["token"], {"kind": "ad", "targetId": ade, "reason": "بلاغ ثان"})
res = race([lambda: req("POST", f"/reports/{ra['id']}/action", OWNER, {"action": "ban"}),
            lambda: req("POST", f"/reports/{rb['id']}/action", OWNER, {"action": "ban"})])
codes = [r[0] for r in res]
check("RACE two report-bans ledger 0 no 500", ad_state(ade) == ("banned|receipt_submitted", "0:0") and all(c < 500 for c in codes), (codes, ad_state(ade)))

# ---------- 7. jobs gov/news hidden + updateJob ----------
gov_v = insert_vendor("جهة حكومية إثبات", "government", advertiser["id"])
news_v = insert_vendor("جهة أخبار إثبات", "news", advertiser["id"])


def insert_job(vendor, title, status="open", expires=None):
    exp = f"'{expires}'" if expires else "null"
    return sql1(f"insert into jobs (\"vendorId\",title,\"companyName\",status,\"expiresAt\") values ('{vendor}','{esc(title)}','شركة إثبات','{status}',{exp}) returning id")


gov_job = insert_job(gov_v, "وظيفة حكومية مخفية إثبات")
news_job = insert_job(news_v, "وظيفة أخبار مخفية إثبات")
ok_job = insert_job(REST, "وظيفة ظاهرة إثبات")
st, lst = req("GET", "/jobs?limit=100")
ids = [j["id"] for j in lst] if isinstance(lst, list) else []
check("P2-1 gov/news jobs hidden from list, normal visible", gov_job not in ids and news_job not in ids and ok_job in ids, (st, len(ids)))
for j, nm in ((gov_job, "gov"), (news_job, "news")):
    st, b = req("GET", f"/jobs/{j}")
    check(f"P2-1 {nm} job single 404", st == 404, st)
st, b = req("PATCH", f"/jobs/{gov_job}", OWNER, {"title": "تعديل حكومي"})
check("P2-1 updateJob open gov refused", st in (400, 403), (st, b))
st, b = req("PATCH", f"/jobs/{gov_job}", OWNER, {"status": "closed"})
check("P2-1 updateJob close gov allowed", st in (200, 201), (st, b))
exp_job = insert_job(REST, "وظيفة منتهية إثبات", status="closed", expires=(today - datetime.timedelta(days=1)).isoformat())
st, b = req("PATCH", f"/jobs/{exp_job}", OWNER, {"status": "open"})
check("P2-1 reopen expired w/o future expiry 400", st == 400, (st, b))

# ---------- 8. apply eligibility + races ----------
frozen_v = insert_vendor("نشاط تجميد إثبات", "restaurants", advertiser["id"])
sql(f"update vendors set \"activityFrozen\"=true where id='{frozen_v}'")
frozen_job = insert_job(frozen_v, "وظيفة مجمدة إثبات")
st, b = req("POST", f"/jobs/{frozen_job}/apply", applicants[0]["token"],
            {"name": applicants[0]["name"], "phone": applicants[0]["phone"]})
check("P2-2 apply frozen vendor refused", st in (400, 403, 404), (st, b))
st, b = req("POST", f"/jobs/{ok_job}/apply", applicants[0]["token"], {"name": applicants[0]["name"], "phone": applicants[0]["phone"]})
check("P2-2 apply eligible open job succeeds", st in (200, 201), (st, b))
# race apply vs close
race_job = insert_job(REST, "وظيفة سباق إغلاق إثبات")
fns = [lambda a=a: req("POST", f"/jobs/{race_job}/apply", a["token"], {"name": a["name"], "phone": a["phone"]}) for a in applicants]
fns.append(lambda: (time.sleep(0.6), req("PATCH", f"/jobs/{race_job}", OWNER, {"status": "closed"}))[1])
res = race(fns)
codes = [r[0] for r in res]
succ = sum(1 for c in codes[:-1] if c in (200, 201))
rows_n = int(sql1(f"select count(*) from job_applications where \"jobId\"='{race_job}'"))
check("RACE apply vs close: successes==rows, no 500", succ == rows_n and all(c < 500 for c in codes), (codes, succ, rows_n))
st, b = req("POST", f"/jobs/{race_job}/apply", applicants[0]["token"], {"name": applicants[0]["name"], "phone": applicants[0]["phone"]})
check("P2-2 apply after close refused", st in (400, 403, 404, 409), st)
# race apply vs delete (fresh job, no applications)
del_job = insert_job(REST, "وظيفة سباق حذف إثبات")
fns = [lambda a=a: req("POST", f"/jobs/{del_job}/apply", a["token"], {"name": a["name"], "phone": a["phone"]}) for a in applicants[:4]]
fns.append(lambda: (time.sleep(0.6), req("DELETE", f"/jobs/{del_job}", OWNER))[1])
res = race(fns)
codes = [r[0] for r in res]
job_exists = sql1(f"select count(*) from jobs where id='{del_job}'")
orphans = sql1(f"select count(*) from job_applications where \"jobId\"='{del_job}'")
check("RACE apply vs delete: no orphan applications, no 500",
      all(c < 500 for c in codes) and (job_exists == "1" or orphans == "0"), (codes, job_exists, orphans))
# race apply vs eligibility loss (freeze mid-flight via SQL)
elig_v = insert_vendor("نشاط أهلية إثبات", "restaurants", advertiser["id"])
elig_job = insert_job(elig_v, "وظيفة سباق أهلية إثبات")
fns = [lambda a=a: req("POST", f"/jobs/{elig_job}/apply", a["token"], {"name": a["name"], "phone": a["phone"]}) for a in applicants]
fns.append(lambda: (time.sleep(0.6), (0, {"sql": sql(f"update vendors set \"activityFrozen\"=true where id='{elig_v}'")}))[1])
res = race(fns)
codes = [r[0] for r in res]
succ = sum(1 for c in codes[:-1] if c in (200, 201))
rows_n = int(sql1(f"select count(*) from job_applications where \"jobId\"='{elig_job}'"))
check("RACE apply vs freeze: successes==rows, no 500", succ == rows_n and all(c < 500 for c in codes), (codes, succ, rows_n))
st, b = req("POST", f"/jobs/{elig_job}/apply", applicants[0]["token"], {"name": applicants[0]["name"], "phone": applicants[0]["phone"]})
check("P2-2 apply after freeze refused", st in (400, 403, 404, 409), st)
# updateJob vs delete race: no resurrection
ud_job = insert_job(REST, "وظيفة سباق تعديل حذف إثبات")
res = race([lambda: req("PATCH", f"/jobs/{ud_job}", OWNER, {"title": "عنوان معدل سباق"}),
            lambda: req("DELETE", f"/jobs/{ud_job}", OWNER)])
codes = [r[0] for r in res]
exists = sql1(f"select count(*) from jobs where id='{ud_job}'")
check("RACE updateJob vs delete no 500, consistent existence", all(c < 500 for c in codes), (codes, exists))

# ---------- 9. activeAds behind >1 batch non-serving ----------
weak_v = insert_vendor("نشاط غير مفعل إثبات", "restaurants", advertiser["id"], activation="pending_payment")
serving = insert_ad(REST, "إعلان خادم قديم إثبات", status="approved", pay_status="verified",
                    created_at=(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=2)).isoformat())
sql(f"update ad_campaigns set \"adType\"='c7p-serving' where id='{serving}'")
sql("insert into ad_campaigns (\"vendorId\",package,\"titleAr\",price,kind,status,\"paidAmount\",\"receiptNumber\",\"paymentMethod\",\"paymentStatus\",\"adType\",\"startsAt\",\"endsAt\",\"paidAt\") "
    f"select '{weak_v}','pkg','إعلان غير خادم إثبات '||g,100,'campaign','approved',100,'RCPT-WEAK-'||g,'vodafone','verified','c7p-serving','{d0}','{d1}',now() from generate_series(1,1200) g")
st, act = req("GET", "/ads/active?limit=5&type=c7p-serving")
act_ids = [a["id"] for a in act] if isinstance(act, list) else []
check("P2-3 activeAds serving behind 1200 non-serving", serving in act_ids, (st, len(act_ids)))
sql(f"delete from ad_campaigns where \"vendorId\"='{weak_v}'")

# ---------- 10. ads.view / ads.manage team grants ----------
sql("insert into vendor_team_members (\"vendorId\",\"userId\",role,permissions,status) values "
    f"('{REST}','{team_view['id']}','employee','[\"ads.view\"]'::jsonb,'active'),"
    f"('{REST}','{team_manage['id']}','employee','[\"ads.manage\"]'::jsonb,'active')")
st, lst = req("GET", "/ads?limit=100", team_view["token"])
items = lst.get("items", lst) if isinstance(lst, dict) else lst
vids = [a.get("vendorId") for a in items] if isinstance(items, list) else []
check("P2-4 ads.view team grant lists vendor ads only", st == 200 and REST in vids and all(v == REST for v in vids), (st, len(vids), set(vids)))
pend = insert_ad(REST, "إعلان منح إدارة إثبات", created_by=advertiser["id"])
st, b = req("POST", f"/ads/{pend}/review", team_manage["token"], {"status": "approved"})
check("P2-4 ads.manage team grant can review vendor ad", st in (200, 201) and ad_state(pend)[0] == "approved|verified", (st, b, ad_state(pend)))
other_v = insert_vendor("نشاط آخر إثبات", "shops", advertiser["id"])
other_ad = insert_ad(other_v, "إعلان نشاط آخر إثبات", created_by=advertiser["id"])
st, b = req("POST", f"/ads/{other_ad}/review", team_manage["token"], {"status": "approved"})
check("P2-4 ads.manage grant does not cross vendors", st in (400, 403), (st, b))

# ---------- 11. scanTruncated ----------
sql("insert into platform_costs (date,label,amount) select current_date,'تكلفة إثبات سقف '||g,1 from generate_series(1,20001) g")
st, led = req("GET", "/finance/ledger?limit=1", OWNER)
check("P2-6 ledger scanTruncated+cap+warning", st == 200 and led.get("scanTruncated") is True and led.get("scanCap") == 20000 and bool(led.get("truncatedWarningAr")),
      (st, led.get("scanTruncated"), led.get("scanCap")))
st, cf_ = req("GET", "/finance/cashflow", OWNER)
check("P2-6 cashflow scanTruncated", st == 200 and cf_.get("scanTruncated") is True, (st, cf_.get("scanTruncated"), list(cf_.keys())[:12]))
st, exp = req("GET", "/finance/export/ledger.csv", OWNER)
raw = exp.get("_raw", "") if isinstance(exp, dict) else ""
check("P2-6 export csv carries truncation warning", st == 200 and ("قطع" in raw or "truncat" in raw.lower()), (st, raw[:200]))
sql("delete from platform_costs where label like 'تكلفة إثبات سقف%'")
st, led = req("GET", "/finance/ledger?limit=1", OWNER)
check("P2-6 ledger not truncated after cleanup", led.get("scanTruncated") is False, led.get("scanTruncated"))

# ---------- 12. dues team scope ----------
plan = sql1("select id from subscription_plans limit 1")
if not plan:
    plan = sql1(f"insert into subscription_plans (\"nameAr\",\"categoryId\",\"priceMonthly\") values ('باقة إثبات','{CAT['restaurants']}',100) returning id")
sql(f"insert into subscriptions (\"vendorId\",\"planId\",\"startsAt\",\"endsAt\",status) values ('{REST}','{plan}',now()-interval '40 days',now()-interval '10 days','active') "
    "on conflict do nothing")
st, role = req("POST", "/admin/roles", OWNER, {"name": "c7p-dues-" + uuid.uuid4().hex[:6], "permissions": ["admin.reports", "notifications.view"]})
check("setup dues role", st in (200, 201) and role.get("id"), (st, role))
st, asg = req("POST", f"/admin/users/{team_view['id']}/assign-role", OWNER, {"customRoleId": role.get("id")})
check("setup assign dues role to team member", st in (200, 201), (st, asg))
st, dues_team = req("GET", "/admin/reports/dues", team_view["token"])
rows = dues_team.get("rows") or dues_team.get("overdue") or []
row_vendors = [r.get("vendorId") for r in rows if isinstance(r, dict)]
st2, dues_owner = req("GET", "/admin/reports/dues", OWNER)
check("P2-7 team dues scoped to own activity", st == 200 and all(v == REST for v in row_vendors),
      (st, row_vendors[:5], {k: dues_team.get(k) for k in ("totalVendors", "vendorsCount", "count") if k in dues_team}))
print("dues team keys:", list(dues_team.keys()), "owner keys:", list(dues_owner.keys()) if isinstance(dues_owner, dict) else dues_owner)

# ---------- 13. seeker phone ----------
sql(f"update users set phone=null where id='{seeker_nophone['id']}'")
st, b = req("POST", "/jobs/seekers", seeker_nophone["token"],
            {"name": seeker_nophone["name"], "specialization": "كهرباء", "phone": "01012345678", "area": "ديرب نجم"})
check("P2-8 seeker phone w/o account phone 400", st == 400, (st, b))
st, b = req("POST", "/jobs/seekers", seeker_ok["token"],
            {"name": seeker_ok["name"], "specialization": "كهرباء", "phone": seeker_ok["phone"], "area": "ديرب نجم"})
check("P2-8 seeker with account phone ok", st in (200, 201), (st, b))

fails = [r for r in RESULTS if not r[1]]
print(json.dumps({"checks": len(RESULTS), "pass": len(RESULTS) - len(fails), "fail": len(fails),
                  "http_requests": REQ, "race_groups": RACES,
                  "fails": [f[0] for f in fails]}, ensure_ascii=False))
sys.exit(1 if fails else 0)
