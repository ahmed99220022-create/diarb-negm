#!/usr/bin/env python3
"""Diarb Negm backend e2e test — real HTTP against http://localhost:3000.
Covers: auth, order flow with direct payment (method-only detail),
vendor payment confirmation, courier pool accept->deliver, booking
conflict (409), Fawry-not-active (400), and RBAC 403 denials per role.
Prints PASS/FAIL per check; exit code 0 only if all pass."""
import json, re, sys, urllib.request, urllib.error, urllib.parse, datetime, random, time, os
from zoneinfo import ZoneInfo as _ZoneInfo
_CAIRO_TZ = _ZoneInfo('Africa/Cairo')
def _cairo_today():
    """Today in Africa/Cairo — the app's timezone (the server pins
    TZ=Africa/Cairo in main.ts). _cairo_today() is the VM's
    local date (+03), which differs from Cairo (+02) for one hour a
    night and from UTC dates for three hours a night; every «today»
    in this suite must be the Cairo date the server uses, or the
    F2/R18/D-ADS/B6 date checks fail 00:00–03:00 local."""
    return datetime.datetime.now(_CAIRO_TZ).date()
# Idempotency (2026-11-27, W4): this suite must be re-runnable against the same DB.
# Booking dates are computed per run (fixed dates collided with the prior run's
# bookings -> 409); per-run email/phone keep register/with-user unique.
_OFF = random.randint(30, 90)  # random per run: same-day re-runs must not collide either
FIELD_DATE = (_cairo_today() + datetime.timedelta(days=_OFF)).isoformat()
DOC_DATE = (_cairo_today() + datetime.timedelta(days=_OFF + 1)).isoformat()
MAIL = f"mailtest{int(time.time())}@example.com"
EMP_PHONE = "0100000" + str(random.randint(1000, 9999))
# R61 (W3): register-email now REQUIRES a unique Egyptian mobile per account.
# One generator for every register-email call below (direct + the two
# helpers): 015 + 3-digit per-run base + 5-digit sequence. 015 is unused by
# every seed/suite fixture, and the per-run base keeps re-runs against the
# same DB unique (same tolerance as the per-run emails above). Lock-guarded:
# the R10 duplicate-email race calls it from two threads.
import threading as _r61_threading
_R61_PHONE_BASE = int(time.time()) % 1000
_R61_PHONE_SEQ = [0]
_R61_PHONE_LOCK = _r61_threading.Lock()
def _r61_phone():
    with _R61_PHONE_LOCK:
        _R61_PHONE_SEQ[0] += 1
        return "015" + str(_R61_PHONE_BASE).zfill(3) + str(_R61_PHONE_SEQ[0]).zfill(5)
MAIL_PHONE = _r61_phone()
IDEM = f"idem-{int(time.time())}"
REF = f"ref-{int(time.time())}"

BASE = os.environ.get("E2E_BASE", "http://localhost:3000")
results = []

# Harness robustness (Python FULL local 2026-12-17): access tokens live
# 10 minutes (ACCESS_TOKEN_TTL_SECONDS) and the real client refreshes
# silently, but this suite holds login tokens in variables for its
# whole run — on a slow local stack that exceeds 10 min, admin calls
# then 401 «جلستك انتهت» mid-suite (R17, ~check 1566) and the next
# ["id"] deref crashes the run. call() therefore does what the client
# does: capture the dn_refresh cookie issued alongside each access
# token, and on that exact 401 refresh ONCE and retry (the guard
# rejected the first attempt before any handler ran, so the retry
# cannot double-apply a mutation); later calls passing the old
# variable resolve through the alias map. A revoked/deleted/suspended
# session fails the refresh too, so expected-401 checks keep their
# teeth, and tokens issued without a refresh cookie (impersonation)
# are never retried. Same class as the auth-429 retry below: the
# product guard is untouched. Transport timeout is 180 s for the
# same reason: under local load a verify-email took >10 s and the
# uncaught TimeoutError killed the run at check ~557 (2026-12-17);
# timing checks measure elapsed themselves, so this weakens none.
# (180 s since 2026-12-17 run 7: one PATCH took 94 s server-side
# under load average ~18 and the 60 s cap killed the run at 1568.)
_REFRESH_CREDS = {}   # access token -> ("cookie"|"body", refresh value)
_TOKEN_ALIAS = {}     # superseded access token -> newest access token
_REFRESH_LOCK = _r61_threading.Lock()
# Step-up freshness is 15 min (STEP_UP_FRESH_MS): on a slow stack
# sensitive admin actions then 403 STEP_UP_REQUIRED even with a
# refreshed access token (refresh does not move authTimeAt). The
# real client re-enters the password; call() does the same for
# tokens whose login password the harness itself supplied.
_STEPUP_PASSWORDS = {}  # access token -> login password

def _resolve_access(token):
    seen = set()
    while token in _TOKEN_ALIAS and token not in seen:
        seen.add(token)
        token = _TOKEN_ALIAS[token]
    return token

def _capture_refresh(body, headers):
    if not isinstance(body, dict) or not body.get("token"):
        return
    m = re.search(r"dn_refresh=([^;]+)", headers.get("Set-Cookie") or "")
    if m:
        _REFRESH_CREDS[body["token"]] = ("cookie", m.group(1))
    elif body.get("refreshToken"):
        _REFRESH_CREDS[body["token"]] = ("body", body["refreshToken"])

def _refresh_access(old):
    """Exchange the stored refresh credential for a fresh access
    token; returns it, or None when the session is really dead."""
    with _REFRESH_LOCK:
        newest = _resolve_access(old)
        if newest != old:
            return newest  # another thread already refreshed it
        cred = _REFRESH_CREDS.get(old)
        if not cred:
            return None
        kind, value = cred
        req = urllib.request.Request(BASE + "/auth/refresh", method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("x-dn-client", "web")
        if kind == "cookie":
            req.add_header("Cookie", "dn_refresh=" + value)
            data = b"{}"
        else:
            data = json.dumps({"refreshToken": value}).encode()
        try:
            with urllib.request.urlopen(req, data=data, timeout=60) as r:
                status, headers = r.status, dict(r.headers)
                body = json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            status, headers, body = e.code, dict(e.headers), {}
        if status in (200, 201) and isinstance(body, dict) and body.get("token"):
            _TOKEN_ALIAS[old] = body["token"]
            _capture_refresh(body, headers)
            if old in _STEPUP_PASSWORDS:
                _STEPUP_PASSWORDS[body["token"]] = _STEPUP_PASSWORDS[old]
            print("NOTE harness: access token refreshed after 401 (10-min TTL, slow local stack)")
            return body["token"]
        _REFRESH_CREDS.pop(old, None)
        return None

def _session_expired(status, body):
    return (status == 401 and isinstance(body, dict)
            and "جلستك انتهت" in str(body.get("message", "")))

def _maybe_refresh_expiring(token):
    """Proactive twin of the 401 refresh: optional-auth endpoints
    (e.g. GET /ads/active) answer an EXPIRED token with the guest
    shape instead of 401 — contactPhone null — so the reactive
    refresh never fires and a second-account check fails on a slow
    stack (gate e6892a0a R35). Like the real client, renew before
    expiry when the JWT exp is near. Only tokens with a captured
    refresh credential are renewed; forged/impersonation tokens
    (no cred) pass through untouched, so negative checks keep
    their teeth."""
    if not token or token not in _REFRESH_CREDS:
        return token
    try:
        import base64 as _b64
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        exp = json.loads(_b64.urlsafe_b64decode(payload)).get("exp")
    except Exception:
        return token
    if exp and exp - time.time() < 90:
        fresh = _refresh_access(token)
        if fresh:
            return fresh
    return token

def _call_once(method, path, token, body, timeout):
    # Round 8: Arabic query values (e.g. ?specialization=محاسبة) must be
    # percent-encoded — urllib sends the raw path as ASCII otherwise.
    path = urllib.parse.quote(path, safe="/:?&=%")
    req = urllib.request.Request(BASE + path, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    data = json.dumps(body).encode() if body is not None else None
    try:
        with urllib.request.urlopen(req, data=data, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}"), dict(e.headers)
        except Exception:
            return e.code, {}, dict(e.headers)

def _step_up_access(tok):
    """Re-prove the login password (POST /auth/step-up) and return the
    stepped-up access token, or None when the password is unknown to
    the harness or the step-up itself is refused."""
    pw = _STEPUP_PASSWORDS.get(tok)
    if not pw:
        return None
    with _REFRESH_LOCK:
        newest = _resolve_access(tok)
        if newest != tok and _STEPUP_PASSWORDS.get(newest):
            tok = newest
            pw = _STEPUP_PASSWORDS[tok]
        status, resp, headers = _call_once(
            "POST", "/auth/step-up", tok, {"password": pw}, 60)
        if status in (200, 201) and isinstance(resp, dict) and resp.get("token"):
            _TOKEN_ALIAS[tok] = resp["token"]
            _STEPUP_PASSWORDS[resp["token"]] = pw
            if tok in _REFRESH_CREDS:
                _REFRESH_CREDS[resp["token"]] = _REFRESH_CREDS[tok]
            print("NOTE harness: step-up re-proved after STEP_UP_REQUIRED (15-min freshness, slow local stack)")
            return resp["token"]
        return None


_HOLD_OWNER_CACHE = {}

def _release_awaiting_holds(token):
    """Fixture hold management (2026-12-22): the product caps live
    awaiting_payment_confirmation bookings at 5 per user
    (MAX_AWAITING_BOOKINGS_PER_USER, createBooking +
    createServiceBooking). The suite reuses shared accounts (seed
    customer above all) across ~12k lines and 100+ booking creates;
    unpaid holds from finished sections accumulate until every
    later section 409s and the suite crashes on bk["id"] (F6, F7,
    then I3 at 550 PASS). Patching a fresh user at each crash does
    not scale, so the harness releases holds systemically: before
    a booking create, if THIS account is at the cap, cancel its
    OLDEST releasable awaiting holds until one slot is free.

    Dependency audit (why oldest-first is safe here):
    - Clash/overlap/availability checks all run inside the section
      that created the blocking booking (newest holds), never
      against a hold from an earlier section; exact bookedStartTimes
      equality checks use scratch vendors/viewings, not shared holds.
    - Later cross-section reads of old bookings (day_bk scope 403s,
      R45 phone, R10 mine-list membership) assert identity/scope,
      not awaiting status, and cancelled rows stay readable/listed.
    - Money/follow-up state is never touched: holds with a pending
      receipt, wallet credit applied, any paid amount, or
      visitReason=followup (follow-up ordinal counting) are NOT
      releasable; if nothing is releasable the create proceeds and
      the product 409 surfaces honestly. No assertion is weakened
      and the product cap itself is untouched (no suite check
      asserts the cap; the F6/F7 fresh-user scratch bookings stay).
    """
    if not token:
        return
    uid = _HOLD_OWNER_CACHE.get(token)
    if uid is None:
        ms, me = call("GET", "/auth/me", token)
        uid = me.get("id") if ms == 200 and isinstance(me, dict) else ""
        _HOLD_OWNER_CACHE[token] = uid
    if not uid:
        return
    ls, rows = call("GET", "/bookings", token)
    if ls != 200 or not isinstance(rows, list):
        return
    holds = [b for b in rows if isinstance(b, dict)
             and b.get("userId") == uid
             and b.get("status") == "awaiting_payment_confirmation"]
    if len(holds) < 5:
        return
    def _releasable(b):
        return (b.get("receiptStatus") != "pending"
                and not float(b.get("walletCreditApplied") or 0)
                and not float(b.get("paidAmount") or 0)
                and b.get("visitReason") != "followup")
    holds.sort(key=lambda b: str(b.get("createdAt") or ""))
    for b in list(holds):
        if len(holds) < 5:
            break
        if not _releasable(b) or not b.get("id"):
            continue
        cs, _cb = call("POST", f"/bookings/{b['id']}/cancel", token)
        if cs in (200, 201):
            holds.remove(b)
            print(f"NOTE harness: released oldest awaiting hold {b['id']} "
                  f"(fixture cap management, {len(holds)} holds left)")

def call(method, path, token=None, body=None, timeout=180):
    # Legacy vendor hard-delete contract (2026-12-21): DELETE
    # /vendors/:id requires {confirmText, previewHash} from
    # GET /vendors/:id/delete-preview with the same token. Inject
    # it transparently (like step-up) when the caller sent no body;
    # a non-owner preview refuses and the bare call then 403s as
    # before. Explicit bodies pass through untouched (negatives).
    if (method == "DELETE" and body is None and token
            and re.fullmatch(r"/vendors/[0-9a-fA-F-]{36}", path or "")):
        _ps, _pv = call("GET", path + "/delete-preview", token)
        if _ps == 200 and isinstance(_pv, dict) and _pv.get("previewHash"):
            body = {"confirmText": "احذف", "previewHash": _pv["previewHash"]}
    if token:
        token = _maybe_refresh_expiring(_resolve_access(token))
    if method == "POST" and path in ("/bookings", "/bookings/service") and token:
        _release_awaiting_holds(token)
    status, resp, headers = _call_once(method, path, token, body, timeout)
    _capture_refresh(resp, headers)
    if (path in ("/auth/login", "/auth/login-email") and isinstance(body, dict)
            and body.get("password") and isinstance(resp, dict) and resp.get("token")):
        _STEPUP_PASSWORDS[resp["token"]] = body["password"]
    if token and _session_expired(status, resp) and not path.startswith("/auth/refresh"):
        fresh = _refresh_access(token)
        if fresh and fresh != token:
            token = fresh
            status, resp, headers = _call_once(method, path, token, body, timeout)
            _capture_refresh(resp, headers)
    if (token and status == 403 and isinstance(resp, dict)
            and "STEP_UP_REQUIRED" in str(resp.get("message", ""))
            and not path.startswith("/auth/step-up")):
        fresh = _step_up_access(token)
        if fresh and fresh != token:
            status, resp, headers = _call_once(method, path, fresh, body, timeout)
            _capture_refresh(resp, headers)
    return status, resp

def get_code(email):
    """R36: activation code via the test-only endpoint (file outbox).
    R35 removed the code from EMAIL register responses; fetch it from
    GET /auth/_test/last-code instead. Phone register still returns
    the code in dev — those reads are left alone."""
    import urllib.parse as _up
    st, b = call("GET", "/auth/_test/last-code?email=" + _up.quote(email))
    assert st == 200 and b.get("code"), f"last-code {email} -> {st} {b}"
    return b["code"]


def _call_raw_once(method, path, token):
    path = urllib.parse.quote(path, safe="/:?&=%")
    req = urllib.request.Request(BASE + path, method=method)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.status, dict(r.headers), r.read().decode("utf-8-sig")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode("utf-8-sig", "ignore")

def call_raw(method, path, token=None):
    """Like call() but returns (status, headers, decoded text) — for the
    R15 CSV export, which is text/csv, not JSON (json.loads would crash).
    Same transparent refresh-on-401 as call()."""
    if token:
        token = _maybe_refresh_expiring(_resolve_access(token))
    status, headers, text = _call_raw_once(method, path, token)
    if token and status == 401 and "جلستك انتهت" in text:
        fresh = _refresh_access(token)
        if fresh and fresh != token:
            status, headers, text = _call_raw_once(method, path, fresh)
    return status, headers, text

def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + ((" | " + str(detail)[:220]) if detail else ""))

# Legacy destructive-confirm contract: DELETE /admin/users/:id (and
# POST /admin/reset, see _r64_reset) require {confirmText: 'احذف',
# previewHash} where previewHash comes from the matching preview GET
# with the same token (wrong phrase -> 400, stale/wrong hash -> 409
# PREVIEW_STALE). Check order: owner-only -> step-up -> phrase ->
# uuid/existence/protection -> hash. So non-owner probes stay
# phrase-less (403 fires first), while owner self/protected/unknown
# probes send the correct phrase with a dummy hash (existence/
# protection refuse before the hash is compared, and a real preview
# may itself refuse those targets). Business-guard 409s (live order,
# wallet balance, unsettled refund) go through the previewed helper
# so they reach the guard whether the hash is compared before or
# after it.
def _user_delete_confirm(uid, token):
    """Preview body for a user delete; split out so timed/concurrent
    checks can fetch it BEFORE the clock/thread starts."""
    s, pv = call("GET", f"/admin/users/{uid}/delete-preview", token)
    assert s == 200 and isinstance(pv, dict) and pv.get("previewHash"), \
        f"delete-preview {uid} -> {s} {pv}"
    return {"confirmText": "احذف", "previewHash": pv["previewHash"]}

def delete_user_previewed(uid, token):
    return call("DELETE", f"/admin/users/{uid}", token,
                _user_delete_confirm(uid, token))

# Fix round 15 (R-30): a vendor payment confirmation now REQUIRES a
# pending receipt — the customer submits {method, receiptNumber, amount}
# first, then the vendor confirms. Every legacy direct-confirm call in
# this suite goes through these helpers so the suite exercises the
# receipt flow instead of the old no-evidence confirm.
_r15_rn = [0]
def _r15_receipt():
    _r15_rn[0] += 1
    return f"RCPT-R15-{int(time.time())}-{_r15_rn[0]}"

def pay_order(order, vendor_token, customer_token):
    """Submit the customer's receipt for an order, then vendor
    confirm-payment (the legacy alias, now receipt-gated). Returns the
    confirm-payment (status, body)."""
    s, b = call("POST", f"/orders/{order['id']}/receipt", customer_token, {
        "method": order["paymentMethod"],
        "receiptNumber": _r15_receipt(),
        "amount": float(order.get("amountDueOnline") if order.get("amountDueOnline") is not None else order.get("total")),
    })
    assert s in (200, 201), f"R15 receipt for order {order['id']} -> {s} {b}"
    return call("POST", f"/orders/{order['id']}/confirm-payment", vendor_token)

def pay_booking(booking, vendor_token, customer_token):
    """Submit the customer's receipt for a booking, then vendor
    confirm-payment (the legacy alias, now receipt-gated). Returns the
    confirm-payment (status, body)."""
    s, b = call("POST", f"/bookings/{booking['id']}/receipt", customer_token, {
        "method": booking["paymentMethod"],
        "receiptNumber": _r15_receipt(),
        "amount": float(booking.get("totalPrice")),
    })
    assert s in (200, 201), f"R15 receipt for booking {booking['id']} -> {s} {b}"
    return call("POST", f"/bookings/{booking['id']}/confirm-payment", vendor_token)

def login(phone, pw):
    s, b = call("POST", "/auth/login", body={"phone": phone, "password": pw})
    assert s in (200, 201), f"login {phone} -> {s} {b}"
    return b["token"]

# R35 (D-40): seed passwords come ONLY from env vars — the backend no
# longer creates accounts with published literals. The harness MUST
# export OWNER_PASSWORD and SEED_DEFAULT_PASSWORD (the same values the
# backend was started with); fail fast instead of guessing.
OWNER_PW = os.environ.get("OWNER_PASSWORD")
SEED_PW = os.environ.get("SEED_DEFAULT_PASSWORD")
assert OWNER_PW, "OWNER_PASSWORD env var is required (R35 D-40)"
assert SEED_PW, "SEED_DEFAULT_PASSWORD env var is required (R35 D-40)"
# Synthetic fixture passwords for accounts this suite registers itself.
# Strong on purpose: the old literal is now on the common-password
# blocklist (input-limits.ts assertPasswordStrength) and register
# 400s before any activation code exists. Policy NOT weakened.
FIXTURE_PW = "Synthetic!River-4829"
FIXTURE_PW2 = "Synthetic!River-7391"
admin = login("01000000000", OWNER_PW)
vendor = login("01000000001", SEED_PW)
try:
    staff = login("01000000002", SEED_PW)
except AssertionError:
    # E2E is not idempotent: a previous full run reset this seed user's
    # password to staff456 (reset-password check, line ~388). Accept it.
    staff = login("01000000002", "staff456")
customer = login("01000000003", SEED_PW)
courier = login("01000000004", SEED_PW)

# Unified login — the seeded fixture employee منى عبد الله signs in
# through the SAME POST /auth/login as everyone else (seed password,
# no temp password, mustChangePassword false); the response carries
# her employee record (jobTitle 'موظفة').
s, b = call("POST", "/auth/login", body={"phone": "01000000200", "password": SEED_PW})
check("unified login: fixture employee منى عبد الله signs in via /auth/login",
      s in (200, 201) and b.get("token") and (b.get("employee") or {}).get("jobTitle") == "موظفة"
      and (b.get("employee") or {}).get("accountStatus") == "active"
      and b.get("mustChangePassword") is False, b)
s, b = call("GET", "/auth/employees")
check("unified login: GET /auth/employees is gone (404)", s == 404, s)
s, b = call("POST", "/auth/employee-login", body={"employeeId": "00000000-0000-4000-8000-000000000000", "password": "x"})
check("unified login: POST /auth/employee-login is gone (404)", s == 404, s)

# --- health & public catalog ---
s, b = call("GET", "/health")
check("health 200", s == 200 and b.get("status") == "ok", b)
s, cats = call("GET", "/categories")
# 19 sections seeded, 18 guest-visible: the owner-hidden news
# section must not leak to a guest read (product rule 2026-12-15);
# the platform owner still sees all 19. The old "19 for a guest"
# expectation predated the hidden-news gate and masked it.
check("18 categories guest-visible (news hidden)", s == 200 and isinstance(cats, list) and len(cats) == 18 and all(c.get("slug") != "news" for c in cats), f"count={len(cats) if isinstance(cats, list) else cats}")
s, cats_owner = call("GET", "/categories", admin)
check("19 categories seeded (owner full list)", s == 200 and isinstance(cats_owner, list) and len(cats_owner) == 19 and any(c.get("slug") == "news" for c in cats_owner), f"count={len(cats_owner) if isinstance(cats_owner, list) else cats_owner}")

# --- ids ---
s, vendors = call("GET", "/vendors")
rest = next(v for v in vendors if "الشيف" in v["nameAr"])
# Exact name: "النور" alone also matches مركز النور الطبي (doctor
# centre, no pharmacy stock) and vendors share the seed createdAt,
# so first-match was a UUID coin flip (R10 pharmacy crash).
pharm = next(v for v in vendors if v["nameAr"] == "صيدلية النور")
# R35 needs a vendor WITHOUT coordinates: the seed now pins every shop
# vendor, so only the online-only rows (no pin by design) qualify.
nocoord = next(v for v in vendors if v.get("lat") is None)
# R35 (item 1) reverses W20-B3: the PUBLIC list carries method NAMES only —
# payment values are owner/admin/live-customer only (see the owner read
# below and the R14 section for the full-details contract).
check("R35 public vendor list carries method NAMES only, no payment values", "vodafone_cash" in (rest.get("paymentMethods") or []) and "instapay" in (rest.get("paymentMethods") or []) and (rest.get("paymentDetails") or {}) == {} and "01001234567" not in str(rest), rest)
s, prods = call("GET", f"/vendors/{rest['id']}/products")
p1 = next(p for p in prods if 'فراخ' in p['nameAr'])
s, resources = call("GET", "/resources?type=field")
# Contract: GET /resources returns a bare array (pagination.ts).
# Assert the shape here so a server 500 surfaces as this named
# failure with the body, not a bare KeyError: 0 crash downstream.
check("resources list is an array (field)", s == 200 and isinstance(resources, list) and len(resources) > 0, f"status={s} body={str(resources)[:200]}")
assert isinstance(resources, list) and resources, f"resources contract broken: status={s} body={str(resources)[:200]}"
# Deterministic selection BY NAME, never first-row [0]: the seed runs
# in ONE transaction, so every seeded row shares the same createdAt
# (now() = transaction start) and any [0] pick is UUID-order luck —
# the academy pitch (no vodafone_cash) and the 17:00-22:00 doctor
# both surfaced first in earlier runs and flaked this suite.
field_res = next((r for r in resources if r.get("nameAr") == "ملعب النجوم الخماسي"), None)
assert field_res, f"seed field resource missing: {[r.get('nameAr') for r in resources]}"
check("field resource selected by name (deterministic)", field_res.get("nameAr") == "ملعب النجوم الخماسي", field_res.get("nameAr"))
s, doc_resources = call("GET", "/resources?type=doctor")
check("resources list is an array (doctor)", s == 200 and isinstance(doc_resources, list) and len(doc_resources) > 0, f"status={s} body={str(doc_resources)[:200]}")
assert isinstance(doc_resources, list) and doc_resources, f"doctor resources contract broken: status={s} body={str(doc_resources)[:200]}"
doc_res = next((r for r in doc_resources if r.get("nameAr") == "د. أحمد — أطفال"), None)
assert doc_res, f"seed doctor resource missing: {[r.get('nameAr') for r in doc_resources]}"
check("doctor resource selected by name (deterministic, 09:00-17:00 clinic)", doc_res.get("nameAr") == "د. أحمد — أطفال", doc_res.get("nameAr"))

# --- customer address ---
s, addr = call("POST", "/addresses", customer, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 12", "phone": "01000000003", "isDefault": True})
check("create address", s in (200, 201) and addr.get("isDefault") is True, addr)

# --- ORDER FLOW: direct payment, method-only detail ---
s, order = call("POST", "/orders", customer, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 2}],
    "addressId": addr["id"], "deliveryType": "delivery",
    "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
})
check("order created awaiting_payment_confirmation", s in (200, 201) and order.get("status") == "awaiting_payment_confirmation", order.get("status"))
detail = order.get("vendorPaymentDetail") or {}
check("order shows ONLY vodafone detail", detail.get("value") == "01001234567" and "etisalat" not in json.dumps(order) and "EG00" not in json.dumps(order) and "instapay" not in json.dumps(order).lower().replace("vodafone_cash", ""), detail)
check("order total = 2x120 online + fee 15 cash on delivery (R14 note 31)", float(order.get("total")) == 240 and float(order.get("cashOnDeliveryFee")) == 15 and float(order.get("onlinePayableTotal")) == 240, order)
# R14 (note 31): the delivery fee is CASH on delivery — `total` is merchant
# money ONLY (2x120 = 240); the 15 EGP city fee rides as cashOnDeliveryFee.
check("R14 order total = 2x120 merchant money only (fee excluded)", float(order.get("total")) == 240, order.get("total"))
check("R14 order carries cashOnDeliveryFee 15 + pay-the-courier message",
      float(order.get("cashOnDeliveryFee") or 0) == 15
      and float(order.get("deliveryFee") or 0) == 15
      and order.get("cashOnDeliveryMessageAr") == "ادفع للمندوب 15 جنيه عند الاستلام", order)
oid = order["id"]

# --- unsupported payment methods (no gateway, no other method) ---
s, b = call("POST", "/orders", customer, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
    "paymentMethod": "fawry",
})
check("fawry order rejected 400 UNSUPPORTED_PAYMENT_METHOD", s == 400 and "UNSUPPORTED_PAYMENT_METHOD" in json.dumps(b), b)
s, b = call("POST", "/orders", customer, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
    "paymentMethod": "visa",
})
check("visa order rejected 400 UNSUPPORTED_PAYMENT_METHOD", s == 400 and "UNSUPPORTED_PAYMENT_METHOD" in json.dumps(b), b)

# --- vendor confirms receipt -> confirmed + delivery task in pool ---
# R15 (R-30): the receipt goes first; confirm-payment is receipt-gated.
# Courier card (Ahmed 2026-12-08 §5): picked_up is refused before the
# order's ready time (readyAt = confirm + vendor prepMinutes, seed 30).
# The jest w1-audit 1.25 flow sets prepMinutes=0 for the courier checks
# and restores 30 after — same treatment here, or every picked_up below
# 400s «الطلب ليس جاهزًا بعد» and the courier stays busy forever.
s, b = call("PATCH", f"/vendors/{rest['id']}/prep", vendor, {"prepMinutes": 0})
assert s in (200, 201), f"prep 0 -> {s} {b}"
s, b = pay_order(order, vendor, customer)
check("vendor confirms payment -> confirmed", s in (200, 201) and b.get("status") == "confirmed" and b.get("paymentStatus") == "paid", b.get("status"))
s, pool = call("GET", "/deliveries/pool", courier)
check("delivery task in courier pool", s == 200 and any(d["orderId"] == oid for d in pool), f"pool={len(pool)}")
delivery = next(d for d in pool if d["orderId"] == oid)

# --- courier accepts -> picked_up -> on_way -> delivered ---
s, b = call("POST", f"/deliveries/{delivery['id']}/accept", courier)
check("courier accepts delivery", s in (200, 201) and b.get("status") == "accepted", b)
s, b = call("PATCH", f"/deliveries/{delivery['id']}/status", courier, {"status": "picked_up"})
check("picked_up", s == 200 and b.get("status") == "picked_up", b)
s, b = call("PATCH", f"/deliveries/{delivery['id']}/status", courier, {"status": "on_way"})
check("on_way", s == 200 and b.get("status") == "on_way", b)
# Courier card §5: «تم التسليم» only requests handover (200 +
# handoverPending) — the customer confirms with the delivery code.
s, b = call("PATCH", f"/deliveries/{delivery['id']}/status", courier, {"status": "delivered"})
check("delivered requests handover, not completed yet", s == 200 and b.get("handoverPending") is True and b.get("status") == "on_way", b)
s, track = call("GET", "/deliveries/my-orders", customer)
t0 = next(x for x in track if x["orderId"] == oid)
check("delivery code issued to customer", t0.get("deliveryCodeSet") is True and t0.get("deliveryCode"), t0)
s, b = call("POST", f"/deliveries/{delivery['id']}/confirm-code", customer, {"code": str(t0["deliveryCode"])})
check("delivered", s in (200, 201) and b.get("status") == "delivered", b)
s, b = call("GET", f"/orders/{oid}", customer)
check("order status delivered after courier delivery", b.get("status") == "delivered", b.get("status"))

# --- BOOKINGS: field booking + double-booking conflict ---
s, bk = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "20:00",
    "hoursCount": 2, "paymentMethod": "vodafone_cash",
})
check("field booking created (prepaid, awaiting)", s in (200, 201) and bk.get("status") == "awaiting_payment_confirmation" and bk.get("totalPrice") in (400, 400.0), bk)
s, b = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "20:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("double booking rejected 409", s == 409, b)
s, b = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "21:00",
    "hoursCount": 1, "paymentMethod": "cash_on_delivery",
})
check("booking COD rejected (prepaid only)", s == 400, b)
s, b = call("POST", f"/bookings/{bk['id']}/confirm-payment", vendor)
check("vendor confirms booking payment (note: field owner is another user; vendor token is restaurant owner -> expect 403)", s == 403, b)
s, avail = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE}")
check("availability lists booked 20:00", s == 200 and "20:00" in (avail.get("bookedStartTimes") or []), avail.get("bookedStartTimes"))
# doctor booking inside working hours (09:00-17:00, 60-min slots — R10 D-DOC-1)
s, dbk = call("POST", "/bookings", customer, {
    "resourceId": doc_res["id"], "date": DOC_DATE, "startTime": "10:00",
    "paymentMethod": "instapay", "patientName": "أحمد محمد علي حسن",
})
check("doctor booking 10:00 within hours", s in (200, 201) and dbk.get("status") == "awaiting_payment_confirmation", dbk)
s, b = call("POST", "/bookings", customer, {
    "resourceId": doc_res["id"], "date": DOC_DATE, "startTime": "18:00",
    "paymentMethod": "instapay", "patientName": "أحمد محمد علي حسن",
})
check("doctor booking 18:00 outside hours rejected", s == 400, b)

# --- SUBSCRIPTIONS ---
s, plans = call("GET", "/subscriptions/plans", admin)
check("subscription plans listed", s == 200 and len(plans) >= 3, len(plans))
s, sub = call("POST", f"/subscriptions/vendor/{rest['id']}", admin, {"planId": plans[0]["id"]})
check("admin creates vendor subscription", s in (200, 201) and sub.get("status") == "active", sub)
s, b = call("POST", f"/subscriptions/{sub['id']}/mark-cash-paid", admin)
check("admin marks cash paid", s in (200, 201) and b.get("paymentMethod") == "cash", b)
s, b = call("POST", f"/subscriptions/{sub['id']}/extend-grace", admin, {"days": 7})
check("admin extends grace 7d", s in (200, 201) and b.get("status") == "grace" and b.get("graceUntil"), b)

# --- REPORTS (per-section + total) ---
s, rep = call("GET", "/admin/reports/bookings-counts", admin)
check("reports: per-section + total consistent", s == 200 and rep.get("total") == sum((rep.get("bySection") or {}).values()), rep)

# --- RBAC: expected 403s ---
def expect403(name, method, path, token, body=None):
    s, b = call(method, path, token, body)
    check(name, s == 403, f"got {s}: {str(b)[:120]}")

expect403("customer cannot read admin reports", "GET", "/admin/reports/bookings-counts", customer)
expect403("customer cannot list admin roles", "GET", "/admin/roles", customer)
expect403("customer cannot list admin users", "GET", "/admin/users", customer)
expect403("vendor cannot read admin reports", "GET", "/admin/reports/bookings-counts", vendor)
expect403("vendor cannot change vendor status", "PATCH", f"/vendors/{rest['id']}/status", vendor, {"status": "suspended"})
expect403("vendor cannot mark subscription cash-paid", "POST", f"/subscriptions/{sub['id']}/mark-cash-paid", vendor)
expect403("courier cannot confirm order payment", "POST", f"/orders/{oid}/confirm-payment", courier)
expect403("courier cannot approve couriers", "PATCH", "/couriers/00000000-0000-0000-0000-000000000000/approve", courier)
expect403("customer cannot create product for vendor", "POST", f"/vendors/{rest['id']}/products", customer, {"nameAr": "x", "description": "وصف منتج اختبار", "categoryId": rest["categoryId"], "price": 1})
expect403("customer cannot confirm order payment", "POST", f"/orders/{oid}/confirm-payment", customer)
expect403("staff (limited role) cannot create product", "POST", f"/vendors/{rest['id']}/products", staff, {"nameAr": "x", "description": "وصف منتج اختبار", "categoryId": rest["categoryId"], "price": 1})
expect403("staff (limited role) cannot confirm payment", "POST", f"/orders/{oid}/confirm-payment", staff)
expect403("staff cannot read admin roles", "GET", "/admin/roles", staff)
expect403("customer cannot assign delivery", "POST", f"/deliveries/{delivery['id']}/assign", customer, {"courierId": "x"})
expect403("vendor cannot read another vendor's order", "GET", f"/orders/{oid}", login("01000000005", SEED_PW))

# --- RBAC: allowed for limited staff ---
s, b = call("GET", "/orders", staff)
check("staff CAN list orders (orders.view)", s == 200, f"got {s}")
s, b = call("GET", "/auth/permissions", staff)
check("staff permissions list has no confirm_payment", s == 200 and "orders.confirm_payment" not in (b.get("permissions") or []), b.get("permissions"))
s, b = call("GET", "/auth/permissions", admin)
check("admin permissions = wildcard", s == 200 and "*" in (b.get("permissions") or []), b.get("permissions"))

# --- auth required ---
s, b = call("GET", "/orders")
check("no token -> 401", s == 401, f"got {s}")

# --- NEW (friend-prompt expansion): badges, tickets, team, tasks, ops, ads,
# --- unified orders, employees/departments, idempotency, courier conflict ---
def me(token):
    s, b = call("GET", "/auth/me", token)
    assert s == 200, f"/auth/me -> {s} {b}"
    return b["id"]

admin_id = me(admin); staff_id = me(staff); customer_id = me(customer); vendor_id = me(vendor)

# ===== TRUSTED BADGES (§12) =====
# Fresh vendor per run: the seed restaurant accumulates delivered orders across
# runs, so reusing it would eventually satisfy the "trusted" criteria (>=10
# completed orders) and break the "trusted blocked" check below.
s, _bv = call("POST", "/vendors", vendor, {"nameAr": "مطعم اختبار الشارة", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201), f"badge vendor -> {s} {_bv}"
badge_vid = _bv["id"]
s, badge = call("GET", f"/badges/vendors/{badge_vid}", admin)
check("badge starts unverified", s == 200 and badge["verification"]["status"] == "unverified", badge.get("verification"))
s, b = call("POST", f"/badges/vendors/{badge_vid}/grant", admin, {"status": "verified"})
check("grant verified without criteria -> 400", s == 400, b)
s, b = call("POST", f"/badges/vendors/{badge_vid}/grant", admin, {"status": "verified", "subscriptionPaid": True})
check("badge for payment rejected BADGE_NOT_FOR_PAYMENT", s == 400 and "BADGE_NOT_FOR_PAYMENT" in json.dumps(b), b)
import base64 as _b64, uuid as _uuid
_vendor_sub = json.loads(_b64.urlsafe_b64decode(vendor.split(".")[1] + "=="))["sub"]
# Backend validates fileUrl against its SUPABASE_URL (the fake
# storage). Derive from FAKE_STORAGE_PORT when the harness moved
# it off the CI default 3865, else the URL is rightly rejected
# as external (document-bad-file-url).
_storage = os.environ.get("E2E_STORAGE_BASE") or f"http://127.0.0.1:{os.environ.get('FAKE_STORAGE_PORT', '3865')}"
_doc_url = f"{_storage}/storage/v1/object/photos-private/document/{_vendor_sub}/{_uuid.uuid4()}.jpg"
def _receipt_ref(token, fname="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg"):
    _sub = json.loads(_b64.urlsafe_b64decode(token.split(".")[1] + "=="))["sub"]
    return f"{_storage}/storage/v1/object/photos-private/receipt/{_sub}/{fname}"
s, doc = call("POST", f"/badges/vendors/{badge_vid}/documents", vendor, {"docType": "trade_license", "fileUrl": _doc_url})
check("vendor submits verification doc", s in (200, 201) and doc.get("status") == "pending", doc)
if doc.get("id"):
    s, b = call("POST", f"/badges/vendors/{badge_vid}/documents/{doc['id']}/review", admin, {"status": "approved"})
else:  # submit failed above: record, never crash the whole suite
    s, b = 0, {"error": "no document id (submit failed)"}
check("admin approves doc", s in (200, 201) and b.get("status") == "approved", b)
s, b = call("POST", f"/badges/vendors/{badge_vid}/verify-phone", admin)
check("admin marks phone verified", s in (200, 201) and b.get("phoneVerified") is True, b)
s, b = call("POST", f"/badges/vendors/{badge_vid}/grant", admin, {"status": "verified"})
check("grant verified with criteria met", s in (200, 201) and b.get("status") == "verified", b)
s, b = call("POST", f"/badges/vendors/{badge_vid}/grant", admin, {"status": "trusted"})
check("grant trusted blocked (needs 10 completed orders)", s == 400, b)
s, viol = call("POST", f"/badges/vendors/{badge_vid}/violations", admin, {"reason": "late delivery complaint upheld", "severity": "major"})
check("major violation recorded", s in (200, 201) and viol.get("severity") == "major", viol)
s, badge = call("GET", f"/badges/vendors/{badge_vid}", admin)
check("major violation auto-revokes badge", badge["verification"]["status"] == "unverified" and badge["verification"]["violationsCount"] == 1, badge["verification"])
s, b = call("GET", f"/badges/vendors/{badge_vid}", customer)
check("customer can view badge (badges.view)", s == 200, f"got {s}")
expect403("customer cannot grant badge", "POST", f"/badges/vendors/{badge_vid}/grant", customer, {"status": "verified"})

# ===== SUPPORT TICKETS (§17) =====
s, tk = call("POST", "/tickets", customer, {"type": "order_issue", "orderId": oid, "subject": "الطلب وصل ناقص", "priority": "high"})
check("customer opens ticket on own order", s in (200, 201) and tk.get("status") == "new" and tk.get("ticketNumber", "").startswith("TK-"), tk)
tid = tk["id"]
s, b = call("POST", f"/tickets/{tid}/assign", admin, {"assigneeId": admin_id})
check("admin assigns ticket", s in (200, 201) and b.get("assigneeId") == admin_id and b.get("status") == "under_review", b)
s, b = call("POST", f"/tickets/{tid}/internal-notes", admin, {"body": "SECRET-INTERNAL-NOTE-XYZ"})
check("staff adds internal note", s in (200, 201), b)
s, mine = call("GET", f"/tickets/{tid}", customer)
check("customer ticket view hides internal note", s == 200 and "SECRET-INTERNAL-NOTE-XYZ" not in json.dumps(mine), mine)
s, b = call("POST", f"/tickets/{tid}/replies", admin, {"body": "نراجع الطلب الآن"})
check("staff reply sets firstResponseAt", s in (200, 201) and True, b)
s, mine = call("GET", f"/tickets/{tid}", admin)
check("firstResponseAt recorded on ticket", mine.get("firstResponseAt") is not None, mine.get("firstResponseAt"))
s, b = call("PATCH", f"/tickets/{tid}/status", admin, {"status": "new"})
check("invalid ticket transition new<-under_review rejected", s == 400, b)
s, b = call("PATCH", f"/tickets/{tid}/status", admin, {"status": "resolved"})
check("ticket resolved", s == 200 and b.get("status") == "resolved" and b.get("resolvedAt"), b)
s, b = call("POST", f"/tickets/{tid}/reopen", customer)
check("customer reopens resolved ticket", s in (200, 201) and b.get("status") == "in_progress", b)
s, b = call("PATCH", f"/tickets/{tid}/status", admin, {"status": "closed"})
check("ticket closed", s == 200 and b.get("status") == "closed" and b.get("closedAt"), b)
s, b = call("POST", f"/tickets/{tid}/reopen", customer)
check("closed ticket reopened within 7 days", s in (200, 201) and b.get("status") == "in_progress", b)
s, kpi = call("GET", "/tickets/kpis", admin)
check("ticket KPIs computed", s == 200 and kpi.get("total") >= 1 and kpi.get("avgFirstResponseMinutes") is not None, kpi)
expect403("customer cannot assign ticket", "POST", f"/tickets/{tid}/assign", customer, {"assigneeId": admin_id})
expect403("customer cannot read internal notes", "GET", f"/tickets/{tid}/internal-notes", customer)
s, b = call("GET", "/admin/audit-log", admin)
check("audit log records ticket assignment", s == 200 and any(x.get("action") == "ticket.assigned" for x in b), f"entries={len(b)}")

# ===== VENDOR TEAM (§27.8 + idea1 invitation flow) =====
# idea1 (Ahmed 2026-12-10): no userId path — invite by name (>=70% match)
# + mobile (100% match), member joins only after accepting the invitation.
s, m = call("POST", f"/vendors/{rest['id']}/team-invitations", vendor, {"name": "موظف استقبال المطعم", "phone": "01000000002", "role": "receptionist", "permissions": ["orders.view"]})
check("vendor invites team member by name+phone", s in (200, 201) and m.get("status") == "pending", m)
s, b = call("POST", f"/team-invitations/{m['id']}/accept", staff, {})
check("invitee accepts and joins team (own account, no password sharing)", s in (200, 201), b)
s, b = call("POST", f"/vendors/{rest['id']}/team-invitations", vendor, {"name": "موظف استقبال المطعم", "phone": "01000000002", "role": "staff"})
check("duplicate team member -> 409", s == 409, b)
expect403("customer cannot add vendor team member", "POST", f"/vendors/{rest['id']}/team-invitations", customer, {"name": "موظف استقبال المطعم", "phone": "01000000002"})
s, team = call("GET", f"/vendors/{rest['id']}/team", vendor)
check("vendor lists team", s == 200 and len(team) == 1, team)
mid = team[0]["id"]
s, b = call("PATCH", f"/vendors/{rest['id']}/team/{mid}", vendor, {"status": "inactive"})
check("vendor deactivates team member", s == 200 and b.get("status") == "inactive", b)
s, b = call("DELETE", f"/vendors/{rest['id']}/team/{mid}", vendor)
check("vendor removes team member", s == 200 and b.get("deleted") is True, b)

# ===== INTERNAL COMPANY TASKS (§27.9) =====
# Coverage P2-10: internal tasks go to platform staff only (admin,
# tasks.manage, or an active platform Employee record). `staff` here
# is the restaurant's vendor receptionist — his platform Employee
# record is only created later (§4 below) — so he is NOT a valid
# assignee at this point; the seeded fixture employee منى عبد الله
# (01000000200, active Employee record, no tasks.manage) is.
s, b = call("POST", "/tasks", admin, {"sourceType": "complaint", "sourceId": tid, "titleAr": "متابعة شكوى الطلب الناقص", "assigneeId": staff_id, "priority": "high", "dueDate": "2026-12-10"})
check("internal task to non-platform vendor receptionist -> 400", s == 400, b)
task_assignee = login("01000000200", SEED_PW)
task_assignee_id = me(task_assignee)
s, task = call("POST", "/tasks", admin, {"sourceType": "complaint", "sourceId": tid, "titleAr": "متابعة شكوى الطلب الناقص", "assigneeId": task_assignee_id, "priority": "high", "dueDate": "2026-12-10"})
check("admin creates task from complaint, assigned", s in (200, 201) and task.get("status") == "open" and task.get("assigneeId") == task_assignee_id, task)
task_id = task["id"]
s, mine = call("GET", "/tasks", task_assignee)
check("assignee sees own task", s == 200 and any(t["id"] == task_id for t in mine), f"tasks={len(mine)}")
s, b = call("PATCH", f"/tasks/{task_id}", task_assignee, {"status": "in_progress"})
check("assignee updates task status", s == 200 and b.get("status") == "in_progress", b)
expect403("customer with no tasks cannot list tasks", "GET", "/tasks", customer)
s, b = call("GET", "/admin/audit-log", admin)
check("audit log records task assignment", s == 200 and any(x.get("action") == "task.assigned" for x in b), f"entries={len(b)}")

# ===== OPERATIONS CENTER (§27.11) =====
s, ops = call("GET", "/ops/center", admin)
check("ops center aggregates", s == 200 and all(k in ops for k in ("lateOrders", "openIssues", "courierStatus", "bookingsNeedingIntervention")), ops.keys() if s == 200 else ops)
check("ops center courier status counts", s == 200 and ops["courierStatus"]["total"] >= 1 and ops["courierStatus"]["available"] >= 1, ops.get("courierStatus"))
expect403("customer cannot open ops center", "GET", "/ops/center", customer)

# ===== ADS & SPONSORSHIP (§14) =====
s, _adbase = call("GET", "/ads/report", admin)
_adbase = _adbase if s == 200 else {"totalImpressions": 0, "totalClicks": 0, "revenueAds": 0}
s, ad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "عرض الشهر — مطعم الشيف", "price": 200, "paidAmount": 200, "receiptNumber": "RC-377123456", "paymentMethod": "cash", "targetZone": "ديرب نجم"})
check("vendor requests ad (pending review)", s in (200, 201) and ad.get("status") == "pending", ad)
ad_id = ad["id"]
s, active = call("GET", "/ads/active")
check("pending ad NOT served publicly", s == 200 and not any(a["id"] == ad_id for a in active), f"active={len(active)}")
s, b = call("POST", f"/ads/{ad_id}/review", admin, {"status": "approved"})
check("admin approves ad", s in (200, 201) and b.get("status") == "approved", b)
s, active = call("GET", "/ads/active")
check("approved ad served, marked sponsored", s == 200 and any(a["id"] == ad_id and a.get("sponsored") is True for a in active), f"active={len(active)}")
s, b = call("POST", f"/ads/{ad_id}/impression")
check("impression counted", s in (200, 201) and b.get("impressions") == 1, b)
s, b = call("POST", f"/ads/{ad_id}/click")
check("click counted", s in (200, 201) and b.get("clicks") == 1, b)
s, rep = call("GET", "/ads/report", admin)
check("ad report: impressions/clicks/revenue", s == 200 and rep.get("totalImpressions") == _adbase["totalImpressions"] + 1 and rep.get("totalClicks") == _adbase["totalClicks"] + 1 and float(rep.get("revenueAds")) == float(_adbase["revenueAds"]) + 200, rep)
expect403("customer cannot request ad", "POST", "/ads", customer, {"vendorId": rest["id"], "package": "weekly", "titleAr": "x", "price": 1})

# ===== UNIFIED «طلباتي وحجوزاتي» (§10) =====
s, mine = call("GET", "/my-orders", customer)
kinds = {(x.get("kind"), x.get("number")) for x in mine}
check("my-orders merges orders + bookings", s == 200 and ("order", order["orderNumber"]) in kinds and ("booking", bk["bookingNumber"]) in kinds, f"items={len(mine)}")
o_item = next(x for x in mine if x.get("kind") == "order" and x.get("id") == oid)
check("my-orders order has timeline, fee, payment method", o_item.get("timeline") and float(o_item.get("deliveryFee")) == 15 and o_item.get("paymentMethod") == "vodafone_cash" and o_item.get("status") == "delivered", o_item)
b_item = next(x for x in mine if x.get("kind") == "booking" and x.get("number") == bk["bookingNumber"])
check("my-orders booking has date/time/amount", b_item.get("date") == FIELD_DATE and b_item.get("startTime") == "20:00" and float(b_item.get("amount")) == 400, b_item)

# ===== IDEMPOTENCY: payment confirmation + refund =====
def mk_order():
    s, o = call("POST", "/orders", customer, {
        "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
        "addressId": addr["id"], "deliveryType": "delivery",
        "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
        # R15 (R-06): opt out of wallet credit — these orders test the
        # confirm/courier flows and must start awaiting with due == total,
        # even if this customer holds a refund balance with the restaurant
        # (otherwise the fully-covered order auto-confirms at creation
        # and there is no receipt left to submit for it).
        "useWalletCredit": False,
    })
    assert s in (200, 201), f"mk_order -> {s} {o}"
    return o

o2 = mk_order()
# R15 (R-30): receipt first — the idempotency key still rides the confirm.
s, _r15_o2r = call("POST", f"/orders/{o2['id']}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": float(o2.get("amountDueOnline"))})
assert s in (200, 201), f"R15 receipt for o2 -> {s} {_r15_o2r}"
s, b = call("POST", f"/orders/{o2['id']}/confirm-payment", vendor, {"idempotencyKey": IDEM})
check("confirm-payment with idempotency key", s in (200, 201) and b.get("status") == "confirmed", b)
s, pool = call("GET", "/deliveries/pool", courier)
n_before = len([d for d in pool if d["orderId"] == o2["id"]])
s, b = call("POST", f"/orders/{o2['id']}/confirm-payment", vendor, {"idempotencyKey": IDEM})
check("replay same key returns same order, no duplicate task", s in (200, 201) and b.get("status") == "confirmed", b)
s, pool = call("GET", "/deliveries/pool", courier)
check("exactly one delivery task after replay", len([d for d in pool if d["orderId"] == o2["id"]]) == n_before == 1, f"count={len([d for d in pool if d['orderId'] == o2['id']])}")
o3 = mk_order()
s, b = call("POST", f"/orders/{o3['id']}/confirm-payment", vendor, {"idempotencyKey": IDEM})
check("same key on different order -> 409", s == 409, b)
expect403("vendor cannot refund (refunds.execute is admin-only)", "POST", f"/orders/{o2['id']}/refund", vendor, {"reason": "x", "idempotencyKey": REF})
s, b = call("POST", f"/orders/{o2['id']}/refund", admin, {"reason": "customer cancelled after payment", "idempotencyKey": REF})
check("admin refunds paid order", s in (200, 201) and b.get("paymentStatus") == "refunded" and float(b.get("refundAmount")) == float(b.get("total")), b)
s, b = call("POST", f"/orders/{o2['id']}/refund", admin, {"reason": "replay", "idempotencyKey": REF})
check("refund replay same key -> same refunded order", s in (200, 201) and b.get("paymentStatus") == "refunded", b)
s, b = call("GET", "/admin/audit-log", admin)
check("audit log records refund", s == 200 and any(x.get("action") == "order.refunded" for x in b), f"entries={len(b)}")
# cancel with reason recorded
s, b = call("POST", f"/orders/{o3['id']}/cancel", customer, {"reason": "غيرت رأيي"})
check("cancel stores reason", s in (200, 201) and b.get("status") == "cancelled" and b.get("cancelReason") == "غيرت رأيي", b)

# ===== COURIER CONFLICT (§22 rule 2) =====
o4 = mk_order(); o5 = mk_order()
for o in (o4, o5):
    s, b = pay_order(o, vendor, customer)
    assert s in (200, 201), f"confirm {o['id']} -> {s} {b}"
s, pool = call("GET", "/deliveries/pool", courier)
d4 = next(d for d in pool if d["orderId"] == o4["id"])
d5 = next(d for d in pool if d["orderId"] == o5["id"])
s, b = call("POST", f"/deliveries/{d4['id']}/accept", courier)
check("courier accepts first task", s in (200, 201) and b.get("status") == "accepted", b)
s, b = call("POST", f"/deliveries/{d5['id']}/accept", courier)
check("busy courier cannot accept overlapping task -> 409", s == 409, b)
for st in ("picked_up", "on_way", "delivered"):
    s, b = call("PATCH", f"/deliveries/{d4['id']}/status", courier, {"status": st})
    assert s == 200, f"deliver {st} -> {s} {b}"
# «تم التسليم» only requests handover (§5) — confirm with the code so
# the courier is free for the second task below.
s, track = call("GET", "/deliveries/my-orders", customer)
t4 = next(x for x in track if x["orderId"] == o4["id"])
s, b = call("POST", f"/deliveries/{d4['id']}/confirm-code", customer, {"code": str(t4["deliveryCode"])})
assert s in (200, 201) and b.get("status") == "delivered", f"confirm-code d4 -> {s} {b}"
s, b = call("POST", f"/deliveries/{d5['id']}/accept", courier)
check("courier free again accepts second task", s in (200, 201) and b.get("status") == "accepted", b)
for st in ("picked_up", "on_way", "delivered"):
    s, b = call("PATCH", f"/deliveries/{d5['id']}/status", courier, {"status": st})
    assert s == 200, f"deliver {st} -> {s} {b}"
s, track = call("GET", "/deliveries/my-orders", customer)
t5 = next(x for x in track if x["orderId"] == o5["id"])
s, b = call("POST", f"/deliveries/{d5['id']}/confirm-code", customer, {"code": str(t5["deliveryCode"])})
assert s in (200, 201) and b.get("status") == "delivered", f"confirm-code d5 -> {s} {b}"
# Courier card §5: prep back to the seed default (see prep-0 note above).
s, b = call("PATCH", f"/vendors/{rest['id']}/prep", vendor, {"prepMinutes": 30, "pickupWindowMinutes": 30})
assert s in (200, 201), f"prep restore -> {s} {b}"

# ===== DOUBLE-BOOKING: doctor slot =====
s, b = call("POST", "/bookings", customer, {
    "resourceId": doc_res["id"], "date": DOC_DATE, "startTime": "10:00",
    "paymentMethod": "instapay", "patientName": "أحمد محمد علي حسن",
})
check("doctor slot double-booking -> 409", s == 409, b)

# ===== DEPARTMENTS & EMPLOYEES (§4) =====
s, dep = call("POST", "/admin/departments", admin, {"nameAr": "خدمة العملاء", "description": "دعم العملاء والشكاوى"})
if s == 409:  # re-run: department already exists from the previous run
    s, _deps = call("GET", "/admin/departments", admin)
    dep = next(d for d in _deps if d.get("nameAr") == "خدمة العملاء")
check("admin creates department", dep.get("nameAr") == "خدمة العملاء", dep)
dep_id = dep["id"]
s, b = call("POST", "/admin/departments", admin, {"nameAr": "خدمة العملاء"})
check("duplicate department -> 409", s == 409, b)
s, emp = call("POST", "/admin/employees", admin, {"userId": staff_id, "jobTitle": "موظف خدمة عملاء", "departmentId": dep_id, "hireDate": "2026-11-25"})
if s == 409:  # re-run: record already exists from the previous run
    s, _emps = call("GET", "/admin/employees", admin)
    emp = next(e for e in _emps if e.get("userId") == staff_id)
check("admin creates employee record", emp.get("jobTitle") == "موظف خدمة عملاء", emp)
emp_id = emp["id"]
s, b = call("POST", "/admin/employees", admin, {"userId": staff_id, "jobTitle": "x"})
check("duplicate employee record -> 409", s == 409, b)
s, emps = call("GET", "/admin/employees", admin)
check("employee list shows user + department", s == 200 and any(e["id"] == emp_id and e.get("departmentName") == "خدمة العملاء" for e in emps), f"count={len(emps)}")
s, act = call("GET", f"/admin/employees/{emp_id}/activity", admin)
check("employee activity log has creation entry", s == 200 and any(a.get("action") == "employee.created" for a in act), act)
s, b = call("PATCH", f"/admin/employees/{emp_id}", admin, {"managerId": emp_id})
check("employee cannot be own manager -> 400", s == 400, b)
s, b = call("PATCH", f"/admin/employees/{emp_id}", admin, {"accountStatus": "suspended"})
check("admin suspends employee account", s == 200 and b.get("accountStatus") == "suspended", b)
s, b = call("DELETE", f"/admin/departments/{dep_id}", admin)
check("cannot delete department with employees -> 400", s == 400, b)
expect403("customer cannot create department", "POST", "/admin/departments", customer, {"nameAr": "x"})
s, b = call("POST", f"/admin/employees/{emp_id}/reset-password", admin, {"newPassword": "staff456"})
check("admin resets employee password securely", s in (200, 201) and b.get("reset") is True, b)
s, b = call("POST", "/auth/login", body={"phone": "01000000002", "password": "staff456"})
check("employee logs in with new password", s in (200, 201) and b.get("token"), f"got {s}")

# ===== WIRING (2026-11-27): email auth + activation, vendor terms, GPS gate,
# paid ads, employee temp passwords, owner notifications =====
# email register -> login blocked until activation -> verify -> login works
s, reg = call("POST", "/auth/register-email", body={"fullName": "مستخدم بريدي اختبار عام", "email": MAIL, "password": FIXTURE_PW, "phone": MAIL_PHONE})
check("R35 email register returns sent:true, NO code, no token", s in (200, 201) and reg.get("sent") is True and not reg.get("code") and not reg.get("token"), reg)
s, b = call("POST", "/auth/login-email", body={"email": MAIL, "password": FIXTURE_PW})
check("email login rejected before activation", s == 401, b)
s, b = call("POST", "/auth/verify-email", body={"email": MAIL, "code": "000000"})
check("wrong activation code rejected", s == 400, b)
# R35-D9: resend cooldown is 60 s — wait it out before resending.
time.sleep(61)
s, b = call("POST", "/auth/resend-code", body={"email": MAIL})
check("R35 resend-code returns sent:true, NO code", s in (200, 201) and b.get("sent") is True and not b.get("code"), b)
s, b = call("POST", "/auth/resend-code", body={"email": MAIL})
check("R35-D9 immediate second resend is throttled (429, NO code)", s == 429 and not b.get("code"), b)
time.sleep(61)
s, b = call("POST", "/auth/register-email", body={"fullName": "مستخدم بريدي اختبار عام", "email": MAIL, "password": FIXTURE_PW, "phone": MAIL_PHONE})
check("R35 re-register unverified email re-issues code (no 400)", s in (200, 201) and b.get("sent") is True and not b.get("code"), b)
s, ver = call("POST", "/auth/verify-email", body={"email": MAIL, "code": get_code(MAIL), "password": FIXTURE_PW})
check("email verify activates + returns token", s in (200, 201) and ver.get("token"), ver)
mail_token = ver["token"]
s, me = call("GET", "/auth/me", mail_token)
check("me shows email + verified flag", s == 200 and me.get("email") == MAIL and me.get("emailVerified") is True, me)
s, b = call("POST", "/auth/change-password", mail_token, {"currentPassword": FIXTURE_PW, "newPassword": FIXTURE_PW2})
check("self password change works", s in (200, 201) and b.get("changed") is True, b)
s, b = call("POST", "/auth/login-email", body={"email": MAIL, "password": FIXTURE_PW2})
check("login works with new password", s in (200, 201) and b.get("token"), b)
# change-password bumps tokenVersion (revokes every old session, incl.
# mail_token) — keep the fresh login token for later mail_token calls.
mail_token = b.get("token") or mail_token

# ===== R48 — owner activation of pending accounts (live blocker 2026-12-04) =====
# A NEW email customer (R61: registered WITH a phone) could never be activated:
# no activation email can be delivered while outbound mail is
# suspended (Mailjet ticket 4366017), the owner panel had NO activate
# control, and an owner password reset did NOT flip the flag for email
# accounts (it did for phone-only, R41). The owner now activates by
# hand (POST /admin/users/:id/activate, audit-logged) and a reset
# activates email accounts too (parity).
_r48_stamp = int(time.time())
R48_MAIL_A = f"r48a-{_r48_stamp}@example.test"
R48_PHONE_A = _r61_phone()
s, r48reg = call("POST", "/auth/register-email", body={"fullName": "عميل اختبار تفعيل عام", "email": R48_MAIL_A, "password": "TestPass2026!", "phone": R48_PHONE_A})
check("R48 email register pending (R61: phone stored, sent, no token)", s in (200, 201) and r48reg.get("sent") is True and not r48reg.get("token"), r48reg)
r48_id_a = r48reg.get("id")
s, b = call("POST", "/auth/login-email", body={"email": R48_MAIL_A, "password": "TestPass2026!"})
check("R48 email login refused before activation (401)", s == 401, b)
s, pend = call("GET", "/admin/users?pending=true", admin)
check("R48 pending filter lists the new email account", s == 200 and any(u.get("id") == r48_id_a and u.get("activationStatus") == "pending" and u.get("phone") == R48_PHONE_A for u in pend), len(pend) if isinstance(pend, list) else pend)
s, b = call("POST", f"/admin/users/{r48_id_a}/activate", customer, {})
check("R48 activate is owner-only (customer 403)", s == 403, b)
s, act = call("POST", f"/admin/users/{r48_id_a}/activate", admin, {})
check("R48 owner activate flips the flag", s in (200, 201) and act.get("activated") is True and act.get("wasPending") is True and act.get("activationStatus") == "active", act)
s, b = call("POST", "/auth/login-email", body={"email": R48_MAIL_A, "password": "TestPass2026!"})
check("R48 login works right after owner activation", s in (200, 201) and b.get("token"), b)
s, act2 = call("POST", f"/admin/users/{r48_id_a}/activate", admin, {})
check("R48 activate is idempotent (wasPending false second time)", s in (200, 201) and act2.get("activated") is True and act2.get("wasPending") is False, act2)
s, audit = call("GET", "/admin/audit-log", admin)
check("R48 activation audit-logged as user.activated", s == 200 and any(a.get("action") == "user.activated" and a.get("resourceId") == r48_id_a for a in audit), len(audit) if isinstance(audit, list) else audit)
# Reset parity: a second email account, activated by owner reset alone.
R48_MAIL_B = f"r48b-{_r48_stamp}@example.test"
R48_PHONE_B = _r61_phone()
s, r48reg_b = call("POST", "/auth/register-email", body={"fullName": "عميل اختبار تفعيل عام", "email": R48_MAIL_B, "password": "TestPass2026!", "phone": R48_PHONE_B})
check("R48 second email register pending", s in (200, 201) and r48reg_b.get("sent") is True, r48reg_b)
r48_id_b = r48reg_b.get("id")
s, rst = call("POST", f"/admin/users/{r48_id_b}/reset-password", admin, {})
check("R48 owner reset ALSO activates an email account", s in (200, 201) and rst.get("tempPassword") and rst.get("activated") is True, rst)
s, b = call("POST", "/auth/login-email", body={"email": R48_MAIL_B, "password": rst.get("tempPassword")})
check("R48 temp-password login works after reset-activation", s in (200, 201) and b.get("token"), b)
s, b = call("POST", "/admin/users/00000000-0000-0000-0000-000000000000/activate", admin, {})
check("R48 activate of unknown user is 404", s == 404, b)

# vendor join request -> admin bell -> approve -> owner sets terms (commission + sub)
s, jv = call("POST", "/vendors", customer, {"nameAr": "مطعم اختبار الواجهة", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "paymentDetails": {"wallets": {"vodafone": "01009998877"}}, "lat": 30.751545, "lng": 31.457491})
check("vendor join request created pending", s in (200, 201) and jv.get("status") == "pending", jv)
jv_id = jv["id"]
s, pend = call("GET", "/vendors?status=pending", admin)
check("pending queue lists the new request", s == 200 and any(v["id"] == jv_id for v in pend), len(pend))
s, notes = call("GET", "/notifications", admin)
check("admin bell has vendor-approval notification", s == 200 and any((n.get("data") or {}).get("actionKind") == "vendor_approval" for n in notes), len(notes))
s, uc = call("GET", "/notifications/unread-count", admin)
check("admin unread count > 0", s == 200 and uc.get("unread", 0) > 0, uc)
s, pub404 = call("GET", f"/vendors/{jv_id}")
check("F5 pending vendor hidden from public read (404)", s == 404, pub404)
s, b = call("PATCH", f"/vendors/{jv_id}/status", admin, {"status": "approved"})
check("admin approves vendor", s == 200 and b.get("status") == "approved", b)
s, pub = call("GET", f"/vendors/{jv_id}")
check("R35 public vendor read hides payment values, names only (reverses W20-B3)", s == 200 and (pub.get("paymentDetails") or {}) == {} and "vodafone_cash" in (pub.get("paymentMethods") or []) and "01009998877" not in str(pub), pub)
s, own = call("GET", f"/vendors/{jv_id}", customer)
check("owner vendor read shows payment details", s == 200 and (own.get("paymentDetails") or {}).get("wallets", {}).get("vodafone") == "01009998877", own)
s, terms = call("PATCH", f"/vendors/{jv_id}/terms", admin, {"commissionPercent": 10, "amountMonthly": 500})
check("owner sets terms: commission 10 + 500 sub", s == 200 and float(terms["vendor"].get("commissionPercent")) == 10 and terms.get("subscription", {}).get("status") == "active", terms)
# «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09/10): التاجر ده
# معتمَد باشتراك 500 — يفعّل بالطريق الحقيقي (موافق + إيصال + تأكيد
# المالك) عشان بقية السويت تختبر شغلها. فترة التجربة بلا رسوم
# فلا تصلح سماح نشر هنا: كانت هتصفّر عمولة D8c تحت.
call("POST", f"/subscriptions/vendor/{jv_id}/agree-terms", customer, {})
s, _pf_rec = call("POST", f"/subscriptions/vendor/{jv_id}/submit-receipt", customer, {"method": "cash", "amount": 500})
s, _pf_allow = call("POST", f"/subscriptions/receipts/{_pf_rec.get('id')}/confirm", admin, {"reason": "تحقق من إيصال المستحقات"})
check("pay-first: vendor agrees + pays first subscription, owner confirms (powers on)", s in (200, 201) and _pf_allow.get("status") == "confirmed", _pf_allow)
s, audit = call("GET", "/admin/audit-log", admin)
check("audit has vendor approve + terms rows", s == 200 and any(a.get("action") == "vendor.approved" for a in audit) and any(a.get("action") == "vendor.terms_set" for a in audit), len(audit))
# R22 W5 — E2E snippet for backend/test-e2e.py (P22-2-backend).
# DO NOT run standalone: it uses the suite's call()/check() helpers and the
# suite-level `admin`, `customer`, `cats` variables.
#
# SPLICE POINT: paste the whole block below right after the
# "# vendor join request -> admin bell -> approve -> owner sets terms" section
# (after the `check("audit has vendor approve + terms rows", ...)` line, i.e.
# before "# Phase 2 backend: approval promotes owner customer -> vendor").
# It uses FRESH email-registered users (not the shared `customer` token,
# whose role flips to vendor later in the suite) and a fresh pending vendor,
# so it is safe to run in any order and re-runnable against the same DB.
#
# What it pins (backend fix round 22, W5): a PENDING vendor (still role
# customer — promotion happens only on approval) may PATCH his OWN vendor
# profile (area) and payment-details, because the service's ownerId check
# is the real guard; a different customer may not; and the profile PATCH
# whitelist still blocks self-approval / term-setting / owner transfer.

# R22 W5 (P22-2-backend): pending vendor may PATCH his own profile
W5_MAIL = f"w5pending{int(time.time())}@example.com"
W5_OTHER_MAIL = f"w5other{int(time.time())}@example.com"
s, w5reg = call("POST", "/auth/register-email", body={"fullName": "بائع معلّق اختبار دبليو خمسة", "email": W5_MAIL, "password": "TestPass2026!", "phone": _r61_phone()})
check("R22 W5: pending-vendor test user registered", s in (200, 201) and w5reg.get("sent") is True, w5reg)
s, w5ver = call("POST", "/auth/verify-email", body={"email": W5_MAIL, "code": get_code(W5_MAIL)})
check("R22 W5: pending-vendor test user verified", s in (200, 201) and w5ver.get("token"), w5ver)
w5_tok = w5ver["token"]
s, w5oreg = call("POST", "/auth/register-email", body={"fullName": "عميل آخر اختبار دبليو خمسة", "email": W5_OTHER_MAIL, "password": "TestPass2026!", "phone": _r61_phone()})
check("R22 W5: non-owner test user registered", s in (200, 201) and w5oreg.get("sent") is True, w5oreg)
s, w5over = call("POST", "/auth/verify-email", body={"email": W5_OTHER_MAIL, "code": get_code(W5_OTHER_MAIL)})
check("R22 W5: non-owner test user verified", s in (200, 201) and w5over.get("token"), w5over)
w5_other_tok = w5over["token"]
s, w5me = call("GET", "/auth/me", w5_other_tok)
w5_other_id = w5me.get("id")
s, w5jv = call("POST", "/vendors", w5_tok, {"nameAr": "نشاط معلّق W5", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R22 W5: pending vendor request created", s in (200, 201) and w5jv.get("status") == "pending", w5jv)
w5_vid = w5jv["id"]
# Pending owner PATCHes his own area -> 200 and persisted
s, w5p = call("PATCH", f"/vendors/{w5_vid}", w5_tok, {"area": "وسط البلد — شارع النصر"})
check("R22 W5: pending owner PATCH area -> 200", s == 200, w5p)
s, w5g = call("GET", f"/vendors/{w5_vid}", w5_tok)
check("R22 W5: GET shows the new area", s == 200 and w5g.get("area") == "وسط البلد — شارع النصر", w5g.get("area"))
# A different customer PATCHes the same vendor -> 403 'Not your vendor', area unchanged
s, w5x = call("PATCH", f"/vendors/{w5_vid}", w5_other_tok, {"area": "منطقة الغير"})
check("R22 W5: non-owner PATCH -> 403 Arabic not-your-vendor (R4-D502)", s == 403 and "النشاط ده مش بتاعك" in str(w5x.get("message", "")), w5x)
s, w5g2 = call("GET", f"/vendors/{w5_vid}", w5_tok)
check("R22 W5: area unchanged after non-owner attempt", s == 200 and w5g2.get("area") == "وسط البلد — شارع النصر", w5g2.get("area"))
# Owner (admin) PATCHes the same pending vendor -> 200
s, w5a = call("PATCH", f"/vendors/{w5_vid}", admin, {"area": "حي الجامعة — شارع الجمهورية"})
check("R22 W5: owner PATCH area -> 200", s == 200, w5a)
s, w5p2 = call("PATCH", f"/vendors/{w5_vid}", w5_tok, {"area": "وسط البلد — شارع النصر"})
check("R22 W5: pending owner re-PATCHes area -> 200", s == 200, w5p2)
# Self-approval / term-setting / owner transfer are NOT whitelisted on the profile PATCH
s, w5s = call("PATCH", f"/vendors/{w5_vid}", w5_tok, {"status": "approved", "commissionPercent": 0, "amountMonthly": 0, "ownerId": w5_other_id})
s, w5g3 = call("GET", f"/vendors/{w5_vid}", w5_tok)
check("R22 W5: PATCH {status:'approved'} does NOT approve (still pending)", w5g3.get("status") == "pending", {"patch_status": s, "vendor_status": w5g3.get("status")})
check("R22 W5: ownerId not transferable via profile PATCH", w5g3.get("ownerId") != w5_other_id, w5g3.get("ownerId"))
# Pending owner PATCHes payment-details -> 200 and persisted
# (S4b: the account-holder name is mandatory with the number — the
# name is what the system matches the receipt's recipient against.)
s, w5pd = call("PATCH", f"/vendors/{w5_vid}/payment-details", w5_tok, {"paymentDetails": {"wallets": {"vodafone": "01012345678"}, "walletNames": {"vodafone": "اسم اختبار"}}})
check("R22 W5: pending owner PATCH payment-details -> 200", s in (200, 201), w5pd)
s, w5pdg = call("GET", f"/vendors/{w5_vid}/payment-details", w5_tok)
check("R22 W5: payment-details persisted", s == 200 and (w5pdg.get("paymentDetails") or {}).get("wallets", {}).get("vodafone") == "01012345678", w5pdg)

# Phase 2 backend: approval promotes owner customer -> vendor; phone; ownerId filter; product delete
s, me2 = call("GET", "/auth/me", customer)
check("approval promotes join owner to vendor role", s == 200 and me2.get("role") == "vendor", me2)
# NOTE (2026-11-28): the reused `customer` was promoted to vendor in an
# earlier run, so his 'user.promoted_to_vendor' row has slid out of the
# 200-row audit window (the endpoint returns only the latest 200) — the
# promotion itself is proven by the role check above. Probe the promotion
# audit with a fresh user created in this run instead.
PROMO_MAIL = f"promo{int(time.time())}@example.com"
s, preg = call("POST", "/auth/register-email", body={"fullName": "مستخدم ترقية اختبار عام", "email": PROMO_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
check("promotion probe: fresh user registered", s in (200, 201) and preg.get("sent") is True, preg)
s, pver = call("POST", "/auth/verify-email", body={"email": PROMO_MAIL, "code": get_code(PROMO_MAIL)})
check("promotion probe: fresh user verified", s in (200, 201) and pver.get("token"), pver)
promo_token = pver["token"]
s, pv = call("POST", "/vendors", promo_token, {"nameAr": "نشاط ترقية — اختبار", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("promotion probe: vendor request created", s in (200, 201) and pv.get("id"), pv)
s, b = call("PATCH", f"/vendors/{pv['id']}/status", admin, {"status": "approved"})
check("promotion probe: vendor approved", s == 200 and b.get("status") == "approved", b)
s, audit2 = call("GET", "/admin/audit-log", admin)
check("audit has user promotion row", s == 200 and any(a.get("action") == "user.promoted_to_vendor" and (a.get("details") or {}).get("vendorId") == pv["id"] for a in audit2), len(audit2))
s, b = call("POST", "/vendors", customer, {"nameAr": "نشاط برقم خاطئ", "categoryId": cats[1]["id"], "phone": "12345", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("vendor join with bad phone rejected", s == 400, b)
s, jv2 = call("POST", "/vendors", customer, {"nameAr": "مخبز اختبار الهاتف", "categoryId": cats[1]["id"], "city": "ديرب نجم", "phone": "01012345678", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("vendor join with valid phone stores it", s in (200, 201) and jv2.get("phone") == "01012345678", jv2)
s, mine = call("GET", f"/vendors?ownerId={me2['id']}", customer)
check("ownerId filter lists my requests", s == 200 and any(v["id"] == jv_id for v in mine) and any(v["id"] == jv2["id"] for v in mine), len(mine))
s, np = call("POST", f"/vendors/{jv_id}/products", customer, {"description": "وصف منتج اختبار", "nameAr": "منتج اختبار الحذف", "categoryId": cats[1]["id"], "price": 42})
check("promoted vendor adds product to own business", s in (200, 201) and np.get("nameAr") == "منتج اختبار الحذف", np)
np_id = np["id"]
s, b = call("PATCH", f"/products/{np_id}", customer, {"price": 50})
check("promoted vendor edits own product", s == 200 and float(b.get("price")) == 50, b)
s, b = call("DELETE", f"/products/{p1['id']}", customer)
check("vendor cannot delete another vendor product", s == 403, b)
s, b = call("DELETE", f"/products/{np_id}", customer)
check("promoted vendor deletes own product", s == 200 and b.get("deleted") is True, b)
s, b = call("GET", f"/products/{np_id}")
check("deleted product is gone", s == 404, b)

# courier GPS gate
s, b = call("POST", "/couriers/register", customer, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"]})
check("courier register without GPS ack rejected", s == 400, b)
s, cour = call("POST", "/couriers/register", customer, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
if s == 400 and "ملف المندوب موجود أصلًا" in str(cour.get("message")):  # re-run: profile from previous run
    s, cour = call("GET", "/couriers/me", customer)
check("courier register with GPS ack -> pending", s in (200, 201) and cour.get("status") == "pending_approval" and cour.get("gpsAcknowledged") is True, cour)

# paid ad: paid at creation, hidden until owner approval
s, ad2 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان مدفوع — اختبار", "price": 200, "paidAmount": 200, "receiptNumber": "RC-654123456", "paymentMethod": "instapay"})
check("ad created pending with payment recorded", s in (200, 201) and ad2.get("status") == "pending" and float(ad2.get("paidAmount")) == 200 and ad2.get("paidAt"), ad2)
s, active = call("GET", "/ads/active")
check("pending ad NOT in active ads", s == 200 and not any(a["id"] == ad2["id"] for a in active), len(active))
s, b = call("POST", f"/ads/{ad2['id']}/review", admin, {"status": "approved"})
check("owner approves ad", s in (200, 201) and b.get("status") == "approved", b)
s, active = call("GET", "/ads/active")
check("approved ad IS in active ads", s == 200 and any(a["id"] == ad2["id"] for a in active), len(active))

# employee with-user: temp password once, forced change on first login —
# unified login: the employee signs in with PHONE + temp password
# through the same POST /auth/login as everyone else (the old
# POST /auth/employee-login + GET /auth/employees are gone — 404,
# checked at the top of the suite).
s, emp2 = call("POST", "/admin/employees/with-user", admin, {"fullName": "موظف اختبار عام أول", "phone": EMP_PHONE, "jobTitle": "كاشير"})
check("employee created with temp password once", s in (200, 201) and (emp2.get("tempPassword") or "").startswith("Diarb-Temp-"), emp2)
emp2_id = emp2["employee"]["id"]
temp2 = emp2["tempPassword"]
s, elog = call("POST", "/auth/login", body={"phone": EMP_PHONE, "password": temp2})
check("employee logs in via unified login with temp password, must change",
      s in (200, 201) and elog.get("token") and elog.get("mustChangePassword") is True
      and (elog.get("employee") or {}).get("id") == emp2_id
      and (elog.get("employee") or {}).get("jobTitle") == "كاشير", elog)
s, b = call("POST", "/auth/change-password", elog["token"], {"currentPassword": temp2, "newPassword": "empnew123"})
check("employee forced password change works", s in (200, 201) and b.get("changed") is True, b)
s, elog2 = call("POST", "/auth/login", body={"phone": EMP_PHONE, "password": "empnew123"})
check("employee logs in via unified login with new password, flag cleared",
      s in (200, 201) and elog2.get("token") and elog2.get("mustChangePassword") is False
      and (elog2.get("employee") or {}).get("id") == emp2_id, elog2)
s, b = call("POST", "/auth/login", body={"phone": EMP_PHONE, "password": temp2})
check("old temp password rejected after change", s == 401, b)

# ===== FIX BATCH 2026-11-28 (D2 / D3 / D-ADS / D-ADDR / D-AVAIL / D1 / D-GPS + minors) =====
# D2 — session binds employee / vendor / courier records
s, me_emp = call("GET", "/auth/me", elog2["token"])
check("D2 employee login session carries employee record", s == 200 and (me_emp.get("employee") or {}).get("id") == emp2_id and (me_emp.get("employee") or {}).get("jobTitle") == "كاشير", me_emp.get("employee"))
s, p_emp = call("GET", "/auth/permissions", elog2["token"])
check("D2 employee permissions carry employee binding", s == 200 and (p_emp.get("employee") or {}).get("id") == emp2_id, p_emp.get("employee"))
s, me_v = call("GET", "/auth/me", customer)
check("D2 merchant session carries vendorId (own business only)", s == 200 and me_v.get("vendorId") in (me_v.get("vendorIds") or []) and jv_id in (me_v.get("vendorIds") or []), (me_v.get("vendorId"), me_v.get("vendorIds")))
s, me_c = call("GET", "/auth/me", courier)
check("D2 courier session carries courier status", s == 200 and (me_c.get("courier") or {}).get("status") == "approved", me_c.get("courier"))

# D1 — approved subscription amount is the single source of truth
s, vj = call("GET", f"/vendors/{jv_id}", customer)  # R35: money fields are owner/admin/live-customer only — the OWNER read carries them
check("D1 vendor object carries approved subscriptionAmount 500 (not category default) — owner read", s == 200 and float(vj.get("subscriptionAmount")) == 500 and float(vj.get("commissionPercent")) == 10, (vj.get("subscriptionAmount"), vj.get("commissionPercent")))
s, vs = call("GET", f"/subscriptions/vendor/{jv_id}", admin)
check("D1 vendor subscription carries amountMonthly 500", s == 200 and float(vs.get("amountMonthly")) == 500, vs)

# S2 (round 29) — a vendor approved with subscription 0 must be SERVED 0 on
# every endpoint the home banner reads (GET /vendors/:id,
# GET /subscriptions/vendor/:id, GET /join-requests, GET /vendors?ownerId=);
# a non-zero approval passes through unchanged, and the explicit amount wins
# over a planId (R7/N5). The ONLY server path that serves a category-tier
# amount (300 for tier-300 categories) is an approval that carries NO terms
# at all (status-only) — the deliberate G1 default — pinned here so the
# distinction stays explicit. Uses FRESH email users (like the R22 W5
# snippet), so it is safe in any order and re-runnable against the same DB.
# S1 (join-request dialog draft) is localStorage-only and S3 (delete-queue
# overlap timing) is frontend-only — neither is server-observable.
# R61: the S2 tag (a/b/c/d/u1/...) lands in the name, and digits/hyphens
# fail the letters-only name check — spell the tag out in letters.
_S2_TAG_WORDS = {"a": "ألف", "b": "باء", "c": "جيم", "d": "دال",
                "u1": "يو واحد", "u1b": "يو واحد باء", "u1c": "يو واحد جيم", "u1d": "يو واحد دال"}
def _s2_user(tag):
    mail = f"s2{tag}{int(time.time())}@example.com"
    s, reg = call("POST", "/auth/register-email", body={"fullName": f"بائع اختبار عام إس اثنان {_S2_TAG_WORDS[tag]}", "email": mail, "password": "TestPass2026!", "phone": _r61_phone()})
    assert s in (200, 201) and reg.get("sent") is True, (s, reg)
    s, ver = call("POST", "/auth/verify-email", body={"email": mail, "code": get_code(mail)})
    assert s in (200, 201) and ver.get("token"), (s, ver)
    s, me = call("GET", "/auth/me", ver["token"])
    assert s == 200 and me.get("id"), (s, me)
    return ver["token"], me["id"]

def _s2_reads(vid, owner_id, vtok):
    s, v = call("GET", f"/vendors/{vid}", admin)
    amt_v = v.get("subscriptionAmount") if s == 200 else None
    s2, sub = call("GET", f"/subscriptions/vendor/{vid}", admin)
    amt_s = sub.get("amountMonthly") if s2 == 200 else None
    s3, jr = call("GET", "/join-requests", admin)
    row = next((r for r in (jr.get("requests") or []) if r.get("id") == vid), None) if s3 == 200 else None
    amt_j = row.get("subscriptionAmount") if row else None
    s4, lst = call("GET", f"/vendors?ownerId={owner_id}", vtok)
    row2 = next((x for x in (lst or []) if x.get("id") == vid), None) if s4 == 200 and isinstance(lst, list) else None
    amt_o = row2.get("subscriptionAmount") if row2 else None
    return amt_v, amt_s, amt_j, amt_o

_s2_rest = next((c for c in cats if c.get("slug") == "restaurants"), cats[1])
_s2_shops = next((c for c in cats if c.get("slug") == "shops"), None)
assert _s2_shops, "shops category missing from seed"
s, _s2_plans = call("GET", "/subscriptions/plans", admin)
assert s == 200, (s, _s2_plans)
# R36 (DECISION 3): R35 S-D9/D-36 seeds restaurants at 500 (shops 300).
_s2_plan300 = next((p for p in _s2_plans if (p.get("features") or {}).get("category") == "restaurants" and float(p.get("priceMonthly")) == 500), None)
assert _s2_plan300, "seed 500-plan for restaurants missing"
# S2-A: restaurants, atomic approve amount 0 + planId of the seed 500-plan
# (the exact body the frontend sends — w4PlanForCategory returns that plan).
_s2_tok_a, _s2_uid_a = _s2_user("a")
s, _s2_va = call("POST", "/vendors", _s2_tok_a, {"nameAr": "مطعم اختبار S2-A", "categoryId": _s2_rest["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("S2-A pending vendor created", s in (200, 201) and _s2_va.get("status") == "pending", _s2_va)
s, _s2_ra = call("POST", f"/vendors/{_s2_va['id']}/approve", admin, {"ownerId": _s2_uid_a, "amountMonthly": 0, "commissionPercent": 0, "categoryId": _s2_rest["id"], "planId": _s2_plan300["id"]})
check("S2-A atomic approve 0 + 500-planId returns subscriptionAmount 0", s in (200, 201) and float((_s2_ra.get("vendor") or {}).get("subscriptionAmount")) == 0, _s2_ra.get("vendor"))
_s2_a = _s2_reads(_s2_va["id"], _s2_uid_a, _s2_tok_a)
check("S2-A all banner reads serve 0 (vendor/sub/joinreq/ownerId)", all(x is not None and float(x) == 0 for x in _s2_a), _s2_a)
# S2-B: shops (tier 300), atomic approve amount 0, no planId.
_s2_tok_b, _s2_uid_b = _s2_user("b")
s, _s2_vb = call("POST", "/vendors", _s2_tok_b, {"nameAr": "محل اختبار S2-B", "categoryId": _s2_shops["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("S2-B pending vendor created", s in (200, 201) and _s2_vb.get("status") == "pending", _s2_vb)
s, _s2_rb = call("POST", f"/vendors/{_s2_vb['id']}/approve", admin, {"ownerId": _s2_uid_b, "amountMonthly": 0, "commissionPercent": 0, "categoryId": _s2_shops["id"]})
check("S2-B atomic approve 0 (no planId) returns subscriptionAmount 0", s in (200, 201) and float((_s2_rb.get("vendor") or {}).get("subscriptionAmount")) == 0, _s2_rb.get("vendor"))
_s2_b = _s2_reads(_s2_vb["id"], _s2_uid_b, _s2_tok_b)
check("S2-B all banner reads serve 0 for tier-300 category", all(x is not None and float(x) == 0 for x in _s2_b), _s2_b)
# S2-C (control): restaurants, atomic approve amount 400 + planId of the
# 500-plan — the explicit amount must win, not the plan's price.
_s2_tok_c, _s2_uid_c = _s2_user("c")
s, _s2_vc = call("POST", "/vendors", _s2_tok_c, {"nameAr": "مطعم اختبار S2-C", "categoryId": _s2_rest["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("S2-C pending vendor created", s in (200, 201) and _s2_vc.get("status") == "pending", _s2_vc)
s, _s2_rc = call("POST", f"/vendors/{_s2_vc['id']}/approve", admin, {"ownerId": _s2_uid_c, "amountMonthly": 400, "commissionPercent": 10, "categoryId": _s2_rest["id"], "planId": _s2_plan300["id"]})
check("S2-C atomic approve 400 + 500-planId returns subscriptionAmount 400", s in (200, 201) and float((_s2_rc.get("vendor") or {}).get("subscriptionAmount")) == 400, _s2_rc.get("vendor"))
_s2_c = _s2_reads(_s2_vc["id"], _s2_uid_c, _s2_tok_c)
check("S2-C all banner reads serve 400 (amount wins over planId)", all(x is not None and float(x) == 400 for x in _s2_c), _s2_c)
# S2-D: shops, status-only approve (NO terms) serves the tier-300 default
# (documented G1 behaviour — NOT an approved amount); PATCH terms 0 then
# overwrites it in place and every read serves 0.
_s2_tok_d, _s2_uid_d = _s2_user("d")
s, _s2_vd = call("POST", "/vendors", _s2_tok_d, {"nameAr": "محل اختبار S2-D", "categoryId": _s2_shops["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("S2-D pending vendor created", s in (200, 201) and _s2_vd.get("status") == "pending", _s2_vd)
s, _s2_sd = call("PATCH", f"/vendors/{_s2_vd['id']}/status", admin, {"status": "approved"})
check("S2-D status-only approve serves tier 300 (G1 default, no terms set)", s == 200 and float(_s2_sd.get("subscriptionAmount")) == 300, _s2_sd.get("subscriptionAmount"))
s, _s2_td = call("PATCH", f"/vendors/{_s2_vd['id']}/terms", admin, {"commissionPercent": 0, "amountMonthly": 0})
check("S2-D PATCH terms 0 returns subscriptionAmount 0", s == 200 and float((_s2_td.get("vendor") or {}).get("subscriptionAmount")) == 0, _s2_td.get("vendor"))
_s2_d = _s2_reads(_s2_vd["id"], _s2_uid_d, _s2_tok_d)
check("S2-D all banner reads serve 0 after terms 0", all(x is not None and float(x) == 0 for x in _s2_d), _s2_d)

# R31 U1 — GET /admin/reports/dues (the dashboard cards' + banner's single
# source) moves by exactly the approved amount on approve and back on
# delete. The frontend refresh itself is browser-verified by
# probe-r31-u1.mjs (v1/v2/v3); this pins the server totals it reads.
_s2_tok_u1, _s2_uid_u1 = _s2_user("u1")
s, _u1_dues0 = call("GET", "/admin/reports/dues", admin)
check("R31 U1 dues endpoint reads", s == 200 and _u1_dues0.get("totalOwed") is not None and _u1_dues0.get("overdueCount") is not None, _u1_dues0)
_u1_owed0 = float(_u1_dues0.get("totalOwed") or 0)
_u1_over0 = int(_u1_dues0.get("overdueCount") or 0)
s, _u1_v = call("POST", "/vendors", _s2_tok_u1, {"nameAr": "مطعم اختبار U1", "categoryId": _s2_rest["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R31 U1 pending vendor created", s in (200, 201) and _u1_v.get("status") == "pending", _u1_v)
s, _u1_ap = call("POST", f"/vendors/{_u1_v['id']}/approve", admin, {"ownerId": _s2_uid_u1, "amountMonthly": 500, "commissionPercent": 10, "categoryId": _s2_rest["id"]})
check("R31 U1 vendor approved @500", s in (200, 201), _u1_ap)
s, _u1_dues1 = call("GET", "/admin/reports/dues", admin)
check("R31 U1 dues +500 / overdue +1 after approve", s == 200 and float(_u1_dues1.get("totalOwed") or 0) == _u1_owed0 + 500 and int(_u1_dues1.get("overdueCount") or 0) == _u1_over0 + 1, _u1_dues1)
s, _u1_del = call("DELETE", f"/vendors/{_u1_v['id']}", admin)
check("R31 U1 vendor deleted", s == 200 and _u1_del.get("deleted") is True, _u1_del)
s, _u1_dues2 = call("GET", "/admin/reports/dues", admin)
check("R31 U1 dues back to pre-approve after delete", s == 200 and float(_u1_dues2.get("totalOwed") or 0) == _u1_owed0 and int(_u1_dues2.get("overdueCount") or 0) == _u1_over0, _u1_dues2)
s, _u1_cu = delete_user_previewed(_s2_uid_u1, admin)
check("R31 U1 fixture user deleted", s == 200 and _u1_cu.get("deleted") is True, _u1_cu)

# R32 U1 — the dues read must stay FAST after a mutation: the old code
# re-ran the full subscription heal chain (~13 sequential round trips:
# ensure terms + full backfill + 3 orphan DELETEs) on EVERY dues /
# subscribers / join-requests read, which cost ~15 s live per read and
# ~15-30 s under the post-mutation burst. The fix probes first (one
# EXISTS query) and heals only when something is missing, so a
# steady-state dues read is just the read itself. Locally the old read
# was ~0.05 s too, so the 2 s bound below is a canary against the heal
# chain (or any other per-read full scan) coming back — it is 40x the
# measured post-fix latency, not a tight performance target. A second
# approve/delete cycle proves the probe does not latch: the totals must
# move on every cycle, with no restart in between.
_s2_tok_u1b, _s2_uid_u1b = _s2_user("u1b")
_t32 = time.time(); s, _u1b_dues0 = call("GET", "/admin/reports/dues", admin); _u1b_t0 = time.time() - _t32
check("R32 U1 steady-state dues read is fast (<2s)", s == 200 and _u1b_t0 < 2, f"{_u1b_t0:.2f}s")
_u1b_owed0 = float(_u1b_dues0.get("totalOwed") or 0)
s, _u1b_v = call("POST", "/vendors", _s2_tok_u1b, {"nameAr": "مطعم اختبار U1b", "categoryId": _s2_rest["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R32 U1 second-cycle vendor created", s in (200, 201) and _u1b_v.get("status") == "pending", _u1b_v)
s, _u1b_ap = call("POST", f"/vendors/{_u1b_v['id']}/approve", admin, {"ownerId": _s2_uid_u1b, "amountMonthly": 500, "commissionPercent": 10, "categoryId": _s2_rest["id"]})
check("R32 U1 second-cycle vendor approved @500", s in (200, 201), _u1b_ap)
_t32 = time.time(); s, _u1b_dues1 = call("GET", "/admin/reports/dues", admin); _u1b_t1 = time.time() - _t32
check("R32 U1 dues fresh AND fast after approve (<2s)", s == 200 and _u1b_t1 < 2 and float(_u1b_dues1.get("totalOwed") or 0) == _u1b_owed0 + 500, f"{_u1b_t1:.2f}s owed={_u1b_dues1.get('totalOwed')}")
_t32 = time.time(); s, _u1b_subs = call("GET", "/subscriptions/admin/subscribers", admin); _u1b_t2 = time.time() - _t32
check("R32 U1 subscribers read fast after approve (<2s)", s == 200 and _u1b_t2 < 2, f"{_u1b_t2:.2f}s")
_t32 = time.time(); s, _u1b_jr = call("GET", "/join-requests", admin); _u1b_t3 = time.time() - _t32
check("R32 U1 join-requests read fast after approve (<2s)", s == 200 and _u1b_t3 < 2, f"{_u1b_t3:.2f}s")
s, _u1b_del = call("DELETE", f"/vendors/{_u1b_v['id']}", admin)
check("R32 U1 second-cycle vendor deleted", s == 200 and _u1b_del.get("deleted") is True, _u1b_del)
_t32 = time.time(); s, _u1b_dues2 = call("GET", "/admin/reports/dues", admin); _u1b_t4 = time.time() - _t32
check("R32 U1 dues back to baseline AND fast after delete (<2s)", s == 200 and _u1b_t4 < 2 and float(_u1b_dues2.get("totalOwed") or 0) == _u1b_owed0, f"{_u1b_t4:.2f}s owed={_u1b_dues2.get('totalOwed')}")
s, _u1b_cu = delete_user_previewed(_s2_uid_u1b, admin)
check("R32 U1 second-cycle fixture user deleted", s == 200 and _u1b_cu.get("deleted") is True, _u1b_cu)

# R33 U1 — the DIRECT owner create (POST /vendors/owner, the R32 live-test
# path) never refreshed the dashboard dues: the frontend's addMerchant
# rendered immediately without ever fetching W11.dues, and neither the
# ~20 s poll (w4RefreshAll) nor «تحديث الآن» fetched it either, so the
# totals stayed stale until a full reload — while the server already had
# the fresh totals (subscribers showed them). The backend side is pinned
# here: a direct create must create its terms synchronously (sports tier
# 600) so the very next dues read is fresh AND fast (no heal chain), and
# the batched vendor-delete cascade (one multi-statement query instead
# of ~31 sequential round trips) must delete fast and leave no orphan
# subscription rows behind. The frontend refresh itself is covered by
# the R33 UI probe (probe-r33-u1.mjs), not by this API suite.
_s2_sports = next((c for c in cats if c.get("slug") == "sports"), None)
_s2_tok_u1c, _s2_uid_u1c = _s2_user("u1c")
_t33 = time.time(); s, _u1c_dues0 = call("GET", "/admin/reports/dues", admin); _u1c_t0 = time.time() - _t33
_u1c_owed0 = float(_u1c_dues0.get("totalOwed") or 0)
_u1c_over0 = int(_u1c_dues0.get("overdueCount") or 0)
_t33 = time.time(); s, _u1c_v = call("POST", "/vendors/owner", admin, {"nameAr": "ملعب اختبار U1c", "categoryId": _s2_sports["id"], "phone": "01090000033", "area": "وسط البلد", "city": "ديرب نجم", "description": "قياس ر33", "hours": "", "paymentDetails": {}, "ownerId": _s2_uid_u1c, "lat": 30.751545, "lng": 31.457491}); _u1c_tc = time.time() - _t33
_u1c_vid = (_u1c_v.get("vendor") or _u1c_v).get("id")
check("R33 U1 direct owner create (sports, tier 600) approved+owed", s in (200, 201) and _u1c_vid and (_u1c_v.get("vendor") or _u1c_v).get("status") == "approved", _u1c_v)
_t33 = time.time(); s, _u1c_dues1 = call("GET", "/admin/reports/dues", admin); _u1c_t1 = time.time() - _t33
check("R33 U1 dues fresh AND fast right after direct create (<2s, +600/+1)", s == 200 and _u1c_t1 < 2 and float(_u1c_dues1.get("totalOwed") or 0) == _u1c_owed0 + 600 and int(_u1c_dues1.get("overdueCount") or 0) == _u1c_over0 + 1, f"{_u1c_t1:.2f}s owed={_u1c_dues1.get('totalOwed')}")
_t33 = time.time(); s, _u1c_del = call("DELETE", f"/vendors/{_u1c_vid}", admin); _u1c_td = time.time() - _t33
check("R33 U1 batched vendor delete is fast (<2s)", s == 200 and _u1c_del.get("deleted") is True and _u1c_td < 2, f"{_u1c_td:.2f}s {_u1c_del}")
_t33 = time.time(); s, _u1c_dues2 = call("GET", "/admin/reports/dues", admin); _u1c_t2 = time.time() - _t33
check("R33 U1 dues back to baseline AND fast after delete (<2s)", s == 200 and _u1c_t2 < 2 and float(_u1c_dues2.get("totalOwed") or 0) == _u1c_owed0 and int(_u1c_dues2.get("overdueCount") or 0) == _u1c_over0, f"{_u1c_t2:.2f}s owed={_u1c_dues2.get('totalOwed')}")
s, _u1c_subs = call("GET", "/subscriptions/admin/subscribers", admin)
check("R33 U1 no orphan subscriber row survives the batched delete", s == 200 and not any((r.get("vendorId") == _u1c_vid) for r in (_u1c_subs.get("subscribers") or [])), f"rows={len(_u1c_subs.get('subscribers') or [])}")
s, _u1c_cu = delete_user_previewed(_s2_uid_u1c, admin)
check("R33 U1 fixture user deleted", s == 200 and _u1c_cu.get("deleted") is True, _u1c_cu)

# R34 A — overview activity count stale one read after DELETE (frontend):
# the count is S.businesses.length; a poll that started BEFORE the delete
# used to resurrect the deleted vendor through TWO unguarded merge sites
# (refreshServerJoinRequests + w11SyncVendorSubs) via upsertBizFromServer,
# while the guarded sibling refreshServerVendors already skipped tombstoned
# ids. The server half is pinned here: the vendor must be gone from the
# poll source (GET /vendors?withSubs=1) immediately after DELETE, so the
# count is correct with no manual refresh and no reload. The frontend
# guard itself is pinned by reading frontend/index.html and by simulating
# the stale-poll merge against the actual guarded lines. R34 B — the
# approve POST used apiPost defaults (15 s, 2 retries; a slow POST aborts
# at 15 s and retries into a 409): both call sites must now carry
# {timeoutMs: 60000, retries: 0}; a live probe cannot observe client-side
# fetch opts, so this is a static check on the frontend file.
_s2_tok_u1d, _s2_uid_u1d = _s2_user("u1d")
s, _r34_list0 = call("GET", "/vendors?withSubs=1", admin)
_r34_n0 = len(_r34_list0) if isinstance(_r34_list0, list) else -1
_t34 = time.time(); s, _r34_v = call("POST", "/vendors/owner", admin, {"nameAr": "ملعب اختبار R34", "categoryId": _s2_sports["id"], "phone": "01090000034", "area": "وسط البلد", "city": "ديرب نجم", "description": "قياس ر34", "hours": "", "paymentDetails": {}, "ownerId": _s2_uid_u1d, "lat": 30.751545, "lng": 31.457491}); _r34_tc = time.time() - _t34
_r34_vid = (_r34_v.get("vendor") or _r34_v).get("id")
check("R34 A owner add-vendor path creates the vendor", s in (200, 201) and _r34_vid, _r34_v)
s, _r34_list1 = call("GET", "/vendors?withSubs=1", admin)
_r34_n1 = len(_r34_list1) if isinstance(_r34_list1, list) else -1
check("R34 A vendor visible in the poll source right after create (count +1)", s == 200 and _r34_n0 >= 0 and _r34_n1 == _r34_n0 + 1 and any(v.get("id") == _r34_vid for v in _r34_list1), f"n0={_r34_n0} n1={_r34_n1}")
s, _r34_del = call("DELETE", f"/vendors/{_r34_vid}", admin)
check("R34 A vendor deleted", s == 200 and _r34_del.get("deleted") is True, _r34_del)
s, _r34_list2 = call("GET", "/vendors?withSubs=1", admin)
_r34_n2 = len(_r34_list2) if isinstance(_r34_list2, list) else -1
check("R34 A poll source count correct immediately after delete (no reload, back to baseline)", s == 200 and _r34_n2 == _r34_n0 and not any(v.get("id") == _r34_vid for v in _r34_list2), f"n0={_r34_n0} n2={_r34_n2}")
# Static + simulation: the two merge sites must skip tombstoned ids, so a
# stale poll response (a vendors list still containing the deleted id)
# cannot resurrect it into the mirror whose length is the overview count.
_r34_fe_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "index.html")
with open(_r34_fe_path, encoding="utf-8") as _r34_f:
    _r34_fe = _r34_f.read()
def _r34_fn_span(name):
    _i = _r34_fe.find("function " + name)
    _j = _r34_fe.find("\nfunction ", _i + 1)
    return _r34_fe[_i:_j] if _i >= 0 else ""
_r34_jr = _r34_fn_span("refreshServerJoinRequests")
_r34_w11 = _r34_fn_span("w11SyncVendorSubs")
check("R34 A refreshServerJoinRequests merge skips tombstoned vendors", "all.forEach(function(v){ if(v && v.id && !w9IsDeleted('vendor', v.id)) upsertBizFromServer(v); });" in _r34_jr, "guard present" if "w9IsDeleted('vendor'" in _r34_jr else "NO GUARD")
check("R34 A w11SyncVendorSubs merge skips tombstoned vendors", "if(!w9IsDeleted('vendor', v.id)) upsertBizFromServer(v);" in _r34_w11, "guard present" if "w9IsDeleted('vendor'" in _r34_w11 else "NO GUARD")
# Simulate the exact guarded merge: mirror = post-delete S.businesses
# (baseline ids), tombstone holds the deleted id, stale poll = a list still
# containing the deleted vendor. The guarded merge must leave the mirror
# untouched; the unguarded form (pre-R34) would have re-added it.
_r34_mirror = {v.get("id") for v in (_r34_list2 if isinstance(_r34_list2, list) else [])}
_r34_tomb = {"vendor:" + str(_r34_vid)}
_r34_stale = [{"id": _r34_vid, "nameAr": "ملعب اختبار R34"}]
for _v in _r34_stale:
    if _v and _v.get("id") and ("vendor:" + str(_v["id"])) not in _r34_tomb:
        _r34_mirror.add(_v["id"])
check("R34 A simulated stale poll cannot resurrect the deleted vendor", _r34_vid not in _r34_mirror and len(_r34_mirror) == _r34_n0, f"mirror={len(_r34_mirror)} n0={_r34_n0}")
# R34 B — both approve call sites carry the 60 s no-retry opts, and the
# api() wrapper still forwards opts to apiAttempt (R33's W5 fix).
_r34_approve = "apiPost('/vendors/' + vendorId + '/approve', approveBody, {timeoutMs: 60000, retries: 0})"
check("R34 B both approve call sites use {timeoutMs: 60000, retries: 0}", _r34_fe.count(_r34_approve) == 2, f"occurrences={_r34_fe.count(_r34_approve)}")
check("R34 B no bare approve POST (defaults) remains", "apiPost('/vendors/' + vendorId + '/approve', approveBody)" not in _r34_fe.replace(_r34_approve, ""), "")
check("R34 B api() wrapper still forwards opts to apiAttempt", "return apiAttempt(path, method, body, 0, opts)" in _r34_fe and "function apiPost(path, body, opts){ return dnBumpGetGen(api(path, 'POST', body || {}, opts)); }" in _r34_fe, "")
s, _r34_cu = delete_user_previewed(_s2_uid_u1d, admin)
check("R34 fixture user deleted", s == 200 and _r34_cu.get("deleted") is True, _r34_cu)

# R35 — create-path hardening (R34 follow-up + S1 D5 + S4 scope flags):
# every record-creating POST used apiPost defaults (15 s, 2 retries); under
# a slow network the browser's ~6-connection queue behind the w3/w4
# refresh burst can hold the POST past 15 s, abort it client-side, and the
# blind retry can then create a DUPLICATE record (the first attempt may
# already have landed) — or lose the create entirely (jv1: at 1200 ms
# uniform delay the UI create POST never reached the server). All 43
# create sites must now go through dnCreatePost ({timeoutMs: 60000,
# retries: 0} + a mutation flag that pauses new refresh bursts while the
# create is in flight); approve keeps its own inline opts (R34, pinned
# above). Static checks on the frontend file (client-side fetch opts are
# not observable from the server); dynamics are pinned by the R35 browser
# probe (delay-proxy legs at 0/1200/2000 ms).
_r35_fe = _r34_fe
check("R35 dnCreatePost helper exists with 60 s no-retry opts + mutation flag",
      "function dnCreatePost(path, body){" in _r35_fe
      and "apiPost(path, body, {timeoutMs: 60000, retries: 0})" in _r35_fe
      and "window.__dnMutCount" in _r35_fe,
      "helper present" if "function dnCreatePost(path, body){" in _r35_fe else "NO HELPER")
check("R35 all 43 create sites route through dnCreatePost (44 incl. definition)",
      _r35_fe.count("dnCreatePost(") >= 44,
      f"occurrences={_r35_fe.count('dnCreatePost(')}")
# NOTE (R35 merge): the count is a floor, not exact — later R35 workers add
# new creates through the same helper (D-45 POST /jobs, D-23 reviews);
# they must use dnCreatePost, not bare apiPost. The per-path counts
# below stay exact.
check("R35 owner create + join-request creates hardened",
      _r35_fe.count("dnCreatePost('/vendors/owner'") == 1
      and _r35_fe.count("dnCreatePost('/couriers/join-request'") == 2
      and _r35_fe.count("dnCreatePost('/vendors',") == 3,
      "owner/join-request counts off")
check("R35 booking/order creates hardened (S1 D5)",
      _r35_fe.count("dnCreatePost('/bookings',") == 3
      and _r35_fe.count("dnCreatePost('/bookings/service'") == 1
      and _r35_fe.count("dnCreatePost('/orders'") == 3,
      "booking/order counts off")
check("R35 service-request / jobs creates hardened (S4 scope)",
      _r35_fe.count("dnCreatePost('/service-requests'") == 3
      and _r35_fe.count("dnCreatePost('/jobs/'") == 1
      and _r35_fe.count("dnCreatePost('/jobs/seekers'") == 1,
      "svc/jobs counts off")
check("R35 no bare create POST on the listed paths remains",
      "apiPost('/vendors/owner'" not in _r35_fe
      and "apiPost('/bookings'" not in _r35_fe
      and "apiPost('/orders'" not in _r35_fe
      and "apiPost('/service-requests'" not in _r35_fe
      and "apiPost('/jobs/" not in _r35_fe
      and "apiPost('/couriers/join-request'" not in _r35_fe
      and "apiPost('/bookings/service'" not in _r35_fe,
      "bare create found" if "apiPost('/vendors/owner'" in _r35_fe else "clean")
check("R35 refresh bursts pause while a create is in flight (4 gates)",
      _r35_fe.count("__dnMutCount || 0) > 0") == 5,
      f"gate occurrences={_r35_fe.count('__dnMutCount || 0) > 0')}")
_r35_am = _r34_fn_span("addMerchant")
check("R35 addMerchant still awaits w11RefreshDues before render (R33 dues refresh, exactly once)",
      _r35_am.count("w11RefreshDues()") == 1 and "w11SyncVendorSubs(true)" in _r35_am,
      f"w11RefreshDues calls in addMerchant={_r35_am.count('w11RefreshDues()')}")
check("R35 approve POSTs untouched by the create hardening (still inline R34 opts)",
      _r35_fe.count("apiPost('/vendors/' + vendorId + '/approve', approveBody, {timeoutMs: 60000, retries: 0})") == 2,
      "approve opts occurrences off")

# D-ADDR — saved addresses persist server-side (GET after the run's earlier POST)
s, addrs = call("GET", "/addresses", customer)
check("D-ADDR saved address persists across reads", s == 200 and any(a["id"] == addr["id"] and a.get("isDefault") is True for a in addrs), f"count={len(addrs)}")
s, a2 = call("POST", "/addresses", customer, {"label": "العمل", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع آخر 5", "phone": "01000000003"})
check("D-ADDR second address created", s in (200, 201) and a2.get("label") == "العمل", a2)
s, b = call("DELETE", f"/addresses/{a2['id']}", customer)
check("D-ADDR address delete works", s == 200 and b.get("deleted") is True, b)

# D-ADS — R35 F-Ads (D-05): NO free ads exist any more. Approved PAID ad
# is visible publicly (no dates, and with dates); unpaid creation is 400.
s, _dads_bad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان بلا دفع — اختبار", "price": 200})
check("D-ADS unpaid ad creation rejected (D-05: paid while creating)", s == 400, _dads_bad)
s, free_ad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان مدفوع — اختبار", "price": 200, "paidAmount": 200, "receiptNumber": "RC-DADS", "paymentMethod": "cash"})
check("D-ADS paid ad created pending (200 + receipt)", s in (200, 201) and free_ad.get("status") == "pending", free_ad)
free_id = free_ad["id"]
s, b = call("POST", f"/ads/{free_id}/review", admin, {"status": "approved"})
check("D-ADS owner approves paid ad", s in (200, 201) and b.get("status") == "approved", b)
s, active = call("GET", "/ads/active")
check("D-ADS approved PAID ad served publicly, marked sponsored", s == 200 and any(a["id"] == free_id and a.get("sponsored") is True for a in active), f"active={len(active)}")
import datetime as _dt
_today = _cairo_today().isoformat()
_next = (_cairo_today() + _dt.timedelta(days=30)).isoformat()
s, dated_ad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان مدفوع بتواريخ — اختبار", "price": 200, "paidAmount": 200, "receiptNumber": "RC-DADS2", "paymentMethod": "wallet", "startsAt": _today, "endsAt": _next})
check("D-ADS dated paid ad created", s in (200, 201) and dated_ad.get("status") == "pending", dated_ad)
s, b = call("POST", f"/ads/{dated_ad['id']}/review", admin, {"status": "approved"})
check("D-ADS dated paid ad approved", s in (200, 201) and b.get("status") == "approved", b)
s, active = call("GET", "/ads/active")
check("D-ADS approved dated paid ad served (date-window safe)", s == 200 and any(a["id"] == dated_ad["id"] for a in active), f"active={len(active)}")

# D8d — booking duration + field day/night price
s, dav = call("GET", f"/resources/{doc_res['id']}/availability?date={DOC_DATE}")
check("D8d doctor availability exposes slotMinutes 60 (R10: hour slots)", s == 200 and dav.get("slotMinutes") == 60, dav.get("slotMinutes"))
check("D8d doctor booking records 60 min (10:00-11:00)", dbk.get("durationMinutes") == 60 and dbk.get("endTime") == "11:00", (dbk.get("durationMinutes"), dbk.get("endTime")))
s, fav = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE}")
check("D8d field availability exposes day/night prices", s == 200 and float(fav.get("dayPricePerUnit")) == 150 and float(fav.get("nightPricePerUnit")) == 200 and fav.get("nightFromHour") == 18, fav)
s, day_bk = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "15:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("D8d daytime field booking charges day price 150 (not 200)", s in (200, 201) and float(day_bk.get("totalPrice")) == 150 and day_bk.get("durationMinutes") == 60, day_bk)

# D8a — audit entries carry the actor's name
s, audit2 = call("GET", "/admin/audit-log", admin)
named = [a for a in audit2 if a.get("actorId") == admin_id and a.get("actorName")]
check("D8a audit entries include actorName", s == 200 and len(named) >= 1, f"named={len(named)} total={len(audit2)}")

# D8b — owner resets ANY user's password (mail user: fresh every run, safe)
s, mail_me = call("GET", "/auth/me", mail_token)
mail_uid = mail_me["id"]
s, rp = call("POST", f"/admin/users/{mail_uid}/reset-password", admin)
check("D8b owner resets a customer's password, temp returned once", s in (200, 201) and (rp.get("tempPassword") or "").startswith("Diarb-Temp-"), rp)
s, b = call("POST", "/auth/login-email", body={"email": MAIL, "password": rp["tempPassword"]})
check("D8b temp password logs the user in", s in (200, 201) and b.get("token") and b.get("mustChangePassword") is True, f"got {s}")
# D8b (R35 D-68): the owner's reset set mustChangePassword on the mail user,
# so the pre-reset mail_token is now refused by the guard. Change to a fresh
# password and re-login so later mail_token service calls work.
s, _d8b_chg = call("POST", "/auth/change-password", b.get("token"), {"currentPassword": rp["tempPassword"], "newPassword": FIXTURE_PW2})
check("D8b temp password changed after reset", s in (200, 201), _d8b_chg)
s, _d8b_login = call("POST", "/auth/login-email", body={"email": MAIL, "password": FIXTURE_PW2})
check("D8b re-login after password change", s in (200, 201) and _d8b_login.get("token"), _d8b_login)
mail_token = _d8b_login.get("token")
expect403("D8b customer cannot reset another user's password", "POST", f"/admin/users/{mail_uid}/reset-password", customer)

# D8c — cash in both directions
# (cash order needs a product on the test vendor — create one first)
# R65: the order must accrue >= 50 commission (10% of a 500 total) AND
# the vendor must be a commission-accruing model ('both' keeps the 500
# subscription too) — commission cash is capped at owed (400 if over).
# Financial-reports audit (2026-12-10): the order SNAPSHOT governs
# accrual (no retroactivity) — flip to 'both' BEFORE the order, or its
# subscription-era snapshot accrues 0 even after the flip.
s, jvp = call("POST", f"/vendors/{jv_id}/products", customer, {"description": "وصف منتج اختبار", "nameAr": "منتج نقدي", "categoryId": cats[1]["id"], "price": 500, "stock": 10})
check("D8c test product on vendor", s in (200, 201) and jvp.get("id"), jvp)
s, jv_both = call("PATCH", f"/vendors/{jv_id}/terms", admin, {"revenueModel": "both"})
check("D8c vendor flipped to both so commission accrues (R65)", s == 200 and (jv_both.get("vendor") or {}).get("revenueModel") == "both", jv_both)
# CUS-101 (2026-12-17): the jv vendor's owner IS the `customer` account
# (join request above), and the server now refuses an owner ordering
# from his own business (403 «ده نشاطك») — that guard is intended and
# must not be weakened. The buyer here (and in D3/F6/F12 below, same
# vendor) is therefore a SEPARATE registered+verified customer, same
# register-email + verify-email pattern as the mail/R48/F6 users;
# `customer` stays on the vendor side (confirm/deliver). A failed
# order creation must FAIL these checks, never crash the suite with
# KeyError on cash_order["id"] (Python FULL 2026-12-17 stopped there).
_D8C_BUYER_MAIL = f"d8c-buyer{int(time.time())}@example.com"
s, _d8c_reg = call("POST", "/auth/register-email", body={"fullName": "عميل نقدي اختبار عام", "email": _D8C_BUYER_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
check("D8c separate buyer registered (not the vendor owner)", s in (200, 201) and _d8c_reg.get("sent") is True, _d8c_reg)
s, _d8c_ver = call("POST", "/auth/verify-email", body={"email": _D8C_BUYER_MAIL, "code": get_code(_D8C_BUYER_MAIL)}) if _d8c_reg.get("sent") is True else (0, {})
check("D8c separate buyer verified/activated", s in (200, 201) and _d8c_ver.get("token"), f"got {s}")
d8c_buyer = _d8c_ver.get("token")
_jvp_id = jvp.get("id")
s, cash_order = call("POST", "/orders", d8c_buyer, {
    "vendorId": jv_id, "items": [{"productId": _jvp_id, "quantity": 1}],
    "deliveryType": "pickup", "paymentMethod": "cash_on_delivery",
})
_cash_ok = s in (200, 201) and cash_order.get("paymentStatus") == "pending_cod" and bool(cash_order.get("id"))
check("D8c customer->merchant cash order created (COD)", _cash_ok, cash_order.get("paymentStatus") if _cash_ok else (s, cash_order))
cash_oid = cash_order.get("id") if _cash_ok else None
if cash_oid:
    s, b = call("PATCH", f"/orders/{cash_oid}/status", customer, {"status": "confirmed"})
    check("D8c vendor confirms cash order -> delivery task created", s == 200 and b.get("status") == "confirmed", b.get("status"))
    # audit-decisions-6: COD commission accrues only at delivery (collected),
    # so deliver the cash order before asserting commission owed.
    s, b = call("PATCH", f"/orders/{cash_oid}/status", customer, {"status": "delivered"})
    check("D8c vendor marks cash order delivered (COD collected)", s == 200 and b.get("status") == "delivered", b.get("status"))
else:
    check("D8c vendor confirms cash order -> delivery task created", False, f"no cash order id: {cash_order}")
    check("D8c vendor marks cash order delivered (COD collected)", False, f"no cash order id: {cash_order}")
s, comm = call("POST", f"/subscriptions/vendor/{jv_id}/commission-cash-paid", admin, {"amount": 50, "method": "cash"})
check("D8c merchant->owner commission cash recorded", s in (200, 201) and comm.get("amount") is not None and float(comm.get("amount")) == 50 and comm.get("method") == "cash", comm)

# D3 — suspend is fully reversible for ordering (test vendor jv)
s, b = call("POST", f"/subscriptions/vendor/{jv_id}/suspend", admin)
check("D3 owner suspends vendor", s in (200, 201) and b.get("status") == "suspended", b.get("status"))
s, blocked = call("POST", "/orders", d8c_buyer, {
    "vendorId": jv_id, "items": [{"productId": _jvp_id, "quantity": 1}],
    "deliveryType": "pickup", "paymentMethod": "cash_on_delivery",
})
check("D3 ordering blocked while suspended", s == 400, blocked)
s, vs2 = call("GET", f"/subscriptions/vendor/{jv_id}", admin)
s, b = call("POST", f"/subscriptions/{vs2.get('id')}/mark-cash-paid", admin)
check("D3 mark-cash-paid on suspended subscription", s in (200, 201) and b.get("status") == "active", b.get("status"))
s, ok_order = call("POST", "/orders", d8c_buyer, {
    "vendorId": jv_id, "items": [{"productId": _jvp_id, "quantity": 1}],
    "deliveryType": "pickup", "paymentMethod": "cash_on_delivery",
})
check("D3 ordering works again after cash-paid (vendor re-activated)", s in (200, 201) and ok_order.get("status") == "new", ok_order.get("status"))
s, b = call("POST", f"/subscriptions/vendor/{jv_id}/suspend", admin)
check("D3 suspend again for reactivate-path check", s in (200, 201) and b.get("status") == "suspended", b.get("status"))
s, b = call("POST", f"/subscriptions/vendor/{jv_id}/reactivate", admin)
check("D3 reactivate endpoint clears suspension", s in (200, 201) and b.get("vendor", {}).get("status") == "approved", b)
s, ok2 = call("POST", "/orders", d8c_buyer, {
    "vendorId": jv_id, "items": [{"productId": _jvp_id, "quantity": 1}],
    "deliveryType": "pickup", "paymentMethod": "cash_on_delivery",
})
check("D3 ordering works again after reactivate", s in (200, 201), ok2.get("status"))

# D-GPS — courier live location
s, loc = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4574})
check("D-GPS courier posts live location", s in (200, 201) and float(loc.get("lat")) == 30.7515 and loc.get("lastLocationAt"), loc)
s, free = call("GET", "/deliveries/available-couriers", vendor)
check("D-GPS available-couriers list carries lat/lng", s == 200 and any(float(c.get("lat") or 0) == 30.7515 for c in free), f"free={len(free)}")
s, b = call("POST", "/couriers/me/location", courier, {"lat": 100, "lng": 31.4})
check("D-GPS invalid latitude rejected", s == 400, b)

# D-AVAIL — one availability truth across lists + order-path completion
s, team = call("GET", "/couriers", admin)
seed_courier = next((c for c in team if c.get("status") == "approved"), None)
check("D-AVAIL team list shows courier available after deliveries", s == 200 and seed_courier is not None and seed_courier.get("availability") == "available", (seed_courier or {}).get("availability"))
s, free = call("GET", "/deliveries/available-couriers", vendor)
check("D-AVAIL vendor free-courier list includes the same courier", s == 200 and any(c["id"] == (seed_courier or {}).get("id") for c in free), f"free={len(free)}")
# order-path completion: vendor marks the order delivered -> courier freed
# R15 (R-06): opt out of wallet credit — the seed customer holds a 120
# refund balance with the restaurant (idempotency section's admin refund),
# so without this the order would auto-confirm at creation and there
# would be no receipt left to submit for it.
s, o6 = call("POST", "/orders", customer, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
    "addressId": addr["id"], "deliveryType": "delivery",
    "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False,
})
assert s in (200, 201), f"o6 -> {s} {o6}"
s, b = pay_order(o6, vendor, customer)
assert s in (200, 201), f"confirm o6 -> {s} {b}"
s, pool = call("GET", "/deliveries/pool", courier)
d6 = next(d for d in pool if d["orderId"] == o6["id"])
s, b = call("POST", f"/deliveries/{d6['id']}/accept", courier)
assert s in (200, 201), f"accept d6 -> {s} {b}"
s, free = call("GET", "/deliveries/available-couriers", vendor)
check("D-AVAIL courier busy (not in free list) while on a delivery", s == 200 and not any(c["id"] == (seed_courier or {}).get("id") for c in free), f"free={len(free)}")
s, b = call("PATCH", f"/orders/{o6['id']}/status", vendor, {"status": "delivered"})
check("D-AVAIL vendor marks order delivered", s == 200 and b.get("status") == "delivered", b.get("status"))
s, free = call("GET", "/deliveries/available-couriers", vendor)
check("D-AVAIL courier free again after order-path completion", s == 200 and any(c["id"] == (seed_courier or {}).get("id") for c in free), f"free={len(free)}")
s, team = call("GET", "/couriers", admin)
seed_courier2 = next((c for c in team if c.get("id") == (seed_courier or {}).get("id")), None)
check("D-AVAIL team list agrees courier is available", s == 200 and (seed_courier2 or {}).get("availability") == "available", (seed_courier2 or {}).get("availability"))
# manual off-duty is respected, not healed
s, b = call("PATCH", "/couriers/me/availability", courier, {"availability": "busy"})
check("D-AVAIL courier toggles himself busy (off duty)", s == 200 and b.get("availability") == "busy", b.get("availability"))
s, free = call("GET", "/deliveries/available-couriers", vendor)
check("D-AVAIL manual busy stays out of free list", s == 200 and not any(c["id"] == (seed_courier or {}).get("id") for c in free), f"free={len(free)}")
s, b = call("PATCH", "/couriers/me/availability", courier, {"availability": "available"})
check("D-AVAIL courier toggles back available", s == 200 and b.get("availability") == "available", b.get("availability"))

# ===== FIX BATCH ROUND 2 — 2026-11-28 (R2 labels, R3 booked display, R4 price control, R7 employee open, R11 hard deletes) =====
# R2 — R35 F-Ads (D-05): NO free ads exist any more — the D-ADS ad
# (free_id) is now a PAID ad, served sponsored=true like every paid ad.
s, active = call("GET", "/ads/active")
free_row = next((a for a in active if a["id"] == free_id), None)
check("R2 approved PAID ad served with sponsored=true (D-05: no free ads)", s == 200 and free_row is not None and free_row.get("sponsored") is True and not free_row.get("isFree"), free_row)
paid_row = next((a for a in active if a["id"] == ad2["id"]), None)
check("R2 approved PAID ad served with sponsored=true", s == 200 and paid_row is not None and paid_row.get("sponsored") is True and not paid_row.get("isFree"), paid_row)

# R3 — the availability endpoint lists booked starts (the slot grid renders them unavailable)
s, fav2 = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE}")
check("R3 availability lists booked 15:00 + 20:00 starts", s == 200 and "15:00" in (fav2.get("bookedStartTimes") or []) and "20:00" in (fav2.get("bookedStartTimes") or []), fav2.get("bookedStartTimes"))

# R4 — owner edits resource prices (the new UI control's backend); restore afterwards
s, b = call("PATCH", f"/resources/{field_res['id']}", admin, {"nightPricePerUnit": 210})
check("R4 owner PATCHes night price 200 -> 210", s == 200 and float(b.get("nightPricePerUnit")) == 210, b.get("nightPricePerUnit"))
s, fav3 = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE}")
check("R4 availability reflects the edited night price", s == 200 and float(fav3.get("nightPricePerUnit")) == 210, fav3.get("nightPricePerUnit"))
s, b = call("PATCH", f"/resources/{field_res['id']}", admin, {"nightPricePerUnit": 200})
check("R4 night price restored to 200", s == 200 and float(b.get("nightPricePerUnit")) == 200, b.get("nightPricePerUnit"))
expect403("R4 plain customer cannot edit resource prices", "PATCH", f"/resources/{field_res['id']}", mail_token, {"nightPricePerUnit": 999})

# R7 — R35 (item 3, D-62): the blanket employee bypass is GONE. An
# employee opens an order/booking ONLY when his effective permissions
# include the relevant view perm AND his scopeVendorId matches the
# row's vendor (or he is the platform owner). The unscoped ops-center
# employee below gets 403 on both rows; scoped to the restaurant he
# reads its order but still not the field booking (another vendor).
s, b = call("GET", f"/orders/{o6['id']}", elog2["token"])
check("R35 R7 unscoped employee cannot open another vendor's order", s == 403, f"got {s}")
s, b = call("GET", f"/bookings/{day_bk['id']}", elog2["token"])
check("R35 R7 unscoped employee cannot open another vendor's booking", s == 403, f"got {s}")
s, _r7_emps = call("GET", "/admin/employees", admin)
_r7_emp = next((e for e in (_r7_emps or []) if e.get("id") == emp2_id), None)
_r7_uid = _r7_emp.get("userId") if _r7_emp else None
check("R7 scoped setup: employee user id resolves", _r7_uid is not None, _r7_emp)
_r7_role_name = f"R7 scope tester {int(time.time())}"
s, _r7_role = call("POST", "/admin/roles", admin, {"name": _r7_role_name, "permissions": ["orders.view", "bookings.view"]})
check("R7 scoped setup: role with orders/bookings view created", s in (200, 201) and _r7_role.get("id"), _r7_role)
_r7_role_id = _r7_role.get("id") if s in (200, 201) else None
if _r7_uid and _r7_role_id:
    s, _r7_asg = call("POST", f"/admin/users/{_r7_uid}/assign-role", admin, {"customRoleId": _r7_role_id, "scopeVendorId": rest["id"]})
    check("R7 scoped setup: employee scoped to the restaurant", s in (200, 201) and _r7_asg.get("scopeVendorId") == rest["id"], _r7_asg)
    s, _r7_elog = call("POST", "/auth/login", body={"phone": EMP_PHONE, "password": "empnew123"})
    check("R7 scoped employee re-logs in", s in (200, 201) and _r7_elog.get("token"), _r7_elog)
    _r7_tok = _r7_elog.get("token")
    s, b = call("GET", f"/orders/{o6['id']}", _r7_tok)
    check("R7 scoped employee opens the in-scope order", s == 200 and b.get("id") == o6["id"], f"got {s}")
    s, b = call("GET", f"/bookings/{day_bk['id']}", _r7_tok)
    check("R7 scoped employee still cannot open the out-of-scope field booking", s == 403, f"got {s}")
    s, _r7_rev = call("POST", f"/admin/users/{_r7_uid}/assign-role", admin, {"customRoleId": None})
    check("R7 cleanup: scoped role revoked", s in (200, 201) and _r7_rev.get("customRoleId") is None, _r7_rev)
expect403("R7 plain customer cannot open another user's order", "GET", f"/orders/{o6['id']}", mail_token)

# R11 — owner hard-deletes a vendor (cascades to its order + product)
s, dv = call("POST", "/vendors", admin, {"nameAr": "نشاط حذف — اختبار", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R11 scratch vendor created", s in (200, 201) and dv.get("id"), dv)
dv_id = dv["id"]
s, b = call("PATCH", f"/vendors/{dv_id}/status", admin, {"status": "approved"})
check("R11 scratch vendor approved", s == 200 and b.get("status") == "approved", b.get("status"))
s, _r11_trial = call("POST", f"/subscriptions/vendor/{dv_id}/grant-trial", admin, {"days": 365})
s, dvp = call("POST", f"/vendors/{dv_id}/products", admin, {"description": "وصف منتج اختبار", "nameAr": "منتج حذف", "categoryId": cats[1]["id"], "price": 30, "stock": 5})
check("R11 product on scratch vendor", s in (200, 201) and dvp.get("id"), dvp)
s, dord = call("POST", "/orders", customer, {"vendorId": dv_id, "items": [{"productId": dvp["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery"})
check("R11 order on scratch vendor", s in (200, 201) and dord.get("id"), dord)
expect403("R11 customer cannot delete a vendor", "DELETE", f"/vendors/{dv_id}", mail_token)
# R26 W3: the live-order guard blocks a vendor delete while the scratch
# order above is live — cancel it first (a COD order by another customer).
# The cascade assertions below still hold: the cancelled order and the
# product go with the business.
s, _dord_cx = call("POST", f"/orders/{dord['id']}/cancel", customer, {"reason": "تنظيف R11 — إلغاء قبل الحذف"})
check("R11 scratch order cancelled first (live-order guard)", s in (200, 201) and _dord_cx.get("status") == "cancelled", _dord_cx)
s, b = call("DELETE", f"/vendors/{dv_id}", admin)
check("R11 owner hard-deletes vendor", s == 200 and b.get("deleted") is True, b)
s, b = call("GET", f"/vendors/{dv_id}")
check("R11 deleted vendor is gone", s == 404, b)
s, b = call("GET", f"/orders/{dord['id']}", admin)
check("R11 vendor's order is gone with it", s == 404, b)
s, b = call("GET", f"/products/{dvp['id']}")
check("R11 vendor's product is gone with it", s == 404, b)

# R11 — owner hard-deletes a courier (scratch profile on the mail user)
s, sc = call("POST", "/couriers/register", mail_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("R11 scratch courier registered", s in (200, 201) and sc.get("id"), sc)
sc_id = sc["id"]
expect403("R11 customer cannot delete a courier", "DELETE", f"/couriers/{sc_id}", mail_token)
s, b = call("DELETE", f"/couriers/{sc_id}", admin)
check("R11 owner hard-deletes courier", s == 200 and b.get("deleted") is True, b)
s, team = call("GET", "/couriers", admin)
check("R11 deleted courier is gone from team list", s == 200 and not any(c["id"] == sc_id for c in team), f"count={len(team)}")

# R18 — subscribers ledger + endpoint (precise assertions use a FRESH
# scratch vendor: the reused `rest` vendor carries ledger/backfill
# payments from earlier runs, so only >= holds for it)
s, sv = call("POST", "/vendors", admin, {"nameAr": "نشاط مشتركين — اختبار", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R18 scratch vendor created", s in (200, 201) and sv.get("id"), sv)
sv_id = sv["id"]
s, b = call("PATCH", f"/vendors/{sv_id}/status", admin, {"status": "approved"})
check("R18 scratch vendor approved", s == 200 and b.get("status") == "approved", b.get("status"))
s, terms = call("PATCH", f"/vendors/{sv_id}/terms", admin, {"commissionPercent": 10, "amountMonthly": 500, "revenueModel": "both"})
check("R18 scratch vendor terms set", s == 200 and terms.get("subscription", {}).get("status") == "active", terms)
s, vsub = call("GET", f"/subscriptions/vendor/{sv_id}", admin)
sub_id = vsub.get("id") if s == 200 else None
amt = float(vsub.get("amountMonthly") or 0) if s == 200 else 0
check("R18 scratch subscription amount is 500", s == 200 and abs(amt - 500) < 0.01, vsub)
s, b = call("POST", f"/subscriptions/{sub_id}/mark-cash-paid", admin, {})
check("R18 mark-cash-paid records a ledger payment", s in (200, 201), b)
# R65: commission cash is capped at owed, and a subscription-only vendor
# owes 0 — so this vendor is 'both' (terms above) and accrues 100
# commission first with a 1000 COD pickup order (10% of 1000).
s, svp = call("POST", f"/vendors/{sv_id}/products", admin, {"description": "وصف منتج اختبار", "nameAr": "منتج عمولة", "categoryId": cats[1]["id"], "price": 1000, "stock": 10})
check("R18 scratch product for commission accrual", s in (200, 201) and svp.get("id"), svp)
s, svo = call("POST", "/orders", customer, {
    "vendorId": sv_id, "items": [{"productId": svp["id"], "quantity": 1}],
    "deliveryType": "pickup", "paymentMethod": "cash_on_delivery",
})
check("R18 scratch order accrues 100 commission", s in (200, 201) and svo.get("id"), svo)
# audit-decisions-6: COD commission accrues only at delivery (collected),
# so confirm + deliver the order before asserting commission owed.
s, b = call("PATCH", f"/orders/{svo['id']}/status", admin, {"status": "confirmed"})
check("R18 scratch order confirmed", s == 200 and b.get("status") == "confirmed", b.get("status"))
s, b = call("PATCH", f"/orders/{svo['id']}/status", admin, {"status": "delivered"})
check("R18 scratch order delivered (COD collected)", s == 200 and b.get("status") == "delivered", b.get("status"))
s, subs = call("GET", "/subscriptions/admin/subscribers", admin)
mine = [x for x in (subs.get("subscribers") or []) if x["vendorId"] == sv_id] if s == 200 else []
check("R18 subscribers endpoint lists the vendor", s == 200 and len(mine) == 1, f"status={s} count={len(mine)}")
if mine:
    m = mine[0]
    check("R18 lifetime total paid == plan amount", abs(m["totalPaidLifetime"] - amt) < 0.01, m)
    check("R18 pattern is continuous after this month's payment", m["pattern"] == "continuous", m["pattern"])
    check("R18 nothing owed after payment", m["owedMonths"] == 0 and m["owedAmount"] == 0, m)
    check("R18 subscriber row carries identity + amounts", all(k in m for k in ("businessName", "ownerName", "amountMonthly", "status", "startsAt", "paidMonths", "paymentsInRange")), list(m.keys()))
s, b = call("POST", f"/subscriptions/vendor/{sv_id}/commission-cash-paid", admin, {"amount": 100, "method": "cash"})
check("R18 commission payment recorded", s in (200, 201), b)
s, subs = call("GET", "/subscriptions/admin/subscribers", admin)
mine = [x for x in (subs.get("subscribers") or []) if x["vendorId"] == sv_id] if s == 200 else []
check("R18 lifetime commission total == 100", mine and abs(mine[0]["totalCommissionLifetime"] - 100) < 0.01, mine[0] if mine else subs)
_r18_owners = len({x.get("ownerId") for x in (subs.get("subscribers") or []) if x.get("ownerId")})
check("R18 totals row is consistent (B-D10: count = DISTINCT owners; activityCount = vendor rows)", s == 200 and subs["totals"]["count"] == _r18_owners and subs["totals"]["ownerCount"] == _r18_owners and subs["totals"]["activityCount"] == len(subs["subscribers"]) and subs["totals"]["totalPaidLifetime"] >= amt, subs.get("totals"))
today = _cairo_today().isoformat()
s, subs = call("GET", f"/subscriptions/admin/subscribers?from={today}&to={today}", admin)
check("R18 date-range totals include today's payment", s == 200 and subs["totals"]["totalPaidInRange"] >= amt, subs.get("totals"))
s, subs = call("GET", "/subscriptions/admin/subscribers?q=zzz-no-such-name", admin)
check("R18 search with no match returns empty", s == 200 and subs["totals"]["count"] == 0, subs.get("totals"))
expect403("R18 plain customer cannot list subscribers", "GET", "/subscriptions/admin/subscribers", mail_token)

# R11 — owner hard-deletes an ad
s, dad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان حذف — اختبار", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R11123456", "paymentMethod": "cash"})
check("R11 scratch ad created", s in (200, 201) and dad.get("id"), dad)
expect403("R11 customer cannot delete an ad", "DELETE", f"/ads/{dad['id']}", mail_token)
s, b = call("DELETE", f"/ads/{dad['id']}", admin)
check("R11 owner hard-deletes ad", s == 200 and b.get("deleted") is True, b)
s, b = call("GET", f"/ads/{dad['id']}", admin)
check("R11 deleted ad is gone", s == 404, b)

# ===== FIX BATCH ROUND 3 — 2026-11-28 (F1 price source, F2 subscribers truth,
# F3 notification scoping, F6 owner deletes, F7 cancel latency, F12 tickets,
# F16 courier affiliation, F17 live location) =====
FIELD_DATE2 = (_cairo_today() + datetime.timedelta(days=_OFF + 2)).isoformat()

# F1 — ONE price source: the booking charge comes from the resource's
# day/night rates by slot start hour; client-supplied prices are ignored.
s, b = call("PATCH", f"/resources/{field_res['id']}", admin, {"dayPricePerUnit": 150, "nightPricePerUnit": 200, "nightFromHour": 18})
check("F1 PATCH accepts dayPricePerUnit alias (lands as pricePerUnit 150)", s == 200 and float(b.get("pricePerUnit")) == 150 and float(b.get("nightPricePerUnit")) == 200, b)
s, fav = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE2}")
check("F1 availability priceByHour: 15:00=150 day, 20:00=200 night", s == 200 and float((fav.get("priceByHour") or {}).get("15")) == 150 and float((fav.get("priceByHour") or {}).get("20")) == 200, fav.get("priceByHour"))
s, f1_day = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE2, "startTime": "15:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
    "totalPrice": 999, "price": 1,
})
check("F1 daytime booking charges 150, client-supplied price ignored", s in (200, 201) and float(f1_day.get("totalPrice")) == 150 and f1_day.get("unitPrice") == 150, f1_day)
s, f1_night = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE2, "startTime": "20:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("F1 night booking charges 200", s in (200, 201) and float(f1_night.get("totalPrice")) == 200, f1_night)

# F2 — subscribers: one amount everywhere, real start date, ledger status
s, subs = call("GET", "/subscriptions/admin/subscribers", admin)
mine = [x for x in (subs.get("subscribers") or []) if x["vendorId"] == sv_id] if s == 200 else []
check("F2 subscriber row carries contract fields", s == 200 and mine and all(k in mine[0] for k in ("vendorId", "businessName", "ownerName", "ownerEmail", "ownerPhone", "category", "amount", "status", "startsAt", "endsAt", "pattern", "paidMonths", "totalPaidLifetime", "totalCommissionLifetime", "owedMonths", "owedAmount", "payments")), mine[0] if mine else subs)
if mine:
    m = mine[0]
    check("F2 amount is 500 + owner is a real person name", float(m["amount"]) == 500 and m["ownerName"] and "أحمد" in m["ownerName"], (m["amount"], m["ownerName"]))
    check("F2 startsAt is set (first subscription date)", m["startsAt"] is not None and m["startsAt"] == today, m["startsAt"])
    check("F2 status is ledger-derived 'paid' after this month's payment", m["status"] == "paid", m["status"])
    check("F2 lifetime paid/commission from the ledger", abs(m["totalPaidLifetime"] - 500) < 0.01 and abs(m["totalCommissionLifetime"] - 100) < 0.01, (m["totalPaidLifetime"], m["totalCommissionLifetime"]))
    check("F2 payments list carries this month's payment", any(float(p["amount"]) == 500 for p in m["payments"]), m["payments"])
# one amount, four views: vendor object, subscription, owner directory, subscribers
s, vj2 = call("GET", f"/vendors/{sv_id}", admin)  # R35: subscriptionAmount is owner/admin/live-customer only
s, vs2 = call("GET", f"/subscriptions/vendor/{sv_id}", admin)
s, det = call("GET", f"/admin/users/{admin_id}/details", admin)
det_sub = next((v["subscription"] for v in det.get("vendors", []) if v["id"] == sv_id), None) if s == 200 else None
check("F2 amount agrees across all four views (500)", s == 200 and float(vj2.get("subscriptionAmount")) == 500 and float(vs2.get("amountMonthly")) == 500 and det_sub is not None and float(det_sub.get("amountMonthly")) == 500, (vj2.get("subscriptionAmount"), vs2.get("amountMonthly"), det_sub))
# terms change updates the amount in place: one row, startsAt preserved
s, terms2 = call("PATCH", f"/vendors/{sv_id}/terms", admin, {"commissionPercent": 10, "amountMonthly": 600})
check("F2 terms change to 600", s in (200, 201) and terms2.get("subscription", {}).get("status") == "active", terms2)
s, subs = call("GET", "/subscriptions/admin/subscribers", admin)
mine = [x for x in (subs.get("subscribers") or []) if x["vendorId"] == sv_id] if s == 200 else []
check("F2 after terms change: amount 600, startsAt unchanged", s == 200 and mine and float(mine[0]["amount"]) == 600 and mine[0]["startsAt"] == today, mine[0] if mine else subs)
s, vj2 = call("GET", f"/vendors/{sv_id}", admin)  # R35: subscriptionAmount is owner/admin/live-customer only
check("F2 vendor object agrees after terms change (600)", s == 200 and float(vj2.get("subscriptionAmount")) == 600, vj2.get("subscriptionAmount"))
s, terms3 = call("PATCH", f"/vendors/{sv_id}/terms", admin, {"commissionPercent": 10, "amountMonthly": 500})
check("F2 terms restored to 500", s in (200, 201), terms3)
# vendor with terms but no payment yet: pattern none, status owed
s, nv = call("POST", "/vendors", admin, {"nameAr": "نشاط بلا دفع — اختبار", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("F2 unpaid scratch vendor created", s in (200, 201) and nv.get("id"), nv)
nv_id = nv["id"]
s, b = call("PATCH", f"/vendors/{nv_id}/status", admin, {"status": "approved"})
s, terms = call("PATCH", f"/vendors/{nv_id}/terms", admin, {"commissionPercent": 10, "amountMonthly": 500})
check("F2 unpaid vendor terms set", s in (200, 201) and terms.get("subscription", {}).get("status") == "active", terms)
s, subs = call("GET", "/subscriptions/admin/subscribers", admin)
mine = [x for x in (subs.get("subscribers") or []) if x["vendorId"] == nv_id] if s == 200 else []
check("F2 unpaid vendor: pattern none, status owed, 1 owed month", s == 200 and mine and mine[0]["pattern"] == "none" and mine[0]["status"] == "owed" and mine[0]["owedMonths"] == 1 and float(mine[0]["owedAmount"]) == 500, mine[0] if mine else subs)
s, b = call("DELETE", f"/vendors/{nv_id}", admin)
check("F2 unpaid scratch vendor cleaned up", s == 200 and b.get("deleted") is True, b)

# F3 — notification scoping: impersonated employee sees ONLY his own bell
s, imp = call("POST", "/auth/impersonate", admin, {"employeeId": emp2_id})
check("F3 owner impersonates an employee (token issued)", s in (200, 201) and imp.get("token") and imp.get("impersonated") is True and imp.get("employeeId") == emp2_id, f"got {s}")
imp_token = imp.get("token") if s in (200, 201) else None
expect403("F3 plain customer cannot impersonate", "POST", "/auth/impersonate", mail_token, {"employeeId": emp2_id})
s, b = call("POST", "/auth/impersonate", admin, {"employeeId": "00000000-0000-0000-0000-000000000000"})
check("F3 impersonating an unknown employee is 404", s == 404, f"got {s}")
s, admin_notes = call("GET", "/notifications", admin)
s, imp_notes = call("GET", "/notifications", imp_token)
admin_ids = {n["id"] for n in admin_notes} if s == 200 else set()
check("F3 impersonated bell contains NONE of the owner's notifications", s == 200 and not (admin_ids & {n["id"] for n in imp_notes}), f"imp={len(imp_notes)} admin={len(admin_notes)}")
check("F3 impersonated bell carries no action metadata", s == 200 and not any((n.get("data") or {}).get("actionKind") for n in imp_notes), imp_notes[:2])
check("F3 owner bell DOES carry action metadata", len(admin_notes) > 0 and any((n.get("data") or {}).get("actionKind") for n in admin_notes), f"admin notes={len(admin_notes)}")
s, cust_notes = call("GET", "/notifications", customer)
own_approval = [n for n in cust_notes if (n.get("data") or {}).get("vendorId") == jv_id]
# F3 (R35 item-29): the old "no actionKind at all" proxy predates the
# actionKind taxonomy. Review/view kinds (order_review, booking_review,
# receipt_review, delivery_review, viewing_review) are deep-links to the
# vendor's own item, not decisions — the vendor gets them. What the vendor
# must NEVER get on his own items are the OWNER-only approval kinds.
APPROVAL_KINDS = {"vendor_approval", "courier_approval", "ad_review", "refund_review", "ticket_review"}
check("F3 vendor's own approval notification has no approve/reject actions", s == 200 and own_approval and not any((n.get("data") or {}).get("actionKind") in APPROVAL_KINDS for n in own_approval), own_approval[:1])
check("F3 (R35 item-29) vendor's own order notification carries the view-only order_review deep-link", s == 200 and any((n.get("data") or {}).get("actionKind") == "order_review" for n in own_approval), own_approval[:1])

# F6 — owner hard-deletes: order, booking, user
s, jvp_now = call("GET", f"/products/{_jvp_id}")
stock_before = float(jvp_now.get("stock")) if s == 200 and jvp_now.get("stock") is not None else None
# CUS-101: scratch order on jv by the separate D8c buyer, not its owner.
s, del_ord = call("POST", "/orders", d8c_buyer, {
    "vendorId": jv_id, "items": [{"productId": _jvp_id, "quantity": 1}],
    "deliveryType": "pickup", "paymentMethod": "cash_on_delivery",
})
check("F6 scratch order created for delete test", s in (200, 201) and del_ord.get("id"), del_ord)
del_oid = del_ord.get("id")
if del_oid:
    expect403("F6 customer cannot delete an order", "DELETE", f"/orders/{del_oid}", mail_token)
    s, b = call("DELETE", f"/orders/{del_oid}", admin)
    check("F6 owner hard-deletes the order", s == 200 and b.get("deleted") is True, b)
    s, b = call("GET", f"/orders/{del_oid}", admin)
    check("F6 deleted order is gone", s == 404, b)
else:
    check("F6 customer cannot delete an order", False, f"no scratch order id: {del_ord}")
    check("F6 owner hard-deletes the order", False, f"no scratch order id: {del_ord}")
    check("F6 deleted order is gone", False, f"no scratch order id: {del_ord}")
s, jvp_after = call("GET", f"/products/{_jvp_id}")
check("F6 deleted order returns its stock", s == 200 and stock_before is not None and jvp_after.get("stock") is not None and float(jvp_after.get("stock")) == stock_before, (stock_before, jvp_after.get("stock")))
# Scratch booking by a FRESH user: the seed customer has accumulated
# 5 awaiting-payment bookings by this point and the pending-hold cap
# (409) correctly refuses a sixth — fixture age, not a delete bug.
F6_BK_MAIL = f"f6bk{int(time.time())}@example.com"
s, _f6reg = call("POST", "/auth/register-email", body={"fullName": "حاجز حذف اختبار عام", "email": F6_BK_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
s, _f6ver = call("POST", "/auth/verify-email", body={"email": F6_BK_MAIL, "code": get_code(F6_BK_MAIL)}) if _f6reg.get("sent") is True else (0, {})
f6_bk_token = _f6ver.get("token")
s, del_bk = call("POST", "/bookings", f6_bk_token, {
    "resourceId": field_res["id"], "date": FIELD_DATE2, "startTime": "16:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("F6 scratch booking created for delete test", s in (200, 201) and del_bk.get("id"), del_bk)
del_bid = del_bk.get("id")
if del_bid:
    expect403("F6 customer cannot delete a booking", "DELETE", f"/bookings/{del_bid}", mail_token)
    s, b = call("DELETE", f"/bookings/{del_bid}", admin)
    check("F6 owner hard-deletes the booking", s == 200 and b.get("deleted") is True, b)
    s, b = call("GET", f"/bookings/{del_bid}", admin)
    check("F6 deleted booking is gone", s == 404, b)
    s, fav = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE2}")
    check("F6 deleted booking frees its slot", s == 200 and "16:00" not in (fav.get("bookedStartTimes") or []), fav.get("bookedStartTimes"))
else:
    check("F6 customer cannot delete a booking", False, f"no scratch booking id: {del_bk}")
    check("F6 owner hard-deletes the booking", False, f"no scratch booking id: {del_bk}")
    check("F6 deleted booking is gone", False, f"no scratch booking id: {del_bk}")
    check("F6 deleted booking frees its slot", False, f"no scratch booking id: {del_bk}")
# user delete: fresh account, then owner deletes it; owner account itself is protected
DEL_MAIL = f"deluser{int(time.time())}@example.com"
s, dreg = call("POST", "/auth/register-email", body={"fullName": "مستخدم حذف اختبار عام", "email": DEL_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
check("F6 delete-test user registered", s in (200, 201) and dreg.get("sent") is True, dreg)
s, dver = call("POST", "/auth/verify-email", body={"email": DEL_MAIL, "code": get_code(DEL_MAIL)})
check("F6 delete-test user verified", s in (200, 201) and dver.get("token"), dver)
del_uid = dver["id"]
expect403("F6 customer cannot delete a user", "DELETE", f"/admin/users/{del_uid}", mail_token)
s, b = delete_user_previewed(del_uid, admin)
check("F6 owner hard-deletes the user", s == 200 and b.get("deleted") is True, b)
s, b = call("POST", "/auth/login-email", body={"email": DEL_MAIL, "password": FIXTURE_PW})
check("F6 deleted user can no longer log in", s == 401, f"got {s}")
s, b = call("DELETE", f"/admin/users/{admin_id}", admin, {"confirmText": "احذف", "previewHash": "0" * 64})
check("F6 owner account itself cannot be deleted (403)", s == 403, f"got {s}: {str(b)[:120]}")
# user delete cascades to a business he owns
DEL_MAIL2 = f"delbiz{int(time.time())}@example.com"
s, dreg2 = call("POST", "/auth/register-email", body={"fullName": "صاحب نشاط حذف عام", "email": DEL_MAIL2, "password": FIXTURE_PW, "phone": _r61_phone()})
s, dver2 = call("POST", "/auth/verify-email", body={"email": DEL_MAIL2, "code": get_code(DEL_MAIL2)})
biz_token = dver2["token"]
biz_uid = dver2["id"]
s, dbv = call("POST", "/vendors", biz_token, {"nameAr": "نشاط حذف مع صاحبه — اختبار", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("F6 business owned by delete-test user created", s in (200, 201) and dbv.get("id"), dbv)
s, b = delete_user_previewed(biz_uid, admin)
check("F6 owner deletes the business owner user", s == 200 and b.get("deleted") is True, b)
s, b = call("GET", f"/vendors/{dbv['id']}")
check("F6 the deleted user's business is gone with him", s == 404, b)


# F7 — booking cancellation latency (server-side): timed, must be fast.
# Fresh user again: seed customer is at the 5 awaiting-payment hold cap
# by here (same fixture-age issue as F6 above), so his scratch booking
# 409s before the cancel timing can even start.
F7_BK_MAIL = f"f7bk{int(time.time())}@example.com"
s, _f7reg = call("POST", "/auth/register-email", body={"fullName": "حاجز إلغاء اختبار عام", "email": F7_BK_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
s, _f7ver = call("POST", "/auth/verify-email", body={"email": F7_BK_MAIL, "code": get_code(F7_BK_MAIL)}) if _f7reg.get("sent") is True else (0, {})
f7_token = _f7ver.get("token")
s, f7_bk = call("POST", "/bookings", f7_token, {
    "resourceId": field_res["id"], "date": FIELD_DATE2, "startTime": "17:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("F7 scratch booking created for cancel timing", s in (200, 201) and f7_bk.get("id"), f7_bk)
if f7_bk.get("id"):
    _t0 = time.time()
    s, f7_cx = call("POST", f"/bookings/{f7_bk['id']}/cancel", f7_token)
    _f7_elapsed = time.time() - _t0
    check("F7 booking cancel is fast server-side (<5s)", s in (200, 201) and f7_cx.get("status") == "cancelled" and _f7_elapsed < 5, f"elapsed={_f7_elapsed:.2f}s status={f7_cx.get('status')}")
else:
    check("F7 booking cancel is fast server-side (<5s)", False, f"no scratch booking id: {f7_bk}")

# F12 — tickets carry the real sender name + booking code
s, me_cust = call("GET", "/auth/me", customer)
cust_name = me_cust.get("fullName") if s == 200 else None
# CUS-101: the cash order's buyer is the separate D8c customer, so the
# «own order» ticket is his, and senderName must be HIS name.
s, me_buyer = call("GET", "/auth/me", d8c_buyer)
buyer_name = me_buyer.get("fullName") if s == 200 else None
s, tk12 = call("POST", "/tickets", d8c_buyer, {"type": "order_issue", "orderId": cash_order.get("id"), "subject": "تذكرة اختبار F12 — طلب"})
check("F12 ticket on own order created", s in (200, 201) and tk12.get("id"), tk12)
if tk12.get("id"):
    s, tk12d = call("GET", f"/tickets/{tk12['id']}", admin)
    check("F12 ticket detail shows real senderName + orderNumber", s == 200 and buyer_name is not None and tk12d.get("senderName") == buyer_name and tk12d.get("orderNumber") == cash_order.get("orderNumber"), (tk12d.get("senderName"), tk12d.get("orderNumber")))
else:
    check("F12 ticket detail shows real senderName + orderNumber", False, f"no ticket id: {tk12}")
s, tk12b = call("POST", "/tickets", customer, {"type": "booking_issue", "bookingId": day_bk["id"], "subject": "تذكرة اختبار F12 — حجز"})
check("F12 ticket on own booking created", s in (200, 201) and tk12b.get("id"), tk12b)
s, tk12bd = call("GET", f"/tickets/{tk12b['id']}", admin)
check("F12 ticket detail shows bookingCode (BK-... not UUID)", s == 200 and tk12bd.get("bookingCode") == day_bk["bookingNumber"] and str(tk12bd.get("bookingCode", "")).startswith("BK-"), tk12bd.get("bookingCode"))
s, tk_list = call("GET", "/tickets", admin)
tk_row = next((t for t in tk_list if t["id"] == tk12b["id"]), None) if s == 200 else None
check("F12 ticket list row also carries senderName + bookingCode", s == 200 and tk_row is not None and tk_row.get("senderName") == cust_name and tk_row.get("bookingCode") == day_bk["bookingNumber"], tk_row)

# F16 — courier affiliation: company field + derived label
s, aff = call("POST", "/couriers/register", mail_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "company": "شركة النور للتوصيل", "gpsAcknowledged": True})
check("F16 courier registers with a company", s in (200, 201) and aff.get("company") == "شركة النور للتوصيل" and aff.get("affiliationLabel") == "شركة النور للتوصيل", aff)
aff_id = aff["id"]
expect403("F16 customer cannot set a courier company", "PATCH", f"/couriers/{aff_id}", mail_token, {"company": "شركة أخرى"})
s, b = call("PATCH", f"/couriers/{aff_id}", admin, {"company": "شركة الأمل"})
check("F16 owner changes the courier company", s == 200 and b.get("company") == "شركة الأمل" and b.get("affiliationLabel") == "شركة الأمل", b)
s, b = call("PATCH", f"/couriers/{aff_id}", admin, {"company": ""})
check("F16 clearing the company makes the courier freelance", s == 200 and b.get("company") is None and b.get("affiliationLabel") == "حر", b)
s, b = call("DELETE", f"/couriers/{aff_id}", admin)
check("F16 affiliation-test courier cleaned up", s == 200 and b.get("deleted") is True, b)
s, free_aff = call("POST", "/couriers/register", promo_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("F16 courier without a company is freelance", s in (200, 201) and free_aff.get("company") is None and free_aff.get("affiliationLabel") == "حر", free_aff)
s, b = call("DELETE", f"/couriers/{free_aff['id']}", admin)
check("F16 freelance-test courier cleaned up", s == 200 and b.get("deleted") is True, b)

# F17 — live location: stored + fresh couriers sort first in available-couriers
s, loc = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4574})
check("F17 courier posts live location, lastLocationAt stored", s in (200, 201) and float(loc.get("lat")) == 30.7515 and loc.get("lastLocationAt"), loc)
s, me_cour = call("GET", "/couriers/me", courier)
check("F17 courier profile carries the stored location", s == 200 and me_cour is not None and me_cour.get("lastLocationAt"), me_cour)
s, aff2 = call("POST", "/couriers/register", promo_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "company": "شركة ترتيب", "gpsAcknowledged": True})
check("F17 second courier registered (no location yet)", s in (200, 201) and aff2.get("id"), aff2)
s, b = call("PATCH", f"/couriers/{aff2['id']}/approve", admin)
check("F17 second courier approved", s == 200 and b.get("status") == "approved", b.get("status"))
s, free = call("GET", "/deliveries/available-couriers", vendor)
seed_idx = next((i for i, c in enumerate(free) if c.get("userId") == me_cour.get("userId")), None) if s == 200 else None
new_idx = next((i for i, c in enumerate(free) if c["id"] == aff2["id"]), None) if s == 200 else None
check("F17 available-couriers puts the fresh-location courier first", s == 200 and seed_idx is not None and new_idx is not None and seed_idx < new_idx and free[seed_idx].get("hasFreshLocation") is True and free[new_idx].get("hasFreshLocation") is False, [(c.get("name"), c.get("hasFreshLocation")) for c in free[:4]])
check("F17 available-couriers rows carry company + affiliationLabel", s == 200 and all("affiliationLabel" in c and "company" in c for c in free), free[:1])
s, b = call("DELETE", f"/couriers/{aff2['id']}", admin)
check("F17 ordering-test courier cleaned up", s == 200 and b.get("deleted") is True, b)

# ================= R53 — courier live GPS: distance ordering + deliveryId vendor resolution =================
# Seed: the fixture restaurant now carries real place coordinates
# (Diarb Negm centre) and the seed courier's GPS ack is true, so the
# distance ordering (sort group 0, nearest-first) is exercisable.
s, rest53 = call("GET", f"/vendors/{rest['id']}", admin)
check("R53 seed restaurant carries place coordinates", s == 200 and rest53.get("lat") is not None and abs(float(rest53.get("lat")) - 30.751545) < 0.001 and abs(float(rest53.get("lng")) - 31.457491) < 0.001, {k: rest53.get(k) for k in ("lat", "lng")})
s, me_cour53 = call("GET", "/couriers/me", courier)
check("R53 seed courier GPS acknowledgement is true", s == 200 and me_cour53.get("gpsAcknowledged") is True, me_cour53.get("gpsAcknowledged"))
# Near courier = seed courier, ~10 m from the restaurant.
s, loc53 = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4574})
check("R53 near courier posts live location", s in (200, 201) and float(loc53.get("lat")) == 30.7515, loc53)
# Far courier = fresh user, ~6 km away, company typed with a leading «شركة».
_r53_far_phone = f"010053{int(time.time()) % 100000:05d}"
s, _r53_far_reg = call("POST", "/auth/register", body={"fullName": "مندوب بعيد اختبار عام", "phone": _r53_far_phone, "password": FIXTURE_PW})
check("R53 far courier user registered", s in (200, 201), _r53_far_reg)
s, _r53_far_ver = call("POST", "/auth/verify-phone", body={"phone": _r53_far_phone, "code": _r53_far_reg.get("code")})
check("R53 far courier user verified", s in (200, 201) and _r53_far_ver.get("token"), _r53_far_ver)
_r53_far_tok = _r53_far_ver.get("token")
s, far53 = call("POST", "/couriers/register", _r53_far_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "company": "شركة ترتيب", "gpsAcknowledged": True})
check("R53 far courier registered with company", s in (200, 201) and far53.get("id"), far53)
check("R53 company typed with leading «شركة» is not doubled", s in (200, 201) and far53.get("affiliationLabel") == "شركة ترتيب", far53.get("affiliationLabel"))
s, b = call("PATCH", f"/couriers/{far53['id']}/approve", admin)
check("R53 far courier approved", s == 200 and b.get("status") == "approved", b.get("status"))
s, loc53f = call("POST", "/couriers/me/location", _r53_far_tok, {"lat": 30.80, "lng": 31.50})
check("R53 far courier posts live location", s in (200, 201) and float(loc53f.get("lat")) == 30.80, loc53f)
# Distance ordering with ?vendorId= : near first, both fresh, real distances.
s, free53 = call("GET", f"/deliveries/available-couriers?vendorId={rest['id']}", vendor)
_near53 = next((c for c in free53 if c.get("userId") == me_cour53.get("userId")), None) if s == 200 else None
_far53 = next((c for c in free53 if c.get("id") == far53["id"]), None) if s == 200 else None
check("R53 distance ordering: near courier first with real distanceKm", s == 200 and _near53 is not None and _far53 is not None and free53.index(_near53) < free53.index(_far53) and _near53.get("distanceKm") is not None and _near53.get("distanceKm") < 0.5 and _far53.get("distanceKm") is not None and _far53.get("distanceKm") > 1 and _near53.get("hasFreshLocation") is True and _far53.get("hasFreshLocation") is True, [(c.get("name"), c.get("distanceKm"), c.get("hasFreshLocation")) for c in free53[:4]] if s == 200 else free53)
# A delivery for the restaurant, then deliveryId-only resolution.
s, o53 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "addressId": addr["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
assert s in (200, 201), f"o53 -> {s} {o53}"
s, b = pay_order(o53, vendor, customer)
assert s in (200, 201), f"pay o53 -> {s} {b}"
s, pool53 = call("GET", "/deliveries/pool", courier)
d53 = next((d for d in pool53 if d["orderId"] == o53["id"]), None)
check("R53 delivery exists in courier pool", s == 200 and d53 is not None, len(pool53) if s == 200 else pool53)
s, free53d = call("GET", f"/deliveries/available-couriers?deliveryId={d53['id']}", vendor)
_near53d = next((c for c in free53d if c.get("userId") == me_cour53.get("userId")), None) if s == 200 else None
check("R53 deliveryId-only query resolves the vendor: distances computed", s == 200 and _near53d is not None and _near53d.get("distanceKm") is not None and _near53d.get("distanceKm") < 0.5, [(c.get("name"), c.get("distanceKm")) for c in free53d[:3]] if s == 200 else free53d)
# Scoped employee holding deliveries.assign reads the same list (R53:
# availableCouriers used to re-derive the caller's vendors from
# ownership alone, so an employee who owns no vendor got 403 even
# though the guard admitted him).
_r53_emp_phone = f"010055{int(time.time()) % 100000:05d}"
s, _r53_emp_reg = call("POST", "/auth/register", body={"fullName": "موظف توصيل اختبار عام", "phone": _r53_emp_phone, "password": FIXTURE_PW})
s, _r53_emp_ver = call("POST", "/auth/verify-phone", body={"phone": _r53_emp_phone, "code": _r53_emp_reg.get("code")})
_r53_emp_tok = _r53_emp_ver.get("token")
s, _r53_emp_me = call("GET", "/auth/me", _r53_emp_tok)
_r53_emp_uid = _r53_emp_me.get("id") or _r53_emp_me.get("userId")
s, _r53_role = call("POST", "/admin/roles", admin, {"name": f"R53 assign tester {int(time.time())}", "permissions": ["deliveries.assign", "deliveries.view"]})
check("R53 role with deliveries.assign created", s in (200, 201) and _r53_role.get("id"), _r53_role)
s, _r53_asg = call("POST", f"/admin/users/{_r53_emp_uid}/assign-role", admin, {"customRoleId": _r53_role["id"], "scopeVendorId": rest["id"]})
check("R53 employee scoped to restaurant", s in (200, 201) and _r53_asg.get("scopeVendorId") == rest["id"], _r53_asg)
s, free53e = call("GET", "/deliveries/available-couriers", _r53_emp_tok)
check("R53 scoped employee reads the free-courier list", s == 200 and any(c.get("id") == far53["id"] for c in free53e), free53e if s != 200 else len(free53e))
s, free53ed = call("GET", f"/deliveries/available-couriers?deliveryId={d53['id']}", _r53_emp_tok)
_near53e = next((c for c in free53ed if c.get("userId") == me_cour53.get("userId")), None) if s == 200 else None
check("R53 scoped employee deliveryId-only query gets distances", s == 200 and _near53e is not None and _near53e.get("distanceKm") is not None and _near53e.get("distanceKm") < 0.5, [(c.get("name"), c.get("distanceKm")) for c in free53ed[:3]] if s == 200 else free53ed)
# Non-approved courier cannot post a location (403).
_r53_pend_phone = f"010054{int(time.time()) % 100000:05d}"
s, _r53_pend_reg = call("POST", "/auth/register", body={"fullName": "مندوب معلق اختبار عام", "phone": _r53_pend_phone, "password": FIXTURE_PW})
s, _r53_pend_ver = call("POST", "/auth/verify-phone", body={"phone": _r53_pend_phone, "code": _r53_pend_reg.get("code")})
_r53_pend_tok = _r53_pend_ver.get("token")
s, _r53_pend_c = call("POST", "/couriers/register", _r53_pend_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("R53 pending courier registered", s in (200, 201) and _r53_pend_c.get("status") == "pending_approval", _r53_pend_c)
s, b = call("POST", "/couriers/me/location", _r53_pend_tok, {"lat": 30.75, "lng": 31.45})
check("R53 non-approved courier POST location -> 403", s == 403, b)
# Cleanup: the far courier + the pending courier leave no fixtures behind.
s, b = call("DELETE", f"/couriers/{far53['id']}", admin)
check("R53 far courier cleaned up", s == 200 and b.get("deleted") is True, b)
s, b = call("DELETE", f"/couriers/{_r53_pend_c['id']}", admin)
check("R53 pending courier cleaned up", s == 200 and b.get("deleted") is True, b)

# ================= FIX ROUND 4 (G1/G7/G2/G10/F17) =================
import subprocess
def psql(q):
    # R35: the database is NOT always "diarbnegm" — probe harnesses run the
    # backend against a per-worker DB. The helper must talk to the SAME
    # database the API uses, or bulk SQL lands in an empty DB
    # ("relation orders does not exist", run 5). DB_NAME is the merge /
    # round harness variable; E2E_DB is the per-worker override.
    db = os.environ.get("DB_NAME") or os.environ.get("E2E_DB", "diarbnegm")
    # W1: parallel waves run their own Postgres on other ports (W2 :5434,
    # W4 :5432, W1 :5435). Honor PGPORT (default 5432 = upstream behavior).
    port = os.environ.get("PGPORT") or os.environ.get("DB_PORT", "5432")
    host = os.environ.get("PGHOST") or os.environ.get("DB_HOST", "localhost")
    # R65: this VM's postgres is the per-worker pgw1 instance on :5435
    # with binaries in /var/tmp/pgw1-bin/bin (no /usr/bin/psql, nothing
    # on 5432). Honor the harness PGPASSWORD when set (run-all.sh
    # exports it); fall back to the upstream dev password.
    env = {"PGPASSWORD": os.environ.get("PGPASSWORD", "diarbnegm_dev"), "PATH": os.environ.get("PATH", "") + ":/var/tmp/pgw1-bin/bin:/usr/bin:/bin:/usr/local/bin"}
    r = subprocess.run(["psql", "-h", host, "-p", port, "-U", "diarbnegm", "-d", db,                        "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", q],                       capture_output=True, text=True, env=env)
    assert r.returncode == 0, f"psql failed: {r.stderr.strip()} :: {q[:160]}"
    return r.stdout.strip()

# ================= FIX ROUND 22, W2 — delete-queue backend checks =================
# STANDALONE SNIPPET — do NOT run on its own. Splice into backend/test-e2e.py
# (another worker owns that file) IMMEDIATELY AFTER the `def psql(q)` helper
# (Round 4 section head). It MUST sit after psql: the heavy-seed + audit
# checks below call psql(), and psql is defined only there — an earlier
# splice (e.g. after the F6 block) crashes with NameError. It reuses the
# suite's globals — call(), check(), psql(), admin, customer, vendor,
# vendor_id, cats, login() — and its own helpers below (all prefixed w2_). Nothing
# here is defined twice: w2_call_long is new (call() has a 10 s timeout,
# too short for a heavy first delete), and every test user/email is
# per-run unique (int(time.time()) suffixes, same pattern as DEL_MAIL).
#
# What it pins (backend half of R22-W2; the frontend half is verified by
# the coordinator in a real browser — see R22-FRONTEND-PATCH-SPEC-W2.md):
#   W2-1  a refused delete is still a fast plain 409 (no DELETE_IN_PROGRESS
#         code, no queue/registry entry, user still exists);
#   W2-2  a second DELETE while one is in flight gets 409 DELETE_IN_PROGRESS
#         carrying the in-flight user's id + full name (registry backstop);
#   W2-3  exactly ONE cascade runs — one 200, one audit row, no duplicate;
#   W2-4  the batched stock restore returns EXACTLY the reserved stock
#         (and the counts match the old per-order loop);
#   W2-5  a heavy delete (6,000 own orders + 20k notifications) is fast
#         post-fix (was 9.4 s / 3,000 orders, 25 s / 6,000 pre-fix).
# Heavy seed size is tunable: env W2_HEAVY_ORDERS (default 6000), env
# W2_HEAVY_NOTIFICATIONS (default 20000). Cleanup: every user created
# here is deleted by the checks themselves; the refused-delete merchant
# is deleted at the end of W2-1 after his live order is cancelled.
# ---------------------------------------------------------------------------
import threading as _w2_threading
import urllib.request as _w2_urllib_request
import urllib.error as _w2_urllib_error

def w2_call_long(method, path, token=None, body=None, timeout=60):
    """Like call() but with a caller-chosen timeout — the heavy first
    delete runs for seconds, and call()'s 10 s timeout would abort the
    client mid-cascade (which is exactly the bug this round fixes)."""
    if token:
        token = _maybe_refresh_expiring(_resolve_access(token))
    path = urllib.parse.quote(path, safe="/:?&=%")
    req = _w2_urllib_request.Request(BASE + path, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    data = json.dumps(body).encode() if body is not None else None
    try:
        with _w2_urllib_request.urlopen(req, data=data, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except _w2_urllib_error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}

# R35 (D-69): the server now requires a four-part full name on
# register/register-email. Test names below are short by design, so
# the helpers pad them to four parts ("عام") — the original words stay
# a prefix, so every substring check still passes. Defined here, before
# its first use (w2_mk_email_user below; _mk_email_user further down) —
# it MUST stay above both (a def placed after the first call crashes).
_R61_DIGIT_WORDS = {"0": "صفر", "1": "واحد", "2": "اثنان", "3": "ثلاثة", "4": "أربعة",
                    "5": "خمسة", "6": "ستة", "7": "سبعة", "8": "ثمانية", "9": "تسعة"}
def _letters_only_name(n):
    # R61: register-email rejects digits/symbols in names — spell digits
    # out as Arabic words, turn hyphens/underscores into separators.
    out = []
    for ch in n:
        if ch in _R61_DIGIT_WORDS:
            out.append(" " + _R61_DIGIT_WORDS[ch] + " ")
        elif ch in "-_":
            out.append(" ")
        else:
            out.append(ch)
    return " ".join("".join(out).split())

def _pad_name(n):
    n = _letters_only_name(n)
    parts = n.split()
    while len(parts) < 4:
        parts.append("عام")
    return " ".join(parts)

# Harness robustness (Python FULL gate 2026-12-11, run 48768892555):
# the product's auth flood guard (main.ts, 300 req/min/IP on the
# unauthenticated auth paths) is correct, but at CI speed this suite
# creates test users fast enough to trip it mid-run — 1978 PASS /
# 0 FAIL, then an AssertionError on a 429 from _mk_email_user. The
# two test-user creation helpers below therefore wait out the guard
# window and retry a BOUNDED number of times on 429 only. A 429 from
# the guard never reaches the handler (no user row created, no code
# consumed, no attempt counted) and is not itself counted as a hit,
# so one wait longer than the 60 s window drains it; activation
# codes live 10 minutes, so the same code still verifies after the
# wait. Every non-429 status asserts exactly as before. Direct auth
# calls elsewhere in the suite deliberately do NOT retry — in
# particular the R35-D9 check that EXPECTS a 429 keeps its teeth,
# and the guard itself is untouched.
_AUTH_429_MAX_RETRIES = 4
_AUTH_429_WAIT_S = 65
def _auth_call_retry_429(label, fn):
    for attempt in range(_AUTH_429_MAX_RETRIES + 1):
        s, b = fn()
        if s != 429 or attempt == _AUTH_429_MAX_RETRIES:
            return s, b
        print(f"NOTE harness: {label} -> 429 (auth flood guard); "
              f"waiting {_AUTH_429_WAIT_S}s, retry {attempt + 1}/{_AUTH_429_MAX_RETRIES}")
        time.sleep(_AUTH_429_WAIT_S)

def w2_mk_email_user(prefix, full_name):
    """Register + verify an email user; returns (token, user_id). Same
    flow as the F6 block (R35: code comes from GET /auth/_test/last-code)."""
    full_name = _pad_name(full_name)
    email = f"{prefix}{int(time.time())}@example.com"
    reg_body = {"fullName": full_name, "email": email, "password": FIXTURE_PW, "phone": _r61_phone()}
    s, reg = _auth_call_retry_429(
        f"w2 register {email}",
        lambda: call("POST", "/auth/register-email", body=reg_body))
    assert s in (200, 201) and reg.get("sent") is True, f"w2 register {email} -> {s} {reg}"
    s, ver = _auth_call_retry_429(
        f"w2 verify {email}",
        lambda: call("POST", "/auth/verify-email", body={"email": email, "code": get_code(email)}))
    assert s in (200, 201) and ver.get("token"), f"w2 verify {email} -> {s} {ver}"
    return ver["token"], ver["id"], email

def w2_mk_vendor(token, name):
    """Create + approve a vendor for the given user token; returns
    (vendor_id, product_id). Mirrors the W2 diagnosis repro (approve
    with amountMonthly 500, commissionPercent 10) so orders can be
    placed on it."""
    s, v = call("POST", "/vendors", token,
                {"nameAr": name, "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد",
                 "phone": "01012345678", "lat": 30.751545, "lng": 31.457491})
    assert s in (200, 201) and v.get("id"), f"w2 vendor create -> {s} {v}"
    s, ap = call("POST", f"/vendors/{v['id']}/approve", admin,
                 {"amountMonthly": 500, "commissionPercent": 10})
    assert s in (200, 201), f"w2 vendor approve -> {s} {ap}"
    # «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر ده
    # معتمَد باشتراك 500 ولم يدفع بعد — المالك يسمح له بالنشر الأول
    # عشان اختبارات W2 تنشئ منتجات/طلبات على التاجر ده.
    s, _pf = call("POST", f"/subscriptions/vendor/{v['id']}/grant-trial", admin, {"days": 365})
    assert s in (200, 201) and _pf.get("powersOn") is True, f"w2 allow-first-listing -> {s} {_pf}"
    # R35 (D-48) — a vendor with no explicitly registered payment
    # details offers NO direct method, so the order below would 400.
    # Register the owner's Vodafone wallet first (as the owner).
    s, pd = call("PATCH", f"/vendors/{v['id']}/payment-details", token,
                 {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s == 200, f"w2 vendor payment-details -> {s} {pd}"
    s, p = call("POST", f"/vendors/{v['id']}/products", token,
                {"description": "وصف منتج اختبار", "nameAr": "منتج اختبار W2", "categoryId": cats[1]["id"], "price": 50, "stock": 100000})
    assert s in (200, 201) and p.get("id"), f"w2 product create -> {s} {p}"
    return v["id"], p["id"]

# ---- W2-1: refused delete is still a fast plain 409 (no registry entry) ----
_w2_ref_tok, _w2_ref_uid, _w2_ref_mail = w2_mk_email_user("w2ref", "تاجر رفض W2")
_w2_ref_vid, _w2_ref_pid = w2_mk_vendor(_w2_ref_tok, "نشاط رفض W2")
s, _w2_live = call("POST", "/orders", customer,
                   {"vendorId": _w2_ref_vid, "items": [{"productId": _w2_ref_pid, "quantity": 1}],
                    "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
                    "useWalletCredit": False})
check("W2 refused-delete live order placed (other customer, not settled)",
      s in (200, 201) and _w2_live.get("id"), _w2_live)
_w2_ref_confirm = _user_delete_confirm(_w2_ref_uid, admin)
_w2_t0 = time.time()
s, _w2_ref = call("DELETE", f"/admin/users/{_w2_ref_uid}", admin, _w2_ref_confirm)
_w2_ref_elapsed = time.time() - _w2_t0
check("W2 refused delete is still 409 fast (<1s, plain guard — no DELETE_IN_PROGRESS)",
      s == 409 and _w2_ref_elapsed < 1 and _w2_ref.get("code") != "DELETE_IN_PROGRESS"
      and "طلب نشط من عملاء تانيين" in str(_w2_ref.get("message", "")), f"elapsed={_w2_ref_elapsed:.2f}s {str(_w2_ref)[:160]}")
s, _w2_still = call("GET", f"/admin/users/{_w2_ref_uid}/details", admin)
check("W2 refused delete leaves the user in place (no queue/registry entry)",
      s == 200 and (_w2_still.get("user") or {}).get("id") == _w2_ref_uid, f"got {s}")
s, _w2_cx = call("POST", f"/orders/{_w2_live['id']}/cancel", customer, {"reason": "W2 cleanup"}) if _w2_live.get("id") else (None, {})
check("W2 refused-delete live order cancelled for cleanup",
      s in (200, 201) and _w2_cx.get("status") == "cancelled", _w2_cx)
s, _w2_del = delete_user_previewed(_w2_ref_uid, admin)
check("W2 refused-delete merchant deletes cleanly once the order settles",
      s == 200 and _w2_del.get("deleted") is True, _w2_del)

# ---- W2-2 / W2-3 / W2-5: concurrent delete gets 409 DELETE_IN_PROGRESS; one cascade ----
_w2_heavy_tok, _w2_heavy_uid, _w2_heavy_mail = w2_mk_email_user("w2heavy", "تاجر ثقيل W2")
_w2_heavy_vid, _w2_heavy_pid = w2_mk_vendor(_w2_heavy_tok, "نشاط ثقيل W2")
_w2_n = int(os.environ.get("W2_HEAVY_ORDERS", "6000"))
_w2_nn = int(os.environ.get("W2_HEAVY_NOTIFICATIONS", "20000"))
# Bulk OWN orders (userId = merchant — the only per-row N+1 loop pre-fix)
# + notifications the JSONB scans walk. Same shape as the W2 diagnosis
# bulk SQL (r22-w2-diag REPORT §5, runs B2/B3); all orders 'delivered'
# so the 409 guard never blocks. Direct SQL: 6,000 API orders would
# take minutes to place one by one.
psql(f"""INSERT INTO orders (id, "orderNumber", "userId", "vendorId", status, "paymentStatus",
        subtotal, "deliveryFee", total, "deliveryType", "paymentMethod", place, "createdAt", "updatedAt")
        SELECT uuid_generate_v4(), 'W2H-' || LPAD(g::text, 6, '0'), '{_w2_heavy_uid}', '{_w2_heavy_vid}',
        'delivered', 'paid', 50, 15, 65, 'delivery', 'vodafone_cash', 'ديرب نجم', now(), now()
        FROM generate_series(1, {_w2_n}) g;""")
psql(f"""INSERT INTO order_items (id, "orderId", "productId", "nameSnapshot", "priceSnapshot", quantity, total)
        SELECT uuid_generate_v4(), o.id, '{_w2_heavy_pid}', 'منتج W2', 50, 1, 50
        FROM orders o WHERE o."orderNumber" LIKE 'W2H-%' AND o."userId" = '{_w2_heavy_uid}';""")
psql(f"""INSERT INTO notifications (id, "userId", type, "titleAr", "bodyAr", data, "isRead", "createdAt")
        SELECT uuid_generate_v4(), '{_w2_heavy_uid}', 'order', 'طلب W2', 'طلب اختبار W2',
        jsonb_build_object('vendorId', '{_w2_heavy_vid}', 'orderId', uuid_generate_v4()::text), false, now()
        FROM generate_series(1, {_w2_nn}) g;""")
_w2_heavy_result = {}
# One preview BEFORE the first delete starts; BOTH attempts send that
# same phrase+hash. If the in-flight lock is checked before the hash,
# the second attempt gets DELETE_IN_PROGRESS outright; if the hash is
# compared first, it still matches the pre-delete state the preview
# captured (the cascade is uncommitted while in flight), so the
# attempt reaches the lock either way. Re-previewing mid-flight would
# race the cascade and could also break the <1s refusal bound.
_w2_heavy_confirm = _user_delete_confirm(_w2_heavy_uid, admin)
_w2_first_started = _w2_threading.Event()
def _w2_first_delete():
    _t = time.time()
    _w2_first_started.set()
    _s, _b = w2_call_long("DELETE", f"/admin/users/{_w2_heavy_uid}", admin, _w2_heavy_confirm, timeout=120)
    _w2_heavy_result.update(status=_s, body=_b, elapsed=time.time() - _t)
_w2_thread = _w2_threading.Thread(target=_w2_first_delete, daemon=True)
_w2_thread.start()
# Land the second attempt while the first is still cascading. Wait for
# the thread to actually be running first: a blind 50 ms sleep lost
# the race on a loaded local stack (2026-12-17) — the "second" delete
# reached the server first and cascaded, and the thread got the 409.
_w2_first_started.wait(timeout=10)
time.sleep(0.05)
_w2_t0 = time.time()
s, _w2_second = call("DELETE", f"/admin/users/{_w2_heavy_uid}", admin, _w2_heavy_confirm)
_w2_second_elapsed = time.time() - _w2_t0
_w2_thread.join(timeout=130)
check("W2 second delete while one is in flight gets 409 DELETE_IN_PROGRESS with the in-flight name",
      s == 409 and _w2_second.get("code") == "DELETE_IN_PROGRESS"
      and _w2_second.get("inFlightUserId") == _w2_heavy_uid
      and _w2_second.get("inFlightName") == _pad_name("تاجر ثقيل W2"),
      f"elapsed={_w2_second_elapsed:.2f}s {str(_w2_second)[:220]}")
check("W2 concurrent attempt is refused fast (registry check, not a second cascade)",
      _w2_second_elapsed < 1, f"elapsed={_w2_second_elapsed:.2f}s")
check("W2 first delete still succeeds (200 + counts) after the blocked attempt",
      _w2_heavy_result.get("status") == 200 and _w2_heavy_result.get("body", {}).get("deleted") is True,
      _w2_heavy_result)
check("W2 heavy delete is fast post-fix (6,000 own orders + 20k notifications, was ~25 s)",
      _w2_heavy_result.get("elapsed", 999) < 5,
      f"elapsed={_w2_heavy_result.get('elapsed', 0):.2f}s counts={(_w2_heavy_result.get('body') or {}).get('counts')}")
check("W2 batched cascade counts match the old per-order loop (orders + items)",
      (_w2_heavy_result.get("body") or {}).get("counts", {}).get("orders", 0) >= _w2_n
      and (_w2_heavy_result.get("body") or {}).get("counts", {}).get("orderItems", 0) >= _w2_n,
      (_w2_heavy_result.get("body") or {}).get("counts"))
s, _w2_gone = call("GET", f"/admin/users/{_w2_heavy_uid}/details", admin)
check("W2 heavy merchant is gone after the single cascade", s == 404, f"got {s}")
_w2_audit = psql(f"""SELECT COUNT(*) FROM audit_log WHERE action = 'user.deleted'
        AND "resourceId" = '{_w2_heavy_uid}';""")
check("W2 exactly ONE audit row for the heavy delete (no duplicate cascade ran)",
      _w2_audit.strip() == "1", f"audit rows={_w2_audit.strip()}")

# ---- W2-4: batched stock restore returns EXACTLY the reserved stock ----
# Own orders placed through the API on the SEED vendor's product (the
# seed vendor survives — only the merchant is deleted — so his product's
# stock is readable afterwards). Orders are never cancelled here, so
# stockRestored stays false and the restore must equal the ordered qty.
s, _w2_seed_vendors = call("GET", "/vendors", admin)
_w2_seed_vendor = next((v for v in (_w2_seed_vendors or []) if v.get("ownerId") == vendor_id
                    and ((v.get("paymentDetails") or {}).get("wallets") or {}).get("vodafone")), None)
assert _w2_seed_vendor, f"w2 seed vendor not found in {str(_w2_seed_vendors)[:200]}"
_w2_seed_vid = _w2_seed_vendor["id"]
# «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر البذري
# ده معتمَد باشتراك ولم يدفع بعد — المالك يسمح له بالنشر الأول
# عشان اختبار المخزون ينشئ منتجه المخصص عليه.
s, _w2_seed_allow = call("POST", f"/subscriptions/vendor/{_w2_seed_vid}/grant-trial", admin, {"days": 365})
assert s in (200, 201) and _w2_seed_allow.get("powersOn") is True, f"w2 seed allow-first-listing -> {s} {_w2_seed_allow}"
# Dedicated high-stock product on the seed vendor (seed products only
# carry stock 12–100 — too small for 25 x qty 2, and shared with other
# checks). Created + deleted by this snippet; the seed vendor owns it.
# أحمد 2026-12-09 (قسم واحد لكل تاجر): المنتج لازم يكون في قسم
# نشاط التاجر — فئة التاجر نفسه، مش cats[1] العامة.
s, _w2_seed_prod = call("POST", f"/vendors/{_w2_seed_vid}/products", vendor,
                        {"description": "وصف منتج اختبار", "nameAr": "منتج مخزون W2", "categoryId": _w2_seed_vendor["categoryId"], "price": 50, "stock": 100000})
assert s in (200, 201) and _w2_seed_prod.get("id"), f"w2 stock product -> {s} {_w2_seed_prod}"
_w2_stock_tok, _w2_stock_uid, _w2_stock_mail = w2_mk_email_user("w2stock", "عميل مخزون W2")
_w2_stock_before = _w2_seed_prod["stock"]
_w2_k = 25
for _w2_i in range(_w2_k):
    s, _w2_o = call("POST", "/orders", _w2_stock_tok,
                    {"vendorId": _w2_seed_vid, "items": [{"productId": _w2_seed_prod["id"], "quantity": 2}],
                     "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
                     "useWalletCredit": False})
    assert s in (200, 201) and _w2_o.get("id"), f"w2 stock order {_w2_i} -> {s} {_w2_o}"
s, _w2_after_orders = call("GET", f"/vendors/{_w2_seed_vid}/products", vendor)
_w2_stock_mid = next(p["stock"] for p in _w2_after_orders if p["id"] == _w2_seed_prod["id"])
check("W2 placing orders reserves stock (creation decrements it)",
      _w2_stock_mid == _w2_stock_before - 2 * _w2_k,
      f"before={_w2_stock_before} after-orders={_w2_stock_mid}")
_w2_t0 = time.time()
s, _w2_stock_del = delete_user_previewed(_w2_stock_uid, admin)
_w2_stock_elapsed = time.time() - _w2_t0
check("W2 light delete of the stock-test user succeeds",
      s == 200 and _w2_stock_del.get("deleted") is True, _w2_stock_del)
s, _w2_after_del = call("GET", f"/vendors/{_w2_seed_vid}/products", vendor)
_w2_stock_after = next(p["stock"] for p in _w2_after_del if p["id"] == _w2_seed_prod["id"])
check("W2 batched stock restore returns EXACTLY the reserved stock (no more, no less)",
      _w2_stock_after == _w2_stock_before,
      f"before={_w2_stock_before} after-delete={_w2_stock_after} (orders={_w2_k} x qty 2)")
check("W2 stock-test delete counts carry the own orders + items",
      (_w2_stock_del.get("counts") or {}).get("orders", 0) >= _w2_k
      and (_w2_stock_del.get("counts") or {}).get("orderItems", 0) >= _w2_k,
      _w2_stock_del.get("counts"))
s, _w2_prod_del = call("DELETE", f"/products/{_w2_seed_prod['id']}", vendor)
check("W2 dedicated stock-test product cleaned up",
      s == 200 and _w2_prod_del.get("deleted") is True, _w2_prod_del)
# ================= END FIX ROUND 22, W2 =================

_G4_TODAY = _cairo_today()
_G4_CUR = _G4_TODAY.replace(day=1)
def _g4_prev(d):
    return (d.replace(day=1) - datetime.timedelta(days=1)).replace(day=1)
_G4_M1 = _g4_prev(_G4_CUR)   # first of last month
_G4_M2 = _g4_prev(_G4_M1)
_G4_M3 = _g4_prev(_G4_M2)    # first of 3 months ago
_REST_CAT = next(c for c in cats if c["slug"] == "restaurants")
_SPORT_CAT = next(c for c in cats if c["slug"] == "sports")

def _g4_mk_vendor(name, cat_id, amount):
    s, v = call("POST", "/vendors", admin, {"nameAr": name, "categoryId": cat_id, "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
    assert s in (200, 201), f"vendor {name} -> {s} {v}"
    vid = v["id"]
    s, b = call("PATCH", f"/vendors/{vid}/status", admin, {"status": "approved"})
    assert s == 200, b
    s, terms = call("PATCH", f"/vendors/{vid}/terms", admin, {"commissionPercent": 10, "amountMonthly": amount})
    assert s in (200, 201), terms
    return vid, terms["subscription"]["id"]

# --- G1: seeded-style rows (vendors WITH subscriptions, NO ledger rows) ---
s, _subs0 = call("GET", "/subscriptions/admin/subscribers", admin)
_g4_vid_a, _g4_sub_a = _g4_mk_vendor("نشاط G1 متوقف — اختبار", _REST_CAT["id"], 600)
psql(f"UPDATE subscriptions SET \"startsAt\"='{_G4_M3.isoformat()}', \"paidAt\"='{_G4_M3.isoformat()} 10:00:00' WHERE id='{_g4_sub_a}';")
psql(f"DELETE FROM vendor_terms_history WHERE \"vendorId\"='{_g4_vid_a}';")  # شروط ثابتة 600 من البداية
_g4_vid_b, _g4_sub_b = _g4_mk_vendor("نشاط G1 متقطع — اختبار", _REST_CAT["id"], 400)
psql(f"UPDATE subscriptions SET \"startsAt\"='{_G4_M3.isoformat()}' WHERE id='{_g4_sub_b}';")
psql(f"DELETE FROM vendor_terms_history WHERE \"vendorId\"='{_g4_vid_b}';")  # شروط ثابتة 400 من البداية
# الدفعتان في جدول المدفوعات مباشرة: سجل التدقيق بقى بسلسلة هاش
# وتريجر بيفرض createdAt بوقت السيرفر (منع التاريخ المزور)، فزرع
# سطر تدقيق بتاريخ قديم بقى مستحيلًا بالتصميم وبيتختم بتاريخ اليوم.
for _d in (_G4_M3.isoformat(), _G4_CUR.isoformat()):
    psql(f"INSERT INTO subscription_payments (id, \"vendorId\", \"subscriptionId\", kind, amount, method, \"paidAt\", \"periodStart\", \"periodEnd\", source, \"createdAt\") "
         f"VALUES (gen_random_uuid(), '{_g4_vid_b}', '{_g4_sub_b}', 'subscription', 400, 'cash', '{_d} 10:00:00', '{_d}', "
         f"(date_trunc('month', DATE '{_d}') + interval '1 month' - interval '1 day')::date, 'live', now());")
_g4_vid_c, _g4_sub_c = _g4_mk_vendor("نشاط G1 مستمر — اختبار", _REST_CAT["id"], 350)
s, _mcp = call("POST", f"/subscriptions/{_g4_sub_c}/mark-cash-paid", admin)
check("G1 continuous vendor marked cash-paid", s in (200, 201), _mcp)
_g4_vid_d, _g4_sub_d = _g4_mk_vendor("نشاط G1 لم يدفع — اختبار", _REST_CAT["id"], 500)
psql(f"UPDATE subscriptions SET \"startsAt\"='{_G4_M1.isoformat()}' WHERE id='{_g4_sub_d}';")
# Approval alone materialises tier terms (sports tier 600) — no terms call.
s, _v_e = call("POST", "/vendors", admin, {"nameAr": "نشاط G1 اعتماد فقط — اختبار", "categoryId": _SPORT_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201), _v_e
_g4_vid_e = _v_e["id"]
s, _b = call("PATCH", f"/vendors/{_g4_vid_e}/status", admin, {"status": "approved"})
check("G1 approval-only vendor approved", s == 200, _b)

s, _subs1 = call("GET", "/subscriptions/admin/subscribers", admin)
def _g4_row(vid):
    rows = ( _subs1.get("subscribers") or []) if s == 200 else []
    return next((x for x in rows if x["vendorId"] == vid), None)
_ra, _rb, _rc, _rd, _re = _g4_row(_g4_vid_a), _g4_row(_g4_vid_b), _g4_row(_g4_vid_c), _g4_row(_g4_vid_d), _g4_row(_g4_vid_e)
check("G1 stopped: startsAt 3mo ago, lifetime 600, pattern stopped, owed 3x600",
      _ra and _ra["startsAt"] == _G4_M3.isoformat() and abs(_ra["totalPaidLifetime"] - 600) < 0.01
      and _ra["pattern"] == "stopped" and _ra["owedMonths"] == 3 and abs(_ra["owedAmount"] - 1800) < 0.01
      and _ra["status"] == "owed" and float(_ra["amount"]) == 600, _ra)
check("G1 intermittent: gap month, lifetime 800, pattern intermittent, owed 2x400",
      _rb and _rb["startsAt"] == _G4_M3.isoformat() and abs(_rb["totalPaidLifetime"] - 800) < 0.01
      and _rb["pattern"] == "intermittent" and _rb["paidMonths"] == [_G4_M3.isoformat()[:7], _G4_CUR.isoformat()[:7]]
      and _rb["owedMonths"] == 2 and abs(_rb["owedAmount"] - 800) < 0.01, _rb)
check("G1 continuous: this month paid, lifetime 350, owed 0, status paid",
      _rc and abs(_rc["totalPaidLifetime"] - 350) < 0.01 and _rc["pattern"] == "continuous"
      and _rc["owedMonths"] == 0 and _rc["status"] == "paid" and float(_rc["amount"]) == 350, _rc)
check("G1 none: no payments, pattern none, owed 2x500",
      _rd and _rd["startsAt"] == _G4_M1.isoformat() and abs(_rd["totalPaidLifetime"]) < 0.01
      and _rd["pattern"] == "none" and _rd["owedMonths"] == 2 and abs(_rd["owedAmount"] - 1000) < 0.01
      and _rd["status"] == "owed", _rd)
check("G1 approval-only vendor got tier terms (sports 600) with real startsAt",
      _re and float(_re["amount"]) == 600 and _re["startsAt"] is not None and _re["status"] == "owed", _re)
# Backfill idempotency: a second read must not duplicate history.
s, _subs2 = call("GET", "/subscriptions/admin/subscribers", admin)
_ra2 = next((x for x in (_subs2.get("subscribers") or []) if x["vendorId"] == _g4_vid_a), None) if s == 200 else None
check("G1 backfill is idempotent (second read, lifetime still 600)",
      _ra2 and abs(_ra2["totalPaidLifetime"] - 600) < 0.01, _ra2)
# ONE truth: dues alert totals == subscribers totals; vendor + join-requests agree.
s, _dues = call("GET", "/subscriptions/admin/dues", admin)
check("G1 dues alert: totalOwed covers the fixtures (>=4200) and is not 'all settled'",
      s == 200 and float(_dues.get("totalOwed", 0)) >= 4200 and _dues.get("allSettled") is False
      and _dues.get("overdueCount", 0) >= 4
      and any(o.get("vendorId") == _g4_vid_a and abs(o.get("owedAmount", 0) - 1800) < 0.01 for o in _dues.get("overdue", [])), _dues)
check("G1 dues totalOwed == subscribers totals.totalOwed (one function)",
      s == 200 and abs(float(_dues.get("totalOwed", 0)) - float((_subs2.get("totals") or {}).get("totalOwed", -1))) < 0.01,
      (_dues.get("totalOwed"), (_subs2.get("totals") or {}).get("totalOwed")))
s, _vj_a = call("GET", f"/vendors/{_g4_vid_a}", admin)  # R35: subscriptionAmount is owner/admin/live-customer only
check("G1 vendor object agrees (600, standing owed, startsAt 3mo ago)",
      s == 200 and float(_vj_a.get("subscriptionAmount")) == 600 and _vj_a.get("subscriptionStanding") == "owed"
      and _vj_a.get("subscriptionStartsAt") == _G4_M3.isoformat(), _vj_a)
s, _vs_a = call("GET", f"/subscriptions/vendor/{_g4_vid_a}", admin)
check("G1 single-vendor subscription view agrees (600, owed, stopped)",
      s == 200 and float(_vs_a.get("amountMonthly")) == 600 and _vs_a.get("standing") == "owed"
      and _vs_a.get("startsAt") == _G4_M3.isoformat() and _vs_a.get("pattern") == "stopped", _vs_a)
s, _jr_all = call("GET", "/join-requests", admin)
_jr_a = next((r for r in (_jr_all.get("requests") or []) if r.get("id") == _g4_vid_a), None) if s == 200 else None
check("G1 join-requests list shows the same subscription amount (600)",
      s == 200 and _jr_a is not None and float(_jr_a.get("subscriptionAmount")) == 600, _jr_a)
expect403("G1 plain customer cannot read dues", "GET", "/subscriptions/admin/dues", mail_token)
expect403("G1 plain customer cannot list join-requests", "GET", "/join-requests", mail_token)

# --- G7: courier join request reaches the owner, approval, task accept ---
_G7_MAIL = f"g7courier{int(time.time())}@example.com"
s, _greg = call("POST", "/auth/register-email", body={"fullName": "مندوب اختبار عام جي سبعة", "email": _G7_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
check("G7 courier user registered", s in (200, 201) and _greg.get("sent") is True, _greg)
s, _gver = call("POST", "/auth/verify-email", body={"email": _G7_MAIL, "code": get_code(_G7_MAIL)})
_g7_token = _gver.get("token")
s, _jr = call("POST", "/couriers/join-request", _g7_token, {"detail": "معايا موتوسيكل — G7", "gpsAcknowledged": True})
check("G7 join-request creates a pending courier (minimal payload, note kept)",
      s in (200, 201) and _jr.get("status") == "pending_approval" and _jr.get("note") == "معايا موتوسيكل — G7", _jr)
_g7_cid = _jr["id"]
s, _jr_bad = call("POST", "/couriers/join-request", _g7_token, {"gpsAcknowledged": False})
check("G7 join-request without GPS ack rejected", s == 400, _jr_bad)
s, _jreq = call("GET", "/join-requests", admin)
_g7_entry = next((r for r in (_jreq.get("requests") or []) if r.get("id") == _g7_cid), None) if s == 200 else None
check("G7 owner join-requests list contains the courier request",
      s == 200 and _g7_entry is not None and _g7_entry.get("kind") == "courier" and _g7_entry.get("status") == "pending_approval", _g7_entry)
s, _pend = call("GET", "/couriers?status=pending_approval", admin)
check("G7 owner courier list (?status=pending_approval) contains the request",
      s == 200 and any(c["id"] == _g7_cid for c in _pend), _pend)
s, _allc = call("GET", "/couriers", admin)
check("G7 owner courier list (unfiltered) contains the request",
      s == 200 and any(c["id"] == _g7_cid for c in _allc), _allc)
s, _b = call("PATCH", f"/couriers/{_g7_cid}/approve", admin)
check("G7 owner approves the courier", s == 200 and _b.get("status") == "approved", _b)
s, _me_c = call("GET", "/couriers/me", _g7_token)
check("G7 courier sees himself approved", s == 200 and _me_c.get("status") == "approved", _me_c)
s, _g7_order = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "addressId": addr["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})  # R15 (R-06): seed customer still holds the 120 refund balance — opt out so this order starts awaiting, not auto-confirmed
check("G7 order created for courier accept flow", s in (200, 201) and _g7_order.get("id"), _g7_order)
# Courier card §5: readyAt = confirm + prep 30 — set prep 0 for this
# flow (same treatment as the first courier flow above), restore after.
s, _b = call("PATCH", f"/vendors/{rest['id']}/prep", vendor, {"prepMinutes": 0})
assert s in (200, 201), f"G7 prep 0 -> {s} {_b}"
s, _b = pay_order(_g7_order, vendor, customer)
check("G7 vendor confirms the order", s in (200, 201) and _b.get("status") == "confirmed", _b)
s, _gpool = call("GET", "/deliveries/pool", _g7_token)
# ONBOARDING (finish-line): the join form collects no vehicle/coverage, so an
# approved courier with an empty delivery profile sees NO pool until he
# completes «بيانات التوصيل» (403 + the setup message), then the pool opens.
check("G7 approved courier with empty delivery profile: pool 403 with setup message",
      s == 403 and "أكمل بيانات التوصيل" in str(_gpool.get("message", "")), _gpool)
s, _g7_setup = call("PATCH", "/couriers/me", _g7_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"]})
check("G7 courier completes delivery profile (vehicle + coverage)", s == 200 and _g7_setup.get("vehicleType") == "motorcycle", _g7_setup)
s, _gpool = call("GET", "/deliveries/pool", _g7_token)
_g7_task = next((d for d in _gpool if d["orderId"] == _g7_order["id"]), None) if s == 200 else None
check("G7 approved courier sees the task in the pool", s == 200 and _g7_task is not None, _gpool)
s, _b = call("POST", f"/deliveries/{_g7_task['id']}/accept", _g7_token)
check("G7 courier accepts the task", s in (200, 201) and _b.get("status") == "accepted", _b)
for _st in ("picked_up", "on_way"):
    s, _b = call("PATCH", f"/deliveries/{_g7_task['id']}/status", _g7_token, {"status": _st})
    assert s == 200, f"G7 {_st} -> {s} {_b}"
# Courier card §5: «تم التسليم» only requests handover — the customer
# confirms with the delivery code.
s, _b = call("PATCH", f"/deliveries/{_g7_task['id']}/status", _g7_token, {"status": "delivered"})
check("G7 delivered requests handover, not completed yet", s == 200 and _b.get("handoverPending") is True and _b.get("status") == "on_way", _b)
s, _track = call("GET", "/deliveries/my-orders", customer)
_t0 = next(x for x in _track if x["orderId"] == _g7_order["id"])
s, _b = call("POST", f"/deliveries/{_g7_task['id']}/confirm-code", customer, {"code": str(_t0["deliveryCode"])})
check("G7 courier delivers the task", s in (200, 201) and _b.get("status") == "delivered", _b)
s, _b = call("PATCH", f"/vendors/{rest['id']}/prep", vendor, {"prepMinutes": 30, "pickupWindowMinutes": 30})
assert s in (200, 201), f"G7 prep restore -> {s} {_b}"
# Rejected couriers can register again; a pending duplicate still 400s.
_G7B_MAIL = f"g7courierb{int(time.time())}@example.com"
s, _greg2 = call("POST", "/auth/register-email", body={"fullName": "مندوب اختبار عام جي سبعة باء", "email": _G7B_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
s, _gver2 = call("POST", "/auth/verify-email", body={"email": _G7B_MAIL, "code": get_code(_G7B_MAIL)})
_g7b_token = _gver2.get("token")
s, _rj = call("POST", "/couriers/register", _g7b_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("G7 second courier registers", s in (200, 201) and _rj.get("status") == "pending_approval", _rj)
s, _b = call("PATCH", f"/couriers/{_rj['id']}/reject", admin)
check("G7 owner rejects the second courier", s == 200 and _b.get("status") == "rejected", _b)
s, _rj2 = call("POST", "/couriers/register", _g7b_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("G7 rejected courier can register again (re-opened, not 400)",
      s in (200, 201) and _rj2.get("status") == "pending_approval" and _rj2.get("id") == _rj["id"], _rj2)
s, _dup = call("POST", "/couriers/register", _g7b_token, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("G7 duplicate pending registration still rejected", s == 400, _dup)
s, _b = call("DELETE", f"/couriers/{_rj['id']}", admin)
check("G7 rejected-then-reopened courier cleaned up", s == 200 and _b.get("deleted") is True, _b)

# --- G2: DELETE /tickets/:id (contract pin) + user-delete employee cascade ---
s, _tk = call("POST", "/tickets", customer, {"type": "other", "subject": "تذكرة اختبار G2 — حذف"})
check("G2 scratch ticket created", s in (200, 201) and _tk.get("id"), _tk)
s, _rep = call("POST", f"/tickets/{_tk['id']}/replies", customer, {"body": "رد اختبار"})
check("G2 reply added to scratch ticket", s in (200, 201) and _rep.get("id"), _rep)
s, _note = call("POST", f"/tickets/{_tk['id']}/internal-notes", admin, {"body": "ملاحظة داخلية اختبار"})
check("G2 internal note added to scratch ticket", s in (200, 201) and _note.get("id"), _note)
expect403("G2 customer cannot delete a ticket", "DELETE", f"/tickets/{_tk['id']}", customer)
s, _b = call("DELETE", f"/tickets/{_tk['id']}", admin)
check("G2 owner hard-deletes the ticket (contract shape)",
      s == 200 and _b.get("deleted") is True and _b.get("ticketId") == _tk["id"] and _b.get("ticketNumber") == _tk.get("ticketNumber"), _b)
s, _b = call("GET", f"/tickets/{_tk['id']}", admin)
check("G2 deleted ticket is gone", s == 404, _b)
s, _b = call("DELETE", f"/tickets/{_tk['id']}", admin)
check("G2 deleting a missing ticket is 404", s == 404, _b)
s, _audit = call("GET", "/admin/audit-log", admin)
check("G2 audit log keeps the ticket.deleted entry (audit never deleted)",
      s == 200 and any(a.get("action") == "ticket.deleted" for a in _audit), _audit[:1])
# Employee cascade: one record per user enforced + delete removes ALL rows.
_G2_PHONE = "0100000" + str(random.randint(1000, 9999))
s, _emp = call("POST", "/admin/employees/with-user", admin, {"fullName": "موظف اختبار G اثنان عام", "phone": _G2_PHONE, "jobTitle": "كاشير"})
check("G2 test employee created with user", s in (200, 201) and _emp.get("employee", {}).get("id"), _emp)
_g2_emp_id = _emp["employee"]["id"]
_g2_user_id = _emp["employee"]["userId"]
s, _dup_e = call("POST", "/admin/employees", admin, {"userId": _g2_user_id, "jobTitle": "كاشير ثانٍ"})
check("G2 second employee record for the same user is 409", s == 409, _dup_e)
# The employees table has a UNIQUE index on userId (entities.ts) — a second row
# for the same user is impossible at the DB level (23505), so no duplicate can
# be planted. What the re-check actually found was orphaned rows after some
# account deletes (the old findOne path). Verify the bulk cascade instead:
# delete the user and confirm the employee row AND its activity rows are gone.
psql(f"INSERT INTO employee_activity (\"id\", \"employeeId\", \"action\", \"details\", \"createdAt\") "
     f"VALUES (gen_random_uuid(), '{_g2_emp_id}', 'shift.start', '{{}}', NOW());")
check("G2 employee activity row exists before the delete",
      psql(f"SELECT COUNT(*) FROM employee_activity WHERE \"employeeId\"='{_g2_emp_id}'").strip() == "2")
s, _b = delete_user_previewed(_g2_user_id, admin)
check("G2 owner deletes the employee's user account", s == 200 and _b.get("deleted") is True, _b)
s, _emps = call("GET", "/admin/employees", admin)
check("G2 no employee record survives the user delete",
      s == 200 and not any(e.get("userId") == _g2_user_id for e in _emps), _emps)
check("G2 employee + activity rows are gone from the DB (no orphan)",
      psql(f"SELECT COUNT(*) FROM employees WHERE \"userId\"='{_g2_user_id}'").strip() == "0"
      and psql(f"SELECT COUNT(*) FROM employee_activity WHERE \"employeeId\"='{_g2_emp_id}'").strip() == "0")
s, _b = call("GET", f"/admin/employees/{_g2_emp_id}", admin)
check("G2 deleted employee record is gone", s == 404, _b)

# --- G10: ads revenue sums real PAID amounts ---
s, _rep0 = call("GET", "/ads/report", admin)
_r0, _rp0 = float((_rep0 or {}).get("revenueAds", 0)), float((_rep0 or {}).get("revenuePaidTotal", 0))
s, _ad1 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار G10 مدفوع", "price": 200, "paidAmount": 200, "receiptNumber": "RC-G10-1", "paymentMethod": "cash"})
check("G10 paid ad created (200)", s in (200, 201) and _ad1.get("id"), _ad1)
s, _b = call("POST", f"/ads/{_ad1['id']}/review", admin, {"status": "approved"})
check("G10 paid ad approved", s in (200, 201) and _b.get("status") == "approved", _b)
s, _rep1 = call("GET", "/ads/report", admin)
check("G10 revenueAds counts the approved paid campaign (+200)",
      s == 200 and abs(float(_rep1.get("revenueAds", 0)) - _r0 - 200) < 0.01, (_rep1.get("revenueAds"), _r0))
# R35 F-Ads (D-05): price-0 / paid-mismatch ads are rejected at creation now
s, _ad2 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "weekly", "titleAr": "إعلان اختبار G10 سعر صفر", "price": 0, "paidAmount": 200})
check("G10 price-0 ad rejected (D-05: price must be the package price)", s == 400, _ad2)
s, _ad2b = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار G10 بلا إيصال", "price": 200, "paidAmount": 200})
check("G10 paid ad without receipt rejected (D-05)", s == 400, _ad2b)
s, _ad3 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار G10 قيد المراجعة", "price": 200, "paidAmount": 200, "receiptNumber": "RC-G10-3", "paymentMethod": "bank"})
s, _rep3 = call("GET", "/ads/report", admin)
check("G10 pending paid ad adds NOTHING to revenuePaidTotal/revenueAds (verification only)",
      s == 200 and abs(float(_rep3.get("revenuePaidTotal", 0)) - _rp0 - 200) < 0.01
      and abs(float(_rep3.get("revenueAds", 0)) - _r0 - 200) < 0.01, (_rep3.get("revenueAds"), _rep3.get("revenuePaidTotal")))
for _ad in (_ad1, _ad3):
    s, _b = call("DELETE", f"/ads/{_ad['id']}", admin)
check("G10 test ads cleaned up", s == 200 and _b.get("deleted") is True, _b)

# --- F17 (re-verify): stale location sorts AFTER a fresh location ---
s, _loc = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4574})
check("F17 seed courier posts a fresh location", s in (200, 201) and _loc.get("lastLocationAt"), _loc)
psql(f"UPDATE couriers SET lat=30.7500, lng=31.4500, \"lastLocationAt\"=NOW() - interval '11 minutes' WHERE id='{_g7_cid}';")
s, _me_cour = call("GET", "/auth/me", courier)
_seed_uid = _me_cour.get("id") if s == 200 else None
s, _free = call("GET", "/deliveries/available-couriers", vendor)
_si = next((i for i, c in enumerate(_free) if c.get("userId") == _seed_uid), None) if s == 200 else None
_gi = next((i for i, c in enumerate(_free) if c["id"] == _g7_cid), None) if s == 200 else None
check("F17 stale-location courier sorts after the fresh-location courier",
      s == 200 and _si is not None and _gi is not None and _si < _gi
      and _free[_si].get("hasFreshLocation") is True and _free[_gi].get("hasFreshLocation") is False
      and _free[_gi].get("hasLocation") is True, [(c.get("name"), c.get("hasFreshLocation")) for c in _free[:4]])
s, _b = call("DELETE", f"/couriers/{_g7_cid}", admin)
check("G7 accept-flow courier cleaned up", s == 200 and _b.get("deleted") is True, _b)

# --- G1 cleanup: fixture vendors (cascade removes their subs + ledger rows) ---
for _vid in (_g4_vid_a, _g4_vid_b, _g4_vid_c, _g4_vid_d, _g4_vid_e):
    s, _b = call("DELETE", f"/vendors/{_vid}", admin)
check("G1 fixture vendors cleaned up", s == 200 and _b.get("deleted") is True, _b)

# ================= FIX ROUND 5 (H6/H1/H9/H7 + G7/F17 re-verify) =================
# (R35 D-69 _pad_name lives above w2_mk_email_user — see the note there.)
def _mk_email_user(prefix, full_name):
    full_name = _pad_name(full_name)
    em = f"{prefix}{int(time.time())}{random.randint(100, 999)}@example.com"
    reg_body = {"fullName": full_name, "email": em, "password": FIXTURE_PW, "phone": _r61_phone()}
    s, reg = _auth_call_retry_429(
        f"register {em}",
        lambda: call("POST", "/auth/register-email", body=reg_body))
    assert s in (200, 201) and reg.get("sent") is True, f"register {em} -> {s} {reg}"
    s, ver = _auth_call_retry_429(
        f"verify {em}",
        lambda: call("POST", "/auth/verify-email", body={"email": em, "code": get_code(em)}))
    assert s in (200, 201) and ver.get("token"), f"verify {em} -> {s} {ver}"
    tok = ver["token"]
    s, me = call("GET", "/auth/me", tok)
    assert s == 200 and me.get("id"), me
    return tok, me["id"], em

# --- H6 (BLOCKING): join approval links the business to the REQUESTER ---
_h6_tok, _h6_uid, _h6_mail = _mk_email_user("h6vendor", "صاحب نشاط اختبار H6")
s, _h6v = call("POST", "/vendors", _h6_tok, {"nameAr": "نشاط اختبار H6 — انضمام", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "lat": 30.751545, "lng": 31.457491})
check("H6 join request created pending, owned by the requester",
      s in (200, 201) and _h6v.get("status") == "pending" and _h6v.get("ownerId") == _h6_uid, _h6v)
_h6_vid = _h6v["id"]
s, _jr = call("GET", "/join-requests", admin)
_h6jr = next((r for r in (_jr.get("requests") or []) if r.get("id") == _h6_vid), None)
check("H6 unified join-requests carries the requester's ownerId",
      s == 200 and _h6jr and _h6jr.get("ownerId") == _h6_uid and _h6jr.get("kind") == "vendor", _h6jr)
s, _appr = call("POST", f"/vendors/{_h6_vid}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
check("H6 one-call approval: ownerId==requester, approved, active, terms 500/10%",
      s in (200, 201) and _appr.get("approved") is True
      and (_appr.get("vendor") or {}).get("ownerId") == _h6_uid
      and (_appr.get("vendor") or {}).get("status") == "approved"
      and (_appr.get("vendor") or {}).get("active") is False
      and (_appr.get("owner") or {}).get("id") == _h6_uid
      and float((_appr.get("vendor") or {}).get("subscriptionAmount") or 0) == 500, _appr)
# «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر ده
# معتمَد باشتراك 500 ولم يدفع بعد — المالك يسمح له بالنشر الأول
# عشان اختبار H6 ينشئ إعلانه المدفوع.
s, _h6_allow = call("POST", f"/subscriptions/vendor/{_h6_vid}/grant-trial", admin, {"days": 365})
check("H6 pay-first: owner allows first listing", s in (200, 201) and _h6_allow.get("powersOn") is True, _h6_allow)
s, _me6 = call("GET", "/auth/me", _h6_tok)
check("H6 requester promoted to vendor; /auth/me carries vendorId",
      s == 200 and _me6.get("role") == "vendor" and _me6.get("vendorId") == _h6_vid, _me6)
s, _gv = call("GET", f"/vendors/{_h6_vid}", _h6_tok)
check("H6 vendor read: ownerId + ownerName + active true",
      s == 200 and _gv.get("ownerId") == _h6_uid and _gv.get("ownerName") == _pad_name("صاحب نشاط اختبار H6") and _gv.get("active") is True, _gv)
s, _ad6 = call("POST", "/ads", _h6_tok, {"vendorId": _h6_vid, "package": "monthly", "titleAr": "إعلان اختبار H6 مدفوع", "price": 200, "paidAmount": 200, "receiptNumber": "RC-H6123456", "paymentMethod": "cash"})
check("H6 approved vendor creates a paid ad with his pre-promotion token (paidAmount 200)",
      s in (200, 201) and _ad6.get("status") == "pending" and float(_ad6.get("paidAmount") or 0) == 200, _ad6)
s, _off = call("PATCH", f"/vendors/{_h6_vid}/active", admin, {"active": False})
check("H6 activation toggle OFF persists (suspended, active false)",
      s == 200 and _off.get("status") == "suspended" and _off.get("active") is False, _off)
s, _gv2 = call("GET", f"/vendors/{_h6_vid}", admin)
check("H6 fresh read still shows the toggle OFF (not flipped back)",
      s == 200 and _gv2.get("active") is False and _gv2.get("status") == "suspended", _gv2)
s, _on = call("PATCH", f"/vendors/{_h6_vid}/active", admin, {"active": True})
check("H6 activation toggle ON persists (approved, active true)",
      s == 200 and _on.get("status") == "approved" and _on.get("active") is True, _on)
s, _b = call("POST", f"/vendors/{_h6_vid}/approve", admin, {"amountMonthly": 500})
check("H6 approving an already-approved vendor is 409", s == 409, _b)
# Ownership repair: row created under user A, approved onto the true requester B.
_h6a_tok, _h6a_uid, _ = _mk_email_user("h6owna", "طالب انضمام H6أ")
_h6b_tok, _h6b_uid, _ = _mk_email_user("h6ownb", "صاحب النشاط الحقيقي H6ب")
s, _h6rv = call("POST", "/vendors", _h6a_tok, {"nameAr": "نشاط اختبار H6 — إصلاح الملكية", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_h6r_vid = _h6rv["id"]
s, _rb = call("PATCH", f"/vendors/{_h6r_vid}/status", admin, {"status": "approved", "ownerId": _h6b_uid})
check("H6 legacy approve re-points the business to the true requester",
      s == 200 and _rb.get("ownerId") == _h6b_uid and _rb.get("status") == "approved", _rb)
s, _me6b = call("GET", "/auth/me", _h6b_tok)
check("H6 repaired owner is promoted to vendor",
      s == 200 and _me6b.get("role") == "vendor" and _me6b.get("vendorId") == _h6r_vid, _me6b)
s, _me6a = call("GET", "/auth/me", _h6a_tok)
check("H6 previous (wrong) owner stays a plain customer",
      s == 200 and _me6a.get("role") == "customer", _me6a)
s, _h6x = call("POST", "/vendors", _h6a_tok, {"nameAr": "نشاط اختبار H6 — مالك مجهول", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
s, _b = call("PATCH", f"/vendors/{_h6x['id']}/status", admin, {"status": "approved", "ownerId": "00000000-0000-0000-0000-000000000000"})
check("H6 approve with an unknown ownerId is 404 (no silent re-point)", s == 404, _b)

# --- H1: one subscription truth on every surface; owed is not revenue ---
_h1_vid, _h1_sub = _g4_mk_vendor("نشاط H1 مدين — اختبار", _REST_CAT["id"], 500)
s, _vsub = call("GET", f"/subscriptions/vendor/{_h1_vid}", admin)
check("H1 single-vendor view: status is the ledger standing 'owed', not raw 'active'; lifetime paid 0",
      s == 200 and _vsub.get("status") == "owed" and _vsub.get("standing") == "owed"
      and _vsub.get("subscriptionStatus") == "owed" and _vsub.get("subscriptionRowStatus") == "active"
      and float(_vsub.get("amountMonthly") or 0) == 500 and float(_vsub.get("totalPaidLifetime") or 0) == 0, _vsub)
s, _subs = call("GET", "/subscriptions/admin/subscribers", admin)
s, _dues = call("GET", "/subscriptions/admin/dues", admin)
check("H1 dues.totalOwed == subscribers totals.totalOwed (one function)",
      s == 200 and abs(float(_dues.get("totalOwed") or 0) - float((_subs.get("totals") or {}).get("totalOwed") or 0)) < 0.01,
      (_dues.get("totalOwed"), (_subs.get("totals") or {}).get("totalOwed")))
check("H1 dues.totalPaidThisMonth == ledger sum over subscribers (real money, not amounts)",
      s == 200 and abs(float(_dues.get("totalPaidThisMonth") or 0) - float((_subs.get("totals") or {}).get("totalPaidThisMonth") or 0)) < 0.01
      and float(_dues.get("subscriptionRevenueThisMonth") or 0) == float(_dues.get("totalPaidThisMonth") or 0), _dues)
check("H1 dues.totalPaidInPeriod == totalPaidThisMonth (dashboard revenue card's one source)",
      s == 200 and float(_dues.get("totalPaidInPeriod") or 0) == float(_dues.get("totalPaidThisMonth") or 0), _dues)
check("H1 no subscriber with standing none/owed is ever reported as paid",
      s == 200 and all(not (r.get("status") in ("none", "owed") and r.get("subscriptionStatus") == "paid") for r in (_subs.get("subscribers") or []))
      and all(not (r.get("status") == "paid" and float(r.get("totalPaidLifetime") or 0) == 0 and float(r.get("amountMonthly") or 0) > 0 and r.get("activationState") != "trial") for r in (_subs.get("subscribers") or [])),
      len(_subs.get("subscribers") or []))
s, _vl = call("GET", "/vendors?withSubs=1", admin)
check("H1 vendor objects agree with subscribers (standing, startsAt, owed, lifetime)",
      s == 200 and all(v.get("subscriptionStatus") == v.get("subscriptionStanding") for v in _vl if v.get("subscriptionStanding") is not None)
      and any(v.get("id") == _h1_vid and v.get("subscriptionStanding") == "owed" and float(v.get("subscriptionOwedAmount") or 0) == 500 and v.get("subscriptionStartsAt") for v in _vl),
      len(_vl))

# --- ROLES TABLE: vendor_receptionist exists with its 7 permissions ---
_R5_ROLE_PERMS = ['orders.view', 'bookings.view', 'products.view', 'vendors.view', 'categories.view', 'notifications.view', 'deliveries.view']
s, _roles = call("GET", "/admin/roles", admin)
_r5_rec = next((r for r in _roles if r.get("name") == "vendor_receptionist"), None) if s == 200 else None
check("ROLES vendor_receptionist row exists with exactly the 7 read-only permissions",
      s == 200 and _r5_rec and sorted(_r5_rec.get("permissions") or []) == sorted(_R5_ROLE_PERMS), _r5_rec)
# Heal path (the live DB missed the seed — it ran before this role existed):
# delete the row -> the next roles read recreates it with the same 7 permissions.
psql("DELETE FROM roles WHERE name='vendor_receptionist';")
s, _roles2 = call("GET", "/admin/roles", admin)
_r5_rec2 = next((r for r in _roles2 if r.get("name") == "vendor_receptionist"), None) if s == 200 else None
check("ROLES heal: deleting the row is repaired on the next read (same 7 permissions)",
      s == 200 and _r5_rec2 and sorted(_r5_rec2.get("permissions") or []) == sorted(_R5_ROLE_PERMS), _r5_rec2)
# The healed row has a NEW id — re-point any user whose customRoleId
# referenced the deleted row (the seed staff user), so later runs keep working.
if _r5_rec and _r5_rec2 and _r5_rec.get("id") != _r5_rec2.get("id"):
    psql(f"UPDATE users SET \"customRoleId\"='{_r5_rec2['id']}' WHERE \"customRoleId\"='{_r5_rec['id']}';")
    check("ROLES healed role id re-pointed for users holding the old id",
          psql(f"SELECT COUNT(*) FROM users WHERE \"customRoleId\"='{_r5_rec['id']}'").strip() == "0")

# --- H9: assign an EXISTING user as employee ---
_h9_tok, _h9_uid, _h9_mail = _mk_email_user("h9emp", "موظف اختبار H9")
# R61: with-user by userId now verifies the phone matches the user's
# ACCOUNT phone — read it back instead of inventing one.
s, _h9me = call("GET", "/auth/me", _h9_tok)
_h9_acct_phone = _h9me.get("phone") if s == 200 else None
assert _h9_acct_phone, f"H9 account phone missing: {_h9me}"
s, _h9e = call("POST", "/admin/employees/with-user", admin, {"fullName": "موظف اختبار H تسعة عام", "phone": _h9_acct_phone, "jobTitle": "موظف استقبال اختبار", "userId": _h9_uid})
check("H9 assign EXISTING user as employee by userId -> row exists, no temp password",
      s in (200, 201) and (_h9e.get("employee") or {}).get("userId") == _h9_uid and _h9e.get("tempPassword") is None and _h9e.get("existingUser") is True, _h9e)
s, _b = call("POST", "/admin/employees/with-user", admin, {"fullName": "موظف اختبار H تسعة عام", "phone": _h9_acct_phone, "jobTitle": "موظف استقبال اختبار", "userId": _h9_uid})
check("H9 second assign of the same user is 409 with a clear message",
      s == 409 and "عنده سجل موظف أصلًا" in str(_b.get("message", "")), _b)
_h9_phone = "0107777" + str(random.randint(1000, 9999))
s, _h9preg = call("POST", "/auth/register", body={"fullName": "موظف اختبار عام H تسعة ب", "phone": _h9_phone, "password": FIXTURE_PW})
check("H9 phone-path user registered", s in (200, 201), _h9preg)
# R35 (S11-D-01): phone register returns an activation code and NO token
# — verify the code before the first login.
s, _h9pver = call("POST", "/auth/verify-phone", body={"phone": _h9_phone, "code": _h9preg.get("code")})
check("H9 phone-path activation code verifies and returns a token", s in (200, 201) and _h9pver.get("token"), _h9pver)
s, _h9plog = call("POST", "/auth/login", body={"phone": _h9_phone, "password": FIXTURE_PW})
_h9p_tok = _h9plog.get("token")
s, _h9pme = call("GET", "/auth/me", _h9p_tok)
_h9p_uid = _h9pme.get("id")
s, _h9e2 = call("POST", "/admin/employees/with-user", admin, {"fullName": "موظف اختبار عام H تسعة ب", "phone": _h9_phone, "jobTitle": "كاشير"})
check("H9 assign EXISTING user as employee by phone -> links his account, no new user, no temp password",
      s in (200, 201) and (_h9e2.get("employee") or {}).get("userId") == _h9p_uid and _h9e2.get("tempPassword") is None and _h9e2.get("existingUser") is True, _h9e2)

# --- H7: booking end time is carried on every read ---
s, _h7bk = call("POST", "/bookings", mail_token, {"resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "22:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
check("H7 field booking create carries endTime + durationMinutes + slotMinutes + start/endHour",
      s in (200, 201) and _h7bk.get("endTime") == "23:00" and _h7bk.get("durationMinutes") == 60 and _h7bk.get("slotMinutes") == 60
      and _h7bk.get("startHour") == 22 and _h7bk.get("endHour") == 23, _h7bk)
s, _h7g = call("GET", f"/bookings/{_h7bk['id']}", mail_token)
check("H7 GET /bookings/:id carries the same end-time fields",
      s == 200 and _h7g.get("endTime") == "23:00" and _h7g.get("durationMinutes") == 60 and _h7g.get("startHour") == 22 and _h7g.get("endHour") == 23, _h7g)
s, _h7l = call("GET", "/bookings", mail_token)
_h7row = next((b for b in _h7l if b.get("id") == _h7bk["id"]), None)
check("H7 GET /bookings list row carries endTime + durationMinutes (no NaN source)",
      s == 200 and _h7row and _h7row.get("endTime") == "23:00" and _h7row.get("durationMinutes") == 60 and _h7row.get("endHour") == 23, _h7row)
s, _h7db = call("POST", "/bookings", mail_token, {"resourceId": doc_res["id"], "date": DOC_DATE, "startTime": "11:00", "paymentMethod": "instapay", "patientName": "أحمد محمد علي حسن"})
check("H7 doctor booking: 60-min slot, endTime = start + 60m (R10 D-DOC-1)",
      s in (200, 201) and _h7db.get("endTime") == "12:00" and _h7db.get("durationMinutes") == 60 and _h7db.get("slotMinutes") == 60
      and _h7db.get("startHour") == 11 and _h7db.get("endHour") == 12, _h7db)

# --- G7/F17 re-verify: courier join-request path + fresh-location ordering ---
_h5c_mail = f"h5courier{int(time.time())}{random.randint(100, 999)}@example.com"
s, _h5creg = call("POST", "/auth/register-email", body={"fullName": "مندوب اختبار عام إتش خمسة", "email": _h5c_mail, "password": FIXTURE_PW, "phone": _r61_phone()})
s, _h5cver = call("POST", "/auth/verify-email", body={"email": _h5c_mail, "code": get_code(_h5c_mail)})
_h5c_tok = _h5cver["token"]
s, _h5jr = call("POST", "/couriers/join-request", _h5c_tok, {"detail": "معايا موتوسيكل — H5", "gpsAcknowledged": True})
check("G7/F17 join-request creates a pending courier",
      s in (200, 201) and _h5jr.get("status") == "pending_approval" and _h5jr.get("note") == "معايا موتوسيكل — H5", _h5jr)
_h5_cid = _h5jr["id"]
s, _jr5 = call("GET", "/join-requests", admin)
check("G7/F17 unified join-requests contains the courier request",
      s == 200 and any(r.get("kind") == "courier" and r.get("id") == _h5_cid for r in (_jr5.get("requests") or [])), _jr5.get("pendingCourierCount"))
s, _b = call("PATCH", f"/couriers/{_h5_cid}/approve", admin)
check("G7/F17 owner approves the courier", s == 200 and _b.get("status") == "approved", _b)
s, _loc5 = call("POST", "/couriers/me/location", _h5c_tok, {"lat": 30.7515, "lng": 31.4574})
check("F17 approved courier posts a live location",
      s in (200, 201) and _loc5.get("lastLocationAt"), _loc5)
s, _free5 = call("GET", "/deliveries/available-couriers", vendor)
_h5row = next((c for c in _free5 if c.get("id") == _h5_cid), None) if s == 200 else None
# ONBOARDING (finish-line): the join form collects no vehicle/coverage, so
# an approved courier with an empty delivery profile is NOT offered to
# vendors until he completes «بيانات التوصيل» — he must not appear here.
check("F17 join-form courier with empty delivery profile is NOT in available-couriers",
      s == 200 and _h5row is None, _h5row)
s, _h5_setup = call("PATCH", "/couriers/me", _h5c_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"]})
check("F17 courier completes delivery profile (vehicle + coverage)", s == 200 and _h5_setup.get("vehicleType") == "motorcycle", _h5_setup)
s, _free5 = call("GET", "/deliveries/available-couriers", vendor)
_h5row = next((c for c in _free5 if c.get("id") == _h5_cid), None) if s == 200 else None
check("F17 courier with a fresh location appears with hasFreshLocation=true",
      s == 200 and _h5row and _h5row.get("hasFreshLocation") is True and _h5row.get("affiliationLabel") == "حر", _h5row)

# --- ROUND 5 cleanup (test fixtures only; seeded demo data untouched) ---
for _vid in (_h6_vid, _h6r_vid, _h6x["id"]):
    s, _b = call("DELETE", f"/vendors/{_vid}", admin)
check("H6 fixture vendors cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _b = call("DELETE", f"/ads/{_ad6['id']}", admin)
check("H6 fixture ad cleaned up (already gone with its vendor — 404 acceptable)", s in (200, 404), _b)
for _uid in (_h9_uid, _h9p_uid):
    s, _b = delete_user_previewed(_uid, admin)
check("H9 fixture users cleaned up (employee rows cascade)", s == 200 and _b.get("deleted") is True, _b)
for _bid in (_h7bk["id"], _h7db["id"]):
    s, _b = call("DELETE", f"/bookings/{_bid}", admin)
check("H7 fixture bookings cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _b = call("DELETE", f"/couriers/{_h5_cid}", admin)
check("G7/F17 fixture courier cleaned up", s == 200 and _b.get("deleted") is True, _b)

# ================= FIX ROUND 6 (I1/I2/I3/I4/I8) =================
# --- I1(a): owner creates a business FOR a merchant — approved, real terms, never fake paid ---
_r6_tok, _r6_uid, _r6_mail = _mk_email_user("r6owner", "صاحب نشاط اختبار R6")
s, _r6v = call("POST", "/vendors/owner", admin, {"nameAr": "مطعم اختبار ر6 — إضافة المالك", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345678", "ownerId": _r6_uid, "amountMonthly": 500, "commissionPercent": 10, "lat": 30.751545, "lng": 31.457491})
check("I1(a) owner-create: approved + active + owned by the merchant + terms 500/10% + standing owed (never paid)",
      s in (200, 201) and _r6v.get("status") == "approved" and _r6v.get("active") is True
      and _r6v.get("ownerId") == _r6_uid and float(_r6v.get("subscriptionAmount") or 0) == 500
      and _r6v.get("subscriptionStanding") == "owed", _r6v)
_r6_vid = _r6v["id"]
s, _r6me = call("GET", "/auth/me", _r6_tok)
check("I1(a) owner-created merchant promoted to vendor",
      s == 200 and _r6me.get("role") == "vendor" and _r6me.get("vendorId") == _r6_vid, _r6me)
s, _r6vsub = call("GET", f"/subscriptions/vendor/{_r6_vid}", admin)
check("I1(a) owner-created vendor has a REAL subscription row (standing owed, lifetime paid 0)",
      s == 200 and _r6vsub.get("id") is not None and _r6vsub.get("standing") == "owed"
      and float(_r6vsub.get("amountMonthly") or 0) == 500 and float(_r6vsub.get("totalPaidLifetime") or 0) == 0, _r6vsub)
s, _b = call("POST", "/vendors/owner", admin, {"nameAr": "x", "categoryId": _REST_CAT["id"], "ownerId": "00000000-0000-0000-0000-000000000000", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("I1(a) owner-create with unknown ownerId is 404", s == 404, _b)
s, _b = call("POST", "/vendors/owner", _r6_tok, {"nameAr": "x", "categoryId": _REST_CAT["id"], "ownerId": _r6_uid, "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("I1(a) owner-create by a non-owner is 403", s == 403, _b)
s, _r6v2 = call("POST", "/vendors/owner", admin, {"nameAr": "ملعب اختبار ر6 — إضافة المالك", "categoryId": _SPORT_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "ownerId": _r6_uid, "lat": 30.751545, "lng": 31.457491})
check("I1(a) owner-create without terms materialises the category tier (sports 600, standing owed)",
      s in (200, 201) and float(_r6v2.get("subscriptionAmount") or 0) == 600 and _r6v2.get("subscriptionStanding") == "owed", _r6v2)
_r6_vid2 = _r6v2["id"]

# --- I1(b/c): vendor delete cascades subscriptions AND ledger payments; orphan heal removes leftovers ---
s, _subs_before = call("GET", "/subscriptions/admin/subscribers", admin)
_cnt_before = (_subs_before.get("totals") or {}).get("activityCount")  # R36 B-D10: activity rows, not distinct owners
s, _r6row = call("GET", f"/subscriptions/vendor/{_r6_vid}", admin)
_r6_sid = _r6row.get("id")
s, _mcp = call("POST", f"/subscriptions/{_r6_sid}/mark-cash-paid", admin)
check("I1(b) fixture subscription marked cash-paid (a ledger row now exists)", s in (200, 201), _mcp)
s, _b = call("DELETE", f"/vendors/{_r6_vid}", admin)
check("I1(b) vendor deleted", s == 200 and _b.get("deleted") is True, _b)
check("I1(b) no subscription rows survive the vendor delete",
      psql(f"SELECT COUNT(*) FROM subscriptions WHERE \"vendorId\"='{_r6_vid}'").strip() == "0")
check("I1(b) no ledger payment rows survive the vendor delete",
      psql(f"SELECT COUNT(*) FROM subscription_payments WHERE \"vendorId\"='{_r6_vid}'").strip() == "0")
s, _subs_after = call("GET", "/subscriptions/admin/subscribers", admin)
check("I1(b) subscribers count drops by exactly 1 after the vendor delete",
      s == 200 and (_subs_after.get("totals") or {}).get("activityCount") == _cnt_before - 1,
      (_cnt_before, (_subs_after.get("totals") or {}).get("activityCount")))
# Orphan heal: plant orphan rows directly, then a subscribers read (lazy heal) must remove them.
_ORPHAN_VID = "11111111-1111-1111-1111-111111111111"
psql(f"INSERT INTO subscriptions (id, \"vendorId\", \"planId\", \"startsAt\", \"endsAt\", status) SELECT '00000000-0000-0000-0000-000000000001'::uuid, '{_ORPHAN_VID}', id, CURRENT_DATE, CURRENT_DATE + 30, 'active' FROM subscription_plans LIMIT 1;")
psql(f"INSERT INTO subscription_payments (id, \"vendorId\", kind, amount, \"paidAt\") VALUES ('00000000-0000-0000-0000-000000000002'::uuid, '{_ORPHAN_VID}', 'subscription', 500, NOW());")
check("I1(c) orphan subscription + payment rows planted (vendor does not exist)",
      psql(f"SELECT COUNT(*) FROM subscriptions WHERE \"vendorId\"='{_ORPHAN_VID}'").strip() == "1"
      and psql(f"SELECT COUNT(*) FROM subscription_payments WHERE \"vendorId\"='{_ORPHAN_VID}'").strip() == "1")
s, _subs_h = call("GET", "/subscriptions/admin/subscribers", admin)
check("I1(c) orphan heal: a subscribers read removes the orphan subscription + payment rows",
      s == 200 and psql(f"SELECT COUNT(*) FROM subscriptions WHERE \"vendorId\"='{_ORPHAN_VID}'").strip() == "0"
      and psql(f"SELECT COUNT(*) FROM subscription_payments WHERE \"vendorId\"='{_ORPHAN_VID}'").strip() == "0")

# --- I2: activation toggle is durable — payment flows must not flip it back ---
s, _off = call("PATCH", f"/vendors/{_r6_vid2}/active", admin, {"active": False})
check("I2 toggle OFF persists (suspended, active false, manuallySuspended true)",
      s == 200 and _off.get("status") == "suspended" and _off.get("active") is False and _off.get("manuallySuspended") is True, _off)
s, _r6row2 = call("GET", f"/subscriptions/vendor/{_r6_vid2}", admin)
_r6_sid2 = _r6row2.get("id")
s, _mcp2 = call("POST", f"/subscriptions/{_r6_sid2}/mark-cash-paid", admin)
check("I2 mark-cash-paid on a toggled-off vendor records the payment", s in (200, 201), _mcp2)
s, _gv = call("GET", f"/vendors/{_r6_vid2}", admin)
check("I2 toggle stays OFF after mark-cash-paid (money recorded, vendor still suspended)",
      s == 200 and _gv.get("status") == "suspended" and _gv.get("active") is False and _gv.get("manuallySuspended") is True, _gv)
s, _gr = call("POST", f"/subscriptions/{_r6_sid2}/extend-grace", admin, {"days": 7})
check("I2 grace extension on a toggled-off vendor succeeds", s in (200, 201), _gr)
s, _gv = call("GET", f"/vendors/{_r6_vid2}", admin)
check("I2 toggle stays OFF after grace extension",
      s == 200 and _gv.get("status") == "suspended" and _gv.get("active") is False, _gv)
s, _re = call("POST", f"/subscriptions/vendor/{_r6_vid2}/reactivate", admin)
check("I2 reactivate on a toggled-off vendor does NOT turn it back on (flags it)",
      s in (200, 201) and _re.get("manuallySuspended") is True and _re.get("vendorStillSuspended") is True, _re)
s, _gv = call("GET", f"/vendors/{_r6_vid2}", admin)
check("I2 toggle stays OFF after reactivate",
      s == 200 and _gv.get("status") == "suspended" and _gv.get("active") is False, _gv)
s, _on = call("PATCH", f"/vendors/{_r6_vid2}/active", admin, {"active": True})
check("I2 toggle ON persists (approved, active true, flag cleared)",
      s == 200 and _on.get("status") == "approved" and _on.get("active") is True and _on.get("manuallySuspended") is False, _on)
s, _gv = call("GET", f"/vendors/{_r6_vid2}", admin)
check("I2 fresh read still shows the toggle ON",
      s == 200 and _gv.get("active") is True and _gv.get("status") == "approved", _gv)
# A payment suspension (NOT a toggle-off) IS still cleared by payment — the D3 rule survives.
s, _sp = call("POST", f"/subscriptions/vendor/{_r6_vid2}/suspend", admin)
check("I2 admin suspend (payment suspension) sets suspended",
      s in (200, 201) and _sp.get("status") == "suspended", _sp)
s, _mcp3 = call("POST", f"/subscriptions/{_r6_sid2}/mark-cash-paid", admin)
check("I2 payment suspension IS cleared by mark-cash-paid", s in (200, 201), _mcp3)
s, _gv = call("GET", f"/vendors/{_r6_vid2}", admin)
check("I2 vendor is approved again after the payment suspension is paid",
      s == 200 and _gv.get("status") == "approved" and _gv.get("active") is True, _gv)

# --- I3: booking end time heals a blank stored endTime; availability validates date; confirm enriches ---
s, _bk6 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "18:00", "hoursCount": 2, "paymentMethod": "vodafone_cash"})
check("I3 field booking created 18:00 for 2h",
      s in (200, 201) and _bk6.get("endTime") == "20:00" and _bk6.get("durationMinutes") == 120, _bk6)
_bk6_id = _bk6["id"]
psql(f"UPDATE bookings SET \"endTime\"='' WHERE id='{_bk6_id}';")
s, _bl = call("GET", "/bookings", customer)
_brow = next((b for b in _bl if b.get("id") == _bk6_id), None)
check("I3 list heals a blank stored endTime (18:00 + 2h = 20:00, duration 120)",
      s == 200 and _brow and _brow.get("endTime") == "20:00" and _brow.get("durationMinutes") == 120 and _brow.get("endHour") == 20, _brow)
s, _bg = call("GET", f"/bookings/{_bk6_id}", customer)
check("I3 single read heals a blank stored endTime",
      s == 200 and _bg.get("endTime") == "20:00" and _bg.get("durationMinutes") == 120, _bg)
s, _mo = call("GET", "/my-orders", customer)
_mrow = next((b for b in _mo if b.get("id") == _bk6_id), None)
check("I3 my-orders heals a blank stored endTime",
      s == 200 and _mrow and _mrow.get("endTime") == "20:00" and _mrow.get("durationMinutes") == 120, _mrow)
s, _cf = pay_booking(_bk6, admin, customer)
check("I3 confirm-payment response carries the enriched end-time fields",
      s in (200, 201) and _cf.get("endTime") == "20:00" and _cf.get("durationMinutes") == 120 and _cf.get("endHour") == 20, _cf)
s, _av = call("GET", f"/resources/{field_res['id']}/availability?date={FIELD_DATE}")
check("I3 availability returns day 150 / night 200 + hasNightRate true",
      s == 200 and float(_av.get("dayPricePerUnit") or 0) == 150 and float(_av.get("nightPricePerUnit") or 0) == 200 and _av.get("hasNightRate") is True, _av)
s, _b = call("GET", f"/resources/{field_res['id']}/availability")
check("I3 availability without date is a clear 400", s == 400 and "YYYY-MM-DD" in str(_b.get("message", "")), _b)
s, _b = call("GET", f"/resources/{field_res['id']}/availability?date=not-a-date")
check("I3 availability with a malformed date is a clear 400", s == 400, _b)
s, _avd = call("GET", f"/resources/{doc_res['id']}/availability?date={DOC_DATE}")
check("I3 doctor availability: no night rate configured (hasNightRate false, day price present)",
      s == 200 and _avd.get("hasNightRate") is False and float(_avd.get("dayPricePerUnit") or 0) == 150, _avd)

# --- I4: vendor ticket creation — aliases, codes, vendor-owner references; never a 500 ---
_r6tk_tok, _r6tk_uid, _ = _mk_email_user("r6vendortk", "صاحب نشاط اختبار R6 تذاكر")
s, _r6tv = call("POST", "/vendors", _r6tk_tok, {"nameAr": "نشاط اختبار R6 — تذاكر", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345671", "lat": 30.751545, "lng": 31.457491})
_r6t_vid = _r6tv["id"]
s, _ap = call("POST", f"/vendors/{_r6t_vid}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
assert s in (200, 201), _ap
s, _tk1 = call("POST", "/tickets", _r6tk_tok, {"type": "general", "title": "استفسار من التاجر", "message": "تفاصيل الاستفسار"})
check("I4 vendor ticket with type=general + title/message aliases -> 201",
      s in (200, 201) and _tk1.get("status") == "new" and _tk1.get("type") == "other" and _tk1.get("subject") == "استفسار من التاجر" and _tk1.get("ticketNumber", "").startswith("TK-"), _tk1)
s, _tk2 = call("POST", "/tickets", _r6tk_tok, {"type": "bogus_type", "subject": "x", "description": "x"})
check("I4 unknown ticket type is a clear 400 (not a 500)",
      s == 400 and "نوع التذكرة لازم يكون واحدًا من الأنواع المعروفة" in str(_tk2.get("message", "")), _tk2)
s, _tk3 = call("POST", "/tickets", _r6tk_tok, {"type": "other", "subject": "تذكرة برقم حجز وهمي", "description": "x", "bookingId": "BK-XXXX"})
check("I4 BK- code as bookingId is a clear 404 (not a 500)",
      s == 404 and "BK-XXXX" in str(_tk3.get("message", "")), _tk3)
s, _tk4 = call("POST", "/tickets", _r6tk_tok, {"type": "other", "subject": "تذكرة بمعرف حجز غير صالح", "description": "x", "bookingId": "not-a-uuid"})
check("I4 non-UUID bookingId is a clear 400 (not a 500)", s == 400, _tk4)
s, _tk5 = call("POST", "/tickets", _r6tk_tok, {"type": "other", "description": "بلا موضوع"})
check("I4 ticket without subject/title is a clear 400",
      s == 400 and "الموضوع" in str(_tk5.get("message", "")), _tk5)
field_owner = login("01000000006", SEED_PW)
s, _tk6 = call("POST", "/tickets", field_owner, {"type": "booking_issue", "subject": "حجز في ملعبي فيه مشكلة", "description": "تفاصيل", "bookingCode": _bk6.get("bookingNumber")})
check("I4 field owner opens a ticket about a booking at HIS field by BK- code -> 201",
      s in (200, 201) and _tk6.get("bookingId") == _bk6_id, _tk6)
s, _tl = call("GET", "/tickets", admin)
check("I4 vendor ticket appears in the owner ticket list",
      s == 200 and any(t.get("id") == _tk1.get("id") for t in _tl), len(_tl) if isinstance(_tl, list) else _tl)

# --- I8: heavy reads stay fast (batched — the live 20-50 s was ~400 queries per call) ---
for _p in ["/vendors?withSubs=1", "/subscriptions/admin/subscribers", "/subscriptions/admin/dues", "/join-requests"]:
    _t0 = time.time()
    _s, _b = call("GET", _p, admin)
    _dt = time.time() - _t0
    check(f"I8 {_p} answers in under 5s (batched)",
          _s == 200 and _dt < 5.0, f"{_dt:.2f}s")
s, _subs = call("GET", "/subscriptions/admin/subscribers", admin)
_row = next((r for r in (_subs.get("subscribers") or []) if r.get("vendorId") == _r6_vid2), None)
s, _single = call("GET", f"/subscriptions/vendor/{_r6_vid2}", admin)
check("I8 batched subscribers row agrees with the single-vendor view (owed/standing/lifetime)",
      _row and _single and float(_row.get("owedAmount") or 0) == float(_single.get("owedAmount") or 0)
      and _row.get("status") == _single.get("standing")
      and float(_row.get("totalPaidLifetime") or 0) == float(_single.get("totalPaidLifetime") or 0), (_row, _single))

# ================= FIX ROUND 7 (N5/N7/N8/N2/N1) =================
_R7_DATE = (_cairo_today() + datetime.timedelta(days=_OFF + 7)).isoformat()

# --- N5: join-approval amountMonthly WINS over the category-tier planId ---
# The frontend approval form always sends BOTH (the typed amount + the
# category-tier planId from w4PlanForCategory). The old setVendorTerms
# preferred planId, so typing 500 for a sports vendor applied 600.
_r7_tok, _r7_uid, _r7_mail = _mk_email_user("r7vendor", "صاحب نشاط اختبار R7")
s, _r7v = call("POST", "/vendors", _r7_tok, {"nameAr": "ملعب اختبار ر7 — انضمام", "categoryId": _SPORT_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345672", "lat": 30.751545, "lng": 31.457491})
check("N5 sports join request created pending", s in (200, 201) and _r7v.get("status") == "pending", _r7v)
_r7_vid = _r7v["id"]
s, _plans = call("GET", "/subscriptions/plans", admin)
_sport_tier = next((p for p in _plans if (p.get("features") or {}).get("category") == "sports" and float(p.get("priceMonthly") or 0) == 600), None)
check("N5 sports tier plan (600) exists to reproduce the frontend's planId",
      s == 200 and _sport_tier is not None, _sport_tier)
s, _ap7 = call("POST", f"/vendors/{_r7_vid}/approve", admin,
               {"ownerId": _r7_uid, "amountMonthly": 500, "commissionPercent": 0, "planId": (_sport_tier or {}).get("id")})
# N5's purpose is the amount winning over the tier planId; the
# commission asserted here is 0 because 0% was typed (the D-8 gate
# that used to force 0% on booking-only vendors is gone since Ahmed's
# 2026-12-09 correction — the model is open for every vendor).
check("N5 approve with amountMonthly=500 + sports planId=600 applies 500 (not the tier), commission 0% (as typed)",
      s in (200, 201) and float((_ap7.get("vendor") or {}).get("subscriptionAmount") or 0) == 500
      and float((_ap7.get("vendor") or {}).get("commissionPercent") or 0) == 0
      and (_ap7.get("vendor") or {}).get("subscriptionStanding") == "owed", _ap7.get("vendor"))
s, _r7gv = call("GET", f"/vendors/{_r7_vid}", admin)
check("N5 fresh vendor read agrees: subscriptionAmount 500, commission 0% (as typed)",
      s == 200 and float(_r7gv.get("subscriptionAmount") or 0) == 500 and float(_r7gv.get("commissionPercent") or 0) == 0, _r7gv)
s, _r7vs = call("GET", f"/subscriptions/vendor/{_r7_vid}", admin)
check("N5 single-vendor subscription view agrees: amountMonthly 500, standing owed",
      s == 200 and float(_r7vs.get("amountMonthly") or 0) == 500 and _r7vs.get("standing") == "owed", _r7vs)
s, _r7subs = call("GET", "/subscriptions/admin/subscribers", admin)
_r7row = next((r for r in (_r7subs.get("subscribers") or []) if r.get("vendorId") == _r7_vid), None)
check("N5 subscribers row agrees: amount 500",
      s == 200 and _r7row is not None and float(_r7row.get("amount") or 0) == 500, _r7row)
s, _bad = call("PATCH", f"/vendors/{_r7_vid}/terms", admin, {"amountMonthly": -5})
check("N5 negative amountMonthly is a 400", s == 400, _bad)
s, _t7 = call("PATCH", f"/vendors/{_r7_vid}/terms", admin, {"amountMonthly": 500, "planId": (_sport_tier or {}).get("id")})
check("N5 PATCH terms with amountMonthly=500 + planId=600 still applies 500",
      s == 200 and float((_t7.get("vendor") or {}).get("subscriptionAmount") or 0) == 500, _t7)

# --- N7: deleting a paid ad REVERSES the ledger (policy reversed in fix round 9 —
# round 7 said deletion is not a refund and the ledger survived; the round-8 live
# re-check reversed it: ledger rows exist only while the campaign exists) ---
s, _rep0 = call("GET", "/ads/report", admin)
_r7_base = {k: float(_rep0.get(k) or 0) for k in ("revenuePaidTotal", "revenueAds", "approvedCampaignsRevenue", "paidCampaignsEver", "livePaidCampaigns", "paidCampaigns", "total")}
s, _ad7 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان مدفوع — اختبار ر7", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R7123456", "paymentMethod": "cash"})
check("N7 paid ad created pending (200 EGP)", s in (200, 201) and float(_ad7.get("paidAmount") or 0) == 200, _ad7)
_ad7_id = _ad7["id"]
s, _b = call("POST", f"/ads/{_ad7_id}/review", admin, {"status": "approved"})
check("N7 paid ad approved", s in (200, 201) and _b.get("status") == "approved", _b)
s, _rep1 = call("GET", "/ads/report", admin)
check("N7 report while live: ledger +200 AND live approved-campaign revenue +200",
      s == 200 and float(_rep1.get("revenuePaidTotal") or 0) == _r7_base["revenuePaidTotal"] + 200
      and float(_rep1.get("approvedCampaignsRevenue") or 0) == _r7_base["approvedCampaignsRevenue"] + 200
      and float(_rep1.get("livePaidCampaigns") or 0) == _r7_base["livePaidCampaigns"] + 1, _rep1)
s, _b = call("DELETE", f"/ads/{_ad7_id}", admin)
check("N7 paid ad deleted by owner", s == 200 and _b.get("deleted") is True, _b)
s, _rep2 = call("GET", "/ads/report", admin)
check("N7 report after delete: ledger revenue is REVERSED (back to base, not kept)",
      s == 200 and float(_rep2.get("revenuePaidTotal") or 0) == _r7_base["revenuePaidTotal"]
      and float(_rep2.get("paidCampaignsEver") or 0) == _r7_base["paidCampaignsEver"], _rep2)
check("N7 report after delete: live-campaign fields read 0 (no campaigns left)",
      s == 200 and float(_rep2.get("approvedCampaignsRevenue") or 0) == _r7_base["approvedCampaignsRevenue"]
      and float(_rep2.get("livePaidCampaigns") or 0) == _r7_base["livePaidCampaigns"]
      and float(_rep2.get("revenueAds") or 0) == _r7_base["revenueAds"]
      and float(_rep2.get("paidCampaigns") or 0) == _r7_base["paidCampaigns"]
      and float(_rep2.get("total") or 0) == _r7_base["total"], _rep2)

# --- N8: booking prepaid at confirmation — customer marks the transfer, receipt reads paid ---
_r7c_tok, _r7c_uid, _r7c_mail = _mk_email_user("r7cust", "عميل اختبار ر7")
s, _bk7 = call("POST", "/bookings", _r7c_tok, {
    "resourceId": field_res["id"], "date": _R7_DATE, "startTime": "16:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("N8 field booking created with Vodafone Cash (prepaid, awaiting)",
      s in (200, 201) and _bk7.get("status") == "awaiting_payment_confirmation"
      and _bk7.get("paymentStatus") == "awaiting_payment_confirmation"
      and float(_bk7.get("totalPrice") or 0) == 150, _bk7)
_bk7_id = _bk7["id"]
s, _b = call("POST", f"/bookings/{_bk7_id}/mark-paid", vendor)
check("N8 a stranger (not the booking owner) cannot mark it paid", s == 403, _b)
# R15 (R-30): mark-paid carries the receipt number and records it.
_r7_rn = _r15_receipt()
s, _mp = call("POST", f"/bookings/{_bk7_id}/mark-paid", _r7c_tok, {"receiptNumber": _r7_rn})
check("R35 S9-D12 owner marks the transfer done -> paymentStatus receipt_submitted (NOT paid), status still awaiting vendor confirmation, no paidAt yet",
      s in (200, 201) and _mp.get("paymentStatus") == "receipt_submitted"
      and _mp.get("status") == "awaiting_payment_confirmation" and not _mp.get("paidAt"), _mp)
s, _mp2 = call("POST", f"/bookings/{_bk7_id}/mark-paid", _r7c_tok, {"receiptNumber": _r7_rn})
check("R35 S9-D12 mark-paid is idempotent (second call still 200 + receipt_submitted)", s in (200, 201) and _mp2.get("paymentStatus") == "receipt_submitted", _mp2)
s, _bk7r = call("GET", f"/bookings/{_bk7_id}", _r7c_tok)
check("R35 S9-D12 receipt read: paymentStatus reads receipt_submitted after the declaration",
      s == 200 and _bk7r.get("paymentStatus") == "receipt_submitted", _bk7r)
check("R15 N8 mark-paid saved the receipt number as the pending receipt",
      s == 200 and _bk7r.get("receiptNumber") == _r7_rn and _bk7r.get("receiptStatus") == "pending", _bk7r)
_field_owner = login("01000000006", SEED_PW)
s, _cf7 = call("POST", f"/bookings/{_bk7_id}/confirm-payment", _field_owner)
check("N8 vendor confirms receipt -> booking confirmed, still paid",
      s in (200, 201) and _cf7.get("status") == "confirmed" and _cf7.get("paymentStatus") == "paid", _cf7)

# --- N2: after re-activation every subscription standing agrees (ledger, not the stale row) ---
s, _off7 = call("PATCH", f"/vendors/{_r7_vid}/active", admin, {"active": False})
check("N2 toggle OFF suspends the business", s == 200 and _off7.get("status") == "suspended", _off7)
s, _det7a = call("GET", f"/admin/users/{_r7_uid}/details", admin)
_det7a_sub = next((v.get("subscription") for v in (_det7a.get("vendors") or []) if v.get("id") == _r7_vid), None) if s == 200 else None
check("N2 directory detail while suspended: ledger status suspended (row agrees)",
      s == 200 and _det7a_sub and _det7a_sub.get("status") == "suspended" and _det7a_sub.get("subscriptionRowStatus") == "suspended", _det7a_sub)
s, _on7 = call("PATCH", f"/vendors/{_r7_vid}/active", admin, {"active": True})
check("N2 toggle ON re-activates the business", s == 200 and _on7.get("status") == "approved", _on7)
s, _vs7 = call("GET", f"/subscriptions/vendor/{_r7_vid}", admin)
check("N2 single-vendor view after re-activation: standing owed (NOT suspended)",
      s == 200 and _vs7.get("standing") == "owed" and _vs7.get("status") == "owed", _vs7)
s, _det7b = call("GET", f"/admin/users/{_r7_uid}/details", admin)
_det7b_sub = next((v.get("subscription") for v in (_det7b.get("vendors") or []) if v.get("id") == _r7_vid), None) if s == 200 else None
check("N2 directory detail after re-activation: ledger status owed, row status active (no stale suspended)",
      s == 200 and _det7b_sub and _det7b_sub.get("status") == "owed" and _det7b_sub.get("subscriptionRowStatus") == "active", _det7b_sub)
s, _vl7 = call("GET", "/vendors?withSubs=1", admin)
_v7row = next((v for v in _vl7 if v.get("id") == _r7_vid), None) if s == 200 else None
check("N2 vendors?withSubs=1 after re-activation: subscriptionStatus + standing both owed",
      s == 200 and _v7row and _v7row.get("subscriptionStatus") == "owed" and _v7row.get("subscriptionStanding") == "owed", _v7row)
# The reactivate endpoint must clear the row too (payment suspension, not a toggle-off).
s, _sp7 = call("POST", f"/subscriptions/vendor/{_r7_vid}/suspend", admin)
check("N2 payment suspension sets the vendor suspended", s in (200, 201) and _sp7.get("status") == "suspended", _sp7)
s, _re7 = call("POST", f"/subscriptions/vendor/{_r7_vid}/reactivate", admin)
check("N2 reactivate endpoint clears the payment suspension", s in (200, 201) and _re7.get("vendor", {}).get("status") == "approved", _re7)
s, _det7c = call("GET", f"/admin/users/{_r7_uid}/details", admin)
_det7c_sub = next((v.get("subscription") for v in (_det7c.get("vendors") or []) if v.get("id") == _r7_vid), None) if s == 200 else None
check("N2 directory detail after reactivate: ledger grace, row grace (R43: reactivation grants 7-day grace)",
      s == 200 and _det7c_sub and _det7c_sub.get("status") == "grace" and _det7c_sub.get("subscriptionRowStatus") == "grace", _det7c_sub)

# --- N1: the plain vendor list never leaks the raw row status as the standing ---
s, _vl_plain = call("GET", "/vendors", admin)
check("N1 plain GET /vendors carries the ledger standing (never the raw 'active' row status)",
      s == 200 and all(v.get("subscriptionStatus") != "active" for v in _vl_plain)
      and all(v.get("subscriptionStatus") in ("paid", "owed", "grace", "suspended", "none", None) for v in _vl_plain), len(_vl_plain) if s == 200 else _vl_plain)
_v7plain = next((v for v in _vl_plain if v.get("id") == _r7_vid), None) if s == 200 else None
check("N1 plain list and withSubs list agree for the same vendor (grace, amount 500)",
      s == 200 and _v7plain and _v7plain.get("subscriptionStatus") == "grace"
      and float(_v7plain.get("subscriptionAmount") or 0) == 500
      and _v7plain.get("subscriptionStanding") == "grace", _v7plain)

# --- ROUND 6 cleanup (test fixtures only; seeded demo data untouched) ---
for _vid in (_r6_vid2, _r6t_vid, _r7_vid):
    s, _b = call("DELETE", f"/vendors/{_vid}", admin)
    check("R6 fixture vendors cleaned up", s == 200 and _b.get("deleted") is True, _b)
for _bid in (_bk6_id, _bk7_id):
    s, _b = call("DELETE", f"/bookings/{_bid}", admin)
    check("R6 fixture bookings cleaned up", s in (200, 404), _b)
for _tid in (_tk1.get("id"), _tk6.get("id")):
    s, _b = call("DELETE", f"/tickets/{_tid}", admin)
    check("R6 fixture tickets cleaned up", s in (200, 404), _b)
for _uid in (_r6_uid, _r6tk_uid, _r7_uid, _r7c_uid):
    s, _b = delete_user_previewed(_uid, admin)
    check("R6 fixture users cleaned up", s == 200 and _b.get("deleted") is True, _b)

# --- ROUND 8: jobs board, drugs search, ratings honesty, hall deposit,
# --- doctor fees/hours, ported products, bookings productId, mark-paid +
# --- /payments/mine, D5 regressions ---
_R8D1 = (_cairo_today() + datetime.timedelta(days=_OFF + 10)).isoformat()
_R8D2 = (_cairo_today() + datetime.timedelta(days=_OFF + 11)).isoformat()
s, _vl8 = call("GET", "/vendors")
_v8 = lambda frag: next((v for v in _vl8 if frag in v["nameAr"]), None)
_shp2 = _v8("العطور الملكية"); _shp1 = _v8("مول ديرب")
_car1 = _v8("معرض النور"); _car2 = _v8("مركز الأمان")
_edu1 = _v8("مركز التفوق"); _edu2 = _v8("براعم المستقبل")
_hsv1 = _v8("أبو يوسف"); _hsv2 = _v8("اللمسة للنظافة")
_doc1v = _v8("د. أحمد سامي"); _doc2v = _v8("مركز النور الطبي"); _clinicv = _v8("د. أحمد — أطفال")
_fieldv = _v8("ملعب النجوم")

# --- jobs board ---
s, _jobs = call("GET", "/jobs")
_seed_titles = {"محاسب مالي", "شيف مشويات", "مسؤول توصيل مبيعات مواد غذائية", "مدرس لغة إنجليزية"}
check("R8 jobs: the 4 seeded jobs are listed (public, no token)",
      s == 200 and _seed_titles <= {j.get("title") for j in _jobs}
      and all(sum(1 for j in _jobs if j.get("title") == t) == 1 for t in _seed_titles),
      f"count={len(_jobs)}" if s == 200 else _jobs)
_job1 = next((j for j in _jobs if j.get("title") == "محاسب مالي"), None)
check("R8 job1 shape: company/salary/spec from JOBS_SEED",
      _job1 and _job1.get("companyName") == "شركة النخبة للتوظيف"
      and _job1.get("salaryText") == "6000 جنيه" and _job1.get("specialization") == "محاسبة"
      and _job1.get("location") == "ديرب نجم", _job1)
s, _jobs_f = call("GET", "/jobs?specialization=محاسبة")
check("R8 jobs filter by specialization", s == 200 and len(_jobs_f) == 1 and _jobs_f[0].get("title") == "محاسب مالي", _jobs_f)
s, _jobs_q = call("GET", "/jobs?q=شيف")
check("R8 jobs free-text search", s == 200 and any(j.get("title") == "شيف مشويات" for j in _jobs_q), _jobs_q)
_r8_job_title = f"فني صيانة تجريبي {_OFF}-{int(time.time())}"
s, _job_new = call("POST", "/jobs", vendor, {"vendorId": rest["id"], "title": _r8_job_title,
    "location": "ديرب نجم", "salaryText": "4500 جنيه", "specialization": "صيانة", "description": "وظيفة تجريبية للجولة 8."})
check("R8 vendor posts a job (company defaults to vendor name)",
      s in (200, 201) and _job_new.get("companyName") == rest["nameAr"] and _job_new.get("title") == _r8_job_title, _job_new)
s, _b = call("POST", "/jobs", customer, {"vendorId": rest["id"], "title": "وظيفة ممنوعة", "specialization": "x"})
check("R8 customer cannot post a job (403)", s == 403, f"got {s}")
s, _app = call("POST", f"/jobs/{_job_new['id']}/apply", customer, {"name": "متقدم تجريبي", "phone": "01000000003", "notes": "خبرة سنة."})
check("R8 apply to a job -> 201", s in (200, 201) and _app.get("jobTitle") == _r8_job_title, _app)
s, _b = call("POST", f"/jobs/{_job_new['id']}/apply", customer, {"name": "متقدم تجريبي", "phone": "01000000003"})
check("R8 duplicate application -> 409", s == 409, _b)
s, _mine = call("GET", "/jobs/applications/mine", customer)
check("R8 my applications lists the application",
      s == 200 and any(a.get("jobId") == _job_new["id"] for a in _mine), _mine)
s, _b = call("POST", "/jobs/00000000-0000-0000-0000-000000000000/apply", customer, {"name": "x", "phone": "01000000003"})
check("R8 apply to missing job -> 404", s == 404, f"got {s}")
_r8_seeker = f"باحث تجريبي {_OFF}-{int(time.time())}"
s, _sk = call("POST", "/jobs/seekers", customer, {"name": _r8_seeker, "title": "محاسب", "specialization": "محاسبة", "experience": "سنتان"})
check("R8 seeker profile created", s in (200, 201) and _sk.get("name") == _r8_seeker, _sk)
s, _sks = call("GET", "/jobs/seekers")
check("R8 seekers list is public and contains the profile",
      s == 200 and any(x.get("name") == _r8_seeker for x in _sks), len(_sks) if s == 200 else _sks)
s, _sks_f = call("GET", "/jobs/seekers?specialization=محاسبة")
check("R8 seekers filter by specialization", s == 200 and any(x.get("name") == _r8_seeker for x in _sks_f), _sks_f)

# --- drugs search ---
s, _dr = call("GET", "/drugs?q=باراسيتامول")
check("R8 drugs search finds paracetamol at صيدلية الشفاء, in stock, 35",
      s == 200 and len(_dr) == 1 and _dr[0].get("pharmacyName") == "صيدلية الشفاء"
      and float(_dr[0].get("price")) == 35 and _dr[0].get("inStock") is True, _dr)
s, _dr = call("GET", "/drugs?q=أموكسيسيلين")
check("R8 unavailable drug still listed with inStock false",
      s == 200 and len(_dr) == 1 and _dr[0].get("inStock") is False, _dr)
s, _dr = call("GET", "/drugs")
check("R8 drugs with empty q returns pharmacy products (>=8, all with a pharmacy)",
      s == 200 and len(_dr) >= 8 and all(d.get("pharmacyName") for d in _dr), len(_dr) if s == 200 else _dr)
s, _dr = call("GET", "/drugs?q=فيتامين")
check("R8 drugs search across both pharmacies",
      s == 200 and {"صيدلية الشفاء", "صيدلية الحياة"} <= {d.get("pharmacyName") for d in _dr}, _dr)

# --- ratings honesty ---
check("R8 vendor list: ratingAvg is null for every zero-review vendor",
      isinstance(_vl8, list) and len(_vl8) > 0
      and all(v.get("ratingAvg") is None for v in _vl8 if v.get("ratingCount") == 0)
      and all(v.get("ratingCount") == 0 for v in _vl8), len(_vl8) if isinstance(_vl8, list) else _vl8)
s, _rv = call("GET", f"/vendors/{rest['id']}")
check("R8 single vendor: ratingAvg null with ratingCount 0",
      s == 200 and _rv.get("ratingAvg") is None and _rv.get("ratingCount") == 0, _rv)
s, _badge8 = call("GET", f"/badges/vendors/{rest['id']}", admin)
check("R8 ops verification avgRating is null with zero reviews",
      s == 200 and _badge8.get("verification", {}).get("avgRating") is None, _badge8.get("verification"))

# --- events hall deposit vs total ---
s, _halls = call("GET", "/resources?type=hall")
_hall = _halls[0] if s == 200 and _halls else {}
check("R8 hall total is 10000 with deposit 3000 (30%), policy states the total",
      s == 200 and float(_hall.get("pricePerUnit")) == 10000 and float(_hall.get("depositAmount")) == 3000
      and "10000" in (_hall.get("depositRefundPolicy") or ""), _hall)

# --- doctors data ---
def _res_for(vendor_id, rtype="doctor"):
    s2, rows = call("GET", f"/resources?vendorId={vendor_id}&type={rtype}")
    return rows[0] if s2 == 200 and rows else {}
_d1 = _res_for(_doc1v["id"]); _d2 = _res_for(_doc2v["id"]); _dc = _res_for(_clinicv["id"])
check("R8 doctor b-doc1: fee 200, hours 17:00-22:00",
      float(_d1.get("pricePerUnit")) == 200 and (_d1.get("workingHours") or {}).get("from") == "17:00"
      and (_d1.get("workingHours") or {}).get("to") == "22:00", _d1)
check("R8 doctor b-doc2: fee 150, hours 09:00-23:00",
      float(_d2.get("pricePerUnit")) == 150 and (_d2.get("workingHours") or {}).get("from") == "09:00"
      and (_d2.get("workingHours") or {}).get("to") == "23:00", _d2)
check("R8 kids clinic resource UNCHANGED: fee 150, hours 09:00-17:00",
      float(_dc.get("pricePerUnit")) == 150 and (_dc.get("workingHours") or {}).get("from") == "09:00"
      and (_dc.get("workingHours") or {}).get("to") == "17:00", _dc)
check("R8 doctor vendors carry description + hours (clinic filled)",
      _doc1v.get("description") and _doc1v.get("hours") == "5 مساءً — 10 مساءً"
      and _doc2v.get("hours") == "9 صباحًا — 11 مساءً"
      and _clinicv.get("description") and _clinicv.get("hours"), _clinicv)

# --- ported products (shop / vehicles / courses / services) ---
def _prods(vendor):
    s2, rows = call("GET", f"/vendors/{vendor['id']}/products")
    return rows if s2 == 200 else []
def _has(rows, name, price=None):
    return any(p.get("nameAr") == name and (price is None or float(p.get("price")) == price) for p in rows)
_p_shp2 = _prods(_shp2); _p_shp1 = _prods(_shp1)
check("R8 shop b-shp2 (perfumes): 5 products incl. عود ملكي",
      len(_p_shp2) >= 5 and _has(_p_shp2, "عود ملكي شرقي (30 مل)", 450)
      and _has(_p_shp2, "مسك الطهارة (12 مل)", 120), len(_p_shp2))
check("R8 shop b-shp1 (general goods): 5 products incl. شنطة يد",
      len(_p_shp1) >= 5 and _has(_p_shp1, "شنطة يد جلد طبيعي", 480)
      and _has(_p_shp1, "ساعة يد كلاسيكية", 750), len(_p_shp1))
_p_car1 = _prods(_car1); _p_car2 = _prods(_car2)
check("R8 vehicles: Elantra 720000 + Optra 890000 + Cerato 560000 on b-car1",
      _has(_p_car1, "هيونداي إلنترا 2019", 720000)
      and _has(_p_car1, "شيفروليه أوبترا 2025", 890000)
      and _has(_p_car1, "كيا سيراتو 2016", 560000), len(_p_car1))
check("R8 car maintenance + battery on b-car2 (exact frontend prices)",
      _has(_p_car2, "صيانة سيارات — ميكانيكا (كشف مبدئي)", 150)
      and _has(_p_car2, "صيانة سيارات — كهرباء سيارات (كشف مبدئي)", 120)
      and _has(_p_car2, "صيانة سيارات — غسيل وتلميع", 80)
      and _has(_p_car2, "صيانة سيارات — إطارات وبطاريات", 100)
      and _has(_p_car2, "بطارية سيارة 70 أمبير (جديدة بضمان)", 3200), len(_p_car2))
_p_edu1 = _prods(_edu1); _p_edu2 = _prods(_edu2)
check("R8 courses on b-edu1 (subject + teacher, exact prices)",
      _has(_p_edu1, "رياضيات — أ. محمد الشريف", 100)
      and _has(_p_edu1, "لغة إنجليزية — أ. سارة نبيل", 80)
      and _has(_p_edu1, "فيزياء — مجموعة الفيزياء — مركز التفوق", 120)
      and _has(_p_edu1, "تدريب مهني — دورة صيانة الموبايلات (تدريب مهني)", 800), len(_p_edu1))
check("R8 nursery course on b-edu2 (frontend biz kept)",
      _has(_p_edu2, "تأسيس أطفال — حضانة براعم المستقبل — يوم تعريفي", 50), len(_p_edu2))
_p_hsv1 = _prods(_hsv1); _p_hsv2 = _prods(_hsv2)
check("R8 home services: 9 on b-hsv1 (plumbing/electric/carpentry/appliances)",
      len(_p_hsv1) >= 9 and _has(_p_hsv1, "محمود السباك", 200)
      and _has(_p_hsv1, "م. سامح — كهربائي معتمد", 180), len(_p_hsv1))
check("R8 home services: 12 on b-hsv2 (paint/AC/cleaning/pest/moving/gardens)",
      len(_p_hsv2) >= 12 and _has(_p_hsv2, "النور لنقل الأثاث", 800)
      and _has(_p_hsv2, "شركة اللمسة للنظافة", 450), len(_p_hsv2))

# --- round-8b: no user-visible trial wording / invented ratings ---
# The frontend sweep rule requires ZERO «تجريبي» in guest renders and no
# invented «التقييم: X/5» in product descriptions. Covers the whole
# catalog (GET /products, all rows) and every vendor (withSubs list).
_s, _allp = call("GET", "/products")
_sv, _allv = call("GET", "/vendors?withSubs=1")
_badp = [p.get("nameAr") for p in (_allp if isinstance(_allp, list) else [])
         if "تجريبي" in (p.get("nameAr") or "") or "تجريبي" in (p.get("description") or "")]
_badr = [p.get("nameAr") for p in (_allp if isinstance(_allp, list) else [])
         if "التقييم:" in (p.get("description") or "")]
_badv = [v.get("nameAr") for v in (_allv if isinstance(_allv, list) else [])
         if "تجريبي" in (v.get("nameAr") or "") or "تجريبي" in (v.get("description") or "")]
check("R8b no trial wording in any product nameAr/description",
      _s == 200 and isinstance(_allp, list) and len(_allp) > 0 and not _badp, _badp)
check("R8b no invented rating in any product description",
      _s == 200 and not _badr, _badr)
check("R8b no trial wording in any vendor nameAr/description",
      _sv == 200 and isinstance(_allv, list) and len(_allv) > 0 and not _badv, _badv)
check("R8b home-service descriptions keep type + ETA, no rating",
      any((p.get("description") or "").startswith("خدمة منزلية — حدائق — الوصول: اليوم.")
          for p in _allp) if isinstance(_allp, list) else False, "")

# --- round-8c: no «تجريبي» in any user display name ---
# The 5 seed users carried «تجريبي» in fullName («مستخدم تجريبي»,
# «مسؤول توصيل تجريبي», «صاحب نشاط تجريبي 2/3/4») and those names render
# in the owner panel (directory, delete dialogs). GET /admin/users exposes
# every fullName; the vendors list exposes the 3 vendor owners' names.
_su, _allu = call("GET", "/admin/users", admin)
_badu = [u.get("fullName") for u in (_allu if isinstance(_allu, list) else [])
         if "تجريبي" in (u.get("fullName") or "")]
_badvn = [v.get("ownerName") for v in (_allv if isinstance(_allv, list) else [])
          if "تجريبي" in (v.get("ownerName") or "")]
check("R8c no trial wording in any user fullName",
      _su == 200 and isinstance(_allu, list) and len(_allu) > 0 and not _badu, _badu)
check("R8c no trial wording in any vendor ownerName",
      _sv == 200 and not _badvn, _badvn)

# --- bookings: optional productId ---
# NOTE: the shared `customer` is promoted to vendor mid-suite (line ~475),
# and a vendor-role caller cannot single-read another vendor's booking —
# so the productId booking + read use a FRESH per-run customer (same
# register-email pattern as the promotion probe), keeping this check
# re-runnable against a dirty DB.
R8_MAIL = f"r8book{int(time.time())}@example.com"
s, _r8reg = call("POST", "/auth/register-email", body={"fullName": "عميل الجولة رقم ثمانية", "email": R8_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
assert s in (200, 201) and _r8reg.get("sent") is True, f"R8 register -> {s} {_r8reg}"
s, _r8ver = call("POST", "/auth/verify-email", body={"email": R8_MAIL, "code": get_code(R8_MAIL)})
assert s in (200, 201) and _r8ver.get("token"), f"R8 verify -> {s} {_r8ver}"
r8_token = _r8ver["token"]
_field_prod = next((p for p in _prods(_fieldv) if p.get("nameAr") == "حجز ملعب خماسي — ساعة"), None)
_field_prod_night = next((p for p in _prods(_fieldv) if p.get("nameAr") == "حجز ملعب خماسي — ساعة ليلية"), None)
# R35 (D7): a productId must price the slot period it covers — a day
# product cannot price night hours (old test expected 150x2=300 at
# 20:00; that bypass is the defect). Night product at 20:00 2h = 400.
s, _bk8 = call("POST", "/bookings", r8_token, {
    "resourceId": field_res["id"], "date": _R8D1, "startTime": "20:00",
    "hoursCount": 2, "paymentMethod": "vodafone_cash", "productId": _field_prod_night["id"],
})
check("R35 D7 booking with night productId at night: 200x2=400",
      s in (200, 201) and float(_bk8.get("totalPrice")) == 400
      and _bk8.get("productId") == _field_prod_night["id"]
      and _bk8.get("productName") == "حجز ملعب خماسي — ساعة ليلية", _bk8)
s, _bk8d = call("POST", "/bookings", r8_token, {
    "resourceId": field_res["id"], "date": _R8D1, "startTime": "20:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash", "productId": _field_prod["id"],
})
check("R35 D7 day product at a night hour -> 400 (period mismatch)", s == 400, _bk8d)
s, _b = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _R8D1, "startTime": "21:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash", "productId": p1["id"],
})
check("R8 booking with another vendor's product -> 400", s == 400, _b)
s, _bk8g = call("GET", f"/bookings/{_bk8['id']}", r8_token)
check("R8 booking read carries productId + productName",
      s == 200 and _bk8g.get("productId") == _field_prod_night["id"]
      and _bk8g.get("productName") == "حجز ملعب خماسي — ساعة ليلية", _bk8g)

# --- mark-paid + /payments/mine (D3/N8) ---
s, _bk8p = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _R8D2, "startTime": "19:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
assert s in (200, 201), f"R8 payment booking -> {s} {_bk8p}"
s, _mp8 = call("POST", f"/bookings/{_bk8p['id']}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
check("R35 S9-D12 mark-paid records the pending receipt, paymentStatus receipt_submitted, NO paidAt yet",
      s in (200, 201) and _mp8.get("paymentStatus") == "receipt_submitted" and not _mp8.get("paidAt")
      and _mp8.get("receiptStatus") == "pending"
      and _mp8.get("paymentMethod") == "vodafone_cash", _mp8)
s, _pay8pre = call("GET", "/payments/mine", customer)
check("R35 S9-D12 /payments/mine does NOT show the merely-declared booking",
      s == 200 and not any(p.get("kind") == "booking" and p.get("code") == _bk8p.get("bookingNumber") for p in _pay8pre), _pay8pre)
s, _cf8 = call("POST", f"/bookings/{_bk8p['id']}/confirm-payment", _field_owner)
check("R35 S9-D12 vendor confirms receipt -> confirmed + paid + paidAt stamped",
      s in (200, 201) and _cf8.get("status") == "confirmed" and _cf8.get("paymentStatus") == "paid" and _cf8.get("paidAt"), _cf8)
s, _pay8 = call("GET", "/payments/mine", customer)
check("R8 /payments/mine shows the paid booking operation",
      s == 200 and any(p.get("kind") == "booking" and p.get("code") == _bk8p.get("bookingNumber")
                      and float(p.get("amount")) == 200 and p.get("method") == "vodafone_cash"
                      and p.get("date") for p in _pay8), _pay8)
check("R8 /payments/mine also shows the earlier paid order",
      s == 200 and any(p.get("kind") == "order" and p.get("code") == order.get("orderNumber")
                      and float(p.get("amount")) == 240 and float(p.get("cashOnDeliveryFee")) == 15
                      for p in _pay8), _pay8)
s, _pay8v = call("GET", "/payments/mine", vendor)
check("R8 /payments/mine is scoped to the caller (vendor has no paid rows here)",
      s == 200 and isinstance(_pay8v, list) and all(p.get("code") != _bk8p.get("bookingNumber") for p in _pay8v), _pay8v)

# R36 (D-48): the seeded home-services vendor has no registered payment
# details, so a vodafone_cash service booking 400s. Register an explicit
# wallet first, as the vendor's real owner (01000000011) — same as the
# jest spec's registerServiceVendorWallet.
_r36_hsv_owner = login("01000000011", SEED_PW)
s, _r36_pd = call("PATCH", f"/vendors/{_hsv1['id']}/payment-details", _r36_hsv_owner, {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
assert s == 200, f"R36 hsv wallet -> {s} {_r36_pd}"

# --- R8 service bookings: POST /bookings/service (priced product, no resource) ---
# adv6-backup P1-5: cap inside the 90-day salon/service horizon
# (_OFF up to 90 made this +102 and success bookings flaked 400).
_R8D3 = (_cairo_today() + datetime.timedelta(days=min(_OFF + 12, 80))).isoformat()
_svc_prod = next((p for p in _prods(_hsv1) if p.get("nameAr") == "محمود السباك"), None)
s, _svc1 = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _R8D3,
    "timeSlot": "morning", "paymentMethod": "vodafone_cash", "notes": "تسريب في الحمام.",
})
check("R8 service booking created from product (200, morning 09:00-10:00, prepaid awaiting)",
      s in (200, 201) and float(_svc1.get("totalPrice")) == 200
      and _svc1.get("startTime") == "09:00" and _svc1.get("endTime") == "10:00"
      and _svc1.get("status") == "awaiting_payment_confirmation"
      and _svc1.get("paymentStatus") == "awaiting_payment_confirmation"
      and _svc1.get("productName") == "محمود السباك"
      and _svc1.get("vendorName") == "أبو يوسف — كهرباء وصيانة"
      and _svc1.get("resourceId") is None and _svc1.get("vendorId") == _hsv1["id"], _svc1)
s, _b = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "date": _R8D3, "timeSlot": "morning", "paymentMethod": "vodafone_cash",
})
check("R8 service booking without productId -> 400", s == 400, _b)
s, _b = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "productId": p1["id"], "date": _R8D3, "timeSlot": "morning", "paymentMethod": "vodafone_cash",
})
check("R8 service booking with another vendor's product -> 400", s == 400, _b)
s, _b = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _R8D3, "timeSlot": "midnight", "paymentMethod": "vodafone_cash",
})
check("R8 service booking with bad timeSlot -> 400", s == 400, _b)
s, _b = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _R8D3, "timeSlot": "morning", "paymentMethod": "cash_on_delivery",
})
check("R8 service booking COD rejected (prepaid only)", s == 400, _b)
s, _b = call("POST", "/bookings/service", r8_token, {
    "vendorId": "00000000-0000-0000-0000-000000000000", "productId": _svc_prod["id"], "date": _R8D3, "timeSlot": "morning", "paymentMethod": "vodafone_cash",
})
check("R8 service booking with missing vendor -> 404", s == 404, _b)
s, _svc2 = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _R8D3,
    "timeSlot": "16:30", "paymentMethod": "vodafone_cash",
})
check("R8 service booking with HH:MM timeSlot (16:30-17:30)",
      s in (200, 201) and _svc2.get("startTime") == "16:30" and _svc2.get("endTime") == "17:30", _svc2)
s, _smp = call("POST", f"/bookings/{_svc1['id']}/mark-paid", r8_token, {"receiptNumber": _r15_receipt()})
check("R35 S9-D12 service booking mark-paid -> receipt_submitted + pending receipt (paid only after vendor confirm)",
      s in (200, 201) and _smp.get("paymentStatus") == "receipt_submitted" and not _smp.get("paidAt")
      and _smp.get("receiptStatus") == "pending"
      and _smp.get("productName") == "محمود السباك", _smp)
s, _scf = call("POST", f"/bookings/{_svc1['id']}/confirm-payment", admin)
check("R8 service booking vendor confirm (admin) -> confirmed + paid",
      s in (200, 201) and _scf.get("status") == "confirmed" and _scf.get("paymentStatus") == "paid", _scf)
s, _sbk = call("GET", "/bookings", r8_token)
check("R8 service booking visible in the customer's حجوزاتي (GET /bookings)",
      s == 200 and any(b.get("id") == _svc1["id"] for b in _sbk), len(_sbk) if s == 200 else _sbk)
hsv_owner = login("01000000011", SEED_PW)
s, _sbkv = call("GET", "/bookings", hsv_owner)
check("R8 service booking visible in the vendor's bookings list (vendorId path)",
      s == 200 and any(b.get("id") == _svc1["id"] for b in _sbkv), len(_sbkv) if s == 200 else _sbkv)
s, _smo = call("GET", "/my-orders", r8_token)
_smorow = next((b for b in _smo if b.get("id") == _svc1["id"]), None) if s == 200 else None
check("R8 service booking in /my-orders with vendor name + resourceType service",
      s == 200 and _smorow and _smorow.get("vendorName") == "أبو يوسف — كهرباء وصيانة"
      and _smorow.get("resourceType") == "service" and _smorow.get("productName") == "محمود السباك", _smorow)
s, _spay = call("GET", "/payments/mine", r8_token)
check("R8 service booking in /payments/mine after mark-paid (200, vodafone_cash)",
      s == 200 and any(p.get("kind") == "booking" and p.get("code") == _svc1.get("bookingNumber")
                      and float(p.get("amount")) == 200 for p in _spay), _spay)

# --- D5 regressions: error shape + burst reads ---
s, _nf = call("GET", "/vendors/00000000-0000-0000-0000-000000000000")
check("D5 unknown vendor still 404 with a JSON body", s == 404 and "statusCode" in _nf, _nf)
_burst_ok = True
for _i in range(10):
    _s, _b = call("GET", "/vendors")
    if _s != 200:
        _burst_ok = False
        break
check("D5 burst of 10 vendor-list reads all return 200 (pool does not stall)", _burst_ok, "")

# ================= FIX ROUND 9 — 2026-11-28 (N7 ad-ledger reversal + heal, D1 delete timings, booking customerName) =================
# N7 (a) — create a paid ad (200) -> approve -> ledger +200/+1 -> delete -> ledger drops back
s, _r9rep0 = call("GET", "/ads/report", admin)
_r9p0 = float((_r9rep0 or {}).get("revenuePaidTotal", 0))
_r9c0 = int((_r9rep0 or {}).get("paidCampaignsEver", 0))
s, _r9ad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R9 مدفوع", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R9123456", "paymentMethod": "cash"})
check("R9 N7 paid ad created (200)", s in (200, 201) and _r9ad.get("id"), _r9ad)
s, _b = call("POST", f"/ads/{_r9ad['id']}/review", admin, {"status": "approved"})
check("R9 N7 paid ad approved", s in (200, 201) and _b.get("status") == "approved", _b)
s, _r9rep1 = call("GET", "/ads/report", admin)
check("R9 N7 approved paid ad adds +200/+1 to the ledger",
      s == 200 and abs(float(_r9rep1.get("revenuePaidTotal", 0)) - _r9p0 - 200) < 0.01
      and int(_r9rep1.get("paidCampaignsEver", 0)) == _r9c0 + 1, _r9rep1)
s, _b = call("DELETE", f"/ads/{_r9ad['id']}", admin)
check("R9 N7 owner deletes the paid ad (ledger reversal reported)",
      s == 200 and _b.get("deleted") is True and _b.get("ledgerReversed") == 1
      and abs(float(_b.get("reversedAmount", 0)) - 200) < 0.01, _b)
s, _r9rep2 = call("GET", "/ads/report", admin)
check("R9 N7 ledger totals drop back after delete (revenuePaidTotal / paidCampaignsEver)",
      s == 200 and abs(float(_r9rep2.get("revenuePaidTotal", 0)) - _r9p0) < 0.01
      and int(_r9rep2.get("paidCampaignsEver", 0)) == _r9c0, _r9rep2)

# N7 (b) — orphan ledger rows (adId campaign gone). A2 reverify
# (2026-12-17): a report READ must never create or delete a ledger
# entry — the lazy heal that used to run inside GET /ads/report was
# removed; orphan sweeping is a boot-time heal only (healAdLedger in
# main.ts), and the report sums only payments of LIVE campaigns, so
# orphans never inflate the totals while they await the boot sweep.
# The two inserted rows carry FUTURE paidAt so they sort after any
# pre-existing orphan.
import uuid as _uuid
_ORPH_Q = "SELECT id FROM ad_payments WHERE \"adId\" IS NOT NULL AND \"adId\" NOT IN (SELECT id::text FROM ad_campaigns) ORDER BY \"paidAt\" ASC, \"createdAt\" ASC;"
_orph_before = [x for x in psql(_ORPH_Q).splitlines() if x.strip()]
_r9o1, _r9o2 = str(_uuid.uuid4()), str(_uuid.uuid4())
psql(f"INSERT INTO ad_payments (id, \"adId\", \"vendorId\", amount, \"paidAt\", source, \"createdAt\") VALUES "
     f"('{_r9o1}', '{_uuid.uuid4()}', '{rest['id']}', 111, NOW() + interval '1 day', 'live', NOW()), "
     f"('{_r9o2}', '{_uuid.uuid4()}', '{rest['id']}', 222, NOW() + interval '2 days', 'live', NOW());")
s, _r9rep3 = call("GET", "/ads/report", admin)  # read-only: must NOT heal/delete
_orph_after = [x for x in psql(_ORPH_Q).splitlines() if x.strip()]
check("R9 N7 report read does not delete orphan ad payments (boot heal only)",
      s == 200 and _orph_after == _orph_before + [_r9o1, _r9o2],
      f"before={_orph_before} after={_orph_after}")
check("R9 N7 report totals exclude orphans (back to baseline)",
      s == 200 and abs(float(_r9rep3.get("revenuePaidTotal", 0)) - _r9p0) < 0.01
      and int(_r9rep3.get("paidCampaignsEver", 0)) == _r9c0, _r9rep3)
# The suite inserted these two rows itself; remove them so later
# finance checks see the same ledger the old lazy heal left behind.
psql(f"DELETE FROM ad_payments WHERE id IN ('{_r9o1}', '{_r9o2}');")

# Booking customerName — a fresh customer books a service; the vendor list, the single read
# and /my-orders must all carry his REAL name (the round-8 re-check saw «صاحب الحجز»).
_r9_tok, _r9_uid, _r9_mail = _mk_email_user("r9cust", "زبون اختبار R9")
s, _r9bk = call("POST", "/bookings/service", _r9_tok, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _R8D3,
    "timeSlot": "18:00", "paymentMethod": "vodafone_cash",
})
check("R9 scratch service booking created", s in (200, 201) and _r9bk.get("id"), _r9bk)
s, _r9bkv = call("GET", "/bookings", hsv_owner)
_r9bkrow = next((b for b in _r9bkv if b.get("id") == _r9bk["id"]), None) if s == 200 else None
check("R9 vendor bookings list carries the customer name",
      s == 200 and _r9bkrow and _r9bkrow.get("customerName") == _pad_name("زبون اختبار R9"), _r9bkrow)
s, _r9bkg = call("GET", f"/bookings/{_r9bk['id']}", admin)
check("R9 single booking read carries the customer name",
      s == 200 and _r9bkg.get("customerName") == _pad_name("زبون اختبار R9"), _r9bkg)
s, _r9mo = call("GET", "/my-orders", _r9_tok)
_r9morow = next((b for b in _r9mo if b.get("id") == _r9bk["id"]), None) if s == 200 else None
check("R9 /my-orders booking row carries the customer name",
      s == 200 and _r9morow and _r9morow.get("customerName") == _pad_name("زبون اختبار R9"), _r9morow)

# Tickets confirmation — a customer's own tickets are returned by GET /tickets, so the frontend
# can surface a studio-inspection request the moment it is created (it lands as a ticket).
s, _r9tk = call("POST", "/tickets", _r9_tok, {"type": "other", "subject": "طلب فحص استوديو — اختبار R9"})
check("R9 studio-inspection request created as a ticket", s in (200, 201) and _r9tk.get("id"), _r9tk)
s, _r9tks = call("GET", "/tickets", _r9_tok)
check("R9 GET /tickets returns the customer's own tickets",
      s == 200 and any(t.get("id") == _r9tk["id"] for t in _r9tks), len(_r9tks) if s == 200 else _r9tks)
s, _b = call("DELETE", f"/tickets/{_r9tk['id']}", admin)
check("R9 fixture ticket cleaned up", s in (200, 404), _b)

# Cart confirmation — there is NO server cart (no cart entity/endpoint in src); the cart is
# local-only, so a guest add-to-cart fix is frontend-only. Negative check: no /cart route.
s, _b = call("GET", "/cart", admin)
check("R9 no server cart endpoint (GET /cart -> 404; cart is local-only)", s == 404, _b)

# D1 — delete-endpoint timings (server side). The round-8 re-check saw 6-9s before the UI
# reflected a delete; time the API itself. A timeout is recorded as a failure, not a crash.
def _timed(method, path, token, body=None):
    _t0 = time.time()
    try:
        _s, _b = call(method, path, token, body)
    except Exception as e:
        return 0, {"error": str(e)[:120]}, time.time() - _t0
    return _s, _b, time.time() - _t0
s, _r9dv = call("POST", "/vendors", admin, {"nameAr": "نشاط حذف R9 — اختبار", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_r9dv_id = _r9dv.get("id") if s in (200, 201) else None
if _r9dv_id:
    s, _b = call("PATCH", f"/vendors/{_r9dv_id}/status", admin, {"status": "approved"})
    s, _dvp = call("POST", f"/vendors/{_r9dv_id}/products", admin, {"description": "وصف منتج اختبار", "nameAr": "منتج حذف R9", "categoryId": cats[1]["id"], "price": 30, "stock": 5})
    if s in (200, 201) and _dvp.get("id"):
        s, _dord = call("POST", "/orders", customer, {"vendorId": _r9dv_id, "items": [{"productId": _dvp["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery"})
# R26 W3: the live-order guard blocks the vendor delete while the scratch
# COD order above is live — cancel it first; the timed DELETE below still
# measures the delete itself, not the cancel.
if "_dord" in locals() and isinstance(_dord, dict) and _dord.get("id"):
    call("POST", f"/orders/{_dord['id']}/cancel", customer, {"reason": "تنظيف R9 D1"})
_s, _b, _el = _timed("DELETE", f"/vendors/{_r9dv_id}", admin) if _r9dv_id else (0, {}, 0)
check("R9 D1 DELETE /vendors/:id is fast (<1s server-side)",
      _s == 200 and _b.get("deleted") is True and _el < 1.0, f"{_el*1000:.0f}ms {_b}")
_s, _b, _el = _timed("DELETE", f"/bookings/{_r9bk['id']}", admin)
check("R9 D1 DELETE /bookings/:id is fast (<1s server-side)",
      _s == 200 and _b.get("deleted") is True and _el < 1.0, f"{_el*1000:.0f}ms {_b}")
_r9_confirm = _user_delete_confirm(_r9_uid, admin)
_s, _b, _el = _timed("DELETE", f"/admin/users/{_r9_uid}", admin, _r9_confirm)
check("R9 D1 DELETE /admin/users/:id is fast (<1s server-side)",
      _s == 200 and _b.get("deleted") is True and _el < 1.0, f"{_el*1000:.0f}ms {_b}")

# --- ROUND 10 (fix round 10) ---
# W20-B2: /bookings/mine + /orders/mine exist and return the caller's rows
s, _r10bm = call("GET", "/bookings/mine", customer)
check("R10 GET /bookings/mine -> 200 (was persistent 500)", s == 200 and isinstance(_r10bm, list) and any(b.get("id") == dbk.get("id") for b in _r10bm), f"status={s} count={len(_r10bm) if isinstance(_r10bm, list) else _r10bm}")
s, _r10om = call("GET", "/orders/mine", customer)
check("R10 GET /orders/mine -> 200 (was persistent 500)", s == 200 and isinstance(_r10om, list), f"status={s} count={len(_r10om) if isinstance(_r10om, list) else _r10om}")
# a non-uuid id on the :id route is a 404, never a 500
s, _r10bad = call("GET", "/bookings/not-a-uuid", customer)
check("R10 GET /bookings/<non-uuid> -> 404 (not 500)", s == 404, _r10bad)

# D-DOC-1: a fresh doctor booking stores 60 min (12:00-13:00 on DOC_DATE)
s, _r10doc = call("POST", "/bookings", customer, {"resourceId": doc_res["id"], "date": DOC_DATE, "startTime": "12:00", "paymentMethod": "instapay", "patientName": "محمد أحمد علي حسن"})
check("R10 doctor booking stores 60 min (12:00-13:00)", s in (200, 201) and _r10doc.get("durationMinutes") == 60 and _r10doc.get("endTime") == "13:00" and _r10doc.get("slotMinutes") == 60, _r10doc)

# J-1/J-7: seeker create with the FRONTEND's payload (no title) -> 201, area+note round-trip
_r10seek = {"name": "باحث اختبار R10", "specialization": "محاسبة", "area": "صفط زريق", "phone": "01012345678", "note": "أبحث عن عمل محاسبة"}
s, _r10sk = call("POST", "/jobs/seekers", customer, _r10seek)
check("R10 seeker create with frontend payload (no title) -> 201", s in (200, 201) and _r10sk.get("title") and _r10sk.get("area") == "صفط زريق" and (_r10sk.get("note") == "أبحث عن عمل محاسبة" or _r10sk.get("notes") == "أبحث عن عمل محاسبة"), _r10sk)
_r10sk_id = _r10sk.get("id") if s in (200, 201) else None
if _r10sk_id:
    s, _r10skl = call("GET", "/jobs/seekers")
    check("R10 seeker appears in GET /jobs/seekers with area+note", s == 200 and any(x.get("id") == _r10sk_id and x.get("area") == "صفط زريق" for x in _r10skl), f"count={len(_r10skl) if isinstance(_r10skl, list) else _r10skl}")
    s, _r10skd = call("DELETE", f"/jobs/seekers/{_r10sk_id}", admin)
    check("R10 DELETE /jobs/seekers/:id as owner -> 200", s == 200 and _r10skd.get("deleted") is True, _r10skd)
    s, _r10skl2 = call("GET", "/jobs/seekers")
    check("R10 seeker gone after owner delete", s == 200 and not any(x.get("id") == _r10sk_id for x in _r10skl2), "")

# duplicate-email race: two parallel registers, same fresh email -> exactly one 201 + one 400
from concurrent.futures import ThreadPoolExecutor
_r10race_mail = f"r10race{int(time.time())}@example.com"
def _r10reg():
    return call("POST", "/auth/register-email", body={"fullName": "سباق اختبار عام آر عشرة", "email": _r10race_mail, "password": FIXTURE_PW, "phone": _r61_phone()})
with ThreadPoolExecutor(max_workers=2) as _ex:
    _r10r1, _r10r2 = list(_ex.map(lambda _: _r10reg(), range(2)))
_r10codes = sorted([_r10r1[0], _r10r2[0]])
check("R10 duplicate-email race -> one 201 + one 400", _r10codes == [201, 400] or _r10codes == [200, 400], f"codes={_r10codes}")
_r10race_bad = [b for s2, b in (_r10r1, _r10r2) if s2 == 400]
check("R10 race loser says 'Email already registered'", bool(_r10race_bad) and str(_r10race_bad[0].get("message","")).startswith("البريد الإلكتروني مسجّل بالفعل"), _r10race_bad)
_r10race_ok = [b for s2, b in (_r10r1, _r10r2) if s2 in (200, 201)]
# the race winner is a pending user: visible in /admin/users, deletable by the owner
_r10pend_id = _r10race_ok[0].get("id") if _r10race_ok else None
if _r10pend_id:
    s, _r10ul = call("GET", "/admin/users", admin)
    _r10row = next((u for u in _r10ul if u.get("id") == _r10pend_id), None) if isinstance(_r10ul, list) else None
    check("R10 /admin/users includes the pending (unverified) user", s == 200 and _r10row is not None and _r10row.get("emailVerified") is False and _r10row.get("activationStatus") == "pending", _r10row)
    s, _r10up = call("GET", "/admin/users?pending=true", admin)
    check("R10 /admin/users?pending=true lists the pending user", s == 200 and any(u.get("id") == _r10pend_id for u in _r10up), f"count={len(_r10up) if isinstance(_r10up, list) else _r10up}")
    s, _r10udel = delete_user_previewed(_r10pend_id, admin)
    check("R10 pending user deletable from /admin/users", s == 200 and _r10udel.get("deleted") is True, _r10udel)

# applications DELETE: applicant withdraws, owner deletes
s, _r10jobs = call("GET", "/jobs")
_r10job = _r10jobs[0] if isinstance(_r10jobs, list) and _r10jobs else None
if _r10job:
    s, _r10app = call("POST", f"/jobs/{_r10job['id']}/apply", customer, {"name": "متقدم R10", "phone": "01012345678"})
    if s == 409:
        s, _r10mine = call("GET", "/jobs/applications/mine", customer)
        _r10list = _r10mine if isinstance(_r10mine, list) else []
        _r10app = next((a for a in _r10list if a.get("jobId") == _r10job["id"]), {})
        s = 201 if _r10app else 409
    _r10app_id = _r10app.get("id") if isinstance(_r10app, dict) else None
    check("R10 job application created (or already existed)", bool(_r10app_id), _r10app)
    if _r10app_id:
        s, _r10adel = call("DELETE", f"/jobs/applications/{_r10app_id}", customer)
        check("R10 DELETE /jobs/applications/:id as applicant -> 200", s == 200 and _r10adel.get("deleted") is True, _r10adel)
        s, _r10mine2 = call("GET", "/jobs/applications/mine", customer)
        check("R10 application gone from /jobs/applications/mine", s == 200 and not any(a.get("id") == _r10app_id for a in _r10mine2), "")
        s, _r10app2 = call("POST", f"/jobs/{_r10job['id']}/apply", customer, {"name": "متقدم R10", "phone": "01012345678"})
        _r10app2_id = _r10app2.get("id") if s in (200, 201) else None
        if _r10app2_id:
            s, _r10adel2 = call("DELETE", f"/jobs/applications/{_r10app2_id}", admin)
            check("R10 DELETE /jobs/applications/:id as owner -> 200", s == 200 and _r10adel2.get("deleted") is True, _r10adel2)
        s, _r10adel3 = call("DELETE", f"/jobs/applications/{_r10app_id}", admin)
        check("R10 DELETE of an already-gone application -> 404", s == 404, _r10adel3)

# D-02: owner sees the courier pool (was 403 'Courier not approved')
s, _r10pool = call("GET", "/deliveries/pool", admin)
check("R10 GET /deliveries/pool as owner -> 200", s == 200 and isinstance(_r10pool, list), f"status={s}")

# D-01: batched subscriptions — one call for many vendors, same shape as the single view
s, _r10bv = call("GET", f"/subscriptions/batch?vendorIds={rest['id']},{pharm['id']}", admin)
check("R10 GET /subscriptions/batch -> 200 with both vendors", s == 200 and isinstance(_r10bv, list) and len(_r10bv) == 2 and {v.get("vendorId") for v in _r10bv} == {rest["id"], pharm["id"]}, f"status={s} n={len(_r10bv) if isinstance(_r10bv, list) else _r10bv}")
if s == 200 and isinstance(_r10bv, list) and len(_r10bv) == 2:
    s, _r10sv = call("GET", f"/subscriptions/vendor/{rest['id']}", admin)
    _r10brow = next((v for v in _r10bv if v.get("vendorId") == rest["id"]), {})
    check("R10 batch row matches the single-vendor view", _r10sv.get("status") == _r10brow.get("status") and _r10sv.get("subscriptionStatus") == _r10brow.get("subscriptionStatus") and float(_r10sv.get("owedAmount") or 0) == float(_r10brow.get("owedAmount") or 0), (_r10sv.get("status"), _r10brow.get("status")))

# P17-2/P17-3: pharmacy order goes through POST /orders (server number, not RX-NaN)
s, _r10phprods = call("GET", f"/vendors/{pharm['id']}/products")
_r10drug = next((p for p in _r10phprods if p.get("stock", 0) > 0), None) if isinstance(_r10phprods, list) else None
if _r10drug:
    s, _r10ord = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r10drug["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash"})
    check("R10 pharmacy order via POST /orders -> 201 with server number", s in (200, 201) and str(_r10ord.get("orderNumber", "")).startswith("DN-") and _r10ord.get("vendorPaymentDetail", {}).get("method") == "vodafone_cash", _r10ord)
else:
    check("R10 pharmacy order via POST /orders -> 201 with server number", False, "no in-stock pharmacy product")

# R10 follow-up 1: Rx prescription order — empty items, NO paymentMethod
# (pharmacist prices it later). Must 201 with a server DN- number.
s, _rx = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [], "deliveryType": "delivery", "place": "ديرب نجم", "notes": "روشتة مرفوعة: test.pdf"})
check("R10f Rx order (empty items, no paymentMethod) -> 201 with DN- number", s in (200, 201) and str(_rx.get("orderNumber", "")).startswith("DN-") and _rx.get("status") == "awaiting_payment_confirmation", _rx)
if s in (200, 201) and _rx.get("id"):
    s, _rxdel = call("DELETE", f"/orders/{_rx['id']}", admin)
    check("R10f Rx test order deleted (baseline kept)", s == 200 and _rxdel.get("deleted") is True, _rxdel)
# ...but a NORMAL order (items present) without paymentMethod is still a 400.
if _r10drug:
    s, _nopay = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r10drug["id"], "quantity": 1}], "deliveryType": "pickup"})
    check("R10f order with items but no paymentMethod -> 400", s == 400, _nopay)
else:
    check("R10f order with items but no paymentMethod -> 400", False, "no in-stock pharmacy product")

# R10 follow-up 2: product kind flag — the 4 seeded car-maintenance
# services are kind='service', the battery from the same vendor stays 'product'.
s, _allprods = call("GET", "/products")
_car = next((v for v in vendors if "الأمان" in v["nameAr"]), None)
_maint_names = {"صيانة سيارات — ميكانيكا (كشف مبدئي)", "صيانة سيارات — كهرباء سيارات (كشف مبدئي)", "صيانة سيارات — غسيل وتلميع", "صيانة سيارات — إطارات وبطاريات"}
if s == 200 and isinstance(_allprods, list) and _car:
    _carprods = [p for p in _allprods if p.get("vendorId") == _car["id"]]
    _maint = [p for p in _carprods if p.get("nameAr") in _maint_names]
    _batt = next((p for p in _carprods if "بطارية سيارة 70 أمبير" in p.get("nameAr", "")), None)
    check("R10f GET /products carries kind on every product", all(p.get("kind") in ("service", "product") for p in _allprods), f"n={len(_allprods)}")
    check("R10f 4 car-maintenance services are kind='service'", len(_maint) == 4 and all(p.get("kind") == "service" for p in _maint), [(p.get("nameAr"), p.get("kind")) for p in _maint])
    check("R10f car battery stays kind='product'", _batt is not None and _batt.get("kind") == "product", _batt)
else:
    check("R10f GET /products carries kind on every product", False, f"status={s} car={bool(_car)}")

# R12 (FLAG 8): the 21 seeded home-service providers are kind='service'
# — the plumber «محمود السباك» was 'product', so the frontend's
# kind-only service filter hid him from the home-services section.
# The seed now marks all 21 'service' and the boot heal backfills the
# live rows; the 6 course products deliberately stay 'product'.
if s == 200 and isinstance(_allprods, list):
    _hsv = next((v for v in vendors if "أبو يوسف" in v["nameAr"]), None)
    _hsv2 = next((v for v in vendors if "اللمسة للنظافة" in v["nameAr"]), None)
    _hsvprods = [p for p in _allprods if _hsv and p.get("vendorId") == _hsv["id"]]
    _hsv2prods = [p for p in _allprods if _hsv2 and p.get("vendorId") == _hsv2["id"]]
    _plumber = next((p for p in _hsvprods if p.get("nameAr") == "محمود السباك"), None)
    _svc_total = [p for p in _allprods if p.get("kind") == "service"]
    check("R12 محمود السباك is kind='service'", _plumber is not None and _plumber.get("kind") == "service", _plumber)
    check("R12 all 21 home-service providers are kind='service' (9+12)",
          len(_hsvprods) == 9 and len(_hsv2prods) == 12
          and all(p.get("kind") == "service" for p in _hsvprods + _hsv2prods),
          f"hsv1={len(_hsvprods)} hsv2={len(_hsv2prods)}")
    check("R12 total service-kind products is 36 (21 home + 4 car maintenance + 3 transport R35 D-22 + 3 events photography + 5 mobile repair R35 D-27)",
          len(_svc_total) == 36, len(_svc_total))  # R36 DECISION 4: seed baseline is 36 rows; the extra row is «صيانة موبايلات — فحص وإصلاح»
else:
    check("R12 محمود السباك is kind='service'", False, f"status={s}")

# addresses DELETE as owner (shops dead button)
# R35 (D-56/D9): addresses require a delivery phone now — the fixture
# carries one (the check itself is the owner DELETE, unchanged).
s, _r10addr = call("POST", "/addresses", customer, {"label": "بيت R10", "street": "شارع اختبار 1", "area": "وسط البلد", "city": "ديرب نجم", "phone": "01000000003"})
_r10addr_id = _r10addr.get("id") if s in (200, 201) else None
if _r10addr_id:
    s, _r10adeld = call("DELETE", f"/addresses/{_r10addr_id}", admin)
    check("R10 DELETE /addresses/:id as owner -> 200", s == 200 and _r10adeld.get("deleted") is True, _r10adeld)

# --- R14 (B1 — payments + receipts, notes 1 + 21 + 31) ---
# Receipt flow is the ONLY customer payment-confirmation path: the
# customer submits {method, receiptNumber, amount} after transferring
# to the vendor's registered details; the vendor sees customer name +
# phone + amount + receipt number + method and confirms (or rejects)
# it; the delivery fee is cash on delivery, never in the online
# payable total. Uses the NEW round-14 totals: order `total` is the
# online payable (merchant money only), `cashOnDeliveryFee` is the
# cash handed to the courier.
_R14 = f"R14-{int(time.time())}"
_r14n = [0]
def _r14no():
    _r14n[0] += 1
    return f"{_R14}-{_r14n[0]}"
# The field vendor «ملعب النجوم الخماسي» is owned by 01000000006 (seed),
# NOT by the restaurant owner 01000000001 — the booking-receipt confirm
# below must use the field owner's token (a restaurant-owner token 403s).
_r14_field_owner = login("01000000006", SEED_PW)

# R35 (item 1): full payment values go only to the vendor OWNER (the
# `vendor` token below), an admin, or a customer with a live
# order/booking with the vendor. A stranger gets names only (checked
# right after the alias).
s, _r14pm = call("GET", f"/vendors/{rest['id']}/payment-methods", vendor)
_r14pd = _r14pm.get("paymentDetails", {}) if s == 200 else {}
_r14det = {d.get("method"): d.get("value") for d in (_r14pm.get("details") or [])} if s == 200 else {}
check("R14 payment-methods returns FULL details (all wallets + instapay + bank)",
      s == 200 and _r14pd.get("wallets", {}).get("vodafone") == "01001234567"
      and _r14pd.get("wallets", {}).get("etisalat") == "01111234567"
      and _r14pd.get("instapay") == "chef@instapay"
      and str(_r14pd.get("bankAccount", "")).startswith("EG00")
      and _r14det.get("vodafone_cash") == "01001234567"
      and _r14det.get("etisalat_cash") == "01111234567"
      and _r14det.get("instapay") == "chef@instapay", _r14pm)
s, _r14pd2 = call("GET", f"/vendors/{rest['id']}/payment-details", vendor)
check("R14 payment-details alias returns the same full details",
      s == 200 and _r14pd2.get("paymentDetails", {}).get("wallets", {}).get("vodafone") == "01001234567", _r14pd2)

_r14_stranger_tok, _, _ = _mk_email_user("r14stranger", "عميل غريب R14")
s, _r14pm_pub = call("GET", f"/vendors/{rest['id']}/payment-methods", _r14_stranger_tok)
check("R35 payment-methods for a stranger: names only, no values",
      s == 200 and "vodafone_cash" in (_r14pm_pub.get("paymentMethods") or [])
      and (_r14pm_pub.get("paymentDetails") or {}) == {} and (_r14pm_pub.get("details") or []) == []
      and "01001234567" not in str(_r14pm_pub), _r14pm_pub)

s, _r14o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "place": "ديرب نجم", "useWalletCredit": False})  # R15 (R-06): seed customer still holds the 120 refund balance — opt out so the receipt flow below has an awaiting order to act on
_r14oid = _r14o.get("id") if s in (200, 201) else None
check("R14 order: total is online payable only, fee is cash on delivery",
      s in (200, 201) and float(_r14o.get("total")) == 120
      and float(_r14o.get("cashOnDeliveryFee")) == 15
      and float(_r14o.get("onlinePayableTotal")) == 120, _r14o)
_r14rn = _r14no()
s, _r14sub = call("POST", f"/orders/{_r14oid}/receipt", customer, {"method": "instapay", "receiptNumber": _r14rn, "amount": 120})
check("R14 submit receipt -> receipt_submitted + pending",
      s in (200, 201) and _r14sub.get("paymentStatus") == "receipt_submitted"
      and _r14sub.get("receiptStatus") == "pending" and _r14sub.get("receiptNumber") == _r14rn, _r14sub)
s, _r14view = call("GET", f"/orders/{_r14oid}", vendor)
check("R14 merchant order view: customer name + phone + amount + receipt number + method",
      s == 200 and _r14view.get("customerName") and _r14view.get("customerPhone") == "01000000003"
      and _r14view.get("receiptNumber") == _r14rn and _r14view.get("receiptMethod") == "instapay"
      and float(_r14view.get("receiptAmount")) == 120, _r14view)
s, _r14pend = call("GET", "/payments/pending-receipts", vendor)
_r14row = next((r for r in (_r14pend if isinstance(_r14pend, list) else []) if r.get("orderId") == _r14oid), None)
check("R14 pending-receipts lists it with name + phone + amount + receipt + method",
      s == 200 and _r14row is not None and _r14row.get("customerPhone") == "01000000003"
      and _r14row.get("receiptNumber") == _r14rn and _r14row.get("method") == "instapay"
      and float(_r14row.get("amount")) == 120, _r14row)
s, _r14wrong = call("POST", f"/orders/{_r14oid}/receipt", customer, {"method": "instapay", "receiptNumber": _r14no(), "amount": 130})
check("R14 wrong-amount receipt -> 400", s == 400, _r14wrong)
s, _r14dup = call("POST", f"/orders/{_r14oid}/receipt", customer, {"method": "instapay", "receiptNumber": _r14no(), "amount": 120})
check("R14 second receipt while one is pending -> 409", s == 409, _r14dup)
s, _r14cc = call("POST", f"/orders/{_r14oid}/confirm-receipt", customer)
check("R14 customer cannot confirm receipt -> 403", s == 403, _r14cc)
s, _r14conf = call("POST", f"/orders/{_r14oid}/confirm-receipt", vendor)
check("R14 vendor confirm-receipt -> confirmed + paid + receipt confirmed",
      s in (200, 201) and _r14conf.get("status") == "confirmed"
      and _r14conf.get("paymentStatus") == "paid" and _r14conf.get("receiptStatus") == "confirmed", _r14conf)
s, _r14pool = call("GET", "/deliveries/pool", admin)
check("R14 receipt-confirmed order is in the courier pool",
      s == 200 and any(d.get("orderId") == _r14oid for d in _r14pool), f"pool={len(_r14pool)}")

# R44 (phone-lines): a LEGACY phoneless requester (users.phone NULL —
# R61: register-email ALWAYS stores a phone now, so this shape can no
# longer be created through the API; it only exists for pre-R61 accounts,
# created below by direct row insert, exactly like the R61 live probe).
# He places an order with an address phone. The
# vendor's order view/list must still carry a requester phone — the
# address phone — so the «هاتف صاحب الطلب» card line renders. Live
# case: DN-MX26V1VD-OKN8, customer «ششش ششش» (aaa@aaa.com, phone
# NULL), address phone 01000400025.
_R44_MAIL = f"r44phone{int(time.time())}@example.test"
_R44_HASH = "$2b$10$2eS.L0njcYp7OiFJONsDIuz0R/3AIqFhb14Jj.ThgnFnJTA7E1mS6"  # bcrypt(TestPass2026!)
psql(f"INSERT INTO users (id, \"fullName\", email, phone, \"passwordHash\", role, status, \"emailVerified\", \"phoneVerified\") "
     f"VALUES (gen_random_uuid(), 'عميل بريدي R44', '{_R44_MAIL}', NULL, '{_R44_HASH}', 'customer', 'active', true, false);")
_r44_uid = psql(f"SELECT id FROM users WHERE email='{_R44_MAIL}';").strip()
s, _r44ver = call("POST", "/auth/login-email", body={"email": _R44_MAIL, "password": "TestPass2026!"})
assert s in (200, 201) and _r44ver.get("token"), f"R44 legacy login -> {s} {_r44ver}"
_r44_tok = _r44ver["token"]
_r44_mail = _R44_MAIL
s, _r44me = call("GET", "/auth/me", _r44_tok)
check("R44 email-only customer has no account phone",
      s == 200 and _r44me.get("phone") is None, _r44me)
s, _r44addr = call("POST", "/addresses", _r44_tok, {"label": "البيت", "street": "شارع النصر", "area": "داخل مدينة ديرب نجم", "city": "ديرب نجم", "phone": "01000400025", "isDefault": True})
check("R44 email-only customer: address with phone 01000400025 created",
      s in (200, 201) and _r44addr.get("phone") == "01000400025", _r44addr)
_r44aid = _r44addr.get("id") if s in (200, 201) else None
# R61 gate: a phoneless account cannot place an order at all — the server
# refuses before any presenter runs, so the order fallback below can only
# ever fire for PRE-R61 orders. Pin the gate first.
s, _r44o_gate = call("POST", "/orders", _r44_tok, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "addressId": _r44aid})
check("R44 phoneless legacy account cannot order (R61 gate: 400, Arabic)",
      s == 400 and "موبايل" in str(_r44o_gate.get("message", "")), _r44o_gate)
# The presenter fallback still matters for PRE-R61 orders (live case
# DN-MX26V1VD-OKN8): build one through the real create-order path with a
# temporary account phone, then remove the phone again so the account is
# phoneless at read time, like a pre-R61 order's customer.
_r44_tmp_phone = _r61_phone()
s, _r44ph = call("PATCH", "/auth/me", _r44_tok, {"phone": _r44_tmp_phone})
assert s == 200 and _r44ph.get("phone") == _r44_tmp_phone, f"R44 temp phone -> {s} {_r44ph}"
s, _r44o = call("POST", "/orders", _r44_tok, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "addressId": _r44aid})
_r44oid = _r44o.get("id") if s in (200, 201) else None
check("R44 email-only customer: order placed on the address",
      s in (200, 201) and _r44oid, _r44o)
psql(f"UPDATE users SET phone=NULL WHERE id='{_r44_uid}';")
s, _r44view = call("GET", f"/orders/{_r44oid}", vendor)
check("R44 vendor order view: customerPhone falls back to the address phone 01000400025 (email-only requester)",
      s == 200 and _r44view.get("customerPhone") == "01000400025"
      and _r44view.get("deliveryPhone") == "01000400025"
      and "01000400025" in str(_r44view.get("deliveryAddress") or ""), _r44view)
s, _r44list = call("GET", "/orders", vendor)
_r44row = next((r for r in (_r44list if isinstance(_r44list, list) else []) if r.get("id") == _r44oid), None)
check("R44 vendor order list: same fallback customerPhone on the list row",
      _r44row is not None and _r44row.get("customerPhone") == "01000400025", _r44row)

# R45 (phone-lines control — the R44 +5 do NOT cover this): the fallback
# must never override an account phone. A phone customer (01000000003)
# ordering on an address whose phone differs (01000000999) must still
# show the ACCOUNT phone as customerPhone — the R38/R42 fixture shape.
# An address-first regression would pass all five R44 checks silently
# (their customer has no account phone), so this pins the precedence.
s, _r45addr = call("POST", "/addresses", customer, {"label": "البيت", "street": "شارع النصر", "building": "12", "floor": "2", "apartment": "5", "area": "وسط البلد", "city": "ديرب نجم", "governorate": "الشرقية", "phone": "01000000999", "isDefault": True})
check("R45 phone customer: address with phone 01000000999 created",
      s in (200, 201) and _r45addr.get("phone") == "01000000999", _r45addr)
_r45aid = _r45addr.get("id") if s in (200, 201) else None
s, _r45o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "addressId": _r45aid})
_r45oid = _r45o.get("id") if s in (200, 201) else None
check("R45 phone customer: order placed on the address",
      s in (200, 201) and _r45oid, _r45o)
s, _r45view = call("GET", f"/orders/{_r45oid}", vendor)
check("R45 vendor order view: customerPhone stays the ACCOUNT phone 01000000003 (account wins over address 01000000999)",
      s == 200 and _r45view.get("customerPhone") == "01000000003"
      and _r45view.get("deliveryPhone") == "01000000999"
      and "01000000999" in str(_r45view.get("deliveryAddress") or ""), _r45view)
s, _r45list = call("GET", "/orders", vendor)
_r45row = next((r for r in (_r45list if isinstance(_r45list, list) else []) if r.get("id") == _r45oid), None)
check("R45 vendor order list: same account-wins customerPhone on the list row",
      _r45row is not None and _r45row.get("customerPhone") == "01000000003", _r45row)
# R45 (follow-ups 1/2/4/5) — same email-only requester as R44
# (account phone NULL, default-address phone 01000400025).
# (1) Pending receipts: the «تحويلات بانتظار تأكيدي» presenter must
# carry the requester phone too — the R44 order's own address phone.
s, _r45o_view = call("GET", f"/orders/{_r44oid}", vendor)
_r45_amt = float(_r45o_view.get("onlinePayableTotal") or _r45o_view.get("total") or 0)
_r45rn = _r14no()
s, _r45sub = call("POST", f"/orders/{_r44oid}/receipt", _r44_tok, {"method": "instapay", "receiptNumber": _r45rn, "amount": _r45_amt})
check("R45 receipt submitted on the R44 email-only order",
      s in (200, 201) and _r45sub.get("receiptStatus") == "pending", _r45sub)
s, _r45pend = call("GET", "/payments/pending-receipts", admin)
_r45row = next((r for r in (_r45pend if isinstance(_r45pend, list) else []) if r.get("orderId") == _r44oid), None)
check("R45 pending-receipts: customerPhone falls back to the order address phone 01000400025 (email-only requester)",
      s == 200 and _r45row is not None and _r45row.get("customerPhone") == "01000400025"
      and _r45row.get("receiptNumber") == _r45rn, _r45row)
# (2) Bookings: no address of their own — the fallback is the
# requester's default-address phone (17:00 on FIELD_DATE is free:
# 15:00/18:00-20:00/20:00/21:00/22:00 are taken above).
s, _r45bk = call("POST", "/bookings", _r44_tok, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "17:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r45bkid = _r45bk.get("id") if s in (200, 201) else None
check("R45 email-only customer: field booking placed (17:00, free slot)",
      s in (200, 201) and _r45bkid, _r45bk)
s, _r45bkv = call("GET", f"/bookings/{_r45bkid}", admin)
check("R45 booking view: customerPhone falls back to the default-address phone 01000400025 (email-only customer)",
      s == 200 and _r45bkv.get("customerPhone") == "01000400025", _r45bkv)
s, _r45bkl = call("GET", "/bookings", admin)
_r45bkrow = next((r for r in (_r45bkl if isinstance(_r45bkl, list) else []) if r.get("id") == _r45bkid), None)
check("R45 booking list: same fallback customerPhone on the list row",
      _r45bkrow is not None and _r45bkrow.get("customerPhone") == "01000400025", _r45bkrow)
s, _r45bkc = call("GET", f"/bookings/{day_bk['id']}", admin)
check("R45 booking control: phone customer keeps the account phone 01000000003",
      s == 200 and _r45bkc.get("customerPhone") == "01000000003", _r45bkc)
# R47 (f4) — the booking ADDRESS text: R45 returned the fallback phone
# but no address at all, and no booking surface rendered even the phone
# (live v151 check 12: owner rows, owner dialog, vendor rows, customer
# cards, tracking all showed name/date/time/amount only — while the
# order card DID show «العنوان: … — هاتف: 01000400025»). presentBooking
# now also carries customerAddress (the requester's default address,
# formatAddressAr text, no phone suffix — the phone rides separately in
# customerPhone), on the single read, the list, and /bookings/mine.
# The live fixture is the R44/R45 email-only requester (account phone
# NULL, default address «شارع النصر، داخل مدينة ديرب نجم، ديرب نجم»,
# phone 01000400025) and his 17:00 field booking _r45bkid.
check("R47 booking view: customerAddress is the default-address text (email-only customer)",
      s == 200 and isinstance(_r45bkv.get("customerAddress"), str)
      and "شارع النصر" in _r45bkv.get("customerAddress") and "ديرب نجم" in _r45bkv.get("customerAddress")
      and "01000400025" not in _r45bkv.get("customerAddress"), _r45bkv)
check("R47 booking list: same customerAddress on the list row",
      _r45bkrow is not None and isinstance(_r45bkrow.get("customerAddress"), str)
      and "شارع النصر" in _r45bkrow.get("customerAddress"), _r45bkrow)
s, _r47mine = call("GET", "/bookings/mine", _r44_tok)
_r47mrow = next((r for r in (_r47mine if isinstance(_r47mine, list) else []) if r.get("id") == _r45bkid), None)
check("R47 booking mine: same customerAddress on the customer's own row",
      _r47mrow is not None and isinstance(_r47mrow.get("customerAddress"), str)
      and "شارع النصر" in _r47mrow.get("customerAddress")
      and _r47mrow.get("customerPhone") == "01000400025", _r47mrow)
# Control: the phone customer's booking keeps the ACCOUNT phone AND
# still carries an address text (his own default address in ديرب نجم).
check("R47 booking control: phone customer keeps the account phone and carries an address text",
      s == 200 and _r45bkc.get("customerPhone") == "01000000003"
      and isinstance(_r45bkc.get("customerAddress"), str) and len(_r45bkc.get("customerAddress")) > 0
      and "ديرب نجم" in _r45bkc.get("customerAddress"), _r45bkc)
# R45 date-fragility guard (fix-r45-date-fragility) — settle EVERY
# approved vendor's current-month dues BEFORE the manual daily job
# below, so this run passes on any day of the month.
#
# The product rule is CORRECT and stays untouched (subscription-math.ts
# R43: a vendor owing only the current month is suspended once the
# reminder week has elapsed — Cairo-day 8+). The fragility is in this
# harness only: the manual run-job is the one trigger that suspends
# current-month debtors (the boot run never suspends; the due sweep
# only suspends once the oldest unpaid month ended > 7 days ago, which
# is never true for the current month). In a fresh seed every tier>0
# vendor owes the current month, so on day 8+ the job suspends all of
# them. That breaks the run in TWO places, not one:
#  (1) R14 — every later seeded-vendor check fails `400 Vendor is
#      suspended` (14 failures on the clean base, Cairo-day 8).
#  (2) R14-B2 — the section re-reads a seed vendor's products as a
#      GUEST, and listVendorProducts returns [] for any vendor whose
#      status is not approved, so the "محمود السباك" lookup yields
#      None and the run CRASHES with TypeError at the service-booking
#      line (all six day-8 base runs — py-final, py-verify2,
#      py-verify2b, py-base, py-integration — die there; the 860/14
#      and 856/14 figures are the counts AT that crash, not completed
#      runs). Paying only the six R14/R35 vendors is therefore NOT
#      enough: any other seed vendor a later section touches (products,
#      bookings, orders) breaks the same way. So the guard settles
#      every approved vendor existing at this point — seed and
#      run-created alike — which restores exactly the day<=7 state the
#      later sections were written against. `rest` is already settled
#      by the paid + grace subscription created at lines 274-281, so
#      it is verified (owed 0, skipped) instead of paid twice (a second
#      mark-cash-paid would prepay a future month). Vendors that are
#      not approved (pending / rejected / already suspended) are left
#      alone: the job skips them, and paying one could undo a deliberate
#      manual suspension.
# The rule itself stays genuinely tested: a sacrificial vendor is left
# deliberately unpaid, and the post-job checks below assert the job
# suspends it — and ONLY it — on day 8+, and suspends nothing on
# day <= 7, while every pre-job vendor must stay approved.
# Zero-amount carve-out (found by the run-2 verification): a vendor
# approved at 0 EGP (the S2-A/B/D test vendors — atomic approve with
# amountMonthly 0 creates a dedicated «... — 0 جنيه» plan) CANNOT be
# settled by mark-cash-paid: the endpoint returns 200 and stamps the
# subscription paidAt, but recordPayment silently skips a 0-amount row
# (`if (!p.amount || ...) return null`), so no ledger row exists, the
# month stays unpaid, and the job still suspends the vendor on months
# owed regardless of amount ('owed 1 month(s), 0 EGP'). Paying such a
# vendor is therefore a no-op for the job. The guard instead extends
# their grace (extend-grace, 30 days — the same mechanism the test
# itself uses for `rest`): a grace vendor is skipped by the job, the
# standing moves to 'grace' instead of 'owed', no money moves, and no
# later section reads these three vendors at all. Product observation
# (not a harness bug): a 0-EGP vendor can never clear his debt through
# the normal pay flow — only grace/reactivate can — while the job still
# suspends him for owing 0 EGP.
# Fresh vendor list at this point (seed + run-created) and one
# subscribers read: vendorId -> months owed through the current month.
s, _r45_all_vendors = call("GET", "/vendors", admin)
_r45_all_vendors = _r45_all_vendors if isinstance(_r45_all_vendors, list) else []
s, _r45_subs_all = call("GET", "/subscriptions/admin/subscribers", admin)
_r45_owed_map = {r.get("vendorId"): int(r.get("owedMonths") or 0)
                 for r in ((_r45_subs_all or {}).get("subscribers") or [])}
_r45_field_id = None
s, _r45_fr = call("GET", f"/resources/{field_res['id']}")
if s == 200:
    _r45_field_id = _r45_fr.get("vendorId")
# The six vendors the later R14 / R35 sections order from — kept as
# named checks so a failure names the vendor that matters.
_r45_keep = [
    ("rest (الشيف)", rest["id"]),
    ("pharm (النور)", pharm["id"]),
    ("field (ملعب النجوم)", _r45_field_id),
    ("fash (الأميرة)", next((v["id"] for v in _r45_all_vendors if "الأميرة" in v["nameAr"]), None)),
    ("edu (التفوق)", next((v["id"] for v in _r45_all_vendors if "التفوق" in v["nameAr"]), None)),
    ("hall (ليالينا)", next((v["id"] for v in _r45_all_vendors if "ليالينا" in v["nameAr"]), None)),
]
_r45_settled = {}    # vendorId -> True once settled through the current month
_r45_n_paid = 0      # vendors whose dues this guard actually paid now
_r45_n_preset = 0    # vendors already settled (owed 0 — e.g. rest)
_r45_failed = []     # (name, vendorId, detail) for payments that did not settle
_r45_graced = []     # (name, vendorId) of 0-amount vendors settled by grace, not payment
for _r45_v in _r45_all_vendors:
    _r45_vid = _r45_v.get("id")
    if not _r45_vid or _r45_v.get("status") != "approved":
        continue
    _r45_owed = _r45_owed_map.get(_r45_vid, 0)
    if _r45_owed <= 0:
        _r45_settled[_r45_vid] = True
        _r45_n_preset += 1
        continue
    s, _r45_sv = call("GET", f"/subscriptions/vendor/{_r45_vid}", admin)
    _r45_sid = _r45_sv.get("id") if s == 200 else None
    if not _r45_sid:
        _r45_failed.append((_r45_v.get("nameAr"), _r45_vid, "no subscription row"))
        continue
    # Zero-amount plan (amountMonthly is the plan price the payment
    # would charge): mark-cash-paid would return 200 yet record no
    # ledger row (recordPayment skips 0), leaving the month unpaid —
    # so settle by grace instead (see the header comment).
    if not _r45_sv.get("amountMonthly"):
        s, _r45_gr = call("POST", f"/subscriptions/{_r45_sid}/extend-grace", admin, {"days": 30})
        if s in (200, 201):
            _r45_settled[_r45_vid] = True
            _r45_graced.append((_r45_v.get("nameAr"), _r45_vid))
        else:
            _r45_failed.append((_r45_v.get("nameAr"), _r45_vid, _r45_gr))
        continue
    s, _r45_paid = call("POST", f"/subscriptions/{_r45_sid}/mark-cash-paid", admin, {"months": min(_r45_owed, 24)})
    # 409 = the months were already paid between the read and the write
    # (re-run safety): the vendor is settled either way.
    if s in (200, 201, 409):
        _r45_settled[_r45_vid] = True
        _r45_n_paid += 1
    else:
        _r45_failed.append((_r45_v.get("nameAr"), _r45_vid, _r45_paid))
check("R45 setup: every approved vendor existing before the job is settled through the current month (only the sacrificial vendor below stays unpaid)",
      not _r45_failed, {"paidNow": _r45_n_paid, "gracedZeroAmount": _r45_graced, "alreadySettled": _r45_n_preset, "failed": _r45_failed})
for _r45_label, _r45_vid in _r45_keep:
    check(f"R45 setup: {_r45_label} settled through the current month before the daily job",
          bool(_r45_vid) and _r45_settled.get(_r45_vid, False), _r45_vid)

# Sacrificial vendor: created + approved + terms, deliberately UNPAID,
# so the job below genuinely exercises the single-month rule.
_r45sac_tok, _r45sac_uid, _ = _mk_email_user("r45sac", "صاحب نشاط تضحية R45")
s, _r45sac_v = call("POST", "/vendors", _r45sac_tok, {"nameAr": f"نشاط تضحية R45 {int(time.time())}", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_r45sac_vid = _r45sac_v.get("id") if s in (200, 201) else None
check("R45 setup: sacrificial vendor join request created", s in (200, 201) and _r45sac_vid, _r45sac_v)
s, _r45sac_ap = call("PATCH", f"/vendors/{_r45sac_vid}/status", admin, {"status": "approved"})
check("R45 setup: sacrificial vendor approved", s == 200 and _r45sac_ap.get("status") == "approved", _r45sac_ap)
s, _r45sac_terms = call("PATCH", f"/vendors/{_r45sac_vid}/terms", admin, {"commissionPercent": 10, "amountMonthly": 500})
check("R45 setup: sacrificial vendor terms set (500/mo, unpaid)", s in (200, 201) and _r45sac_terms.get("subscription", {}).get("status") == "active", _r45sac_terms)
# (4) Manual run-job: the response must report the TRUE suspension
# counts — suspendedTotal == this run + already suspended.
s, _r45job = call("POST", "/subscriptions/admin/run-daily-job", admin)
check("R45 manual run-job reports true suspension counts (suspendedTotal = suspended + alreadySuspended)",
      s in (200, 201) and isinstance(_r45job.get("suspendedTotal"), int)
      and _r45job.get("suspendedTotal") == len(_r45job.get("suspended") or []) + len(_r45job.get("alreadySuspended") or [])
      and isinstance(_r45job.get("alreadySuspended"), list), _r45job)
s, _r45last = call("GET", "/subscriptions/admin/daily-job", admin)
_r45lr = _r45last.get("lastRun") or {}
check("R45 daily-job last-run carries the same true counts",
      s == 200 and _r45lr.get("suspendedTotal") == _r45job.get("suspendedTotal")
      and isinstance(_r45lr.get("alreadySuspended"), list), _r45lr)
# R45 date-fragility guard (continued) — the rule, verified live on the
# day this run happens: an unpaid current-month vendor is suspended by
# the job on day 8+ and is NOT suspended on day <= 7 — and it must be
# the ONLY vendor the job suspends, because the setup settled every
# other approved vendor; every pre-job vendor must stay approved.
_r45_day = _cairo_today().day
_r45_job_suspended = {x.get("vendorId") for x in (_r45job.get("suspended") or [])}
if _r45_day >= 8:
    # Finance #26: grace runs from obligation start — sacrificial
    # vendor started today, so he is NOT suspended same-day.
    check("R45 rule: vendor started today is NOT suspended same-day (grace from start)",
          _r45sac_vid not in _r45_job_suspended, _r45job.get("suspended"))
    check("R45 rule: no vendor suspended (all settled or within grace)",
          len(_r45_job_suspended) == 0, _r45job.get("suspended"))
else:
    check("R45 rule: unpaid current-month vendor is NOT suspended by the daily job on day <= 7 (reminder week)",
          _r45sac_vid not in _r45_job_suspended, _r45job.get("suspended"))
    check("R45 rule: no vendor at all is suspended by the daily job on day <= 7 (reminder week)",
          len(_r45_job_suspended) == 0, _r45job.get("suspended"))
s, _r45sac_after = call("GET", f"/vendors/{_r45sac_vid}", admin)
check("R45 rule: sacrificial vendor still approved (grace from start)",
      s == 200 and _r45sac_after.get("status") == "approved", _r45sac_after)
_r45_still_bad = []
for _r45_v in _r45_all_vendors:
    _r45_vid = _r45_v.get("id")
    if not _r45_vid or _r45_v.get("status") != "approved":
        continue
    s, _r45_vv = call("GET", f"/vendors/{_r45_vid}", admin)
    if not (s == 200 and _r45_vv.get("status") == "approved"):
        _r45_still_bad.append((_r45_v.get("nameAr"), _r45_vid, s, (_r45_vv or {}).get("status")))
check("R45 rule: every pre-job approved vendor is still approved after the daily job",
      not _r45_still_bad, _r45_still_bad)
for _r45_label, _r45_vid in _r45_keep:
    if not _r45_vid:
        continue
    s, _r45_vv = call("GET", f"/vendors/{_r45_vid}", admin)
    check(f"R45 rule: paid vendor {_r45_label} is NOT suspended by the daily job",
          s == 200 and _r45_vv.get("status") == "approved", _r45_vv)
# (5) Grace-until: a dedicated vendor is suspended then reactivated
# (7-day grace), and the grace end date must ride on the subscribers
# row and the dues overdue row — the two surfaces the owner UI reads.
_r45own_tok, _r45own_uid, _ = _mk_email_user("r45grace", "صاحب نشاط مهلة R45")
s, _r45v = call("POST", "/vendors", _r45own_tok, {"nameAr": "نشاط مهلة R45", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_r45vid = _r45v.get("id") if s in (200, 201) else None
check("R45 grace vendor: join request created", s in (200, 201) and _r45vid, _r45v)
s, _r45ap = call("PATCH", f"/vendors/{_r45vid}/status", admin, {"status": "approved"})
check("R45 grace vendor: approved", s == 200 and _r45ap.get("status") == "approved", _r45ap)
s, _r45terms = call("PATCH", f"/vendors/{_r45vid}/terms", admin, {"commissionPercent": 10, "amountMonthly": 500})
check("R45 grace vendor: terms set (500/mo)", s in (200, 201) and _r45terms.get("subscription", {}).get("status") == "active", _r45terms)
s, _r45susp = call("POST", f"/subscriptions/vendor/{_r45vid}/suspend", admin)
check("R45 grace vendor: suspended", s in (200, 201) and _r45susp.get("status") == "suspended", _r45susp)
s, _r45re = call("POST", f"/subscriptions/vendor/{_r45vid}/reactivate", admin)
_r45grace = ((_r45re.get("subscription") or {}).get("graceUntil") or "")[:10]
_r45expect = (_cairo_today() + datetime.timedelta(days=7)).isoformat()
check("R45 reactivate grants a 7-day grace (graceUntil = today+7)",
      s in (200, 201) and _r45re.get("vendor", {}).get("status") == "approved"
      and _r45grace == _r45expect, {"graceUntil": _r45grace, "expected": _r45expect, "resp": _r45re})
s, _r45subs = call("GET", "/subscriptions/admin/subscribers", admin)
_r45srow = next((r for r in ((_r45subs or {}).get("subscribers") or []) if r.get("vendorId") == _r45vid), None)
check("R45 subscribers row carries the grace end date + «في مهلة» standing",
      s == 200 and _r45srow is not None and _r45srow.get("status") == "grace"
      and str(_r45srow.get("graceUntil") or "")[:10] == _r45expect, _r45srow)
check("R45 subscribers rows all carry a graceUntil field",
      s == 200 and all("graceUntil" in r for r in ((_r45subs or {}).get("subscribers") or [])), f"rows={len((_r45subs or {}).get('subscribers') or [])}")
s, _r45dues = call("GET", "/admin/reports/dues", admin)
_r45drow = next((r for r in (_r45dues.get("overdue") or []) if r.get("vendorId") == _r45vid), None)
check("R45 dues overdue row carries the grace end date",
      s == 200 and _r45drow is not None and str(_r45drow.get("graceUntil") or "")[:10] == _r45expect, _r45drow)
check("R45 dues overdue rows all carry a graceUntil field",
      s == 200 and all("graceUntil" in r for r in (_r45dues.get("overdue") or [])), f"overdue={len(_r45dues.get('overdue') or [])}")

# R46 (grace-date) — the granted grace counts «today+7» in the
# GRANTOR's calendar, not the server's Cairo calendar. Live
# 2026-12-04 00:41 +03 the mass reactivation stored graceUntil
# 2026-12-10 (Cairo Dec 3 + 7) while the owner granted on Dec 4 in
# Kuwait and expected 2026-12-11. The reactivate endpoint takes an
# optional { tz } (the owner UI sends its browser IANA zone); omitted
# or unknown keeps Cairo, as before. Re-suspend + reactivate the same
# R45 grace vendor three times, once per tz variant.
_KUWAIT_TZ = _ZoneInfo('Asia/Kuwait')
def _kuwait_today():
    return datetime.datetime.now(_KUWAIT_TZ).date()
_r46_expect_kw = (_kuwait_today() + datetime.timedelta(days=7)).isoformat()
s, _r46s1 = call("POST", f"/subscriptions/vendor/{_r45vid}/suspend", admin)
check("R46 grace vendor: re-suspended for tz=Asia/Kuwait reactivate",
      s in (200, 201) and _r46s1.get("status") == "suspended", _r46s1)
s, _r46re1 = call("POST", f"/subscriptions/vendor/{_r45vid}/reactivate", admin, {"tz": "Asia/Kuwait"})
_r46g1 = ((_r46re1.get("subscription") or {}).get("graceUntil") or "")[:10]
check("R46 reactivate with tz=Asia/Kuwait grants Kuwait-today+7",
      s in (200, 201) and _r46g1 == _r46_expect_kw, {"graceUntil": _r46g1, "expected": _r46_expect_kw, "resp": _r46re1})
s, _r46s2 = call("POST", f"/subscriptions/vendor/{_r45vid}/suspend", admin)
s, _r46re2 = call("POST", f"/subscriptions/vendor/{_r45vid}/reactivate", admin, {"tz": "Africa/Cairo"})
_r46g2 = ((_r46re2.get("subscription") or {}).get("graceUntil") or "")[:10]
check("R46 reactivate with tz=Africa/Cairo grants Cairo-today+7",
      s in (200, 201) and _r46g2 == _r45expect, {"graceUntil": _r46g2, "expected": _r45expect, "resp": _r46re2})
s, _r46s3 = call("POST", f"/subscriptions/vendor/{_r45vid}/suspend", admin)
s, _r46re3 = call("POST", f"/subscriptions/vendor/{_r45vid}/reactivate", admin, {"tz": "Bogus/Zone"})
_r46g3 = ((_r46re3.get("subscription") or {}).get("graceUntil") or "")[:10]
check("R46 reactivate with an unknown tz falls back to Cairo-today+7 (no crash)",
      s in (200, 201) and _r46g3 == _r45expect, {"graceUntil": _r46g3, "expected": _r45expect, "resp": _r46re3})

s, _r14cod = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
_r14cod_id = _r14cod.get("id") if s in (200, 201) else None
s, _r14codr = call("POST", f"/orders/{_r14cod_id}/receipt", customer, {"method": "cash_on_delivery", "receiptNumber": _r14no(), "amount": float(_r14cod.get("total") or 0)})
check("R14 COD order receipt -> 400 (pay the courier on delivery)", s == 400, _r14codr)

s, _r14o2 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})  # R15 (R-06): same opt-out as _r14o above
_r14o2id = _r14o2.get("id") if s in (200, 201) else None
s, _r14s2 = call("POST", f"/orders/{_r14o2id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r14no(), "amount": float(_r14o2.get("onlinePayableTotal") or 0)})
check("R14 reject-path: receipt submitted", s in (200, 201) and _r14s2.get("receiptStatus") == "pending", _r14s2)
s, _r14rej = call("POST", f"/orders/{_r14o2id}/reject-receipt", vendor, {"reason": "رقم الإيصال غير واضح"})
check("R14 vendor rejects -> rejected + back to awaiting_payment_confirmation",
      s in (200, 201) and _r14rej.get("receiptStatus") == "rejected"
      and _r14rej.get("paymentStatus") == "awaiting_payment_confirmation", _r14rej)
s, _r14s2b = call("POST", f"/orders/{_r14o2id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r14no(), "amount": float(_r14o2.get("onlinePayableTotal") or 0)})
check("R14 corrected resubmit after rejection -> pending again",
      s in (200, 201) and _r14s2b.get("receiptStatus") == "pending", _r14s2b)
s, _r14c2 = call("POST", f"/orders/{_r14o2id}/confirm-receipt", vendor)
check("R14 resubmitted receipt confirms -> paid",
      s in (200, 201) and _r14c2.get("paymentStatus") == "paid", _r14c2)

# Booking receipt (field, far-future date + free slot so re-runs never collide
# — +200 days is clear of the jest R14 booking window (+100..150d) too).
_R14_BDATE = (datetime.date.fromisoformat(FIELD_DATE) + datetime.timedelta(days=200)).isoformat()
s, _r14bk = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _R14_BDATE, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r14bkid = _r14bk.get("id") if s in (200, 201) else None
_r14brn = _r14no()
s, _r14bsub = call("POST", f"/bookings/{_r14bkid}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r14brn, "amount": float(_r14bk.get("totalPrice") or 0)}) if _r14bkid else (0, {})
check("R14 booking receipt submitted -> receipt_submitted + pending",
      s in (200, 201) and _r14bsub.get("paymentStatus") == "receipt_submitted"
      and _r14bsub.get("receiptStatus") == "pending", _r14bsub)
s, _r14bconf = call("POST", f"/bookings/{_r14bkid}/confirm-receipt", _r14_field_owner) if _r14bkid else (0, {})
check("R14 booking receipt confirmed -> confirmed + paid",
      s in (200, 201) and _r14bconf.get("status") == "confirmed"
      and _r14bconf.get("paymentStatus") == "paid", _r14bconf)

# Multi-merchant legs: one deliveryGroupId, each leg its own merchant +
# method + receipt number; payment is per merchant, never pooled.
s, _r14phprods = call("GET", f"/vendors/{pharm['id']}/products")
_r14php = (_r14phprods or [{}])[0]
_r14grp = f"r14-{int(time.time())}"
s, _r14leg1 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "place": "ديرب نجم", "deliveryGroupId": _r14grp, "useWalletCredit": False})  # R15 (R-06): same opt-out as _r14o above
_r14leg1id = _r14leg1.get("id") if s in (200, 201) else None
s, _r14leg2 = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r14php.get("id"), "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14grp})
_r14leg2id = _r14leg2.get("id") if s in (200, 201) else None
check("R14 multi-merchant legs share one deliveryGroupId, each its own vendor + method",
      _r14leg1id is not None and _r14leg2id is not None
      and _r14leg1.get("deliveryGroupId") == _r14grp and _r14leg2.get("deliveryGroupId") == _r14grp
      and _r14leg2.get("paymentMethod") == "vodafone_cash", (_r14leg1, _r14leg2))
_r14rn1, _r14rn2 = _r14no(), _r14no()
s, _r14ls1 = call("POST", f"/orders/{_r14leg1id}/receipt", customer, {"method": "instapay", "receiptNumber": _r14rn1, "amount": float(_r14leg1.get("onlinePayableTotal") or 0)})
s, _r14ls2 = call("POST", f"/orders/{_r14leg2id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r14rn2, "amount": float(_r14leg2.get("onlinePayableTotal") or 0)})
check("R14 each leg submits its own receipt (different numbers)",
      s in (200, 201) and _r14ls1.get("receiptStatus") == "pending"
      and _r14ls2.get("receiptStatus") == "pending" and _r14rn1 != _r14rn2, (_r14ls1, _r14ls2))
s, _r14lc1 = call("POST", f"/orders/{_r14leg1id}/confirm-receipt", vendor)
s, _r14lc2 = call("POST", f"/orders/{_r14leg2id}/confirm-receipt", admin)
check("R14 each leg confirms separately -> both paid",
      _r14lc1.get("paymentStatus") == "paid" and _r14lc2.get("paymentStatus") == "paid", (_r14lc1, _r14lc2))

# ===== FIX ROUND 14 — B2 (wallet = refunds only + refund rules, notes 4–7/15/18) =====
# The wallet holds ONLY approved refunds (per business). There is NO
# top-up anywhere server-side. Refund rules are server-enforced:
# bookings >24h full / <=24h none; fields >48h 100% / 24–48h 50% /
# <=24h 0; orders full while preparing (incl. fee when it was paid
# online), none after dispatch except defective (replacement);
# business-refused paid order = full incl. fee, after admin approval.
# Wallet balances are delta-asserted against this customer's own base
# (0 for the fresh customer below).
# NOTE: the shared seed customer (01000000003) was promoted to VENDOR
# mid-run (Phase-2 join approval, ~line 472), so his token no longer
# carries customer permissions (refunds.create). This section therefore
# uses a FRESH customer created here — balances start at 0.
customer = _mk_email_user("r14bcust", "عميل اختبار الاسترداد")[0]
def _r14b_wallet():
    s, b = call("GET", "/wallet/mine", customer)
    assert s == 200, f"wallet mine -> {s} {b}"
    return b
def _r14b_bal(w, vendor_id=None):
    if vendor_id:
        row = next((p for p in w.get("perVendor", []) if p.get("vendorId") == vendor_id), None)
        return float(row["balance"]) if row else 0.0
    return float(w.get("totalBalance") or 0)

s, _r14b_pol = call("GET", "/refunds/policy", customer)
check("R14-B2 refund policy uses Ahmed's wording (صاحب النشاط, not النشاط)",
      s == 200 and "الطلب الذي يرفضه صاحب النشاط" in json.dumps(_r14b_pol, ensure_ascii=False)
      and "يرفضه النشاط" not in json.dumps(_r14b_pol, ensure_ascii=False)
      and _r14b_pol.get("noTopUp") is True, _r14b_pol)
s, _r14b_nt = call("POST", "/wallet/topup", customer, {"amount": 100})
check("R14-B2 no top-up endpoint exists (POST /wallet/topup -> 404)", s == 404, s)
s, _r14b_nt2 = call("POST", "/wallet/spend", customer, {"amount": 100})
check("R14-B2 no wallet-spend endpoint either (spend happens only via a later order)", s == 404, s)
_r14b_w0 = _r14b_wallet()
_r14b_base_total = _r14b_bal(_r14b_w0)
_r14b_base_rest = _r14b_bal(_r14b_w0, rest["id"])
check("R14-B2 wallet reads (total + per-business)", isinstance(_r14b_w0.get("totalBalance"), (int, float)) and isinstance(_r14b_w0.get("perVendor"), list), _r14b_w0)

# --- paid order cancel -> full refund request (note 18: never silently dropped) ---
s, _r14b_o1 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o1id = _r14b_o1.get("id") if s in (200, 201) else None
check("R14-B2 order created (online total 120, fee cash on delivery)",
      s in (200, 201) and float(_r14b_o1.get("total")) == 120 and float(_r14b_o1.get("cashOnDeliveryFee")) == 15, _r14b_o1)
s, _r14b_pay = pay_order(_r14b_o1, vendor, customer)
check("R14-B2 vendor confirms payment -> paid", s in (200, 201) and _r14b_pay.get("paymentStatus") == "paid", _r14b_pay)
s, _r14b_cx = call("POST", f"/orders/{_r14b_o1id}/cancel", customer, {"reason": "غيرت رأيي"})
_r14b_rf = _r14b_cx.get("refund") or {}
_r14b_req1 = _r14b_rf.get("refundRequestId")
check("R14-B2 cancelling a PAID order creates a full refund request (note 18)",
      s in (200, 201) and _r14b_cx.get("status") == "cancelled"
      and float(_r14b_rf.get("amount") or 0) == 120 and _r14b_rf.get("rule") == "order_preparing_full"
      and _r14b_req1 is not None and _r14b_rf.get("status") == "pending", _r14b_cx)
check("R14-B2 wallet does NOT move before admin approval",
      _r14b_bal(_r14b_wallet(), rest["id"]) == _r14b_base_rest, _r14b_wallet())
s, _r14b_mine = call("GET", "/refunds/mine", customer)
check("R14-B2 customer sees the request in /refunds/mine",
      s == 200 and any(r.get("id") == _r14b_req1 for r in (_r14b_mine if isinstance(_r14b_mine, list) else [])), _r14b_mine)
s, _r14b_ap = call("POST", f"/refunds/{_r14b_req1}/approve", admin)
check("R14-B2 admin approves -> wallet credited (+120, per business)",
      s in (200, 201) and _r14b_ap.get("status") == "approved"
      and _r14b_bal(_r14b_wallet(), rest["id"]) == _r14b_base_rest + 120, _r14b_ap)
s, _r14b_set = call("GET", f"/refunds/settlement/{rest['id']}", admin)
_set_items = ((_r14b_set.get("pendingRefundDeductions") or {}).get("items") or []) if s == 200 else []
check("R14-B2 settlement shows the approved refund as a pending deduction",
      s == 200 and any(i.get("id") == _r14b_req1 and float(i.get("remainingBalance") or 0) == 120 for i in _set_items), _r14b_set)
s, _r14b_subs = call("GET", "/subscriptions/admin/subscribers", admin)
_r14b_row = next((r for r in (_r14b_subs.get("subscribers") or []) if r.get("vendorId") == rest["id"]), None) if s == 200 else None
check("R14-B2 subscribers row carries pendingRefundDeductions for the business",
      _r14b_row is not None and float(_r14b_row.get("pendingRefundDeductions") or 0) >= 120, _r14b_row)
s, _r14b_dup = call("POST", "/refunds", customer, {"orderId": _r14b_o1id, "reason": "تكرار اختبار R14"})
check("R14-B2 duplicate refund request for the same order -> 409", s == 409, _r14b_dup)
s, _r14b_reap = call("POST", f"/refunds/{_r14b_req1}/approve", admin)
check("R14-B2 double approve is idempotent (no second credit)",
      s in (200, 201) and _r14b_bal(_r14b_wallet(), rest["id"]) == _r14b_base_rest + 120, _r14b_reap)
s, _r14b_vap = call("POST", f"/refunds/{_r14b_req1}/approve", vendor)
check("R14-B2 vendor cannot approve a refund (admin only)", s == 403, s)

# --- wallet auto-deduct: spend the whole balance on later orders from the same business ---
_r14b_spend_bal = _r14b_bal(_r14b_wallet())
_r14b_qty = int(_r14b_spend_bal // 120) + 1
s, _r14b_o2 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": _r14b_qty}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
check("R14-B2 next order auto-applies the refund balance (note 5 auto-deduct)",
      s in (200, 201) and float(_r14b_o2.get("walletCreditApplied") or 0) == _r14b_spend_bal
      and float(_r14b_o2.get("amountDueOnline") or 0) == float(_r14b_o2.get("total")) - _r14b_spend_bal
      and _r14b_bal(_r14b_wallet()) == 0, _r14b_o2)
s, _r14b_req1g = call("GET", f"/refunds/{_r14b_req1}", customer)
check("R14-B2 fully spent request is settled_wallet",
      s == 200 and _r14b_req1g.get("status") == "settled_wallet", _r14b_req1g)
s, _r14b_set2 = call("GET", f"/refunds/settlement/{rest['id']}", admin)
check("R14-B2 settlement pending deduction is gone after the spend",
      s == 200 and not any(i.get("id") == _r14b_req1 for i in ((_r14b_set2.get("pendingRefundDeductions") or {}).get("items") or [])), _r14b_set2)
# --- cash payout: photo proof + admin approval zeroes the balance (note 6) ---
s, _r14b_o3 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o3id = _r14b_o3.get("id") if s in (200, 201) else None
pay_order(_r14b_o3, vendor, customer)
s, _r14b_cx3 = call("POST", f"/orders/{_r14b_o3id}/cancel", customer, {"reason": "cash test"})
_r14b_req3 = (_r14b_cx3.get("refund") or {}).get("refundRequestId")
s, _r14b_ap3 = call("POST", f"/refunds/{_r14b_req3}/approve", admin)
check("R14-B2 cash-path refund approved (+120)", s in (200, 201) and _r14b_bal(_r14b_wallet(), rest["id"]) == 120, _r14b_ap3)
s, _r14b_cp = call("POST", f"/refunds/{_r14b_req3}/cash-proof", vendor, {"proofImageUrl": _receipt_ref(vendor), "proofNote": "سلّمت العميل 120 جنيه نقدًا"})
check("R14-B2 business submits cash proof -> cash_pending_admin",
      s in (200, 201) and _r14b_cp.get("status") == "cash_pending_admin", _r14b_cp)
s, _r14b_ac = call("POST", f"/refunds/{_r14b_req3}/approve-cash", admin)
check("R14-B2 admin approves cash proof -> settled_cash, balance back to zero",
      s in (200, 201) and _r14b_ac.get("status") == "settled_cash" and _r14b_bal(_r14b_wallet(), rest["id"]) == 0, _r14b_ac)
s, _r14b_ac2 = call("POST", f"/refunds/{_r14b_req3}/approve-cash", admin)
check("R14-B2 second approve-cash is idempotent", s in (200, 201) and _r14b_ac2.get("status") == "settled_cash", _r14b_ac2)
# cash proof on a merely-pending request -> 400
s, _r14b_o4 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o4id = _r14b_o4.get("id") if s in (200, 201) else None
pay_order(_r14b_o4, vendor, customer)
s, _r14b_cx4 = call("POST", f"/orders/{_r14b_o4id}/cancel", customer, {"reason": "pending cash test"})
_r14b_req4 = (_r14b_cx4.get("refund") or {}).get("refundRequestId")
s, _r14b_cp4 = call("POST", f"/refunds/{_r14b_req4}/cash-proof", vendor, {"proofImageUrl": _receipt_ref(vendor, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg")})
check("R14-B2 cash proof on a pending (unapproved) request -> 400", s == 400, s)
s, _r14b_ap4 = call("POST", f"/refunds/{_r14b_req4}/approve", admin)
check("R14-B2 pending request approved (+120)", s in (200, 201) and _r14b_bal(_r14b_wallet(), rest["id"]) == 120, _r14b_ap4)
s, _r14b_o5 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
check("R14-B2 approved balance spent on the next order (cleanup)",
      s in (200, 201) and float(_r14b_o5.get("walletCreditApplied") or 0) == 120 and _r14b_bal(_r14b_wallet(), rest["id"]) == 0, _r14b_o5)
# NOTE: the spend orders (o2/o5/o7) are deliberately LEFT as they are,
# not cancelled: cancelling o2 (partially covered, still unpaid) would
# reverse its wallet spend (balance returns to the customer — tested
# explicitly below with o11/o12), and cancelling o5/o7 (fully covered,
# auto-confirmed at creation since R15/R-06) would open NEW refund
# requests; either would resurrect credit and break the balance
# expectations that follow.

# --- business-refused paid order: full refund incl. fee, after admin approval (note 8) ---
s, _r14b_o6 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o6id = _r14b_o6.get("id") if s in (200, 201) else None
pay_order(_r14b_o6, vendor, customer)
s, _r14b_rj = call("POST", f"/orders/{_r14b_o6id}/reject", vendor, {"reason": "لا يوجد مخزون"})
_r14b_rf6 = _r14b_rj.get("refund") or {}
_r14b_req6 = _r14b_rf6.get("refundRequestId")
check("R14-B2 business-refused paid order -> full refund, pending admin (fee is cash on delivery, never paid online, so nothing of it to refund)",
      s in (200, 201) and _r14b_rj.get("status") == "cancelled"
      and float(_r14b_rf6.get("amount") or 0) == 120 and _r14b_rf6.get("rule") == "vendor_refused_full"
      and _r14b_rf6.get("deliveryFeeIncluded") is False and _r14b_req6 is not None, _r14b_rj)
s, _r14b_ap6 = call("POST", f"/refunds/{_r14b_req6}/approve", admin)
check("R14-B2 refused-order refund approved (+120)", s in (200, 201) and _r14b_bal(_r14b_wallet(), rest["id"]) == 120, _r14b_ap6)
s, _r14b_o7 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
check("R14-B2 refused-order balance spent on the next order (cleanup)",
      s in (200, 201) and float(_r14b_o7.get("walletCreditApplied") or 0) == 120 and _r14b_bal(_r14b_wallet(), rest["id"]) == 0, _r14b_o7)

# --- unpaid order cancel -> nothing refundable, but (R26 W1) a VISIBLE
# rejected zero-amount request row: the old "no request" contract is
# superseded — the UI cancel path must leave the outcome visible in
# GET /refunds/mine and the owner's Refunds list, exactly like
# POST /refunds on unpaid (R25 Z2). ---
s, _r14b_o8 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o8id = _r14b_o8.get("id") if s in (200, 201) else None
s, _r14b_cx8 = call("POST", f"/orders/{_r14b_o8id}/cancel", customer, {"reason": "لم أدفع بعد"})
check("R26 W1 (ex-R14-B2) unpaid order cancel -> amount 0, rule not_paid, rejected zero-amount request row",
      s in (200, 201) and float((_r14b_cx8.get("refund") or {}).get("amount") or 0) == 0
      and (_r14b_cx8.get("refund") or {}).get("rule") == "not_paid"
      and (_r14b_cx8.get("refund") or {}).get("refundRequestId") is not None
      and ((_r14b_cx8.get("refund") or {}).get("request") or {}).get("status") == "rejected", _r14b_cx8)

# --- cancelling an UNPAID order reverses its wallet spend (credit returns) ---
s, _r14b_o10 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o10id = _r14b_o10.get("id") if s in (200, 201) else None
pay_order(_r14b_o10, vendor, customer)
s, _r14b_cx10 = call("POST", f"/orders/{_r14b_o10id}/cancel", customer, {"reason": "reversal source"})
_r14b_req10 = (_r14b_cx10.get("refund") or {}).get("refundRequestId")
s, _r14b_ap10 = call("POST", f"/refunds/{_r14b_req10}/approve", admin)
check("R14-B2 reversal source: refund approved (+120)", s in (200, 201) and _r14b_bal(_r14b_wallet(), rest["id"]) == 120, _r14b_ap10)
s, _r14b_o11 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 2}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
# R15 (R-06): quantity 2 (total 240) on purpose — the 120 balance only
# PARTIALLY covers it (due 120), so the order stays UNPAID and its
# cancel exercises the spend-reversal path. With quantity 1 the order
# would be fully covered and auto-confirm at creation, so there would
# be no unpaid order left to cancel.
check("R14-B2 order applies the credit (balance 0, request settled_wallet)",
      s in (200, 201) and float(_r14b_o11.get("walletCreditApplied") or 0) == 120 and _r14b_bal(_r14b_wallet(), rest["id"]) == 0, _r14b_o11)
s, _r14b_cx11 = call("POST", f"/orders/{_r14b_o11['id']}/cancel", customer, {"reason": "غيرت رأيي قبل الدفع"})
s, _r14b_w11 = call("GET", "/wallet/mine", customer)
s, _r14b_req10g = call("GET", f"/refunds/{_r14b_req10}", customer)
check("R14-B2 cancelling the unpaid order returns the credit (balance 120, request approved again)",
      s in (200, 201) and (_r14b_cx11.get("refund") or {}).get("rule") == "not_paid"
      and _r14b_bal(_r14b_w11, rest["id"]) == 120 and _r14b_req10g.get("status") == "approved", _r14b_cx11)
s, _r14b_o12 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
check("R14-B2 returned credit spends again on the next order (balance back to 0)",
      s in (200, 201) and float(_r14b_o12.get("walletCreditApplied") or 0) == 120 and _r14b_bal(_r14b_wallet(), rest["id"]) == 0, _r14b_o12)

# --- delivered order: refund only for defective (replacement, no money) ---
s, _r14b_o9 = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r14b_o9id = _r14b_o9.get("id") if s in (200, 201) else None
pay_order(_r14b_o9, vendor, customer)
s, _r14b_d9 = call("PATCH", f"/orders/{_r14b_o9id}/status", vendor, {"status": "delivered"})
check("R14-B2 order delivered", s == 200 and _r14b_d9.get("status") == "delivered", _r14b_d9)
s, _r14b_bad9 = call("POST", "/refunds", customer, {"orderId": _r14b_o9id})
check("R14-B2 delivered order refund without defective -> 400", s == 400, s)
s, _r14b_def9 = call("POST", "/refunds", customer, {"orderId": _r14b_o9id, "defective": True, "reason": "المنتج معيوب"})
check("R14-B2 defective delivered product -> replacement request, amount 0, pending",
      s in (200, 201) and float(_r14b_def9.get("amount") or 0) == 0
      and _r14b_def9.get("rule") == "defective_replacement" and _r14b_def9.get("status") == "pending", _r14b_def9)
s, _r14b_ap9 = call("POST", f"/refunds/{_r14b_def9['id']}/approve", admin)
check("R14-B2 defective replacement approved, wallet unchanged (no money moves)",
      s in (200, 201) and _r14b_ap9.get("status") == "approved" and _r14b_bal(_r14b_wallet(), rest["id"]) == 0, _r14b_ap9)
s, _r14b_bad9b = call("POST", "/refunds", customer, {"orderId": _r14b_o9id, "defective": True, "reason": "المنتج معيوب"})
check("R14-B2 duplicate defective request -> 409", s == 409, s)

# --- field booking >48h: full refund (note 15) ---
s, _r14b_fr = call("GET", f"/resources/{field_res['id']}")
_r14b_field_vendor = _r14b_fr.get("vendorId")
_r14b_base_field = _r14b_bal(_r14b_wallet(), _r14b_field_vendor)
s, _r14b_fb = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r14b_fbt = float(_r14b_fb.get("totalPrice") or 0)
_r14b_fbid = _r14b_fb.get("id") if s in (200, 201) else None
check("R14-B2 field booking created (>48h out)", s in (200, 201) and _r14b_fbt > 0, _r14b_fb)
call("POST", f"/bookings/{_r14b_fbid}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
# R35 (S9-D12): mark-paid is only a declaration now — the vendor must
# confirm the receipt before the booking counts as paid and a cancel
# can price a refund.
s, _r14b_fcf = call("POST", f"/bookings/{_r14b_fbid}/confirm-payment", _field_owner)
check("R14-B2 field booking paid (vendor confirms receipt)",
      s in (200, 201) and _r14b_fcf.get("paymentStatus") == "paid", _r14b_fcf)
s, _r14b_fcx = call("POST", f"/bookings/{_r14b_fbid}/cancel", customer)
_r14b_ff = _r14b_fcx.get("refund") or {}
_r14b_freq = _r14b_ff.get("refundRequestId")
check("R14-B2 field cancel >48h -> 100% refund",
      s in (200, 201) and float(_r14b_ff.get("amount") or 0) == _r14b_fbt and _r14b_ff.get("rule") == "field_full_48h"
      and _r14b_freq is not None, _r14b_fcx)
s, _r14b_fap = call("POST", f"/refunds/{_r14b_freq}/approve", admin)
check("R14-B2 field refund approved -> field business balance credited",
      s in (200, 201) and _r14b_bal(_r14b_wallet(), _r14b_field_vendor) == _r14b_base_field + _r14b_fbt, _r14b_fap)

# --- field booking 24–48h: 50% refund (note 15) ---
_r14b_t36 = datetime.datetime.now() + datetime.timedelta(hours=36)
_r14b_f36h = _r14b_t36.hour
_wh36 = (field_res.get("workingHours") or {})
if _wh36:
    _f36 = int(str(_wh36.get("from", "00:00")).split(":")[0]); _t36 = int(str(_wh36.get("to", "23:59")).split(":")[0])
    _r14b_f36h = max(min(_r14b_f36h, _t36 - 1), _f36)
_r14b_f36 = f"{_r14b_f36h:02d}:00"
s, _r14b_fb2 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _r14b_t36.date().isoformat(), "startTime": _r14b_f36, "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r14b_fbt2 = float(_r14b_fb2.get("totalPrice") or 0)
_r14b_fb2id = _r14b_fb2.get("id") if s in (200, 201) else None
check("R14-B2 field booking created (24-48h band)", s in (200, 201) and _r14b_fbt2 > 0, _r14b_fb2)
call("POST", f"/bookings/{_r14b_fb2id}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
# R35 (S9-D12): vendor confirms the receipt before the cancel (see above).
s, _r14b_fcf2 = call("POST", f"/bookings/{_r14b_fb2id}/confirm-payment", _field_owner)
check("R14-B2 field booking (24-48h) paid (vendor confirms receipt)",
      s in (200, 201) and _r14b_fcf2.get("paymentStatus") == "paid", _r14b_fcf2)
s, _r14b_fcx2 = call("POST", f"/bookings/{_r14b_fb2id}/cancel", customer)
_r14b_ff2 = _r14b_fcx2.get("refund") or {}
_r14b_freq2 = _r14b_ff2.get("refundRequestId")
check("R14-B2 field cancel 24-48h -> 50% refund",
      s in (200, 201) and float(_r14b_ff2.get("amount") or 0) == _r14b_fbt2 / 2 and _r14b_ff2.get("rule") == "field_half_48_24h"
      and _r14b_freq2 is not None, _r14b_fcx2)
_r14b_w36 = _r14b_wallet()
check("R14-B2 wallet shows the pending 50% request before approval",
      any(r.get("id") == _r14b_freq2 for r in _r14b_w36.get("pendingRequests", [])), _r14b_w36)
s, _r14b_fap2 = call("POST", f"/refunds/{_r14b_freq2}/approve", admin)
check("R14-B2 field 50% refund approved -> balance grows by half",
      s in (200, 201) and _r14b_bal(_r14b_wallet(), _r14b_field_vendor) == _r14b_base_field + _r14b_fbt + _r14b_fbt2 / 2, _r14b_fap2)

# --- general booking <24h: no refund (note 7) — service booking, no resource ---
s, _r14b_vendors = call("GET", "/vendors")
_r14b_hsv = next((v for v in _r14b_vendors if "أبو يوسف" in v["nameAr"]), None)
s, _r14b_hsvp = call("GET", f"/vendors/{_r14b_hsv['id']}/products")
_r14b_plumber = next((p for p in _r14b_hsvp if p.get("nameAr") == "محمود السباك"), None)
# Slots are Cairo wall-clock (morning 09:00 / afternoon 15:00 /
# evening 19:00); the runner may be UTC, so pick by Africa/Cairo.
from zoneinfo import ZoneInfo as _ZoneInfo
_r14b_now = datetime.datetime.now(_ZoneInfo("Africa/Cairo"))
if _r14b_now.hour < 8:
    _r14b_slot, _r14b_sdate = "morning", _r14b_now.date().isoformat()
elif _r14b_now.hour < 14:
    _r14b_slot, _r14b_sdate = "afternoon", _r14b_now.date().isoformat()
elif _r14b_now.hour < 18:
    _r14b_slot, _r14b_sdate = "evening", _r14b_now.date().isoformat()
else:
    _r14b_slot, _r14b_sdate = "morning", (_r14b_now.date() + datetime.timedelta(days=1)).isoformat()
s, _r14b_sb = call("POST", "/bookings/service", customer, {"vendorId": _r14b_hsv["id"], "productId": _r14b_plumber["id"], "date": _r14b_sdate, "timeSlot": _r14b_slot, "paymentMethod": "vodafone_cash"})
_r14b_sbid = _r14b_sb.get("id") if s in (200, 201) else None
check("R14-B2 service booking created (<24h out)", s in (200, 201) and _r14b_sbid is not None, _r14b_sb)
call("POST", f"/bookings/{_r14b_sbid}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
# R35 (S9-D12): vendor confirms the receipt before the cancel (admin
# confirms here, as in the R8 service-booking flow).
s, _r14b_scf = call("POST", f"/bookings/{_r14b_sbid}/confirm-payment", admin)
check("R14-B2 service booking paid (receipt confirmed)",
      s in (200, 201) and _r14b_scf.get("paymentStatus") == "paid", _r14b_scf)
s, _r14b_scx = call("POST", f"/bookings/{_r14b_sbid}/cancel", customer)
_r14b_sf = _r14b_scx.get("refund") or {}
check("R14-B2 general booking cancel <24h -> NO refund, rejected request recorded",
      s in (200, 201) and float(_r14b_sf.get("amount") or 0) == 0 and _r14b_sf.get("rule") == "booking_none_24h"
      and _r14b_sf.get("status") == "rejected" and _r14b_sf.get("refundRequestId") is not None, _r14b_scx)
s, _r14b_sref = call("POST", "/refunds", customer, {"bookingId": _r14b_sbid, "reason": "اختبار R14"})
check("R14-B2 refund request on the already-cancelled booking (note 18 path) -> same 0 outcome",
      s in (200, 201) and float(_r14b_sref.get("amount") or 0) == 0 and _r14b_sref.get("rule") == "booking_none_24h", _r14b_sref)

# --- refund request validation ---
s, _r14b_v1 = call("POST", "/refunds", customer, {})
check("R14-B2 refund request with no target -> 400", s == 400, s)
s, _r14b_v2 = call("POST", "/refunds", customer, {"orderId": _r14b_o1id, "bookingId": _r14b_sbid})
check("R14-B2 refund request with both targets -> 400", s == 400, s)
s, _r14b_v3 = call("POST", "/refunds", customer, {"orderId": "00000000-0000-0000-0000-000000000000", "reason": "اختبار R14"})
check("R14-B2 refund request for unknown order -> 404", s == 404, s)

# ===== ROUND 14 (B4 — halls/weddings + ads merge: notes 22, 23, 25, 26, 12, 36) =====
# Hall owner is hsv_owner (01000000011 owns the events businesses incl.
# the hall «قاعة ليالينا للأفراح»); `vendor` owns the restaurant, NOT the hall.
def _next_wd(from_date, wd):  # wd: Monday=0 .. Sunday=6
    d = from_date
    while d.weekday() != wd:
        d += datetime.timedelta(days=1)
    return d
_R14_BASE = _cairo_today() + datetime.timedelta(days=30)
_R14_THU = _next_wd(_R14_BASE, 3)   # Thursday (premium day)
_R14_WED = _next_wd(_R14_BASE, 2)   # Wednesday (plain day)
_R14_FRI = _next_wd(_R14_BASE, 4)   # Friday (viewing day)
_dec1 = datetime.date(_cairo_today().year, 12, 1) if _cairo_today().month < 12 else datetime.date(_cairo_today().year + 1, 12, 1)
_R14_WINTER_THU = _next_wd(_dec1, 3)   # winter Thursday
_R14_WINTER_WED = _next_wd(_dec1, 2)   # winter Wednesday
_R14_SUMMER_WED = _next_wd(datetime.date(_cairo_today().year + 1, 6, 1), 2)  # summer Wednesday
# Genuine autumn Wednesday: first Wednesday on/after Sep 1 next year
# (today+30d lands in December = winter, NOT autumn).
_R14_AUTUMN_WED = _next_wd(datetime.date(_cairo_today().year + 1, 9, 1), 2)
_hall_vendor = next((v for v in vendors if "ليالينا" in v["nameAr"]), None)
s, _hall_res = call("GET", "/resources?type=hall")
_hall = _hall_res[0] if s == 200 and _hall_res else None
check("R14 hall resource exists (قاعة ليالينا للأفراح)", _hall is not None and _hall_vendor is not None, _hall)
if _hall and _hall_vendor:
    _hid = _hall["id"]
    # R35 (D-48) — the seeded hall vendor has NO registered payment
    # details (the old phone-derived heal is gone), so a hall booking
    # with vodafone_cash 400s. Register the owner's Vodafone wallet
    # first, as the hall owner (hsv_owner owns the events businesses).
    s, _hpd = call("PATCH", f"/vendors/{_hall_vendor['id']}/payment-details", hsv_owner,
                   {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s == 200, f"R14 hall vendor payment-details -> {s} {_hpd}"
    # --- hall pricing: readable before the owner sets a matrix ---
    # (State-independent: on a fresh DB the matrix is unset and the
    # quote falls back to the resource's own prices; on a re-run the
    # matrix from the previous run is already there. Both states must
    # yield a quotable day price and a positive Thursday premium.)
    s, _hp0 = call("GET", f"/resources/{_hid}/hall-pricing")
    check("R14 hall-pricing readable: day price > 0, Thursday premium > 0",
          s == 200 and float(_hp0.get("dayPrice")) > 0 and float(_hp0.get("thursdayPremiumPercent")) > 0, _hp0)
    s, _hp403 = call("PATCH", f"/resources/{_hid}/hall-pricing", customer, {"dayPrice": 1, "nightPrice": 2})
    check("R14 customer cannot set hall prices -> 403", s == 403, _hp403)
    s, _hp403b = call("PATCH", f"/resources/{_hid}/hall-pricing", vendor, {"dayPrice": 1, "nightPrice": 2})
    check("R14 another vendor (not the hall owner) cannot set hall prices -> 403", s == 403, _hp403b)
    s, _hp = call("PATCH", f"/resources/{_hid}/hall-pricing", hsv_owner,
                  {"dayPrice": 8000, "nightPrice": 12000, "winterDayPrice": 7000, "winterNightPrice": 10000,
                   "summerDayPrice": 9000, "summerNightPrice": 15000, "thursdayPremiumPercent": 25})
    check("R14 hall OWNER sets his pricing matrix -> 200 customized",
          s in (200, 201) and _hp.get("customized") is True and float(_hp.get("dayPrice")) == 8000 and float(_hp.get("thursdayPremiumPercent")) == 25, _hp)
    s, _hp400 = call("PATCH", f"/resources/{_hid}/hall-pricing", hsv_owner,
                     {"dayPrice": 8000, "nightPrice": 12000, "thursdayPremiumPercent": 0})
    check("R14 Thursday premium 0 rejected (Thursday costs MORE) -> 400", s == 400, _hp400)
    # --- price quotes: season + day/night + Thursday premium ---
    s, _q = call("GET", f"/resources/{_hid}/hall-price?date={_R14_WINTER_THU.isoformat()}&timeOfDay=night")
    check("R14 winter Thursday NIGHT quote = 10000 + 25% = 12500",
          s == 200 and _q.get("season") == "winter" and _q.get("isThursday") is True and float(_q.get("basePrice")) == 10000 and float(_q.get("price")) == 12500, _q)
    s, _q2 = call("GET", f"/resources/{_hid}/hall-price?date={_R14_WINTER_WED.isoformat()}&timeOfDay=night")
    check("R14 winter Wednesday NIGHT quote = 10000 (no Thursday premium)",
          s == 200 and _q2.get("isThursday") is False and float(_q2.get("price")) == 10000, _q2)
    s, _q3 = call("GET", f"/resources/{_hid}/hall-price?date={_R14_SUMMER_WED.isoformat()}&timeOfDay=day")
    check("R14 summer Wednesday DAY quote = 9000 (seasonal price)",
          s == 200 and _q3.get("season") == "summer" and float(_q3.get("price")) == 9000, _q3)
    s, _q4 = call("GET", f"/resources/{_hid}/hall-price?date={_R14_AUTUMN_WED.isoformat()}&timeOfDay=day")
    check("R14 autumn Wednesday DAY quote = 8000 (season unset -> base price)",
          s == 200 and _q4.get("season") == "autumn" and float(_q4.get("price")) == 8000, _q4)
    s, _q5 = call("GET", f"/resources/{_hid}/hall-price?date={_R14_WINTER_WED.isoformat()}&startTime=20:00")
    check("R14 quote by startTime 20:00 = night price 10000",
          s == 200 and _q5.get("timeOfDay") == "night" and float(_q5.get("price")) == 10000, _q5)
    s, _q6 = call("GET", f"/resources/{_hid}/hall-price?date={_R14_WINTER_WED.isoformat()}&startTime=12:00")
    check("R14 quote by startTime 12:00 = day price 7000",
          s == 200 and _q6.get("timeOfDay") == "day" and float(_q6.get("price")) == 7000, _q6)
    s, _q400 = call("GET", f"/resources/{_hid}/hall-price?timeOfDay=night")
    check("R14 hall-price without date -> 400", s == 400, _q400)
    s, _q400b = call("GET", f"/resources/{_hid}/hall-price?date={_R14_WED.isoformat()}")
    check("R14 hall-price without timeOfDay/startTime -> 400", s == 400, _q400b)
    # --- availability + booking charge the matrix price too ---
    s, _av = call("GET", f"/resources/{_hid}/availability?date={_R14_WINTER_THU.isoformat()}")
    check("R14 availability priceByHour Thursday: 19h=12500 night, 12h=8750 day (7000+25%)",
          s == 200 and float(_av.get("priceByHour", {}).get("19")) == 12500 and float(_av.get("priceByHour", {}).get("12")) == 8750, _av.get("priceByHour"))
    s, _hbk = call("POST", "/bookings", customer,
                   {"resourceId": _hid, "date": _R14_WINTER_THU.isoformat(), "startTime": "19:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R14 hall booking on winter Thursday night charges the matrix price 12500",
          s in (200, 201) and float(_hbk.get("totalPrice")) == 12500, _hbk)
    if s in (200, 201) and _hbk.get("id"):
        s, _hbdel = call("DELETE", f"/bookings/{_hbk['id']}", admin)
        check("R14 hall test booking cleaned up", s in (200, 404), _hbdel)
    # --- viewing hours (note 23): owner sets, others cannot ---
    _hv = _hall_vendor["id"]
    s, _vh0 = call("GET", f"/vendors/{_hv}/viewing-hours")
    check("R14 viewing hours readable (unset defaults, or Fri+Sat 10:00-18:00 from a previous run)",
          s == 200 and (_vh0.get("set") is False or _vh0.get("fromTime") == "10:00"), _vh0)
    s, _vh403 = call("PATCH", f"/vendors/{_hv}/viewing-hours", customer, {"fromTime": "10:00", "toTime": "18:00"})
    check("R14 customer cannot set viewing hours -> 403", s == 403, _vh403)
    s, _vh = call("PATCH", f"/vendors/{_hv}/viewing-hours", hsv_owner,
                  {"fromTime": "10:00", "toTime": "18:00", "slotMinutes": 60, "days": [5, 6]})
    check("R14 hall owner sets viewing hours Fri+Sat 10:00-18:00",
          s in (200, 201) and _vh.get("fromTime") == "10:00" and _vh.get("toTime") == "18:00" and _vh.get("days") == [5, 6], _vh)
    # --- viewing requests (notes 25 + 26): no double-book, listed under «طلباتي» ---
    s, _vr_bad_day = call("POST", "/viewing-requests", customer,
                          {"vendorId": _hv, "date": _R14_WED.isoformat(), "startTime": "12:00"})
    check("R14 viewing request outside viewing days (Wednesday) -> 400", s == 400, _vr_bad_day)
    s, _vr_bad_hr = call("POST", "/viewing-requests", customer,
                         {"vendorId": _hv, "date": _R14_FRI.isoformat(), "startTime": "09:00"})
    check("R14 viewing request before viewing hours (09:00) -> 400", s == 400, _vr_bad_hr)
    s, _vr = call("POST", "/viewing-requests", customer,
                  {"vendorId": _hv, "resourceId": _hid, "date": _R14_FRI.isoformat(), "startTime": "17:00"})
    check("R14 viewing request Fri 17:00 -> 201 pending, VW- number, ends 18:00",
          s in (200, 201) and str(_vr.get("requestNumber", "")).startswith("VW-") and _vr.get("status") == "pending" and _vr.get("endTime") == "18:00", _vr)
    _vr_id = _vr.get("id") if s in (200, 201) else None
    if _vr_id:
        s, _vr2 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _hv, "date": _R14_FRI.isoformat(), "startTime": "17:00"})
        check("R14 second customer, same viewing slot -> 409 (no double-book)", s == 409, _vr2)
        s, _mine = call("GET", "/viewing-requests/mine", customer)
        check("R14 GET /viewing-requests/mine lists my request",
              s == 200 and any(x.get("id") == _vr_id for x in _mine), f"n={len(_mine) if isinstance(_mine, list) else _mine}")
        s, _mo = call("GET", "/my-orders", customer)
        check("R14 viewing request appears in «طلباتي» (kind=viewing, VW- number)",
              s == 200 and any(x.get("kind") == "viewing" and x.get("number") == _vr.get("requestNumber") for x in _mo), f"n={len(_mo) if isinstance(_mo, list) else _mo}")
        s, _tk = call("GET", "/tickets", customer)
        check("R14 viewing request is NOT a support ticket (not under complaints/help)",
              s == 200 and not any(t.get("id") == _vr_id for t in _tk), f"tickets={len(_tk) if isinstance(_tk, list) else _tk}")
        s, _conf = call("PATCH", f"/viewing-requests/{_vr_id}/status", hsv_owner, {"status": "confirmed"})
        check("R14 owner confirms the viewing request", s in (200, 201) and _conf.get("status") == "confirmed", _conf)
        s, _vr3 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _hv, "date": _R14_FRI.isoformat(), "startTime": "17:00"})
        check("R14 confirmed slot still blocks a second request -> 409", s == 409, _vr3)
        s, _cxl = call("PATCH", f"/viewing-requests/{_vr_id}/status", customer, {"status": "cancelled"})
        check("R14 customer cancels his own viewing request", s in (200, 201) and _cxl.get("status") == "cancelled", _cxl)
        s, _vr4 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _hv, "date": _R14_FRI.isoformat(), "startTime": "17:00"})
        check("R14 cancelled slot is free again -> 201",
              s in (200, 201) and str(_vr4.get("requestNumber", "")).startswith("VW-"), _vr4)
        if s in (200, 201) and _vr4.get("id"):
            s, _cxl2 = call("PATCH", f"/viewing-requests/{_vr4['id']}/status", vendor, {"status": "cancelled"})
            check("R14 second viewing request cancelled (fixture tidy)", s in (200, 201) and _cxl2.get("status") == "cancelled", _cxl2)
    # --- ads: types (note 36), areas (note 12), unified section (note 36) ---
    s, _types = call("GET", "/ads/types")
    check("R14 GET /ads/types: 20+ general types, incl. بيع / حيوانات / مفقودات",
          s == 200 and len(_types.get("types", [])) >= 20 and "بيع" in _types.get("types", []) and "حيوانات" in _types.get("types", []) and "مفقودات" in _types.get("types", []), _types)
    s, _areas = call("GET", "/ads/areas")
    _al = _areas.get("areas", []) if s == 200 else []
    check("R14 GET /ads/areas: «الكل» FIRST, then city + every village",
          s == 200 and _al and _al[0] == "الكل" and "ديرب نجم" in _al and all(v in _al for v in ["بهنيا", "المناحريت", "طحا المرج", "العصايد", "صفط زريق", "كفر الجنيدي"]), _al)
    s, _uni0 = call("GET", "/ads/unified")
    # Fix round 15, R-18 — the single merged section is now named
    # «الإعلانات المبوبة» (was «إعلانات أهالي ديرب» in round 14).
    check("R14 GET /ads/unified: one merged section (الإعلانات المبوبة)",
          s == 200 and _uni0.get("section") == "unified" and _uni0.get("sectionNameAr") == "الإعلانات المبوبة" and isinstance(_uni0.get("ads"), list), _uni0)
    s, _ad14 = call("POST", "/ads", vendor,
                    {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R14 — بيع", "price": 200,
                     "paidAmount": 200, "receiptNumber": "RC-R14123456", "paymentMethod": "cash",
                     "adType": "بيع", "area": "بهنيا"})
    check("R14 ad created with النوع=بيع + area=بهنيا",
          s in (200, 201) and _ad14.get("adType") == "بيع" and _ad14.get("area") == "بهنيا", _ad14)
    s, _adbad = call("POST", "/ads", vendor,
                     {"vendorId": rest["id"], "package": "weekly", "titleAr": "x", "price": 1, "adType": "نوع غير موجود"})
    check("R14 ad with an unknown type -> 400", s == 400, _adbad)
    s, _adbad2 = call("POST", "/ads", vendor,
                      {"vendorId": rest["id"], "package": "weekly", "titleAr": "x", "price": 1, "area": "قرية غير موجودة"})
    check("R14 ad with an unknown area -> 400", s == 400, _adbad2)
    _ad14_id = _ad14.get("id")
    if _ad14_id:
        s, b = call("POST", f"/ads/{_ad14_id}/review", admin, {"status": "approved"})
        check("R14 owner approves the typed ad", s in (200, 201) and b.get("status") == "approved", b)
        s, _uni = call("GET", "/ads/unified")
        check("R14 approved typed ad is in the unified list",
              s == 200 and any(a.get("id") == _ad14_id for a in _uni.get("ads", [])), f"n={_uni.get('count')}")
        s, _act = call("GET", "/ads/active?type=بيع")
        check("R14 /ads/active?type=بيع contains the ad",
              s == 200 and any(a.get("id") == _ad14_id for a in _act), f"n={len(_act)}")
        s, _act2 = call("GET", "/ads/active?type=شراء")
        check("R14 /ads/active?type=شراء does NOT contain the بيع ad",
              s == 200 and not any(a.get("id") == _ad14_id for a in _act2), f"n={len(_act2)}")
        s, _act3 = call("GET", "/ads/active?area=بهنيا")
        check("R14 /ads/active?area=بهنيا contains the ad",
              s == 200 and any(a.get("id") == _ad14_id for a in _act3), f"n={len(_act3)}")
        s, _old = call("GET", f"/ads/{ad_id}", admin)
        check("R14 pre-merge ad record still reachable (no data loss)",
              s == 200 and _old.get("id") == ad_id, _old)
# ================= ROUND 35 — HALLS (R35-HALLS, fix worker F-Halls) =================
# Staged hall deposit (D-02), hall period double-booking (D-03), hoursCount
# forced to 1 (D-04), halls reports bucket (D-05), viewing overlap + grid
# (D-06), viewing hours unset = no viewing (D-08), admin matrix override
# removed (D-03), midnight-wrap (D-10), vendor-status gate (D-11), hall
# deposit-band refunds (D-18), meeting appointments via viewing slots
# (D-42), §13 service products (D-21). Dates are per-run (random offset)
# so a re-run never collides with the prior run's bookings.
_R35_OFF = random.randint(100, 150)
_R35_BASE = _cairo_today() + datetime.timedelta(days=_R35_OFF)
_R35_WED = _next_wd(_R35_BASE, 2)
_R35_THU = _next_wd(_R35_BASE, 3)
_R35_FRI = _next_wd(_R35_BASE, 4)
_R35_WTHU = _next_wd(_dec1 + datetime.timedelta(days=14), 3)   # winter Thursday, ~2w after R14's
_R35_WTHU2 = _next_wd(_dec1 + datetime.timedelta(days=21), 3)  # second winter Thursday
_R35_WTHU3 = _next_wd(_dec1 + datetime.timedelta(days=28), 3)  # third winter Thursday (full-pay path)
_R35_D5 = _cairo_today() + datetime.timedelta(days=5)
_evt2_vendor = next((v for v in vendors if "استوديو" in v["nameAr"]), None)
if _hall and _hall_vendor and _evt2_vendor:
    _r35_hv = _hall_vendor["id"]
    # Setup: owner re-asserts the R14 matrix + viewing hours (idempotent).
    s, _r35_hp = call("PATCH", f"/resources/{_hid}/hall-pricing", hsv_owner,
                      {"dayPrice": 8000, "nightPrice": 12000, "winterDayPrice": 7000, "winterNightPrice": 10000,
                       "summerDayPrice": 9000, "summerNightPrice": 15000, "thursdayPremiumPercent": 25})
    check("R35 owner re-sets hall matrix (same R14 values)",
          s in (200, 201) and _r35_hp.get("customized") is True, _r35_hp)
    s, _r35_vh = call("PATCH", f"/vendors/{_r35_hv}/viewing-hours", hsv_owner,
                      {"fromTime": "10:00", "toTime": "18:00", "slotMinutes": 60, "days": [5, 6]})
    check("R35 owner re-sets viewing hours Fri+Sat 10:00-18:00",
          s in (200, 201) and _r35_vh.get("fromTime") == "10:00", _r35_vh)
    # --- D9: admin (and customer) can no longer overwrite the matrix ---
    s, _r35_hp_admin = call("PATCH", f"/resources/{_hid}/hall-pricing", admin, {"dayPrice": 1, "nightPrice": 2})
    check("R35 admin cannot set hall prices -> 403 (D-03)", s == 403, _r35_hp_admin)
    # --- D3: hall double-booking is per PERIOD, not per startTime ---
    s, _r35_b1 = call("POST", "/bookings", customer,
                      {"resourceId": _hid, "date": _R35_WED.isoformat(), "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R35 hall day booking 10:00 -> 201",
          s in (200, 201) and _r35_b1.get("id"), _r35_b1)
    s, _r35_b2 = call("POST", "/bookings", vendor,
                      {"resourceId": _hid, "date": _R35_WED.isoformat(), "startTime": "11:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R35 second day booking same date 11:00 -> 409 (same period)",
          s == 409, _r35_b2)
    s, _r35_b3 = call("POST", "/bookings", vendor,
                      {"resourceId": _hid, "date": _R35_WED.isoformat(), "startTime": "19:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R35 night booking same date 19:00 -> 201 (other period)",
          s in (200, 201) and _r35_b3.get("id"), _r35_b3)
    # --- D4: hoursCount is forced to 1 for halls (quote == charge) ---
    s, _r35_q = call("GET", f"/resources/{_hid}/hall-price?date={_R35_THU.isoformat()}&timeOfDay=day")
    _r35_qprice = float(_r35_q.get("price")) if s == 200 else None
    s, _r35_b4 = call("POST", "/bookings", customer,
                      {"resourceId": _hid, "date": _R35_THU.isoformat(), "startTime": "12:00", "hoursCount": 3, "paymentMethod": "vodafone_cash"})
    check("R35 hall booking hoursCount=3 charges ONE period price (== quote) and stores hoursCount 1",
          s in (200, 201) and _r35_qprice is not None and float(_r35_b4.get("totalPrice")) == _r35_qprice and _r35_b4.get("hoursCount") == 1, _r35_b4)
    # --- D10: hall booking whose end wraps past midnight -> 400 ---
    s, _r35_b5 = call("POST", "/bookings", customer,
                      {"resourceId": _hid, "date": _R35_WED.isoformat(), "startTime": "23:30", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R35 hall booking 23:30 (end wraps past midnight) -> 400 outside hours",
          s == 400, _r35_b5)
    # --- D1: staged deposit — deposit receipt, confirm, balance receipt, confirm ---
    s, _r35_qn = call("GET", f"/resources/{_hid}/hall-price?date={_R35_WTHU.isoformat()}&timeOfDay=night")
    _r35_night_total = float(_r35_qn.get("price")) if s == 200 else 12500
    s, _r35_dep = call("GET", f"/resources/{_hid}/hall-pricing")
    _r35_deposit = float(_r35_dep.get("depositAmount")) if s == 200 else 3000
    _r35_balance = round(_r35_night_total - _r35_deposit, 2)
    s, _r35_bk = call("POST", "/bookings", customer,
                      {"resourceId": _hid, "date": _R35_WTHU.isoformat(), "startTime": "19:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R35 hall booking winter Thu night total == quoted period price",
          s in (200, 201) and float(_r35_bk.get("totalPrice")) == _r35_night_total, _r35_bk)
    _r35_bid = _r35_bk.get("id") if s in (200, 201) else None
    if _r35_bid:
        s, _r35_wrong = call("POST", f"/bookings/{_r35_bid}/receipt", customer,
                             {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_deposit + 100})
        check("R35 receipt of an amount that is neither deposit nor total is rejected",
              s == 400, _r35_wrong)
        s, _r35_rdep = call("POST", f"/bookings/{_r35_bid}/receipt", customer,
                            {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_deposit})
        check("R35 deposit receipt accepted (receipt_submitted)",
              s in (200, 201) and _r35_rdep.get("paymentStatus") == "receipt_submitted", _r35_rdep)
        s, _r35_rbal_early = call("POST", f"/bookings/{_r35_bid}/receipt", customer,
                                  {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_balance})
        check("R35 balance receipt while the deposit receipt is pending is rejected",
              s in (400, 409), _r35_rbal_early)
        s, _r35_cdep = call("POST", f"/bookings/{_r35_bid}/confirm-receipt", hsv_owner, {})
        check("R35 vendor confirms deposit -> confirmed + partially_paid, depositPaid + balanceDue tracked",
              s in (200, 201) and _r35_cdep.get("status") == "confirmed" and _r35_cdep.get("paymentStatus") == "partially_paid"
              and float(_r35_cdep.get("depositPaid", 0)) == _r35_deposit and float(_r35_cdep.get("paidAmount", 0)) == _r35_deposit
              and float(_r35_cdep.get("balanceDue", -1)) == _r35_balance, _r35_cdep)
        s, _r35_rbal = call("POST", f"/bookings/{_r35_bid}/receipt", customer,
                            {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_balance})
        check("R35 balance receipt accepted after deposit confirmed",
              s in (200, 201), _r35_rbal)
        s, _r35_cbal = call("POST", f"/bookings/{_r35_bid}/confirm-receipt", hsv_owner, {})
        check("R35 vendor confirms balance -> paid in full, balanceDue 0",
              s in (200, 201) and _r35_cbal.get("paymentStatus") == "paid"
              and float(_r35_cbal.get("paidAmount", 0)) == _r35_night_total and float(_r35_cbal.get("balanceDue", -1)) == 0, _r35_cbal)
        s, _r35_rextra = call("POST", f"/bookings/{_r35_bid}/receipt", customer,
                              {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 100})
        check("R35 receipt after full payment -> 400 already paid", s == 400, _r35_rextra)
    # --- D1 full-pay alternative: the whole total up front at the deposit stage ---
    s, _r35_bkfp = call("POST", "/bookings", customer,
                        {"resourceId": _hid, "date": _R35_WTHU3.isoformat(), "startTime": "19:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_bidfp = _r35_bkfp.get("id") if s in (200, 201) else None
    if _r35_bidfp:
        _r35_totfp = float(_r35_bkfp.get("totalPrice"))
        s, _r35_rfp = call("POST", f"/bookings/{_r35_bidfp}/receipt", customer,
                           {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_totfp})
        check("R35 full-total receipt at the deposit stage is accepted (pay-everything-up-front)",
              s in (200, 201), _r35_rfp)
        s, _r35_cfp = call("POST", f"/bookings/{_r35_bidfp}/confirm-receipt", hsv_owner, {})
        check("R35 full-pay confirm -> paid in full, depositPaid == deposit, balanceDue 0",
              s in (200, 201) and _r35_cfp.get("paymentStatus") == "paid"
              and float(_r35_cfp.get("depositPaid", -1)) == _r35_deposit
              and float(_r35_cfp.get("paidAmount", 0)) == _r35_totfp
              and float(_r35_cfp.get("balanceDue", -1)) == 0, _r35_cfp)
    # --- D1 via mark-paid: deposit declaration, then balance on the confirmed booking ---
    s, _r35_bk2 = call("POST", "/bookings", customer,
                       {"resourceId": _hid, "date": _R35_WTHU2.isoformat(), "startTime": "12:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_bid2 = _r35_bk2.get("id") if s in (200, 201) else None
    if _r35_bid2:
        _r35_tot2 = float(_r35_bk2.get("totalPrice"))
        s, _r35_mp = call("POST", f"/bookings/{_r35_bid2}/mark-paid", customer,
                          {"receiptNumber": _r15_receipt(), "amount": _r35_deposit})
        check("R35 mark-paid deposit -> receipt_submitted with the deposit as receiptAmount",
              s in (200, 201) and _r35_mp.get("paymentStatus") == "receipt_submitted"
              and float(_r35_mp.get("receiptAmount", 0)) == _r35_deposit, _r35_mp)
        s, _r35_cf2 = call("POST", f"/bookings/{_r35_bid2}/confirm-payment", hsv_owner, {})
        check("R35 confirm-payment alias confirms the deposit -> partially_paid",
              s in (200, 201) and _r35_cf2.get("paymentStatus") == "partially_paid"
              and float(_r35_cf2.get("depositPaid", 0)) == _r35_deposit, _r35_cf2)
        s, _r35_mp2 = call("POST", f"/bookings/{_r35_bid2}/mark-paid", customer,
                           {"receiptNumber": _r15_receipt(), "amount": round(_r35_tot2 - _r35_deposit, 2)})
        # العربون مؤكد أصلًا: الحالة partially_paid وإيصال الباقي معلّق.
        check("R35 mark-paid balance on the confirmed booking is accepted",
              s in (200, 201) and _r35_mp2.get("paymentStatus") == "partially_paid"
              and _r35_mp2.get("receiptStatus") == "pending", _r35_mp2)
        s, _r35_cf3 = call("POST", f"/bookings/{_r35_bid2}/confirm-receipt", hsv_owner, {})
        check("R35 balance confirmed -> paid in full",
              s in (200, 201) and _r35_cf3.get("paymentStatus") == "paid"
              and float(_r35_cf3.get("paidAmount", 0)) == _r35_tot2, _r35_cf3)
    # --- S5-D3/D-18: hall deposit-band refunds ---
    s, _r35_bk3 = call("POST", "/bookings", customer,
                       {"resourceId": _hid, "date": _R35_WTHU.isoformat(), "startTime": "12:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_bid3 = _r35_bk3.get("id") if s in (200, 201) else None
    if _r35_bid3:
        call("POST", f"/bookings/{_r35_bid3}/receipt", customer,
             {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_deposit})
        call("POST", f"/bookings/{_r35_bid3}/confirm-receipt", hsv_owner, {})
        s, _r35_cx3 = call("POST", f"/bookings/{_r35_bid3}/cancel", customer)
        _r35_rf3 = _r35_cx3.get("refund") or {}
        check("R35 deposit-only cancel >7d out -> full deposit refund (hall_full_7d)",
              s in (200, 201) and float(_r35_rf3.get("amount", -1)) == _r35_deposit and _r35_rf3.get("rule") == "hall_full_7d", _r35_rf3)
    s, _r35_bk4 = call("POST", "/bookings", customer,
                       {"resourceId": _hid, "date": _R35_D5.isoformat(), "startTime": "12:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_bid4 = _r35_bk4.get("id") if s in (200, 201) else None
    if _r35_bid4:
        _r35_tot4 = float(_r35_bk4.get("totalPrice"))
        call("POST", f"/bookings/{_r35_bid4}/receipt", customer,
             {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_deposit})
        call("POST", f"/bookings/{_r35_bid4}/confirm-receipt", hsv_owner, {})
        call("POST", f"/bookings/{_r35_bid4}/receipt", customer,
             {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": round(_r35_tot4 - _r35_deposit, 2)})
        call("POST", f"/bookings/{_r35_bid4}/confirm-receipt", hsv_owner, {})
        s, _r35_cx4 = call("POST", f"/bookings/{_r35_bid4}/cancel", customer)
        _r35_rf4 = _r35_cx4.get("refund") or {}
        check("R35 fully-paid cancel 5d out -> deposit 50% + balance full (hall_deposit_half_3d)",
              s in (200, 201) and float(_r35_rf4.get("amount", -1)) == round(0.5 * _r35_deposit + (_r35_tot4 - _r35_deposit), 2)
              and _r35_rf4.get("rule") == "hall_deposit_half_3d", _r35_rf4)
    # --- D5: halls section bucket in the reports windows ---
    s, _r35_rep = call("GET", "/admin/reports/bookings-counts", admin)
    _r35_secs = ((_r35_rep.get("windows") or {}).get("all") or {}).get("sections") or {}
    check("R35 bookings-counts windows carry a halls bucket (>= 1 hall booking)",
          s == 200 and isinstance(_r35_secs.get("halls"), int) and _r35_secs.get("halls", 0) >= 1, _r35_secs)
    # --- D6/D8/D10/D11/D-42: viewing requests ---
    s, _r35_vr_unset = call("POST", "/viewing-requests", customer,
                            {"vendorId": _evt2_vendor["id"], "date": _R35_FRI.isoformat(), "startTime": "12:00"})
    check("R35 viewing request, hours unset -> 400 (D-20)", s == 400, _r35_vr_unset)
    s, _r35_vr1 = call("POST", "/viewing-requests", customer,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "17:00"})
    check("R35 viewing Fri 17:00 -> 201", s in (200, 201) and str(_r35_vr1.get("requestNumber", "")).startswith("VW-"), _r35_vr1)
    s, _r35_vr2 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "17:30"})
    check("R35 viewing Fri 17:30 off-grid overlapping -> 400", s == 400, _r35_vr2)
    s, _r35_vr3 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "17:00"})
    check("R35 viewing Fri 17:00 exact duplicate -> 409", s == 409, _r35_vr3)
    s, _r35_mt1 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "17:00", "purpose": "meeting", "notes": "موعد مقابلة صاحب القاعة"})
    check("R35 meeting 17:00 overlapping the viewing -> 409 (D-42)", s == 409, _r35_mt1)
    s, _r35_mt2 = call("POST", "/viewing-requests", vendor,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "18:00", "purpose": "meeting", "notes": "موعد مقابلة صاحب القاعة"})
    check("R35 meeting 18:00 (after the viewing ends) -> 201 with purpose meeting",
          s in (200, 201) and _r35_mt2.get("purpose") == "meeting", _r35_mt2)
    s, _r35_mt3 = call("POST", "/viewing-requests", customer,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "18:30", "purpose": "meeting", "notes": "موعد مقابلة"})
    check("R35 meeting 18:30 overlapping the 18:00 meeting -> 409", s == 409, _r35_mt3)
    s, _r35_vr4 = call("POST", "/viewing-requests", customer,
                       {"vendorId": _r35_hv, "date": _R35_FRI.isoformat(), "startTime": "21:30"})
    check("R35 viewing 21:30 (ends past close) -> 400", s == 400, _r35_vr4)
    # D11: a pending (not yet approved) vendor takes no viewing requests.
    _r35_pend_tok, _r35_pend_uid, _r35_pend_mail = _mk_email_user("r35pend", "صاحب نشاط اختبار R35")
    s, _r35_pend_v = call("POST", "/vendors", _r35_pend_tok,
                          {"nameAr": "نشاط اختبار R35 — قيد الاعتماد", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
    if s in (200, 201) and _r35_pend_v.get("id"):
        s, _r35_vr_pend = call("POST", "/viewing-requests", customer,
                               {"vendorId": _r35_pend_v["id"], "date": _R35_FRI.isoformat(), "startTime": "12:00"})
        check("R35 viewing request to a pending vendor -> 400 (D-11)", s == 400, _r35_vr_pend)
        call("PATCH", f"/vendors/{_r35_pend_v['id']}/active", admin, {"active": False})
    # --- D-21: §13 service products on the photo studio + service booking ---
    s, _r35_evt2_prods = call("GET", f"/vendors/{_evt2_vendor['id']}/products")
    _r35_svcs = [p for p in (_r35_evt2_prods if isinstance(_r35_evt2_prods, list) else []) if p.get("kind") == "service"]
    check("R35 photo studio carries kind='service' products (D-21)",
          s == 200 and len(_r35_svcs) >= 3, [p.get("nameAr") for p in _r35_svcs])
    if _r35_svcs:
        # R36 (D-48): the studio vendor has no registered payment details;
        # register an explicit wallet as its real owner before booking.
        s, _r36_svcpd = call("PATCH", f"/vendors/{_evt2_vendor['id']}/payment-details", hsv_owner, {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
        assert s == 200, f"R36 studio wallet -> {s} {_r36_svcpd}"
        _r35_svc = _r35_svcs[0]
        s, _r35_sbk = call("POST", "/bookings/service", customer,
                           {"vendorId": _evt2_vendor["id"], "productId": _r35_svc["id"], "date": _R35_WED.isoformat(),
                            "timeSlot": "12:00", "paymentMethod": "vodafone_cash", "notes": "حجز خدمة تصوير — R35"})
        check("R35 service booking on the studio product -> 201, priced from the product",
              s in (200, 201) and float(_r35_sbk.get("totalPrice", -1)) == float(_r35_svc.get("price")), _r35_sbk)
        if s in (200, 201) and _r35_sbk.get("id"):
            s, _r35_sbk_cx = call("POST", f"/bookings/{_r35_sbk['id']}/cancel", customer)
            check("R35 service booking cancelled (fixture tidy)", s in (200, 201), _r35_sbk_cx)
    # --- cleanup: cancel my hall bookings + viewing requests ---
    for _r35_b, _r35_tok in ((_r35_b1, customer), (_r35_b3, vendor), (_r35_b4, customer), (_r35_bk, customer), (_r35_bkfp, customer), (_r35_bk2, customer)):
        if isinstance(_r35_b, dict) and _r35_b.get("id"):
            call("POST", f"/bookings/{_r35_b['id']}/cancel", _r35_tok)
    for _r35_v, _r35_tok in ((_r35_vr1, customer), (_r35_mt2, vendor)):
        if isinstance(_r35_v, dict) and _r35_v.get("id"):
            call("PATCH", f"/viewing-requests/{_r35_v['id']}/status", _r35_tok, {"status": "cancelled"})
# --- ROUND 14 B6: ADMIN BACKEND (notes 39-49) ---
_b6_today = _cairo_today().isoformat()

# B6-1 ticket detail + notification carry the sender's name + subject
_b6_tok, _b6_uid, _b6_mail = _mk_email_user("b6ticket", "عميل تذكرة B6")
s, _b6tk = call("POST", "/tickets", _b6_tok, {"type": "other", "subject": "تذكرة اختبار B6 — استفسار"})
check("B6 ticket created", s in (200, 201) and _b6tk.get("id"), _b6tk)
_b6_tid = _b6tk.get("id")
s, _b6td = call("GET", f"/tickets/{_b6_tid}", admin)
check("B6 ticket detail opens with sender name + subject (not an empty page)",
      s == 200 and _b6td.get("senderName") == _pad_name("عميل تذكرة B6") and _b6td.get("subject") == "تذكرة اختبار B6 — استفسار" and isinstance(_b6td.get("replies"), list), _b6td)
s, _b6notes = call("GET", "/notifications", admin)
_b6tn = next((n for n in _b6notes if (n.get("data") or {}).get("ticketId") == _b6_tid), None) if s == 200 else None
check("B6 ticket notification carries sender name + subject",
      _b6tn is not None and (_b6tn.get("data") or {}).get("senderName") == _pad_name("عميل تذكرة B6") and _pad_name("عميل تذكرة B6") in (_b6tn.get("bodyAr") or "") and (_b6tn.get("data") or {}).get("subject") == "تذكرة اختبار B6 — استفسار", _b6tn)

# B6-2 approval persistence + vendor-not-found (notes 39, 40)
_b6_bad_uuid = "00000000-0000-0000-0000-000000000000"
s, _b6ap = call("POST", f"/vendors/{_b6_bad_uuid}/approve", admin, {})
check("B6 approving a non-existent vendor is 404 Arabic (R4-D502)", s == 404 and "غير موجود" in str(_b6ap.get("message", "")), _b6ap)
s, _b6jv = call("POST", "/vendors", _b6_tok, {"nameAr": "نشاط اختبار B6", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("B6 join-request vendor created", s in (200, 201) and _b6jv.get("id"), _b6jv)
_b6_vid = _b6jv.get("id")
s, _b6jr = call("GET", "/join-requests", admin)
_b6_jr_row = next((r for r in (_b6jr.get("requests") or []) if r.get("id") == _b6_vid), None) if s == 200 else None
check("B6 join-requests row carries explicit vendorId", _b6_jr_row is not None and _b6_jr_row.get("vendorId") == _b6_vid, _b6_jr_row)
s, _b6ap2 = call("POST", f"/vendors/{_b6_vid}/approve", admin, {"ownerId": _b6_uid})
check("B6 vendor approval succeeds", s in (200, 201) and (_b6ap2.get("vendor") or {}).get("status") == "approved", _b6ap2)
s, _b6ap3 = call("GET", f"/vendors/{_b6_vid}")
check("B6 approval PERSISTS on reload (still approved)", s == 200 and _b6ap3.get("status") == "approved", _b6ap3)
s, _b6ap4 = call("POST", f"/vendors/{_b6_vid}/approve", admin, {"ownerId": _b6_uid})
check("B6 approving an already-approved vendor is 409", s == 409, _b6ap4)
# B6-8 audit log rows carry the resource name (note 49) — checked here,
# right after the approval, because the audit list keeps only the newest 200 rows
s, _b6audit2 = call("GET", "/admin/audit-log", admin)
_b6_vappr = next((a for a in (_b6audit2 if isinstance(_b6audit2, list) else []) if a.get("action") == "vendor.approved" and a.get("resourceId") == _b6_vid), None)
check("B6 vendor approval audit row carries the vendor name", _b6_vappr is not None and _b6_vappr.get("resourceName") == "نشاط اختبار B6", _b6_vappr)
# courier join-request row carries explicit courierId
s, _b6cj = call("POST", "/couriers/join-request", _b6_tok, {"detail": "معايا موتوسيكل — B6", "gpsAcknowledged": True})
_b6_cid = _b6cj.get("id") if s in (200, 201) else None
s, _b6jr2 = call("GET", "/join-requests", admin)
_b6_cj_row = next((r for r in (_b6jr2.get("requests") or []) if r.get("id") == _b6_cid), None) if s == 200 and _b6_cid else None
check("B6 join-requests courier row carries explicit courierId", _b6_cj_row is not None and _b6_cj_row.get("courierId") == _b6_cid, _b6_cj_row)

# B6-3 subscription plan edit (note 40)
s, _b6plans = call("GET", "/subscriptions/plans", admin)
_b6_plan = _b6plans[0]
_b6_orig_price = float(_b6_plan["priceMonthly"])
_b6_new_price = _b6_orig_price + 111
s, _b6pe = call("PATCH", f"/subscriptions/plans/{_b6_plan['id']}", admin, {"priceMonthly": _b6_new_price})
check("B6 plan price edited", s == 200 and float(_b6pe.get("priceMonthly")) == _b6_new_price, _b6pe)
s, _b6plans2 = call("GET", "/subscriptions/plans", admin)
_b6_plan2 = next((p for p in _b6plans2 if p["id"] == _b6_plan["id"]), None)
check("B6 edited plan price persists on reload", _b6_plan2 is not None and float(_b6_plan2["priceMonthly"]) == _b6_new_price, _b6_plan2)
s, _b6subs = call("GET", "/subscriptions/admin/subscribers", admin)
_b6_rest_row = next((x for x in (_b6subs.get("subscribers") or []) if x["vendorId"] == rest["id"]), None)
check("B6 existing subscription re-prices from the edited plan", _b6_rest_row is not None and abs(float(_b6_rest_row.get("amountMonthly")) - _b6_new_price) < 0.01, _b6_rest_row)
s, _b6audit = call("GET", "/admin/audit-log", admin)
_b6_audit_row = next((a for a in (_b6audit if isinstance(_b6audit, list) else []) if a.get("action") == "plan.price_updated" and a.get("resourceId") == _b6_plan["id"]), None)
check("B6 plan edit is audit-logged with the plan name", _b6_audit_row is not None and _b6_audit_row.get("resourceName") == _b6_plan["nameAr"], _b6_audit_row)
expect403("B6 customer cannot edit a plan", "PATCH", f"/subscriptions/plans/{_b6_plan['id']}", customer, {"priceMonthly": 1})
s, _b6bad = call("PATCH", f"/subscriptions/plans/{_b6_plan['id']}", admin, {"priceMonthly": -5})
check("B6 negative plan price rejected (400)", s == 400, _b6bad)
s, _b6nf = call("PATCH", f"/subscriptions/plans/{_b6_bad_uuid}", admin, {"priceMonthly": 5})
check("B6 unknown plan edit is 404", s == 404, _b6nf)
# restore the original price so later runs / live checks see the seeded value
s, _b6restore = call("PATCH", f"/subscriptions/plans/{_b6_plan['id']}", admin, {"priceMonthly": _b6_orig_price})
check("B6 plan price restored", s == 200 and float(_b6restore.get("priceMonthly")) == _b6_orig_price, _b6restore)

# B6-4 reports filters (notes 41 + 46) + two-activity merchant
s, _b6rep = call("GET", "/admin/reports/bookings-counts", admin)
check("B6 reports carry filtered rows + totals", s == 200 and isinstance(_b6rep.get("rows"), list) and isinstance(_b6rep.get("totals"), dict) and _b6rep["totals"].get("bookings") == _b6rep.get("total"), _b6rep.get("totals"))
s, _b6rep_cat = call("GET", f"/admin/reports/bookings-counts?category={cats[1]['id']}", admin)
check("B6 reports category filter returns only that category", s == 200 and all(r["category"] == cats[1]["id"] for r in (_b6rep_cat.get("rows") or [])), _b6rep_cat.get("rows"))
s, _b6rep_v = call("GET", f"/admin/reports/bookings-counts?vendorId={rest['id']}", admin)
check("B6 reports vendor filter returns only that vendor", s == 200 and len(_b6rep_v.get("rows") or []) >= 1 and all(r["vendorId"] == rest["id"] for r in (_b6rep_v.get("rows") or [])), _b6rep_v.get("rows"))
s, _b6rep_fut = call("GET", "/admin/reports/bookings-counts?from=2100-01-01&to=2100-12-31", admin)
check("B6 reports future date range returns empty rows + zero totals", s == 200 and _b6rep_fut.get("rows") == [] and _b6rep_fut["totals"] == {"bookings": 0, "orders": 0, "revenue": 0, "commissions": 0, "refunds": 0, "refundsOwed": 0, "pendingOwed": 0}, _b6rep_fut)
s, _b6rep_all = call("GET", "/admin/reports/bookings-counts?from=2000-01-01&to=2100-12-31", admin)
check("B6 reports wide date range includes everything", s == 200 and _b6rep_all["totals"].get("bookings") == _b6rep_all.get("total"), _b6rep_all.get("totals"))
_b6_2a_tok, _b6_2a_uid, _b6_2a_mail = _mk_email_user("b6twoact", "تاجر نشاطين B6")
s, _b6v1 = call("POST", "/vendors/owner", admin, {"nameAr": "نشاط B6 الأول", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "ownerId": _b6_2a_uid, "amountMonthly": 300, "lat": 30.751545, "lng": 31.457491})
check("B6 first activity of two-activity merchant created", s in (200, 201) and _b6v1.get("id"), _b6v1)
s, _b6v2 = call("POST", "/vendors/owner", admin, {"nameAr": "نشاط B6 الثاني", "categoryId": cats[2]["id"], "city": "ديرب نجم", "area": "وسط البلد", "ownerId": _b6_2a_uid, "amountMonthly": 400, "lat": 30.751545, "lng": 31.457491})
check("B6 second activity of two-activity merchant created", s in (200, 201) and _b6v2.get("id"), _b6v2)
s, _b6rep_2a = call("GET", f"/admin/reports/bookings-counts?ownerId={_b6_2a_uid}", admin)
_b6_rows_2a = _b6rep_2a.get("rows") or []
check("B6 two-activity merchant appears as two rows (one per activity, same owner)",
      s == 200 and len(_b6_rows_2a) == 2 and len({_b6r["ownerName"] for _b6r in _b6_rows_2a}) == 1 and len({_b6r["categoryName"] for _b6r in _b6_rows_2a}) == 2, _b6_rows_2a)
s, _b6rep_2a2 = call("GET", f"/admin/reports/bookings-counts?vendorId={_b6_2a_uid}", admin)
check("B6 vendorId filter also accepts the merchant's user id (both activities)", s == 200 and len(_b6rep_2a2.get("rows") or []) == 2, _b6rep_2a2.get("rows"))

# B6-5 employee persistence + search (notes 44 + 47)
_b6_emp_phone = "0100000" + str(random.randint(1000, 9999))
s, _b6e = call("POST", "/admin/employees/with-user", admin, {"fullName": "موظف اختبار B ستة عام", "phone": _b6_emp_phone, "jobTitle": "كاشير B6", "hireDate": _b6_today})
_b6_emp = (_b6e.get("employee") or {}) if s in (200, 201) else {}
_b6_emp_id = _b6_emp.get("id")
check("B6 employee created and persisted", s in (200, 201) and _b6_emp_id, _b6e)
s, _b6el = call("GET", "/admin/employees", admin)
check("B6 new employee is findable in the list right after creation", s == 200 and any(e.get("id") == _b6_emp_id for e in _b6el), len(_b6el) if isinstance(_b6el, list) else _b6el)
s, _b6el_q = call("GET", "/admin/employees?q=موظف اختبار B ستة عام", admin)
check("B6 employee search by name finds him", s == 200 and any(e.get("id") == _b6_emp_id for e in _b6el_q), _b6el_q)
s, _b6el_q2 = call("GET", "/admin/employees?q=كاشير B6", admin)
check("B6 employee search by job title finds him", s == 200 and any(e.get("id") == _b6_emp_id for e in _b6el_q2), _b6el_q2)
s, _b6el_d = call("GET", f"/admin/employees?from={_b6_today}&to={_b6_today}", admin)
check("B6 employee search by hire-date range finds him", s == 200 and any(e.get("id") == _b6_emp_id for e in _b6el_d), _b6el_d)
s, _b6el_n = call("GET", "/admin/employees?q=zzz-no-such-employee", admin)
check("B6 employee search with no match returns empty", s == 200 and _b6el_n == [], _b6el_n)
# owner-linked employee cannot be terminated (note 45)
s, _b6own_e = call("POST", "/admin/employees/with-user", admin, {"fullName": "مالك المنصة اختبار عام", "phone": "01000000000", "jobTitle": "مالك المنصة", "userId": admin_id})
if s == 409:
    # re-run against the same DB: the owner-linked row already exists — reuse it
    s, _b6own_list = call("GET", "/admin/employees", admin)
    _b6own_row = next((e for e in _b6own_list if e.get("userId") == admin_id), None) if s == 200 else None
    _b6own_e = {"employee": _b6own_row} if _b6own_row else {}
_b6own_emp_id = (_b6own_e.get("employee") or {}).get("id")
check("B6 owner-linked employee row exists", _b6own_emp_id is not None, _b6own_e)
if _b6own_emp_id:
    s, _b6term = call("PATCH", f"/admin/employees/{_b6own_emp_id}", admin, {"accountStatus": "terminated"})
    check("B6 terminating the owner-linked employee is 403", s == 403, _b6term)
    s, _b6own_after = call("GET", f"/admin/employees/{_b6own_emp_id}", admin)
    check("B6 owner-linked employee still active after the refused terminate", s == 200 and _b6own_after.get("accountStatus") == "active", _b6own_after)

# B6-6 merchant search (note 47)
s, _b6vq = call("GET", "/vendors?q=نشاط B6", admin)
check("B6 vendor search by name finds the B6 businesses", s == 200 and len(_b6vq) >= 2 and all("نشاط B6" in v["nameAr"] for v in _b6vq), len(_b6vq) if isinstance(_b6vq, list) else _b6vq)
s, _b6vq2 = call("GET", f"/vendors?ownerId={_b6_2a_uid}", admin)
check("B6 vendor list by ownerId returns both activities", s == 200 and len(_b6vq2) == 2, _b6vq2)
s, _b6vd = call("GET", f"/vendors?from={_b6_today}&to={_b6_today}", admin)
check("B6 vendor search by creation-date range finds today's businesses", s == 200 and any(v["id"] == _b6v1["id"] for v in _b6vd), len(_b6vd) if isinstance(_b6vd, list) else _b6vd)
s, _b6vd2 = call("GET", "/vendors?from=2100-01-01&to=2100-12-31", admin)
check("B6 vendor search with a future date range returns empty", s == 200 and _b6vd2 == [], _b6vd2)
s, _b6vq3 = call("GET", "/vendors?q=zzz-no-such-vendor", admin)
check("B6 vendor search with no match returns empty", s == 200 and _b6vq3 == [], _b6vq3)

# B6-7 orphan notifications (note 39): a deleted vendor's / ticket's bell
# entries must not survive as links to nothing
s, _b6ov = call("POST", "/vendors", _b6_tok, {"nameAr": "نشاط يتيم B6", "categoryId": cats[1]["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_b6_ovid = _b6ov.get("id") if s in (200, 201) else None
check("B6 orphan-test vendor created", _b6_ovid is not None, _b6ov)
s, _b6on = call("GET", "/notifications", admin)
check("B6 orphan-test vendor's approval notification is in the bell", s == 200 and any((n.get("data") or {}).get("vendorId") == _b6_ovid for n in _b6on), len(_b6on) if isinstance(_b6on, list) else _b6on)
s, _b6odel = call("DELETE", f"/vendors/{_b6_ovid}", admin)
check("B6 orphan-test vendor deleted", s == 200 and _b6odel.get("deleted") is True, _b6odel)
s, _b6on2 = call("GET", "/notifications", admin)
check("B6 deleted vendor's notification is gone from the bell (no orphan)", s == 200 and not any((n.get("data") or {}).get("vendorId") == _b6_ovid for n in _b6on2), len(_b6on2) if isinstance(_b6on2, list) else _b6on2)
s, _b6tdel = call("DELETE", f"/tickets/{_b6_tid}", admin)
check("B6 ticket deleted", s == 200 and _b6tdel.get("deleted") is True, _b6tdel)
s, _b6on3 = call("GET", "/notifications", admin)
check("B6 deleted ticket's notification is gone from the bell (no orphan)", s == 200 and not any((n.get("data") or {}).get("ticketId") == _b6_tid for n in _b6on3), len(_b6on3) if isinstance(_b6on3, list) else _b6on3)
s, _b6cl = call("POST", "/notifications/cleanup-orphans", admin)
check("B6 cleanup-orphans endpoint runs and reports counts", s in (200, 201) and set(("deleted", "deletedVendors", "deletedTickets")).issubset(set(_b6cl.keys())), _b6cl)
expect403("B6 customer cannot run cleanup-orphans", "POST", "/notifications/cleanup-orphans", customer)

# B6 cleanup (test fixtures only; the owner-linked employee row stays — no delete route exists for it)
s, _b6cu4 = call("DELETE", f"/vendors/{_b6_vid}", admin)
check("B6 approved test vendor deleted", s == 200 and _b6cu4.get("deleted") is True, _b6cu4)
s, _b6cu = delete_user_previewed(_b6_2a_uid, admin)
check("B6 two-activity merchant user deleted (cascade)", s == 200 and _b6cu.get("deleted") is True, _b6cu)
s, _b6cu2 = delete_user_previewed(_b6_uid, admin)
check("B6 ticket-test user deleted (cascade)", s == 200 and _b6cu2.get("deleted") is True, _b6cu2)
_b6_emp_user = _b6_emp.get("userId")
if _b6_emp_user:
    s, _b6cu3 = delete_user_previewed(_b6_emp_user, admin)
    check("B6 employee-test user deleted (cascade removes the employee row)", s == 200 and _b6cu3.get("deleted") is True, _b6cu3)

# --- ROUND 8 cleanup (test fixtures only; seeded demo data untouched) ---
for _bid in (_bk8.get("id"), _bk8p.get("id"), _svc1.get("id"), _svc2.get("id")):
    s, _b = call("DELETE", f"/bookings/{_bid}", admin)
    check("R8 fixture bookings cleaned up", s in (200, 404), _b)

# ===== ROUND 14 — DOCTORS (Ahmed notes 19/20/37) =====
# Consultation price + working days/hours + days off + per-follow-up
# prices on the doctor profile; four-part patient name; «كشف جديد» vs
# «إعادة» priced per ordinal; server-side follow-up limit.
import datetime as _dt
def _js_weekday(d):
    return (d.weekday() + 1) % 7  # JS getUTCDay: 0 = Sunday
_R14_BASE = _cairo_today() + _dt.timedelta(days=_OFF + 3)
_R14_FRI = _R14_BASE
while _js_weekday(_R14_FRI) != 5:  # first Friday on/after base
    _R14_FRI += _dt.timedelta(days=1)
_R14_OFF = _R14_FRI + _dt.timedelta(days=1)   # Saturday -> a day off
_R14_NEW = _R14_OFF + _dt.timedelta(days=1)   # Sunday, a working day
_R14_NEW2 = _R14_NEW + _dt.timedelta(days=1)  # Monday, a working day
_R14_OFF_S, _R14_FRI_S = _R14_OFF.isoformat(), _R14_FRI.isoformat()
_R14_NEW_S, _R14_NEW2_S = _R14_NEW.isoformat(), _R14_NEW2.isoformat()
_R14_PAT = "مريض اختبار أحمد محمد"
_R14_PAT2 = "مريضة ثانية سارة أحمد"
_R14_PAT3 = "مريض ثالث خالد محمد"
# seeded doctors carry the round-14 defaults (seed + boot heal)
s, _r14docs = call("GET", "/resources?type=doctor")
_r14seed = _r14docs[0] if _r14docs else {}
check("R14 seeded doctor carries follow-up defaults (count 2, prices [0, 50])",
      s == 200 and _r14seed.get("followUpCount") == 2 and [float(x) for x in (_r14seed.get("followUpPrices") or [])] == [0.0, 50.0], _r14seed)
# a fresh doctor profile: Fri off (workingDays excludes 5), Sat a day off, 2 follow-ups [free, 60]
s, _r14res = call("POST", f"/resources/vendor/{doc_res['vendorId']}", admin, {
    "categoryId": doc_res["categoryId"], "type": "doctor", "nameAr": "عيادة اختبار R14",
    "pricePerUnit": 150, "workingHours": {"from": "09:00", "to": "17:00", "slotMinutes": 60},
    "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [_R14_OFF_S],
    "followUpCount": 2, "followUpPrices": [0, 60],
})
check("R14 doctor profile created with working days/days off/follow-up prices",
      s in (200, 201) and _r14res.get("followUpCount") == 2
      and [float(x) for x in (_r14res.get("followUpPrices") or [])] == [0.0, 60.0]
      and _r14res.get("daysOff") == [_R14_OFF_S] and 5 not in (_r14res.get("workingDays") or []), _r14res)
_r14id = _r14res.get("id")
s, _r14get = call("GET", f"/resources/{_r14id}")
check("R14 GET /resources/:id round-trips the doctor settings",
      s == 200 and _r14get.get("followUpCount") == 2 and _r14get.get("daysOff") == [_R14_OFF_S], _r14get)
s, _r14av_off = call("GET", f"/resources/{_r14id}/availability?date={_R14_OFF_S}")
check("R14 availability flags the day off (dayOff true) + exposes doctorSettings",
      s == 200 and _r14av_off.get("dayOff") is True
      and (_r14av_off.get("doctorSettings") or {}).get("followUpCount") == 2
      and [float(x) for x in ((_r14av_off.get("doctorSettings") or {}).get("followUpPrices") or [])] == [0.0, 60.0], _r14av_off)
s, _r14av_fri = call("GET", f"/resources/{_r14id}/availability?date={_R14_FRI_S}")
check("R14 availability flags the non-working weekday (workingDay false)",
      s == 200 and _r14av_fri.get("workingDay") is False, _r14av_fri)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_OFF_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R14_PAT})
check("R14 booking on a day off rejected 400 doctor_day_off",
      s == 400 and _b.get("reason") == "doctor_day_off", _b)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_FRI_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R14_PAT})
check("R14 booking on a non-working weekday rejected 400 doctor_not_working_day",
      s == 400 and _b.get("reason") == "doctor_not_working_day", _b)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": "أحمد محمد"})
check("R14 doctor booking with a 2-part name rejected 400 (four-part name required)",
      s == 400 and _b.get("reason") == "patient_name_four_parts_required", _b)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "bogus"})
check("R14 invalid visitReason rejected 400", s == 400, _b)
s, _r14new = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "new"})
check("R14 new consultation charges the consultation price (150) + stores visitReason/patientName",
      s in (200, 201) and float(_r14new.get("totalPrice")) == 150 and _r14new.get("visitReason") == "new"
      and _r14new.get("patientName") == _R14_PAT and _r14new.get("followUpOrdinal") is None, _r14new)
# Follow-ups unlock only after the consultation HAPPENED (completed,
# or confirmed+past — bookings-extra anti-gaming); an awaiting future
# consultation no longer counts. Simulate it having happened.
if _r14new.get("id"):
    psql(f"UPDATE bookings SET status='completed' WHERE id='{_r14new['id']}';")
s, _r14fu1 = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "11:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "followup"})
check("R14 1st follow-up is free (0) + ordinal 1",
      s in (200, 201) and float(_r14fu1.get("totalPrice")) == 0 and _r14fu1.get("followUpOrdinal") == 1 and _r14fu1.get("visitReason") == "followup", _r14fu1)
s, _r14fu2 = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "12:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "followup"})
check("R14 2nd follow-up charges its own price (60) + ordinal 2",
      s in (200, 201) and float(_r14fu2.get("totalPrice")) == 60 and _r14fu2.get("followUpOrdinal") == 2, _r14fu2)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "13:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "followup"})
check("R14 3rd follow-up rejected 409 followups_exhausted («الإعادات خلصت ولازم كشف جديد»)",
      s == 409 and _b.get("reason") == "followups_exhausted" and "الإعادات خلصت ولازم كشف جديد" in str(_b.get("message", "")), _b)
s, _r14new2 = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "14:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "new"})
check("R14 a new consultation resets the follow-up allowance (charges 150 again)",
      s in (200, 201) and float(_r14new2.get("totalPrice")) == 150, _r14new2)
if _r14new2.get("id"):
    psql(f"UPDATE bookings SET status='completed' WHERE id='{_r14new2['id']}';")
s, _r14fu1b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "15:00", "paymentMethod": "instapay", "patientName": _R14_PAT, "visitReason": "followup"})
check("R14 follow-up after the new consultation is ordinal 1 again (free)",
      s in (200, 201) and float(_r14fu1b.get("totalPrice")) == 0 and _r14fu1b.get("followUpOrdinal") == 1, _r14fu1b)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "16:00", "paymentMethod": "instapay", "patientName": _R14_PAT2, "visitReason": "followup"})
check("R35/D1 follow-up with NO prior consultation rejected 409 followup_requires_consultation",
      s == 409 and _b.get("reason") == "followup_requires_consultation", _b)
s, _r14pat2new = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW_S, "startTime": "16:00", "paymentMethod": "instapay", "patientName": _R14_PAT2, "visitReason": "new"})
check("R35/D1 PAT2 new consultation after the rejected follow-up (150)",
      s in (200, 201) and float(_r14pat2new.get("totalPrice")) == 150, _r14pat2new)
if _r14pat2new.get("id"):
    psql(f"UPDATE bookings SET status='completed' WHERE id='{_r14pat2new['id']}';")
s, _r14fu_other = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW2_S, "startTime": "13:00", "paymentMethod": "instapay", "patientName": _R14_PAT2, "visitReason": "followup"})
check("R14 follow-ups are counted per patient name (another patient starts at ordinal 1 after her own consultation)",
      s in (200, 201) and _r14fu_other.get("followUpOrdinal") == 1 and float(_r14fu_other.get("totalPrice")) == 0, _r14fu_other)
if _r14fu1.get("id"):
    s, _r14fu1g = call("GET", f"/bookings/{_r14fu1['id']}", customer)
    check("R14 GET /bookings/:id carries visitReason + patientName + followUpOrdinal",
          s == 200 and _r14fu1g.get("visitReason") == "followup" and _r14fu1g.get("patientName") == _R14_PAT and _r14fu1g.get("followUpOrdinal") == 1, _r14fu1g)
else:
    check("R14 GET /bookings/:id carries visitReason + patientName + followUpOrdinal", False, _r14fu1)
s, _b = call("PATCH", f"/resources/{_r14id}", customer, {"followUpCount": 5})
check("R14 customer cannot PATCH a resource (403)", s == 403, _b)
s, _b = call("PATCH", f"/resources/{field_res['id']}", admin, {"followUpCount": 2})
check("R14 doctor settings on a non-doctor resource rejected 400", s == 400, _b)
for _bad, _why in (({"workingDays": [7]}, "weekday 7"), ({"daysOff": ["not-a-date"]}, "bad date"), ({"followUpPrices": [-5]}, "negative price"), ({"followUpCount": 11}, "count 11")):
    s, _b = call("PATCH", f"/resources/{_r14id}", admin, _bad)
    check(f"R14 invalid doctor settings rejected 400 ({_why})", s == 400, _b)
# PATCH persistence: 1 follow-up at 25 — then the 2nd follow-up must 409
s, _r14upd = call("PATCH", f"/resources/{_r14id}", admin, {"followUpCount": 1, "followUpPrices": [25]})
check("R14 PATCH persists followUpCount 1 + prices [25]",
      s == 200 and _r14upd.get("followUpCount") == 1 and [float(x) for x in (_r14upd.get("followUpPrices") or [])] == [25.0], _r14upd)
s, _r14n3 = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW2_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R14_PAT3, "visitReason": "new"})
check("R14 new consultation under the patched profile (150)", s in (200, 201) and float(_r14n3.get("totalPrice")) == 150, _r14n3)
s, _r14f3 = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW2_S, "startTime": "11:00", "paymentMethod": "instapay", "patientName": _R14_PAT3, "visitReason": "followup"})
check("R14 single allowed follow-up charges 25 (ordinal 1)",
      s in (200, 201) and float(_r14f3.get("totalPrice")) == 25 and _r14f3.get("followUpOrdinal") == 1, _r14f3)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r14id, "date": _R14_NEW2_S, "startTime": "12:00", "paymentMethod": "instapay", "patientName": _R14_PAT3, "visitReason": "followup"})
check("R14 2nd follow-up under count 1 rejected 409 followups_exhausted",
      s == 409 and _b.get("reason") == "followups_exhausted", _b)

# ===== FIX ROUND 15 — DOCTORS FOLLOW-UPS (R-07: followUpCount vs followupCount) =====
# The UI reads/writes `followupCount`/`followupPrices` (lowercase u);
# the backend used `followUpCount`/`followUpPrices` only, so every
# doctor loaded with zero follow-ups, the UI rejected every follow-up,
# and saves silently dropped the fields; GET /resources/:id/followups
# did not exist (404). Contract now: accept BOTH casings on write,
# return BOTH on every read, and GET /resources/:id/followups returns
# the config + the patient's live used/remaining state.
_R15_DAY = _R14_NEW2 + _dt.timedelta(days=1)   # Tuesday, a working day
_R15_DAY_S = _R15_DAY.isoformat()
_R15_PAT = "مريض إعادات اختبار أحمد"
# create with LOWERCASE-only fields (also proves the whitelisting
# ValidationPipe on POST no longer strips them)
s, _r15res = call("POST", f"/resources/vendor/{doc_res['vendorId']}", admin, {
    "categoryId": doc_res["categoryId"], "type": "doctor", "nameAr": "عيادة اختبار R15",
    "pricePerUnit": 150, "workingHours": {"from": "09:00", "to": "17:00", "slotMinutes": 60},
    "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [],
    "followupCount": 3, "followupPrices": [0, 10, 20],
})
check("R15 create with lowercase-only followupCount/followupPrices persists + returns BOTH casings",
      s in (200, 201) and _r15res.get("followUpCount") == 3 and _r15res.get("followupCount") == 3
      and [float(x) for x in (_r15res.get("followUpPrices") or [])] == [0.0, 10.0, 20.0]
      and [float(x) for x in (_r15res.get("followupPrices") or [])] == [0.0, 10.0, 20.0], _r15res)
_r15id = _r15res.get("id")
s, _r15get = call("GET", f"/resources/{_r15id}")
check("R15 GET /resources/:id returns BOTH casings",
      s == 200 and _r15get.get("followUpCount") == 3 and _r15get.get("followupCount") == 3
      and [float(x) for x in (_r15get.get("followUpPrices") or [])] == [0.0, 10.0, 20.0]
      and [float(x) for x in (_r15get.get("followupPrices") or [])] == [0.0, 10.0, 20.0], _r15get)
s, _r15fu = call("GET", f"/resources/{_r15id}/followups")
check("R15 GET /resources/:id/followups returns config in BOTH casings (no patient)",
      s == 200 and _r15fu.get("followUpCount") == 3 and _r15fu.get("followupCount") == 3
      and [float(x) for x in (_r15fu.get("followUpPrices") or [])] == [0.0, 10.0, 20.0]
      and [float(x) for x in (_r15fu.get("followupPrices") or [])] == [0.0, 10.0, 20.0]
      and _r15fu.get("patient") is None
      and [(f.get("ordinal"), float(f.get("price"))) for f in (_r15fu.get("followUps") or [])] == [(1, 0.0), (2, 10.0), (3, 20.0)], _r15fu)
# حالة المريض بالاسم محجوبة عن الضيف/الغريب (بوابات الأقسام) — تُقرأ بتوكن المالك.
s, _r15fu0 = call("GET", f"/resources/{_r15id}/followups?patientName={_R15_PAT}", admin)
check("R15 GET followups?patientName (fresh patient): used 0, remaining 3, next ordinal 1 free",
      s == 200 and (_r15fu0.get("patient") or {}).get("followUpsUsed") == 0
      and (_r15fu0.get("patient") or {}).get("followUpsAllowed") == 3
      and (_r15fu0.get("patient") or {}).get("followUpsRemaining") == 3
      and (_r15fu0.get("patient") or {}).get("nextFollowUpOrdinal") == 1
      and float((_r15fu0.get("patient") or {}).get("nextFollowUpPrice") or 0) == 0
      and (_r15fu0.get("patient") or {}).get("exhausted") is False, _r15fu0)
s, _b = call("GET", f"/resources/{field_res['id']}/followups")
check("R15 GET followups on a non-doctor resource rejected 400", s == 400, _b)
# PATCH with lowercase count + comma-separated prices string (the shape
# the owner resprices form sends) — must persist, both casings in reply
s, _r15upd = call("PATCH", f"/resources/{_r15id}", admin, {"followupCount": 2, "followupPrices": "30,80"})
check("R15 PATCH lowercase followupCount 2 + prices '30,80' persists + returns BOTH casings",
      s == 200 and _r15upd.get("followUpCount") == 2 and _r15upd.get("followupCount") == 2
      and [float(x) for x in (_r15upd.get("followUpPrices") or [])] == [30.0, 80.0]
      and [float(x) for x in (_r15upd.get("followupPrices") or [])] == [30.0, 80.0], _r15upd)
for _bad, _why in (({"followupCount": 11}, "lowercase count 11"), ({"followupPrices": ["abc"]}, "lowercase non-numeric price"), ({"followUpCount": "abc"}, "canonical non-numeric count")):
    s, _b = call("PATCH", f"/resources/{_r15id}", admin, _bad)
    check(f"R15 invalid lowercase follow-up value rejected 400, not silently dropped ({_why})", s == 400, _b)
s, _b = call("PATCH", f"/resources/{field_res['id']}", admin, {"followupCount": 2})
check("R15 lowercase doctor settings on a non-doctor resource rejected 400", s == 400, _b)
# full follow-up lifecycle against the patched profile (2 x [30, 80])
s, _r15new = call("POST", "/bookings", customer, {"resourceId": _r15id, "date": _R15_DAY_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R15_PAT, "visitReason": "new"})
check("R15 new consultation charges 150", s in (200, 201) and float(_r15new.get("totalPrice")) == 150, _r15new)
s, _r15fu_a = call("GET", f"/resources/{_r15id}/followups?patientName={_R15_PAT}", admin)
check("R15 followups after a new consultation: used 0, remaining 2, next ordinal 1 price 30",
      s == 200 and (_r15fu_a.get("patient") or {}).get("followUpsUsed") == 0
      and (_r15fu_a.get("patient") or {}).get("followUpsRemaining") == 2
      and (_r15fu_a.get("patient") or {}).get("nextFollowUpOrdinal") == 1
      and float((_r15fu_a.get("patient") or {}).get("nextFollowUpPrice") or 0) == 30, _r15fu_a)
s, _r15f1 = call("POST", "/bookings", customer, {"resourceId": _r15id, "date": _R15_DAY_S, "startTime": "11:00", "paymentMethod": "instapay", "patientName": _R15_PAT, "visitReason": "followup"})
check("R15 1st follow-up charges 30 (ordinal 1)",
      s in (200, 201) and float(_r15f1.get("totalPrice")) == 30 and _r15f1.get("followUpOrdinal") == 1, _r15f1)
s, _r15fu_b = call("GET", f"/resources/{_r15id}/followups?patientName={_R15_PAT}", admin)
check("R15 followups after 1 follow-up: used 1, remaining 1, next ordinal 2 price 80",
      s == 200 and (_r15fu_b.get("patient") or {}).get("followUpsUsed") == 1
      and (_r15fu_b.get("patient") or {}).get("followUpsRemaining") == 1
      and (_r15fu_b.get("patient") or {}).get("nextFollowUpOrdinal") == 2
      and float((_r15fu_b.get("patient") or {}).get("nextFollowUpPrice") or 0) == 80, _r15fu_b)
s, _r15f2 = call("POST", "/bookings", customer, {"resourceId": _r15id, "date": _R15_DAY_S, "startTime": "12:00", "paymentMethod": "instapay", "patientName": _R15_PAT, "visitReason": "followup"})
check("R15 2nd follow-up charges 80 (ordinal 2)",
      s in (200, 201) and float(_r15f2.get("totalPrice")) == 80 and _r15f2.get("followUpOrdinal") == 2, _r15f2)
s, _r15fu_c = call("GET", f"/resources/{_r15id}/followups?patientName={_R15_PAT}", admin)
check("R15 followups exhausted: used 2, remaining 0, next null, «الإعادات خلصت» message",
      s == 200 and (_r15fu_c.get("patient") or {}).get("followUpsUsed") == 2
      and (_r15fu_c.get("patient") or {}).get("followUpsRemaining") == 0
      and (_r15fu_c.get("patient") or {}).get("exhausted") is True
      and (_r15fu_c.get("patient") or {}).get("nextFollowUpOrdinal") is None
      and "الإعادات خلصت" in str((_r15fu_c.get("patient") or {}).get("messageAr", "")), _r15fu_c)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r15id, "date": _R15_DAY_S, "startTime": "13:00", "paymentMethod": "instapay", "patientName": _R15_PAT, "visitReason": "followup"})
check("R15 3rd follow-up rejected 409 followups_exhausted («الإعادات خلصت ولازم كشف جديد»)",
      s == 409 and _b.get("reason") == "followups_exhausted" and "الإعادات خلصت ولازم كشف جديد" in str(_b.get("message", "")), _b)
s, _r15new2 = call("POST", "/bookings", customer, {"resourceId": _r15id, "date": _R15_DAY_S, "startTime": "14:00", "paymentMethod": "instapay", "patientName": _R15_PAT, "visitReason": "new"})
check("R15 a new consultation resets the allowance (charges 150 again)",
      s in (200, 201) and float(_r15new2.get("totalPrice")) == 150, _r15new2)
s, _r15fu_d = call("GET", f"/resources/{_r15id}/followups?patientName={_R15_PAT}", admin)
check("R15 followups after the reset consultation: used 0, remaining 2 again",
      s == 200 and (_r15fu_d.get("patient") or {}).get("followUpsUsed") == 0
      and (_r15fu_d.get("patient") or {}).get("followUpsRemaining") == 2
      and (_r15fu_d.get("patient") or {}).get("exhausted") is False, _r15fu_d)

# ================= FIX ROUND 14 — DELIVERY + MULTI-MERCHANT (notes 10/27/31) =================
# (1) tuk-tuk vehicle + coverage areas on the courier profile
# (2) per-village delivery-fee table (admin upsert by place name)
# (3) multi-merchant fee quote BEFORE paying (one trip vs separate legs)
# (4) ONE courier for a NEAR multi-merchant order (one shared job)
# (5) delivery fee is CASH on delivery — never inside the online total
def _r14_mk_vendor(name, lat, lng, area):
    tok, uid, mail = _mk_email_user("r14v", "صاحب نشاط اختبار R14")
    s, v = call("POST", "/vendors/owner", admin, {"nameAr": name, "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": area, "phone": "01012345678", "ownerId": uid, "lat": lat, "lng": lng})
    assert s in (200, 201), f"r14 vendor {name} -> {s} {v}"
    vid = v["id"]
    s, pd = call("PATCH", f"/vendors/{vid}/payment-details", tok, {"paymentDetails": {"wallets": {"vodafone": "01012345678"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s in (200, 201), f"r14 payment-details {name} -> {s} {pd}"
    # «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر ده
    # منشأ من المالك باشتراك ولم يدفع بعد — المالك يسمح له بالنشر
    # الأول عشان اختبارات R14 تنشئ منتجات/طلبات عليه.
    s, _r14_allow = call("POST", f"/subscriptions/vendor/{vid}/grant-trial", admin, {"days": 365})
    assert s in (200, 201) and _r14_allow.get("powersOn") is True, f"r14 allow-first-listing {name} -> {s} {_r14_allow}"
    s, p = call("POST", f"/vendors/{vid}/products", tok, {"description": "وصف منتج اختبار", "nameAr": f"منتج {name}", "categoryId": _REST_CAT["id"], "price": 100, "stock": 50})
    assert s in (200, 201), f"r14 product {name} -> {s} {p}"
    return tok, uid, vid, p["id"]

_r14_nearA_tok, _r14_nearA_uid, _r14_nearA_vid, _r14_nearA_pid = _r14_mk_vendor("مطعم اختبار R14 — قريب أ", 30.751545, 31.457491, "ديرب نجم")
_r14_nearB_tok, _r14_nearB_uid, _r14_nearB_vid, _r14_nearB_pid = _r14_mk_vendor("مطعم اختبار R14 — قريب ب", 30.7518, 31.4578, "وسط البلد")
_r14_farC_tok, _r14_farC_uid, _r14_farC_vid, _r14_farC_pid = _r14_mk_vendor("مطعم اختبار R14 — بعيد ج", 30.85, 31.55, "بهنيا")

# --- (1) tuk-tuk + coverage areas ---
s, _r14_vt = call("GET", "/couriers/vehicle-types", customer)
check("R14 GET /couriers/vehicle-types lists tuk-tuk (توكتوك)",
      s == 200 and any(x.get("value") == "tuk_tuk" and x.get("labelAr") == "توكتوك" for x in _r14_vt), _r14_vt)
_r14_c_tok, _r14_c_uid, _r14_c_mail = _mk_email_user("r14c", "مسؤول توصيل اختبار R14")
s, _r14_c = call("POST", "/couriers/register", _r14_c_tok, {"vehicleType": "tuk_tuk", "gpsAcknowledged": True, "coverageAreas": ["ديرب نجم", "بهنيا", "صفط زريق"]})
check("R14 tuk-tuk courier registers (vehicle tuk_tuk + coverage areas)",
      s in (200, 201) and _r14_c.get("vehicleType") == "tuk_tuk" and _r14_c.get("vehicleTypeLabelAr") == "توكتوك"
      and _r14_c.get("coverageAreas") == ["ديرب نجم", "بهنيا", "صفط زريق"], _r14_c)
_r14_cid = _r14_c.get("id")
s, _r14_bad = call("POST", "/couriers/register", _mk_email_user("r14c2", "مسؤول توصيل اختبار R14 ب")[0], {"vehicleType": "spaceship", "gpsAcknowledged": True})
check("R14 unknown vehicleType rejected 400", s == 400, _r14_bad)
s, _r14_cupd = call("PATCH", "/couriers/me", _r14_c_tok, {"coverageAreas": ["ديرب نجم", "بهنيا", "صفط زريق", "بهنيا", "  "]})
check("R14 PATCH /couriers/me sets coverage areas (deduped, trimmed)",
      s == 200 and _r14_cupd.get("coverageAreas") == ["ديرب نجم", "بهنيا", "صفط زريق"], _r14_cupd)
s, _r14_cme = call("GET", "/couriers/me", _r14_c_tok)
check("R14 GET /couriers/me reads coverage areas + tuk-tuk label",
      s == 200 and _r14_cme.get("coverageAreas") == ["ديرب نجم", "بهنيا", "صفط زريق"]
      and _r14_cme.get("vehicleType") == "tuk_tuk" and _r14_cme.get("vehicleTypeLabelAr") == "توكتوك", _r14_cme)
s, _r14_cappr = call("PATCH", f"/couriers/{_r14_cid}/approve", admin)
check("R14 tuk-tuk courier approved", s == 200 and _r14_cappr.get("status") == "approved", _r14_cappr)

# --- (2) per-village fee table ---
s, _r14_fee = call("POST", "/admin/delivery-fees", admin, {"placeName": "قرية الاختبار ر14", "placeType": "village", "fee": 27})
check("R14 admin creates a per-village fee row", s in (200, 201) and float(_r14_fee.get("fee")) == 27, _r14_fee)
s, _r14_fees = call("GET", "/delivery-fees")
check("R14 GET /delivery-fees lists the per-village row",
      s == 200 and any(f.get("placeName") == "قرية الاختبار ر14" and float(f.get("fee")) == 27 for f in _r14_fees), _r14_fees)
s, _r14_fee2 = call("POST", "/admin/delivery-fees", admin, {"placeName": "قرية الاختبار ر14", "placeType": "village", "fee": 28})
s, _r14_fees2 = call("GET", "/delivery-fees")
check("R14 re-posting the same village UPDATES its fee (upsert, no 500)",
      s in (200, 201) and any(f.get("placeName") == "قرية الاختبار ر14" and float(f.get("fee")) == 28 for f in _r14_fees2), _r14_fees2)
# The seed plants these rows on a fresh DB; upsert them here too so the
# check holds on an already-seeded DB as well (upsert = idempotent).
call("POST", "/admin/delivery-fees", admin, {"placeName": "بهنيا", "placeType": "village", "fee": 35})
call("POST", "/admin/delivery-fees", admin, {"placeName": "صفط زريق", "placeType": "village", "fee": 25})
s, _r14_fees3 = call("GET", "/delivery-fees")
check("R14 per-village rows exist (بهنيا 35 / صفط زريق 25)",
      any(f.get("placeName") == "بهنيا" and float(f.get("fee")) == 35 for f in _r14_fees3)
      and any(f.get("placeName") == "صفط زريق" and float(f.get("fee")) == 25 for f in _r14_fees3), _r14_fees3)

# --- (5) fee is cash on delivery: per-village order + tier fallback + default ---
s, _r14_o_v = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "قرية الاختبار ر14"})
check("R14 order in a per-village place charges that village's fee (28) as cash, total is merchant money only",
      s in (200, 201) and float(_r14_o_v.get("deliveryFee")) == 28 and float(_r14_o_v.get("cashOnDeliveryFee")) == 28
      and float(_r14_o_v.get("total")) == 100
      and _r14_o_v.get("cashOnDeliveryMessageAr") == "ادفع للمندوب 28 جنيه عند الاستلام", _r14_o_v)
s, _r14_o_b = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "بهنيا"})
check("R14 order in بهنيا charges its per-village row (35) as cash",
      s in (200, 201) and float(_r14_o_b.get("cashOnDeliveryFee")) == 35 and float(_r14_o_b.get("total")) == 100, _r14_o_b)
s, _r14_o_t = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "القرى البعيدة"})
check("R14 tier fallback: a place inside a grouped tier row charges the tier (35)",
      s in (200, 201) and float(_r14_o_t.get("cashOnDeliveryFee")) == 35, _r14_o_t)
s, _r14_o_d = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "قرية مجهولة تماما"})
check("R14 default fallback: an unknown place charges the city default (15)",
      s in (200, 201) and float(_r14_o_d.get("cashOnDeliveryFee")) == 15, _r14_o_d)
# R35 (S12/F-D6, D-08): a place named as a hamlet belongs to the hamlet
# tier (zoneId match) — it is not "unknown": the old substring match
# could never reach the tier row for it, so the old unknown-place
# example ('عزبة النور') now charges the hamlet tier (45).
s, _r14_o_h = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "عزبة النور"})
check("R14 hamlet tier: a place named as a hamlet charges the hamlet tier (45)",
      s in (200, 201) and float(_r14_o_h.get("cashOnDeliveryFee")) == 45, _r14_o_h)

# --- (3) fee quote before paying ---
s, _r14_q_near = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_nearA_vid, _r14_nearB_vid], "place": "ديرب نجم"})
check("R14 quote NEAR merchants: one trip, one courier, one customer fee (15)",
      s in (200, 201) and _r14_q_near.get("singleTrip") is True and _r14_q_near.get("courierCount") == 1
      and float(_r14_q_near.get("totalFee")) == 15 and len(_r14_q_near.get("legs") or []) == 2
      and _r14_q_near.get("cashOnDelivery") is True, _r14_q_near)
s, _r14_q_far = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_nearA_vid, _r14_farC_vid], "place": "ديرب نجم"})
check("R14 quote FAR merchants: separate legs 15 + 35 = 50, courierCount 2",
      s in (200, 201) and _r14_q_far.get("singleTrip") is False and _r14_q_far.get("courierCount") == 2
      and float(_r14_q_far.get("totalFee")) == 50
      and [float(l.get("fee")) for l in _r14_q_far.get("legs")] == [15.0, 35.0], _r14_q_far)
s, _r14_q404 = call("POST", "/delivery-fees/quote", customer, {"vendorIds": ["00000000-0000-0000-0000-000000000000"], "place": "ديرب نجم"})
check("R14 quote with unknown vendor is 404", s == 404, _r14_q404)
s, _r14_q400 = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [], "place": "ديرب نجم"})
check("R14 quote with no vendors is 400", s == 400, _r14_q400)

# --- (4) NEAR group = ONE shared job, ONE courier ---
_r14_g1 = f"r14-near-{int(time.time())}"
s, _r14_n1 = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14_g1})
s, _r14_n2 = call("POST", "/orders", customer, {"vendorId": _r14_nearB_vid, "items": [{"productId": _r14_nearB_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14_g1})
# Fix round 15 follow-up (B-R12): at creation the ANCHOR alone
# stores the group's single fee — the joiner's cash fee is 0 from
# the start (before B-R12 both legs stored 15 at creation and the
# joiner's dropped to 0 only at confirm).
check("R14 near-group orders at creation: total 100 merchant money, anchor cash fee 15, joiner 0 (B-R12)",
      s in (200, 201) and float(_r14_n1.get("total")) == 100 and float(_r14_n1.get("cashOnDeliveryFee")) == 15
      and float(_r14_n2.get("total")) == 100 and float(_r14_n2.get("cashOnDeliveryFee")) == 0, (_r14_n1, _r14_n2))
# Courier card §5: readyAt = confirm + prep 30 — set prep 0 on both
# near vendors BEFORE confirming, so the group job can be picked up
# at once (test-only vendors; no later readyAt dependency, no restore).
for _tok, _vid in ((_r14_nearA_tok, _r14_nearA_vid), (_r14_nearB_tok, _r14_nearB_vid)):
    s, _b = call("PATCH", f"/vendors/{_vid}/prep", _tok, {"prepMinutes": 0})
    assert s in (200, 201), f"R14 prep 0 -> {s} {_b}"
s, _r14_n1c = pay_order(_r14_n1, admin, customer)
s, _r14_n2c = pay_order(_r14_n2, admin, customer)
check("R14 near-group orders confirmed", s in (200, 201) and _r14_n1c.get("status") == "confirmed" and _r14_n2c.get("status") == "confirmed", (_r14_n1c, _r14_n2c))
s, _r14_pool = call("GET", "/deliveries/pool", admin)
_r14_gjobs = [d for d in _r14_pool if set((_r14_n1["id"], _r14_n2["id"])) <= set(d.get("groupOrderIds") or [])]
check("R14 NEAR group = ONE delivery job for both orders (one courier)",
      len(_r14_gjobs) == 1 and _r14_gjobs[0].get("isMultiMerchant") is True and float(_r14_gjobs[0].get("fee")) == 15, _r14_gjobs)
s, _r14_n2r = call("GET", f"/orders/{_r14_n2['id']}", customer)
check("R14 second near-group order carries cash fee 0 (one trip = one fee)",
      s == 200 and float(_r14_n2r.get("cashOnDeliveryFee")) == 0, _r14_n2r)
_r14_gjob = _r14_gjobs[0] if _r14_gjobs else {}
if _r14_gjob:
    s, _r14_acc = call("POST", f"/deliveries/{_r14_gjob['id']}/accept", _r14_c_tok)
    check("R14 tuk-tuk courier accepts the shared group job", s in (200, 201) and _r14_acc.get("status") == "accepted", _r14_acc)
    # Courier card §4/§5: stages in strict order; «تم التسليم» only
    # requests handover — the customer confirms the delivery code.
    for _st in ("picked_up", "on_way"):
        s, _r14_st = call("PATCH", f"/deliveries/{_r14_gjob['id']}/status", _r14_c_tok, {"status": _st})
        assert s == 200, f"R14 group {_st} -> {s} {_r14_st}"
    s, _r14_del = call("PATCH", f"/deliveries/{_r14_gjob['id']}/status", _r14_c_tok, {"status": "delivered"})
    check("R14 group job delivered requests handover", s == 200 and _r14_del.get("handoverPending") is True, _r14_del)
    s, _r14_tr = call("GET", "/deliveries/my-orders", customer)
    _r14_t0 = next(x for x in _r14_tr if x["orderId"] == _r14_n1["id"])
    s, _r14_del = call("POST", f"/deliveries/{_r14_gjob['id']}/confirm-code", customer, {"code": str(_r14_t0["deliveryCode"])})
    check("R14 group job delivered", s in (200, 201) and _r14_del.get("status") == "delivered", _r14_del)
    s, _r14_n1d = call("GET", f"/orders/{_r14_n1['id']}", customer)
    s, _r14_n2d = call("GET", f"/orders/{_r14_n2['id']}", customer)
    check("R14 delivering the group job delivers BOTH orders",
          _r14_n1d.get("status") == "delivered" and _r14_n2d.get("status") == "delivered",
          (_r14_n1d.get("status"), _r14_n2d.get("status")))

# --- FAR group = one job (leg) per merchant ---
_r14_g2 = f"r14-far-{int(time.time())}"
s, _r14_f1 = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14_g2})
s, _r14_f2 = call("POST", "/orders", customer, {"vendorId": _r14_farC_vid, "items": [{"productId": _r14_farC_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14_g2})
check("R14 far-group orders at creation: near merchant 15, far merchant leg 35 (merchant-area fee)",
      s in (200, 201) and float(_r14_f1.get("cashOnDeliveryFee")) == 15 and float(_r14_f2.get("cashOnDeliveryFee")) == 35, (_r14_f1, _r14_f2))
s, _b = pay_order(_r14_f1, admin, customer)
s, _b = pay_order(_r14_f2, admin, customer)
s, _r14_pool2 = call("GET", "/deliveries/pool", admin)
_r14_fjobs = [d for d in _r14_pool2 if _r14_f1["id"] in (d.get("groupOrderIds") or []) or _r14_f2["id"] in (d.get("groupOrderIds") or [])]
check("R14 FAR group = TWO separate delivery jobs (one leg each, fees 15 + 35)",
      len(_r14_fjobs) == 2 and all(len(d.get("groupOrderIds") or []) == 1 for d in _r14_fjobs)
      and sorted(float(d.get("fee")) for d in _r14_fjobs) == [15.0, 35.0], _r14_fjobs)

# --- cancelling the anchor moves the single cash fee to the next member ---
_r14_g3 = f"r14-cancel-{int(time.time())}"
s, _r14_c1 = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14_g3})
s, _r14_c2 = call("POST", "/orders", customer, {"vendorId": _r14_nearB_vid, "items": [{"productId": _r14_nearB_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "deliveryGroupId": _r14_g3})
s, _b = pay_order(_r14_c1, admin, customer)
s, _b = pay_order(_r14_c2, admin, customer)
s, _r14_cx = call("POST", f"/orders/{_r14_c1['id']}/cancel", customer, {"reason": "R14 test cancel"})
check("R14 cancelling the anchor order keeps the shared job alive",
      s in (200, 201) and _r14_cx.get("status") == "cancelled", _r14_cx)
s, _r14_c2r = call("GET", f"/orders/{_r14_c2['id']}", customer)
check("R14 the single cash fee moves to the remaining order (15)",
      s == 200 and float(_r14_c2r.get("cashOnDeliveryFee")) == 15, _r14_c2r)
s, _r14_pool3 = call("GET", "/deliveries/pool", admin)
_r14_cjobs = [d for d in _r14_pool3 if _r14_c2["id"] in (d.get("groupOrderIds") or [])]
check("R14 shared job survives with the remaining order only",
      len(_r14_cjobs) == 1 and _r14_cjobs[0].get("groupOrderIds") == [_r14_c2["id"]], _r14_cjobs)
s, _b = call("POST", f"/orders/{_r14_c2['id']}/cancel", customer, {"reason": "R14 cleanup"})
s, _r14_pool4 = call("GET", "/deliveries/pool", admin)
check("R14 cancelling the last group member cancels the shared job",
      not any(_r14_c2["id"] in (d.get("groupOrderIds") or []) for d in _r14_pool4), "")

# --- (5) COD + pickup + my-orders row ---
s, _r14_cod = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
check("R14 COD order: total is merchant money only, fee is cash on delivery",
      s in (200, 201) and _r14_cod.get("status") == "new" and _r14_cod.get("paymentStatus") == "pending_cod"
      and float(_r14_cod.get("total")) == 100 and float(_r14_cod.get("cashOnDeliveryFee")) == 15, _r14_cod)
s, _r14_pick = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
check("R14 pickup order: no delivery fee at all (cash fee 0, no message)",
      s in (200, 201) and float(_r14_pick.get("deliveryFee")) == 0 and float(_r14_pick.get("cashOnDeliveryFee")) == 0
      and _r14_pick.get("cashOnDeliveryMessageAr") is None, _r14_pick)
s, _r14_mine = call("GET", "/my-orders", customer)
_r14_mrow = next((o for o in _r14_mine if o.get("id") == _r14_n1["id"]), None)
check("R14 my-orders row carries the cash fee + message (merchant amount excludes it)",
      _r14_mrow is not None and float(_r14_mrow.get("amount")) == 100
      and float(_r14_mrow.get("cashOnDeliveryFee")) == 15
      and _r14_mrow.get("cashOnDeliveryMessageAr") == "ادفع للمندوب 15 جنيه عند الاستلام", _r14_mrow)

# --- R14-Z2Z (zone-to-zone, Ahmed 2026-12-08 11:11): the fee is priced
# from the VENDOR's registered area to the customer's zone — never from
# the city alone. Reuses the R14 vendors: nearA «ديرب نجم» (city pin),
# nearB «وسط البلد» (city pin), farC «بهنيا» (far pin). ---
s, _z2z_matrix = call("GET", "/delivery-fees/matrix", customer)
_z2z_cells = {(_c.get("originZoneId"), _c.get("destinationZoneId")): float(_c.get("fee")) for _c in (_z2z_matrix or {}).get("cells", [])}
check("Z2Z matrix is public and the city row is the seeded 15/25/35/45",
      s == 200 and _z2z_cells.get(("z-city", "z-city")) == 15 and _z2z_cells.get(("z-city", "z-near")) == 25
      and _z2z_cells.get(("z-city", "z-far")) == 35 and _z2z_cells.get(("z-city", "z-hamlet")) == 45
      and float((_z2z_matrix or {}).get("sameZoneFee", -1)) == 10, _z2z_matrix)
_z2z_cell_id = None
try:
    s, _z2z_set = call("POST", "/admin/delivery-fee-matrix", admin, {"originZoneId": "z-near", "destinationZoneId": "z-far", "fee": 40})
    check("Z2Z owner sets (near -> far) = 40", s in (200, 201) and _z2z_set.get("id"), _z2z_set)
    _z2z_cell_id = _z2z_set.get("id")
    # far -> near: no cell of its own, so the REVERSE cell (near -> far = 40) prices the same road.
    s, _z2z_q_rev = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_farC_vid], "place": "صفط زريق"})
    check("Z2Z quote far -> near uses the reverse cell (40)",
          s in (200, 201) and float(_z2z_q_rev.get("totalFee")) == 40 and _z2z_q_rev.get("legs", [{}])[0].get("feeSource") == "reverse", _z2z_q_rev)
    # Same village, vendor and customer: the same-zone rate (10), the cheapest.
    s, _z2z_q_same = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_farC_vid], "place": "بهنيا"})
    check("Z2Z quote same village -> same village is the same-zone rate (10)",
          s in (200, 201) and float(_z2z_q_same.get("totalFee")) == 10 and _z2z_q_same.get("legs", [{}])[0].get("feeSource") == "same-zone", _z2z_q_same)
    # Multi-vendor: city -> far (35, matrix) + far -> far (10, same-zone) = 45.
    s, _z2z_q_multi = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_nearA_vid, _r14_farC_vid], "place": "بهنيا"})
    check("Z2Z multi-vendor quote: legs [35, 10], total 45",
          s in (200, 201) and [float(l.get("fee")) for l in _z2z_q_multi.get("legs", [])] == [35, 10]
          and float(_z2z_q_multi.get("totalFee")) == 45 and _z2z_q_multi.get("singleTrip") is False, _z2z_q_multi)
    # Same-village delivery order pays 10; village -> city pays the reverse fee 35.
    s, _z2z_o_same = call("POST", "/orders", customer, {"vendorId": _r14_farC_vid, "items": [{"productId": _r14_farC_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "بهنيا"})
    check("Z2Z same-village delivery order pays 10",
          s in (200, 201) and float(_z2z_o_same.get("cashOnDeliveryFee")) == 10, _z2z_o_same)
    s, _z2z_o_cross = call("POST", "/orders", customer, {"vendorId": _r14_farC_vid, "items": [{"productId": _r14_farC_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
    check("Z2Z village -> city order pays the reverse fee (35)",
          s in (200, 201) and float(_z2z_o_cross.get("cashOnDeliveryFee")) == 35, _z2z_o_cross)
    # City -> zone backward compat: the city vendor to صفط زريق still pays 25 (matrix).
    s, _z2z_o_city = call("POST", "/orders", customer, {"vendorId": _r14_nearA_vid, "items": [{"productId": _r14_nearA_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "صفط زريق"})
    check("Z2Z city -> near order still pays 25 (matrix, backward compat)",
          s in (200, 201) and float(_z2z_o_city.get("cashOnDeliveryFee")) == 25, _z2z_o_city)
    # Pickup: 0 fee, pickupInfo with the vendor's pin + directions, and
    # NO courier task even after the vendor confirms it.
    s, _z2z_pick = call("POST", "/orders", customer, {"vendorId": _r14_farC_vid, "items": [{"productId": _r14_farC_pid, "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "place": "بهنيا"})
    check("Z2Z pickup order: 0 fee + pickupInfo with directions link",
          s in (200, 201) and float(_z2z_pick.get("deliveryFee")) == 0 and float(_z2z_pick.get("cashOnDeliveryFee")) == 0
          and (_z2z_pick.get("pickupInfo") or {}).get("vendorArea") == "بهنيا"
          and "google.com/maps" in str((_z2z_pick.get("pickupInfo") or {}).get("directionsUrl"))
          and (_z2z_pick.get("pickupInfo") or {}).get("instructionsAr"), _z2z_pick)
    s, _z2z_pacc = call("PATCH", f"/orders/{_z2z_pick['id']}/status", _r14_farC_tok, {"status": "confirmed"})
    s, _z2z_pool = call("GET", "/deliveries/pool", admin)
    check("Z2Z confirmed pickup order has NO delivery task in the pool",
          s == 200 and not any(d.get("orderId") == _z2z_pick["id"] for d in _z2z_pool), _z2z_pool)
    # A confirmed delivery order DOES reach the pool with the route fee.
    s, _z2z_dacc = call("PATCH", f"/orders/{_z2z_o_cross['id']}/status", _r14_farC_tok, {"status": "confirmed"})
    s, _z2z_pool2 = call("GET", "/deliveries/pool", admin)
    _z2z_task = next((d for d in _z2z_pool2 if d.get("orderId") == _z2z_o_cross["id"]), None)
    check("Z2Z confirmed village -> city order is in the pool with the route fee (35)",
          s == 200 and _z2z_task is not None and float(_z2z_task.get("fee")) == 35, _z2z_task)
    # Registration without a place is rejected; with a place it saves
    # and the pin becomes the fee origin.
    _z2z_tok, _z2z_uid, _z2z_mail = _mk_email_user("z2z", "مستخدم اختبار رسوم مناطق")
    s, _z2z_noloc = call("POST", "/vendors", _z2z_tok, {"nameAr": "نشاط بلا موقع Z2Z", "categoryId": _REST_CAT["id"], "city": "ديرب نجم"})
    check("Z2Z vendor registration without area+pin is 400", s == 400, _z2z_noloc)
    s, _z2z_nopin = call("POST", "/vendors", _z2z_tok, {"nameAr": "نشاط بلا دبوس Z2Z", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "بهنيا"})
    check("Z2Z vendor registration with area but no pin is 400", s == 400, _z2z_nopin)
    s, _z2z_loc = call("POST", "/vendors", _z2z_tok, {"nameAr": "نشاط بدبوس Z2Z", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "بهنيا", "lat": 30.85, "lng": 31.55})
    check("Z2Z vendor registration with area+pin saves (location-complete)",
          s in (200, 201) and _z2z_loc.get("locationComplete") is True and _z2z_loc.get("directionsUrl"), _z2z_loc)
    s, _z2z_q_pin = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_z2z_loc["id"]], "place": "بهنيا"})
    check("Z2Z the saved pin is the fee origin (same village -> 10)",
          s in (200, 201) and float(_z2z_q_pin.get("totalFee")) == 10, _z2z_q_pin)
    # The same-zone rate is owner-settable: 12 prices the same pair 12, then back to 10.
    s, _z2z_sz = call("POST", "/admin/config", admin, {"key": "same_zone_delivery_fee", "value": {"fee": 12}})
    check("Z2Z owner sets the same-zone fee to 12", s in (200, 201), _z2z_sz)
    s, _z2z_q12 = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_farC_vid], "place": "بهنيا"})
    check("Z2Z same-village quote follows the owner-set same-zone fee (12)",
          s in (200, 201) and float(_z2z_q12.get("totalFee")) == 12, _z2z_q12)
finally:
    # Restore the harness defaults whatever the section did.
    if _z2z_cell_id:
        call("DELETE", f"/admin/delivery-fee-matrix/{_z2z_cell_id}", admin)
    call("POST", "/admin/config", admin, {"key": "same_zone_delivery_fee", "value": {"fee": 10}})
s, _z2z_q_fb = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_r14_farC_vid], "place": "صفط زريق"})
check("Z2Z after the cell is deleted the pair falls back to the city -> near fee (25)",
      s in (200, 201) and float(_z2z_q_fb.get("totalFee")) == 25 and _z2z_q_fb.get("legs", [{}])[0].get("feeSource") == "fallback", _z2z_q_fb)

# --- R15 (fix round 15): R-17 timestamptz instants + Cairo day bucket; R-18 one merged ads activity ---
# R-17: an order created at a known instant must read back the SAME instant
# (pre-fix it read back ~2h early: naive `timestamp` written by Postgres
# now() was re-read as Cairo-local time) and must land in the correct Cairo
# day bucket in the admin report (pre-fix: orders 00:00-02:00 UTC landed on
# the previous day, so from=to=2026-11-30 returned 7 orders, not 47).
_r15_cairo_today = _cairo_today().isoformat()
s, _r15_rep0 = call("GET", f"/admin/reports/bookings-counts?from={_r15_cairo_today}&to={_r15_cairo_today}&vendorId={rest['id']}", admin)
_r15_n0 = (_r15_rep0.get("totals") or {}).get("orders", 0)
# Fresh product (seed stock may be depleted by the earlier sections).
# Created with the restaurant owner's token: creating a product for a
# vendor requires its owner (admin gets 403 'Not your vendor').
s, _r15_prod = call("POST", f"/vendors/{rest['id']}/products", vendor, {"description": "وصف منتج اختبار", "nameAr": "منتج اختبار R15", "categoryId": rest["categoryId"], "price": 100, "stock": 50})
check("R15 fresh product for the instant check", s in (200, 201) and _r15_prod.get("id"), _r15_prod)
_r15_t0 = time.time()
s, _r15_ord = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": _r15_prod["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
_r15_t1 = time.time()
check("R15 order created for the instant check", s in (200, 201) and _r15_ord.get("id"), _r15_ord)
def _r15_epoch(v):
    try:
        return datetime.datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None
s, _r15_got = call("GET", f"/orders/{_r15_ord['id']}", customer)
_r15_created_epoch = _r15_epoch(_r15_got.get("createdAt"))
check("R17 order createdAt reads back the same instant (not ~2h early)",
      s == 200 and _r15_created_epoch is not None and _r15_t0 - 10 <= _r15_created_epoch <= _r15_t1 + 10,
      f"createdAt={_r15_got.get('createdAt')} window=[{_r15_t0:.0f},{_r15_t1:.0f}]")
s, _r15_rep1 = call("GET", f"/admin/reports/bookings-counts?from={_r15_cairo_today}&to={_r15_cairo_today}&vendorId={rest['id']}", admin)
_r15_n1 = (_r15_rep1.get("totals") or {}).get("orders", 0)
check("R17 report Cairo-day bucket gains exactly the new order (from=to=today)",
      s == 200 and _r15_n1 == _r15_n0 + 1, f"before={_r15_n0} after={_r15_n1}")
# R-17: the JS-Date write path (paidAt, set from `new Date()` on
# confirm-payment) must also read back the same instant after the conversion.
_r15_p0 = time.time()
s, _r15_conf = pay_order(_r15_ord, vendor, customer)
_r15_p1 = time.time()
s, _r15_got2 = call("GET", f"/orders/{_r15_ord['id']}", customer)
_r15_paid_epoch = _r15_epoch(_r15_got2.get("paidAt"))
check("R17 order paidAt (JS-Date write path) reads back the same instant",
      s == 200 and _r15_paid_epoch is not None and _r15_p0 - 10 <= _r15_paid_epoch <= _r15_p1 + 10,
      f"paidAt={_r15_got2.get('paidAt')} window=[{_r15_p0:.0f},{_r15_p1:.0f}]")
# R-18: fresh seed plants exactly ONE merged ads activity, named like the section.
_r15_cls = next((c for c in cats if c.get("slug") == "classifieds"), None)
check("R18 classifieds category exists", _r15_cls is not None, _r15_cls)
s, _r15_cls_vendors = call("GET", f"/vendors?categoryId={_r15_cls['id']}", admin)
check("R18 fresh seed: exactly ONE classifieds activity, named «الإعلانات المبوبة»",
      s == 200 and len(_r15_cls_vendors) == 1 and _r15_cls_vendors[0].get("nameAr") == "الإعلانات المبوبة",
      [v.get("nameAr") for v in _r15_cls_vendors] if isinstance(_r15_cls_vendors, list) else _r15_cls_vendors)
s, _r15_unified = call("GET", "/ads/unified")
check("R18 GET /ads/unified names the single merged section «الإعلانات المبوبة»",
      s == 200 and _r15_unified.get("sectionNameAr") == "الإعلانات المبوبة", _r15_unified.get("sectionNameAr"))
# R-18 legacy case: two old-named rows present -> a list read heals
# them into the single merged activity (boot does the same heal).
# Heal-TTL decision (release audit 2026-12-13): ACCEPT the 30s TTL
# (HEAL_MERGED_ADS_TTL_MS in seed.ts), do not invalidate. The TTL is
# what took GET /vendors off the old ~10-17 rps heal-queue ceiling,
# and legacy rows can only appear out-of-band (SQL / pre-guard data;
# the API 409s a second classifieds activity), so there is no API
# write to invalidate on — boot/reset already force-heal. The test
# therefore polls list reads past one TTL window (bounded 45s)
# instead of demanding the very next read heal.
_r15_tok, _r15_uid, _r15_mail = _mk_email_user("r15ads", "صاحب إعلانات R15")
# R1-D202: a second classifieds activity can no longer be created via
# the API (409) — legacy rows are simulated by cloning the merged row
# in SQL with the old names, exactly like pre-guard production data.
_r15_merged_id = _r15_cls_vendors[0]["id"]
_r15_cols = 'id, "ownerId", "nameAr", "nameEn", "categoryId", description, "imageUrl", hours, "workingDays", "workingHours", "closedFrom", "closedUntil", "closedReason", city, area, phone, status, "manuallySuspended", "firstListingAllowed", "activationState", "trialEndsAt", "trialDays", "pendingTerms", "termsAgreedAt", "prepMinutes", "pickupWindowMinutes", "commissionPercent", "commissionExplicit", "revenueModel", "carsKind", lat, lng, "paymentDetails", "enabledPaymentMethods", "wrongfulRejectStrikes", "recruitedByEmployeeId", "paymentMode", "depositAmount", "ratingAvg", "ratingCount", "createdAt", "updatedAt"'
def _r15_legacy_row(old_name):
    sel = _r15_cols.replace('id, "ownerId", "nameAr",', f"gen_random_uuid(), '{_r15_uid}', '{old_name}',", 1)
    return {"id": psql(f"INSERT INTO vendors ({_r15_cols}) SELECT {sel} FROM vendors WHERE id='{_r15_merged_id}' RETURNING id")}
_r15_leg1 = _r15_legacy_row("سوق ديرب المستعمل")
check("R18 legacy row 1 (old name) seeded for the heal check", bool(_r15_leg1.get("id")), _r15_leg1)
_r15_leg2 = _r15_legacy_row("إعلانات أهالي ديرب")
check("R18 legacy row 2 (old name) seeded for the heal check", bool(_r15_leg2.get("id")), _r15_leg2)
_r15_heal_deadline = time.time() + 45  # > HEAL_MERGED_ADS_TTL_MS (30s)
while True:
    s, _r15_healed = call("GET", f"/vendors?categoryId={_r15_cls['id']}", admin)
    if (s == 200 and isinstance(_r15_healed, list) and len(_r15_healed) == 1
            and _r15_healed[0].get("nameAr") == "الإعلانات المبوبة"):
        break
    if time.time() >= _r15_heal_deadline:
        break
    time.sleep(2)
check("R18 legacy two-activity rows heal to exactly ONE merged activity on list read (within heal TTL)",
      s == 200 and len(_r15_healed) == 1 and _r15_healed[0].get("nameAr") == "الإعلانات المبوبة",
      [v.get("nameAr") for v in _r15_healed] if isinstance(_r15_healed, list) else _r15_healed)
s1, _r15_gone1 = call("GET", f"/vendors/{_r15_leg1['id']}", admin)
s2, _r15_gone2 = call("GET", f"/vendors/{_r15_leg2['id']}", admin)
check("R18 legacy row 1 is gone after the heal", s1 == 404, _r15_gone1)
check("R18 legacy row 2 is gone after the heal", s2 == 404, _r15_gone2)
# ===== FIX ROUND 15 — R-06 (zero-amount orders) + R-30 (receipt required) =====
_r15_tok, _r15_uid, _r15_mail = _mk_email_user("r15cust", "عميل اختبار ر15")
def _r15_wallet():
    s, b = call("GET", "/wallet/mine", _r15_tok)
    assert s == 200, f"R15 wallet mine -> {s} {b}"
    return b
def _r15_bal(w, vendor_id=None):
    if vendor_id:
        row = next((p for p in w.get("perVendor", []) if p.get("vendorId") == vendor_id), None)
        return float(row["balance"]) if row else 0.0
    return float(w.get("totalBalance") or 0)
def _r15_mk_order():
    s, o = call("POST", "/orders", _r15_tok, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
    assert s in (200, 201), f"R15 mk_order -> {s} {o}"
    return o

# --- R-06: build a 120 EGP refund balance with the restaurant (paid order -> cancel -> admin approve) ---
_r15_o1 = _r15_mk_order()
check("R15 R-06 setup: order created (120)", float(_r15_o1.get("total")) == 120, _r15_o1)
s, _r15_r1 = call("POST", f"/orders/{_r15_o1['id']}/receipt", _r15_tok, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 120})
check("R15 R-06 setup: receipt submitted", s in (200, 201) and _r15_r1.get("paymentStatus") == "receipt_submitted", _r15_r1)
s, _r15_c1 = call("POST", f"/orders/{_r15_o1['id']}/confirm-receipt", vendor)
check("R15 R-06 setup: vendor confirms receipt -> paid", s in (200, 201) and _r15_c1.get("paymentStatus") == "paid", _r15_c1)
s, _r15_cx = call("POST", f"/orders/{_r15_o1['id']}/cancel", _r15_tok, {"reason": "R15 wallet source"})
_r15_req = (_r15_cx.get("refund") or {}).get("refundRequestId")
check("R15 R-06 setup: cancel creates a 120 refund request",
      s in (200, 201) and _r15_req is not None and float((_r15_cx.get("refund") or {}).get("amount") or 0) == 120, _r15_cx)
s, _r15_ap = call("POST", f"/refunds/{_r15_req}/approve", admin)
check("R15 R-06 setup: admin approves -> wallet 120 with the restaurant",
      s in (200, 201) and _r15_bal(_r15_wallet(), rest["id"]) == 120, _r15_ap)
# --- R-06: the fully wallet-covered order must NOT get stuck in awaiting_payment_confirmation ---
_r15_o2 = _r15_mk_order()
check("R15 R-06 fully wallet-covered order auto-confirms at creation (no stuck awaiting)",
      float(_r15_o2.get("walletCreditApplied") or 0) == 120
      and float(_r15_o2.get("amountDueOnline") or 0) == 0
      and _r15_o2.get("status") == "confirmed" and _r15_o2.get("paymentStatus") == "paid"
      and _r15_o2.get("paidAt"), _r15_o2)
check("R15 R-06 wallet is spent (balance 0 after the auto-confirmed order)",
      _r15_bal(_r15_wallet(), rest["id"]) == 0, _r15_wallet())
s, _r15_pool = call("GET", "/deliveries/pool", courier)
check("R15 R-06 auto-confirmed order is in the courier pool",
      s == 200 and any(d.get("orderId") == _r15_o2.get("id") for d in _r15_pool), f"pool={len(_r15_pool)}")

# --- R-06: zero-amount receipt — recovery path for an order created BEFORE the fix ---
_r15_o3 = _r15_mk_order()
_r15_o3id = _r15_o3.get("id")
check("R15 R-06 stuck-order setup: order created awaiting (due 120)",
      _r15_o3.get("status") == "awaiting_payment_confirmation" and float(_r15_o3.get("amountDueOnline") or 0) == 120, _r15_o3)
# Simulate the pre-fix state: the wallet spend happened (credit == total)
# but no auto-confirm ran, so the order sits in awaiting_payment_confirmation.
psql(f"UPDATE orders SET \"walletCreditApplied\"=120 WHERE id='{_r15_o3id}';")
s, _r15_wrong = call("POST", f"/orders/{_r15_o3id}/receipt", _r15_tok, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 1})
check("R15 R-06 zero-amount order: receipt of 1 EGP is rejected (must equal the 0 payable)", s == 400, _r15_wrong)
s, _r15_zero = call("POST", f"/orders/{_r15_o3id}/receipt", _r15_tok, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 0})
check("R15 R-06 zero-amount receipt accepted for the stuck order",
      s in (200, 201) and _r15_zero.get("paymentStatus") == "receipt_submitted" and _r15_zero.get("receiptStatus") == "pending", _r15_zero)
s, _r15_zc = call("POST", f"/orders/{_r15_o3id}/confirm-receipt", vendor)
check("R15 R-06 stuck order confirms via its zero receipt -> confirmed + paid",
      s in (200, 201) and _r15_zc.get("status") == "confirmed" and _r15_zc.get("paymentStatus") == "paid", _r15_zc)
_r15_o4 = _r15_mk_order()
s, _r15_z4 = call("POST", f"/orders/{_r15_o4['id']}/receipt", _r15_tok, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 0})
check("R15 R-06 zero receipt on an order due 120 -> 400", s == 400, _r15_z4)

# --- R-30: vendor confirmation without a receipt is rejected (orders) ---
_r15_o5 = _r15_mk_order()
_r15_o5id = _r15_o5.get("id")
s, _r15_nc = call("POST", f"/orders/{_r15_o5id}/confirm-payment", vendor)
check("R15 R-30 vendor confirm-payment with NO receipt -> 400", s == 400, _r15_nc)
s, _r15_nc2 = call("GET", f"/orders/{_r15_o5id}", _r15_tok)
check("R15 R-30 the order is still awaiting after the refused confirm",
      s == 200 and _r15_nc2.get("status") == "awaiting_payment_confirmation" and _r15_nc2.get("paymentStatus") == "awaiting_payment_confirmation", _r15_nc2)
s, _r15_nr = call("POST", f"/orders/{_r15_o5id}/confirm-receipt", vendor)
check("R15 R-30 vendor confirm-receipt with NO receipt -> 400", s == 400, _r15_nr)
s, _r15_ok = pay_order(_r15_o5, vendor, _r15_tok)
check("R15 R-30 the same order confirms once its receipt is submitted (legacy alias still works WITH a receipt)",
      s in (200, 201) and _r15_ok.get("status") == "confirmed" and _r15_ok.get("paymentStatus") == "paid"
      and _r15_ok.get("receiptStatus") == "confirmed", _r15_ok)
_r15_cod = call("POST", "/orders", _r15_tok, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})[1]
s, _r15_codc = call("POST", f"/orders/{_r15_cod['id']}/confirm-payment", vendor)
check("R15 R-30 vendor cannot confirm a COD order as paid -> 400", s == 400, _r15_codc)

# --- R-30: vendor confirmation without a receipt is rejected (bookings) + mark-paid wiring ---
_r15_bdate = (_cairo_today() + datetime.timedelta(days=_OFF + 40)).isoformat()
_r15_fowner = login("01000000006", SEED_PW)
s, _r15_bk = call("POST", "/bookings", _r15_tok, {"resourceId": field_res["id"], "date": _r15_bdate, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r15_bkid = _r15_bk.get("id") if s in (200, 201) else None
_r15_bt = float(_r15_bk.get("totalPrice") or 0)
check("R15 R-30 booking created awaiting", s in (200, 201) and _r15_bt > 0, _r15_bk)
s, _r15_bnc = call("POST", f"/bookings/{_r15_bkid}/confirm-payment", _r15_fowner)
check("R15 R-30 vendor confirm-payment on a booking with NO receipt -> 400", s == 400, _r15_bnc)
s, _r15_bnr = call("POST", f"/bookings/{_r15_bkid}/confirm-receipt", _r15_fowner)
check("R15 R-30 vendor confirm-receipt on a booking with NO receipt -> 400", s == 400, _r15_bnr)
s, _r15_bmp0 = call("POST", f"/bookings/{_r15_bkid}/mark-paid", _r15_tok)
check("R15 R-30 mark-paid with NO receipt number -> 400", s == 400, _r15_bmp0)
_r15_brn = _r15_receipt()
s, _r15_bmp = call("POST", f"/bookings/{_r15_bkid}/mark-paid", _r15_tok, {"receiptNumber": _r15_brn, "amount": _r15_bt})
check("R35 S9-D12 mark-paid WITH a receipt number saves it as the pending receipt (receipt_submitted, not paid)",
      s in (200, 201) and _r15_bmp.get("paymentStatus") == "receipt_submitted" and _r15_bmp.get("receiptNumber") == _r15_brn
      and _r15_bmp.get("receiptStatus") == "pending", _r15_bmp)
s, _r15_bcf = call("POST", f"/bookings/{_r15_bkid}/confirm-payment", _r15_fowner)
check("R15 R-30 vendor confirms the mark-paid booking against its receipt -> confirmed + receipt confirmed",
      s in (200, 201) and _r15_bcf.get("status") == "confirmed" and _r15_bcf.get("paymentStatus") == "paid"
      and _r15_bcf.get("receiptStatus") == "confirmed", _r15_bcf)
s, _r15_bk2 = call("POST", "/bookings", _r15_tok, {"resourceId": field_res["id"], "date": _r15_bdate, "startTime": "11:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r15_bk2id = _r15_bk2.get("id") if s in (200, 201) else None
_r15_bt2 = float(_r15_bk2.get("totalPrice") or 0)
s, _r15_bmpw = call("POST", f"/bookings/{_r15_bk2id}/mark-paid", _r15_tok, {"receiptNumber": _r15_receipt(), "amount": _r15_bt2 + 100})
check("R15 R-30 mark-paid with a wrong amount -> 400", s == 400, _r15_bmpw)
s, _r15_br = call("POST", f"/bookings/{_r15_bk2id}/receipt", _r15_tok, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r15_bt2})
check("R15 R-30 second booking receipt submitted", s in (200, 201) and _r15_br.get("receiptStatus") == "pending", _r15_br)
s, _r15_brej = call("POST", f"/bookings/{_r15_bk2id}/reject-receipt", _r15_fowner, {"reason": "رقم غير واضح"})
check("R15 R-30 vendor rejects the booking receipt -> back to awaiting for a corrected receipt",
      s in (200, 201) and _r15_brej.get("receiptStatus") == "rejected" and _r15_brej.get("paymentStatus") == "awaiting_payment_confirmation", _r15_brej)
s, _r15_bcf2 = call("POST", f"/bookings/{_r15_bk2id}/confirm-receipt", _r15_fowner)
check("R15 R-30 confirm-receipt after a rejection (no pending receipt) -> 400", s == 400, _r15_bcf2)
s, _r15_br2 = call("POST", f"/bookings/{_r15_bk2id}/receipt", _r15_tok, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r15_bt2})
check("R15 R-30 corrected booking receipt resubmitted", s in (200, 201) and _r15_br2.get("receiptStatus") == "pending", _r15_br2)
s, _r15_bcf3 = call("POST", f"/bookings/{_r15_bk2id}/confirm-receipt", _r15_fowner)
check("R15 R-30 corrected booking receipt confirms -> confirmed + paid",
      s in (200, 201) and _r15_bcf3.get("status") == "confirmed" and _r15_bcf3.get("paymentStatus") == "paid", _r15_bcf3)
# ===== ROUND 15 — HALLS (R-24 + R-38 + B-01/B-03) =====
# R-24: a hall WITHOUT an owner-set pricing matrix must be QUOTED and
# CHARGED the same price — resource day/night rates + default 20%
# Thursday premium — in every season. The R14 seed hall already has a
# matrix (set by the R14 section above), so this uses a FRESH hall
# resource created here (day 10000 / night 12000, deposit 3000).
_r15_spring_thu = _next_wd(datetime.date(_cairo_today().year + 1, 3, 1), 3)  # spring Thursday
_r15_cust_tok, _r15_cust_uid, _r15_cust_mail = _mk_email_user("r15cust", "عميل اختبار R15")
_r15_hall = None
s, _r15_res = call("POST", f"/resources/vendor/{_hall_vendor['id']}", hsv_owner,
                   {"categoryId": _hall_vendor["categoryId"], "type": "hall",
                    "nameAr": "قاعة اختبار R15 — بلا مصفوفة", "pricePerUnit": 10000,
                    "nightPricePerUnit": 12000, "nightFromHour": 18, "depositAmount": 3000,
                    "depositRefundPolicy": "عربون 3000 من إجمالي الحجز.",
                    "workingHours": {"from": "08:00", "to": "23:00", "slotMinutes": 60}})
check("R15 fresh no-matrix hall resource created (day 10000 / night 12000, deposit 3000)",
      s in (200, 201) and _r15_res.get("id"), _r15_res)
if s in (200, 201) and _r15_res.get("id"):
    _r15_hall = _r15_res
    _r15_hid = _r15_hall["id"]
    # R35 (D-48) — same as R14: the hall vendor needs a registered
    # wallet before any hall booking with a direct method.
    s, _r15_hpd = call("PATCH", f"/vendors/{_hall_vendor['id']}/payment-details", hsv_owner,
                       {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s == 200, f"R15 hall vendor payment-details -> {s} {_r15_hpd}"
    s, _r15_hp = call("GET", f"/resources/{_r15_hid}/hall-pricing")
    check("R15 no-matrix hall pricing readable: uncustomized, premium 20",
          s == 200 and _r15_hp.get("customized") is False and float(_r15_hp.get("thursdayPremiumPercent")) == 20, _r15_hp)
    # quote == booking in all four seasons (winter Thu night, spring Thu
    # day, summer Wed day, autumn Wed night) + availability agrees.
    _r15_cases = [
        ("winter Thursday night", _R14_WINTER_THU, "night", "19:00", 14400),
        ("spring Thursday day", _r15_spring_thu, "day", "12:00", 12000),
        ("summer Wednesday day", _R14_SUMMER_WED, "day", "12:00", 10000),
        ("autumn Wednesday night", _R14_AUTUMN_WED, "night", "19:00", 12000),
    ]
    for _r15_label, _r15_date, _r15_tod, _r15_start, _r15_expected in _r15_cases:
        s, _r15_q = call("GET", f"/resources/{_r15_hid}/hall-price?date={_r15_date.isoformat()}&timeOfDay={_r15_tod}")
        check(f"R15 no-matrix hall quote {_r15_label} = {_r15_expected} (deposit 3000)",
              s == 200 and float(_r15_q.get("price")) == _r15_expected and float(_r15_q.get("depositAmount")) == 3000, _r15_q)
        s, _r15_bk = call("POST", "/bookings", _r15_cust_tok,
                          {"resourceId": _r15_hid, "date": _r15_date.isoformat(), "startTime": _r15_start,
                           "hoursCount": 1, "paymentMethod": "vodafone_cash"})
        check(f"R15 no-matrix hall booking {_r15_label} charges the quoted price {_r15_expected}",
              s in (200, 201) and float(_r15_bk.get("totalPrice")) == _r15_expected, _r15_bk)
        if s in (200, 201) and _r15_bk.get("id"):
            s, _r15_del = call("DELETE", f"/bookings/{_r15_bk['id']}", admin)
            check(f"R15 no-matrix hall test booking cleaned up ({_r15_label})", s in (200, 404), _r15_del)
    s, _r15_av = call("GET", f"/resources/{_r15_hid}/availability?date={_R14_WINTER_THU.isoformat()}")
    check("R15 no-matrix hall availability priceByHour Thursday: 19h=14400 night, 12h=12000 day",
          s == 200 and float(_r15_av.get("priceByHour", {}).get("19")) == 14400 and float(_r15_av.get("priceByHour", {}).get("12")) == 12000, _r15_av.get("priceByHour"))

# R-38: legacy/unknown ids 404 (never 500); the two missing endpoints ship.
s, _r15_vr500 = call("GET", "/viewing-requests/vendor/b-food1", customer)
check("R38 GET /viewing-requests/vendor/b-food1 -> 404 (not 500)", s == 404, _r15_vr500)
s, _r15_vr404 = call("GET", "/viewing-requests/vendor/00000000-0000-0000-0000-000000000000", customer)
check("R38 GET /viewing-requests/vendor/<unknown uuid> -> 404", s == 404, _r15_vr404)
s, _r15_loc0 = call("GET", "/couriers/me/location", _r15_cust_tok)
check("R38 GET /couriers/me/location for a non-courier -> 200 documented empty state",
      s == 200 and _r15_loc0.get("hasLocation") is False and _r15_loc0.get("lat") is None, _r15_loc0)
s, _r15_loc1 = call("GET", "/couriers/me/location", courier)
check("R38 GET /couriers/me/location for the seed courier -> 200 (hasLocation flag)",
      s == 200 and "hasLocation" in _r15_loc1, _r15_loc1)
s, _r15_loc2 = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4575})
check("R38 courier posts his live location -> 200", s in (200, 201), _r15_loc2)
s, _r15_loc3 = call("GET", "/couriers/me/location", courier)
check("R38 GET /couriers/me/location returns the posted position",
      s == 200 and _r15_loc3.get("hasLocation") is True and abs(float(_r15_loc3.get("lat"))) - 30.7515 < 0.001 and abs(float(_r15_loc3.get("lng"))) - 31.4575 < 0.001, _r15_loc3)
s, _r15_calc = call("POST", "/delivery-fees/calculate", customer, {"vendorIds": [rest["id"]], "place": "ديرب نجم"})
check("R38 POST /delivery-fees/calculate -> 200 single-trip quote + fee table",
      s in (200, 201) and _r15_calc.get("singleTrip") is True and float(_r15_calc.get("totalFee")) == 15
      and _r15_calc.get("legs") and _r15_calc["legs"][0].get("reason") == "single-trip"
      and isinstance(_r15_calc.get("fees"), list) and len(_r15_calc["fees"]) >= 5, _r15_calc)
s, _r15_calc404 = call("POST", "/delivery-fees/calculate", customer, {"vendorIds": ["b-food1"], "place": "ديرب نجم"})
check("R38 POST /delivery-fees/calculate with a legacy vendor id -> 404 (not 500)", s == 404, _r15_calc404)
s, _r15_q404b = call("POST", "/delivery-fees/quote", customer, {"vendorIds": ["b-food1"], "place": "ديرب نجم"})
check("R38 POST /delivery-fees/quote with a legacy vendor id -> 404 (not 500)", s == 404, _r15_q404b)

# B-03: order/payment/booking/delivery/ad notifications name the person
# (body AND data). One named customer drives order + payment + booking;
# the vendor + courier + admin bells are read after each step.
s, _r15_addr = call("POST", "/addresses", _r15_cust_tok, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 1", "phone": "01000000003", "isDefault": True})
check("R15 named customer address created", s in (200, 201) and _r15_addr.get("id"), _r15_addr)
s, _r15_order = call("POST", "/orders", _r15_cust_tok, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
    "addressId": _r15_addr["id"], "deliveryType": "delivery",
    "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
})
check("R15 named customer order created", s in (200, 201) and _r15_order.get("id"), _r15_order)
_r15_oid = _r15_order.get("id")
if _r15_oid:
    s, _r15_vnotes = call("GET", "/notifications", vendor)
    _r15_on = next((n for n in _r15_vnotes if n.get("type") == "order" and (n.get("data") or {}).get("orderId") == _r15_oid), None)
    check("B03 order notification names the customer (body + data) and the merchant",
          _r15_on is not None and (_r15_on.get("data") or {}).get("customerName") == _pad_name("عميل اختبار R15")
          and _pad_name("عميل اختبار R15") in (_r15_on.get("bodyAr") or "")
          and (_r15_on.get("data") or {}).get("merchantName") == rest["nameAr"], _r15_on)
    s, _r15_conf = pay_order(_r15_order, vendor, _r15_cust_tok)
    check("R15 vendor confirms the named order payment", s in (200, 201) and _r15_conf.get("status") == "confirmed", _r15_conf)
    s, _r15_cnotes = call("GET", "/notifications", _r15_cust_tok)
    _r15_pn = next((n for n in _r15_cnotes if n.get("type") == "payment" and (n.get("data") or {}).get("orderId") == _r15_oid), None)
    check("B03 payment notification names the merchant (body + data)",
          _r15_pn is not None and (_r15_pn.get("data") or {}).get("merchantName") == rest["nameAr"]
          and rest["nameAr"] in (_r15_pn.get("bodyAr") or ""), _r15_pn)
    # delivery: assign a FRESH courier to the pooled job, then his bell
    s, _r15_pool = call("GET", "/deliveries/pool", courier)
    _r15_job = next((d for d in _r15_pool if d.get("orderId") == _r15_oid), None)
    check("R15 confirmed order has a pooled delivery job", _r15_job is not None, f"pool={len(_r15_pool)}")
    if _r15_job:
        _r15_cour_tok, _r15_cour_uid, _ = _mk_email_user("r15cour", "مندوب اختبار R15")
        s, _r15_creg = call("POST", "/couriers/register", _r15_cour_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
        check("R15 fresh courier registered", s in (200, 201) and _r15_creg.get("id"), _r15_creg)
        _r15_cid = _r15_creg.get("id")
        if _r15_cid:
            s, _r15_cappr = call("PATCH", f"/couriers/{_r15_cid}/approve", admin)
            check("R15 fresh courier approved", s in (200, 201) and _r15_cappr.get("status") == "approved", _r15_cappr)
            s, _r15_asg = call("POST", f"/deliveries/{_r15_job['id']}/assign", vendor, {"courierId": _r15_cid})
            check("R15 vendor assigns the courier to the job", s in (200, 201), _r15_asg)
            s, _r15_conotes = call("GET", "/notifications", _r15_cour_tok)
            _r15_dn = next((n for n in _r15_conotes if n.get("type") == "delivery" and (n.get("data") or {}).get("deliveryId") == _r15_job["id"]), None)
            check("B03 delivery notification names the customer and the merchant (body + data)",
                  _r15_dn is not None and (_r15_dn.get("data") or {}).get("customerName") == _pad_name("عميل اختبار R15")
                  and _pad_name("عميل اختبار R15") in (_r15_dn.get("bodyAr") or "")
                  and (_r15_dn.get("data") or {}).get("merchantName") == rest["nameAr"], _r15_dn)
            s, _r15_acc = call("POST", f"/deliveries/{_r15_job['id']}/accept", _r15_cour_tok)
            check("R15 courier accepts the job (busy for the ops-center check)", s in (200, 201), _r15_acc)
# booking: named customer books the no-matrix hall, hall owner confirms.
if _r15_hall:
    s, _r15_hbk = call("POST", "/bookings", _r15_cust_tok,
                       {"resourceId": _r15_hall["id"], "date": _R14_WINTER_WED.isoformat(), "startTime": "12:00",
                        "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R15 named customer books the hall (winter Wednesday day 10000)",
          s in (200, 201) and float(_r15_hbk.get("totalPrice")) == 10000, _r15_hbk)
    _r15_bkid = _r15_hbk.get("id")
    if _r15_bkid:
        s, _r15_bconf = pay_booking(_r15_hbk, hsv_owner, _r15_cust_tok)
        check("R15 hall owner confirms the booking", s in (200, 201) and _r15_bconf.get("status") == "confirmed", _r15_bconf)
        s, _r15_cnotes2 = call("GET", "/notifications", _r15_cust_tok)
        _r15_bn = next((n for n in _r15_cnotes2 if n.get("type") == "booking" and (n.get("data") or {}).get("bookingId") == _r15_bkid), None)
        check("B03 booking notification names the merchant (body + data)",
              _r15_bn is not None and (_r15_bn.get("data") or {}).get("merchantName") == _hall_vendor["nameAr"]
              and _hall_vendor["nameAr"] in (_r15_bn.get("bodyAr") or ""), _r15_bn)
# ad: seed vendor creates an ad; the owner's bell must name submitter + business.
s, _r15_me_v = call("GET", "/auth/me", vendor)
_r15_vname = _r15_me_v.get("fullName")
s, _r15_ad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R15", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R15123456", "paymentMethod": "cash", "adType": "بيع", "area": "بهنيا"})
check("R15 vendor ad created", s in (200, 201) and _r15_ad.get("id"), _r15_ad)
if _r15_ad.get("id"):
    s, _r15_anotes = call("GET", "/notifications", admin)
    _r15_an = next((n for n in _r15_anotes if n.get("type") == "ad" and (n.get("data") or {}).get("adId") == _r15_ad["id"]), None)
    check("B03 ad notification names the submitter and the merchant (body + data)",
          _r15_an is not None and (_r15_an.get("data") or {}).get("customerName") == _r15_vname
          and _r15_vname in (_r15_an.get("bodyAr") or "")
          and (_r15_an.get("data") or {}).get("merchantName") == rest["nameAr"], _r15_an)

# B-01: ops center rows carry names. A ticket from the named customer
# exercises openIssues; the accepted delivery exercises busyCouriers.
s, _r15_tk = call("POST", "/tickets", _r15_cust_tok, {"type": "other", "subject": "تذكرة اختبار R15 — مركز العمليات"})
check("R15 ticket created for the ops-center check", s in (200, 201) and _r15_tk.get("id"), _r15_tk)
s, _r15_ops = call("GET", "/ops/center", admin)
_r15_tkt = next((t for t in _r15_ops.get("openIssues", {}).get("tickets", []) if t.get("id") == _r15_tk.get("id")), None) if s == 200 else None
check("B01 ops center ticket row carries the customer name",
      s == 200 and _r15_tkt is not None and _r15_tkt.get("customerName") == _pad_name("عميل اختبار R15"), _r15_tkt)
_r15_busy = _r15_ops.get("courierStatus", {}).get("busyCouriers", []) if s == 200 else []
check("B01 ops center busy-courier rows carry the courier name",
      s == 200 and len(_r15_busy) >= 1 and all(b.get("courierName") for b in _r15_busy), _r15_busy)
_r15_late = _r15_ops.get("lateOrders", {}).get("orders", []) if s == 200 else []
check("B01 ops center late-order rows (if any) carry customer + merchant names",
      s == 200 and all(o.get("customerName") and o.get("merchantName") for o in _r15_late), f"late={len(_r15_late)}")
_r15_stale = _r15_ops.get("bookingsNeedingIntervention", {}).get("bookings", []) if s == 200 else []
check("B01 ops center stale-booking rows (if any) carry customer + merchant + activity names",
      s == 200 and all(b.get("customerName") and b.get("merchantName") and b.get("activityName") for b in _r15_stale), f"stale={len(_r15_stale)}")
# ================= FIX ROUND 15 — R15-ADMIN (R-10 + R-31) =================
# R-10 (D-ROL-3): POST /admin/users/:id/assign-role 500'd on the role
# NAMES the owner form sends (role-content / role-accountant /
# role-support) — uuid-PK lookup of a name. The backend now seeds +
# heals those roles and resolves id-or-name; the assigned role's
# permissions must reach the user (details + fresh login).
# R-31a: the owner's publishing-section choice at approval was
# stripped by the DTO whitelist; the approve/terms/status paths must
# persist + honour categoryId. R-31b: setVendorTerms bound a
# subscription to ANY same-price plan (mobiles 350 won over pharmacies
# 350); the plan must be resolved for the vendor's own section, and
# the heal endpoint must correct already-wrong bindings.
_R15_PHARM_CAT = next(c for c in cats if c["slug"] == "pharmacies")
_R15_MOB_CAT = next(c for c in cats if c["slug"] == "mobiles")

# --- R-10: the three staff roles exist, distinct, no owner powers ---
s, _r15_roles = call("GET", "/admin/roles", admin)
_r15_rc = next((r for r in _r15_roles if r.get("name") == "role-content"), None) if s == 200 else None
_r15_ra = next((r for r in _r15_roles if r.get("name") == "role-accountant"), None) if s == 200 else None
_r15_rs = next((r for r in _r15_roles if r.get("name") == "role-support"), None) if s == 200 else None
check("R15 R-10 staff roles exist (role-content/accountant/support) with distinct permission sets",
      s == 200 and _r15_rc and _r15_ra and _r15_rs
      and sorted(_r15_rc.get("permissions") or []) != sorted(_r15_ra.get("permissions") or [])
      and sorted(_r15_rc.get("permissions") or []) != sorted(_r15_rs.get("permissions") or [])
      and sorted(_r15_ra.get("permissions") or []) != sorted(_r15_rs.get("permissions") or []),
      [(_r.get("name"), len(_r.get("permissions") or [])) for _r in (_r15_rc, _r15_ra, _r15_rs) if _r])
check("R15 R-10 no staff role carries owner powers (*, subscriptions.manage, refunds.execute, vendors.approve, employees.manage)",
      all(not (set(_r.get("permissions") or []) & {"*", "subscriptions.manage", "refunds.execute", "vendors.approve", "couriers.approve", "employees.manage", "admin.roles", "orders.confirm_payment", "bookings.confirm_payment"})
          for _r in (_r15_rc, _r15_ra, _r15_rs) if _r), "")
check("R15 R-10 role-content manages ads but sees no money; accountant sees subs+reports but no ads; support manages tickets",
      "ads.manage" in (_r15_rc.get("permissions") or []) and "subscriptions.manage" not in (_r15_rc.get("permissions") or [])
      and "subscriptions.view" in (_r15_ra.get("permissions") or []) and "admin.reports" in (_r15_ra.get("permissions") or [])
      and "ads.manage" not in (_r15_ra.get("permissions") or [])
      and "tickets.manage" in (_r15_rs.get("permissions") or []) and "ads.manage" not in (_r15_rs.get("permissions") or [])
      and "subscriptions.view" not in (_r15_rs.get("permissions") or []), "")

def _r15_mk_employee(tag, job_title):
    ph = "0109999" + str(random.randint(1000, 9999))
    s, b = call("POST", "/admin/employees/with-user", admin,
                {"fullName": f"موظف اختبار R15 {tag}", "phone": ph, "jobTitle": job_title})
    assert s in (200, 201) and (b.get("employee") or {}).get("userId") and b.get("tempPassword"), f"with-user {tag} -> {s} {b}"
    return ph, b["tempPassword"], (b.get("employee") or {}).get("userId")

# --- R-10: assign by NAME (the exact failing probe) -> 200, stored as UUID ---
_r15_c_phone, _r15_c_temp, _r15_c_uid = _r15_mk_employee("محتوى", "مديرة محتوى")
s, _r15_asg = call("POST", f"/admin/users/{_r15_c_uid}/assign-role", admin, {"customRoleId": "role-content"})
check("R15 R-10 assign-role by NAME 'role-content' returns 200 (was 500) and stores a UUID",
      s in (200, 201) and _r15_asg.get("customRoleId") and _r15_asg.get("customRoleId") != "role-content"
      and _r15_asg.get("customRoleName") == "role-content", _r15_asg)
s, _r15_det = call("GET", f"/admin/users/{_r15_c_uid}/details", admin)
_r15_det_role = (_r15_det.get("role") or {}).get("customRole") or {} if s == 200 else {}
check("R15 R-10 user details carry the assigned custom role (name + permissions)",
      s == 200 and _r15_det_role.get("name") == "role-content"
      and "ads.manage" in (_r15_det_role.get("permissions") or []), _r15_det_role)
s, _r15_c_login = call("POST", "/auth/login", body={"phone": _r15_c_phone, "password": _r15_c_temp})
# R35 (S11-D-03): a temp-password token is refused service server-side
# now — the forced change happens first, then a fresh login.
s, _r15_c_chg = call("POST", "/auth/change-password", _r15_c_login.get("token"), {"currentPassword": _r15_c_temp, "newPassword": "ContentPass123"})
assert s in (200, 201), f"R15 content employee forced change -> {s} {_r15_c_chg}"
s, _r15_c_login = call("POST", "/auth/login", body={"phone": _r15_c_phone, "password": "ContentPass123"})
_r15_c_tok = _r15_c_login.get("token") if s in (200, 201) else None
s, _r15_c_perms = call("GET", "/auth/permissions", _r15_c_tok)
check("R15 R-10 fresh login as the content employee carries the ROLE permissions (ads.manage, no subscriptions.manage)",
      s == 200 and "ads.manage" in (_r15_c_perms.get("permissions") or [])
      and "subscriptions.manage" not in (_r15_c_perms.get("permissions") or [])
      and "vendors.create" not in (_r15_c_perms.get("permissions") or []), _r15_c_perms)
# --- R-10: accountant differs; assign by UUID id; unknown -> 404 (never 500) ---
_r15_a_phone, _r15_a_temp, _r15_a_uid = _r15_mk_employee("محاسبة", "محاسب")
s, _r15_asg2 = call("POST", f"/admin/users/{_r15_a_uid}/assign-role", admin, {"customRoleId": "role-accountant"})
check("R15 R-10 assign-role by NAME 'role-accountant' returns 200",
      s in (200, 201) and _r15_asg2.get("customRoleName") == "role-accountant", _r15_asg2)
s, _r15_a_login = call("POST", "/auth/login", body={"phone": _r15_a_phone, "password": _r15_a_temp})
# R35 (S11-D-03): same forced change first (the W3 report reads below
# use this token, and a temp-password token is refused service now).
s, _r15_a_chg = call("POST", "/auth/change-password", _r15_a_login.get("token"), {"currentPassword": _r15_a_temp, "newPassword": "AccountPass123"})
assert s in (200, 201), f"R15 accountant forced change -> {s} {_r15_a_chg}"
s, _r15_a_login = call("POST", "/auth/login", body={"phone": _r15_a_phone, "password": "AccountPass123"})
_r15_a_tok = _r15_a_login.get("token") if s in (200, 201) else None
s, _r15_a_perms = call("GET", "/auth/permissions", _r15_a_tok)
check("R15 R-10 accountant login carries DIFFERENT permissions (subs.view + admin.reports, no ads.manage)",
      s == 200 and "subscriptions.view" in (_r15_a_perms.get("permissions") or [])
      and "admin.reports" in (_r15_a_perms.get("permissions") or [])
      and "ads.manage" not in (_r15_a_perms.get("permissions") or [])
      and sorted(_r15_a_perms.get("permissions") or []) != sorted(_r15_c_perms.get("permissions") or []), _r15_a_perms)
# ================= FIX ROUND 22 — W3 (accountant dashboard) =================
# SNIPPET for the coordinator to splice into backend/test-e2e.py.
# DO NOT run this file standalone: it uses test-e2e.py's helpers (call,
# check, expect403) and its module-level logins/fixtures.
#
# SPLICE POINT: immediately AFTER the check
#   "R15 R-10 accountant login carries DIFFERENT permissions ..."
# (the _r15_a_tok accountant login, ~line 3953), i.e. right before
#   _r15_s_phone, _r15_s_temp, _r15_s_uid = _r15_mk_employee(...)
# PREREQUISITES in scope at that point: admin, vendor, customer tokens;
#   _r15_a_tok (accountant employee token, role-accountant); rest (the
#   seed restaurant vendor whose order `oid` the main flow paid).
# WHAT IT COVERS (live re-check 2026-12-01: the accountant's dashboard
#   «مستخدمون مسجلون» + subscription-money counters stayed «…» forever,
#   and the stats tab's «الإيرادات والمستحقات حسب النشاط» table showed
#   all 0s while the server revenue cards showed real money):
#   (a) GET /admin/reports/dashboard-counters — users count, no PII;
#   (b) GET /admin/reports/dues — the dues summary under admin.reports;
#   (c) GET /admin/reports/revenue gains byVendor rows that sum exactly
#       to the paid totals, with the paid vendor's row non-zero.
#   Plus the negative guards: the accountant still 403s on /admin/users
#   and on the manage-gated dues/subscribers endpoints, and vendors /
#   customers 403 on the new reports endpoints (vendors hold
#   subscriptions.view, so the old endpoints must stay manage-gated).
# NOTE: these checks use only HTTP calls. They do NOT use psql.

s, _w3_users_admin = call("GET", "/admin/users", admin)
_w3_users_n = len(_w3_users_admin) if s == 200 and isinstance(_w3_users_admin, list) else None
s, _w3_cnt = call("GET", "/admin/reports/dashboard-counters", _r15_a_tok)
check("R22 W3 accountant reads dashboard counters (users count, no user rows)",
      s == 200 and _w3_cnt.get("users") == _w3_users_n and _w3_users_n is not None
      and _w3_cnt.get("users", 0) > 0, _w3_cnt)
s, _w3_dues_admin = call("GET", "/subscriptions/admin/dues", admin)
s, _w3_dues = call("GET", "/admin/reports/dues", _r15_a_tok)
check("R22 W3 accountant reads the dues summary via /admin/reports/dues (same as owner's)",
      s == 200 and _w3_dues.get("totalOwed") == (_w3_dues_admin or {}).get("totalOwed")
      and _w3_dues.get("overdueCount") == (_w3_dues_admin or {}).get("overdueCount")
      and _w3_dues.get("totalPaidInPeriod") == (_w3_dues_admin or {}).get("totalPaidInPeriod")
      and isinstance(_w3_dues.get("totalOwed"), (int, float)), _w3_dues)
expect403("R22 W3 accountant still cannot list admin users (admin.users)", "GET", "/admin/users", _r15_a_tok)
expect403("R22 W3 accountant still cannot read manage-gated dues", "GET", "/subscriptions/admin/dues", _r15_a_tok)
expect403("R22 W3 accountant still cannot list subscribers (manage-gated)", "GET", "/subscriptions/admin/subscribers", _r15_a_tok)
expect403("R22 W3 vendor cannot read reports dues (no admin.reports)", "GET", "/admin/reports/dues", vendor)
expect403("R22 W3 vendor cannot read dashboard counters", "GET", "/admin/reports/dashboard-counters", vendor)
expect403("R22 W3 vendor still cannot read manage-gated dues", "GET", "/subscriptions/admin/dues", vendor)
expect403("R22 W3 vendor still cannot list subscribers", "GET", "/subscriptions/admin/subscribers", vendor)
expect403("R22 W3 customer cannot read reports dues", "GET", "/admin/reports/dues", customer)
expect403("R22 W3 customer cannot read dashboard counters", "GET", "/admin/reports/dashboard-counters", customer)
# Revenue by vendor: the suite paid order `oid` for vendor `rest` in the
# main flow, so the paid totals are non-zero and the per-vendor rows must
# add up to them exactly (same paid-only semantics as the cards).
# Fix round 23 (X1) — byVendor is now ALL non-cancelled rows (same rule
# as bookingsCounts), while the acc cards stay paid-only: the rows sum
# to the bookings-counts totals, NOT to the paid `all` card.
s, _w3_bc = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
_w3_bc_tot = (_w3_bc or {}).get("totals") or {}
s, _w3_rev = call("GET", "/admin/reports/revenue", _r15_a_tok)
_w3_bv = _w3_rev.get("byVendor") if s == 200 else None
_w3_rest_row = next((r for r in (_w3_bv or []) if r.get("vendorId") == rest["id"]), None) if _w3_bv is not None else None
check("R22 W3 accountant revenue report has byVendor rows that sum to the bookings-counts totals (R23 X1: all non-cancelled rows)",
      s == 200 and isinstance(_w3_bv, list) and len(_w3_bv) >= 1
      and abs(sum(r.get("revenue", 0) for r in _w3_bv) - float(_w3_bc_tot.get("revenue", 0))) < 0.01
      and sum(r.get("orders", 0) for r in _w3_bv) == _w3_bc_tot.get("orders")
      and sum(r.get("bookings", 0) for r in _w3_bv) == _w3_bc_tot.get("bookings")
      and all(abs(r.get("netDue", 0) - (r.get("revenue", 0) - r.get("refundsOwed", 0))) < 0.01 for r in _w3_bv),
      {"all": (_w3_rev or {}).get("all"), "bc_totals": _w3_bc_tot, "rows": len(_w3_bv or [])})
# R35 (D-3) — one definition of refunds everywhere: `refunds` = money
# ALREADY refunded, `refundsOwed` = money STILL OWED (wallet-ledger
# remaining). The two reports must agree on both, and the revenue
# totals must be the exact sum of the byVendor rows.
_w3_rev_tot = (_w3_rev or {}).get("totals") or {}
check("R35 D-3 bookings-counts and revenue reports agree on refunds and refundsOwed",
      s == 200 and isinstance(_w3_bv, list)
      and abs(sum(r.get("refunds", 0) for r in _w3_bv) - float(_w3_bc_tot.get("refunds", 0))) < 0.01
      and abs(sum(r.get("refundsOwed", 0) for r in _w3_bv) - float(_w3_bc_tot.get("refundsOwed", 0))) < 0.01
      and abs(float(_w3_rev_tot.get("refunds", 0)) - float(_w3_bc_tot.get("refunds", 0))) < 0.01
      and abs(float(_w3_rev_tot.get("refundsOwed", 0)) - float(_w3_bc_tot.get("refundsOwed", 0))) < 0.01
      and abs(float(_w3_rev_tot.get("netDue", 0)) - (float(_w3_rev_tot.get("revenue", 0)) - float(_w3_rev_tot.get("refundsOwed", 0)))) < 0.01,
      {"bc_totals": _w3_bc_tot, "rev_totals": _w3_rev_tot})
check("R22 W3 byVendor row for the paid vendor carries the real paid revenue (not 0)",
      _w3_rest_row is not None and _w3_rest_row.get("revenue", 0) > 0
      and _w3_rest_row.get("orders", 0) >= 1
      and _w3_rest_row.get("ordersAll", 0) >= _w3_rest_row.get("orders", 0)
      and _w3_rest_row.get("vendorName") and _w3_rest_row.get("categoryName"), _w3_rest_row)
# ================= END FIX ROUND 22 — W3 =================
# ================= FIX ROUND 23 — X1 + X2 + X4-backend =================
# X1: byVendor revenue counts ALL non-cancelled rows (COD + awaiting
#   orders included) while the acc cards stay paid-only.
# X2: bookingsCounts gains the `windows` matrix {today, week, all} x
#   {orders, bookings, sections {fields, tables, svc, med, rx}, refunds}.
# X4: DELETE /admin/employees/:id — owner-only, terminated-only.
# Fixtures in scope: admin, _r15_a_tok (accountant), rest, pharm,
#   customer, field_res; helpers call/check/expect403/_cairo_today.
# NOTE: these checks use only HTTP calls. They do NOT use psql.

# --- X1 + X2 baselines (before the new activity below) ---
_r23_today = _cairo_today().isoformat()
s, _r23_rev0 = call("GET", "/admin/reports/revenue", _r15_a_tok)
_r23_bv0 = {r["vendorId"]: r for r in (_r23_rev0.get("byVendor") or [])} if s == 200 else {}
_r23_ph0 = _r23_bv0.get(pharm["id"]) or {}
_r23_acc0 = (_r23_rev0 or {}).get("all") or {}
s, _r23_bc0 = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
_r23_win0 = (_r23_bc0 or {}).get("windows") or {}
_r23_tot0 = (_r23_bc0 or {}).get("totals") or {}

# --- X2: shape + invariants on the baseline ---
check("R23 X2 windows matrix present with today/week/all x orders/bookings/sections/refunds",
      s == 200 and all(k in _r23_win0 for k in ("today", "week", "all"))
      and all(all(k in _r23_win0[w] for k in ("orders", "bookings", "sections", "refunds")) for w in ("today", "week", "all"))
      and all(all(k in _r23_win0[w]["sections"] for k in ("fields", "tables", "svc", "med", "rx")) for w in ("today", "week", "all"))
      and all(isinstance(_r23_win0[w][k], (int, float)) for w in ("today", "week", "all") for k in ("orders", "bookings", "refunds")), _r23_win0)
check("R23 X2 windows.all matches the report totals (orders/bookings/refunds)",
      _r23_win0.get("all", {}).get("orders") == _r23_tot0.get("orders")
      and _r23_win0.get("all", {}).get("bookings") == _r23_tot0.get("bookings")
      and abs(float(_r23_win0.get("all", {}).get("refunds", 0)) - float(_r23_tot0.get("refunds", 0))) < 0.01,
      {"windows_all": _r23_win0.get("all"), "totals": _r23_tot0})
# Fix round 24 (Y1) — the filtered call's windows.all == its OWN totals
# (same slot-date gate as rows/totals), NOT the unfiltered windows.today:
# windows bucket by CREATION day while the from/to filter gates bookings
# by SLOT date, so «slots today» (filtered all) and «made today»
# (unfiltered today) differ whenever a booking made today has a future
# slot (or vice versa). The old today-equality was the slot-date-bucketing
# invariant and died with it; the windows.all === totals invariant is the
# one that must hold for every filter.
s, _r23_bc_t = call("GET", f"/admin/reports/bookings-counts?from={_r23_today}&to={_r23_today}", _r15_a_tok)
_r23_win_t = (_r23_bc_t or {}).get("windows") or {}
_r23_tot_t = (_r23_bc_t or {}).get("totals") or {}
check("R24 Y1 filtered from=to=today windows.all matches the filtered totals",
      s == 200 and _r23_win_t.get("all", {}).get("orders") == _r23_tot_t.get("orders")
      and _r23_win_t.get("all", {}).get("bookings") == _r23_tot_t.get("bookings")
      and abs(float(_r23_win_t.get("all", {}).get("refunds", 0)) - float(_r23_tot_t.get("refunds", 0))) < 0.01,
      {"filtered_all": _r23_win_t.get("all"), "filtered_totals": _r23_tot_t})

# --- X1: a COD order AND an awaiting-confirmation order for the pharmacy ---
s, _r23_phprods = call("GET", f"/vendors/{pharm['id']}/products")
_r23_stock = [p for p in _r23_phprods if p.get("stock", 0) > 0] if isinstance(_r23_phprods, list) else []
_r23_cod_item = _r23_aw_item = None
if len(_r23_stock) >= 2:
    _r23_cod_item, _r23_aw_item = _r23_stock[0], _r23_stock[1]
elif len(_r23_stock) == 1 and _r23_stock[0].get("stock", 0) >= 2:
    _r23_cod_item = _r23_aw_item = _r23_stock[0]
_r23_cod = _r23_aw = None
if _r23_cod_item and _r23_aw_item:
    # R35 S9-D2: pharmacy orders are prepaid only — the COD attempt is
    # rejected (400). The counting fixture below is a SECOND direct-
    # payment order instead, so the +2 deltas still hold.
    s, _r23_cod_try = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r23_cod_item["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "useWalletCredit": False})
    check("R35 S9-D2 pharmacy COD order rejected (400, prepaid only)",
          s == 400, _r23_cod_try)
    s, _r23_cod = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r23_cod_item["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
    check("R23 X1 second direct pharmacy order created (unpaid, awaiting_payment_confirmation)",
          s in (200, 201) and _r23_cod.get("id") and _r23_cod.get("status") == "awaiting_payment_confirmation" and _r23_cod.get("paymentStatus") == "awaiting_payment_confirmation", _r23_cod)
    s, _r23_aw = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r23_aw_item["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
    check("R23 X1 awaiting-confirmation pharmacy order created (unpaid)",
          s in (200, 201) and _r23_aw.get("id") and _r23_aw.get("status") == "awaiting_payment_confirmation" and _r23_aw.get("paymentStatus") == "awaiting_payment_confirmation", _r23_aw)
else:
    check("R23 X1 COD pharmacy order created (unpaid, status new / pending_cod)", False, "no in-stock pharmacy product")
    check("R23 X1 awaiting-confirmation pharmacy order created (unpaid)", False, "no in-stock pharmacy product")
# --- X2: one field booking dated TOMORROW (per-run slot, so re-runs do
#      not 409). R35 (Fields D5): a slot dated today can already be in
#      the past when the suite runs late, and the server now rejects
#      past times — tomorrow is always bookable. ---
_r23_tomorrow = (_cairo_today() + datetime.timedelta(days=1)).isoformat()
_r23_slot = f"{8 + (_OFF % 13):02d}:00"
s, _r23_bk = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r23_tomorrow, "startTime": _r23_slot,
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("R23 X2 field booking dated tomorrow created (unpaid, awaiting)",
      s in (200, 201) and _r23_bk.get("id") and _r23_bk.get("status") == "awaiting_payment_confirmation", _r23_bk)

# --- X1 + X2: re-read and assert the deltas ---
s, _r23_rev1 = call("GET", "/admin/reports/revenue", _r15_a_tok)
_r23_bv1 = {r["vendorId"]: r for r in (_r23_rev1.get("byVendor") or [])} if s == 200 else {}
_r23_ph1 = _r23_bv1.get(pharm["id"]) or {}
_r23_acc1 = (_r23_rev1 or {}).get("all") or {}
if _r23_cod and _r23_aw:
    _r23_new_total = float(_r23_cod.get("total") or 0) + float(_r23_aw.get("total") or 0)
    check("R23 X1 two direct pharmacy orders appear in byVendor with full totals",
          s == 200 and abs(float(_r23_ph1.get("revenue", 0)) - float(_r23_ph0.get("revenue", 0)) - _r23_new_total) < 0.01
          and _r23_ph1.get("orders", 0) == (_r23_ph0.get("orders", 0) or 0) + 2
          and _r23_ph1.get("ordersAll", 0) == (_r23_ph0.get("ordersAll", 0) or 0) + 2
          and _r23_ph1.get("orders", 0) == _r23_ph1.get("ordersAll", 0),
          {"before": _r23_ph0, "after": _r23_ph1, "new_total": _r23_new_total})
    check("R23 X1 paid-only acc cards unchanged by the unpaid orders",
          abs(float(_r23_acc1.get("revenue", 0)) - float(_r23_acc0.get("revenue", 0))) < 0.01
          and _r23_acc1.get("orders") == _r23_acc0.get("orders")
          and _r23_acc1.get("bookings") == _r23_acc0.get("bookings"),
          {"before": _r23_acc0, "after": _r23_acc1})
s, _r23_bc1 = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
_r23_win1 = (_r23_bc1 or {}).get("windows") or {}
_r23_tot1 = (_r23_bc1 or {}).get("totals") or {}
if _r23_cod and _r23_aw:
    check("R23 X2 the two new pharmacy orders land in windows.today (orders +2, rx +2) and week",
          s == 200 and _r23_win1.get("today", {}).get("orders") == _r23_win0.get("today", {}).get("orders", 0) + 2
          and _r23_win1.get("today", {}).get("sections", {}).get("rx") == _r23_win0.get("today", {}).get("sections", {}).get("rx", 0) + 2
          and _r23_win1.get("week", {}).get("orders") == _r23_win0.get("week", {}).get("orders", 0) + 2
          and _r23_tot1.get("orders") == _r23_tot0.get("orders") + 2,
          {"today_before": _r23_win0.get("today"), "today_after": _r23_win1.get("today")})
if _r23_bk.get("id"):
    check("R23 X2 the today field booking lands in windows.today (bookings +1, fields +1) and week",
          _r23_win1.get("today", {}).get("bookings") == _r23_win0.get("today", {}).get("bookings", 0) + 1
          and _r23_win1.get("today", {}).get("sections", {}).get("fields") == _r23_win0.get("today", {}).get("sections", {}).get("fields", 0) + 1
          and _r23_win1.get("week", {}).get("bookings") == _r23_win0.get("week", {}).get("bookings", 0) + 1
          and _r23_tot1.get("bookings") == _r23_tot0.get("bookings") + 1,
          {"today_before": _r23_win0.get("today"), "today_after": _r23_win1.get("today")})

# --- X4: owner deletes a terminated employee; guards hold ---
_r23_e_phone, _r23_e_temp, _r23_e_uid = _r15_mk_employee("إنهاء", "موظف اختبار إنهاء")
s, _r23_emps = call("GET", "/admin/employees", admin)
_r23_emp = next((e for e in _r23_emps if e.get("userId") == _r23_e_uid), None) if s == 200 else None
_r23_emp_id = _r23_emp.get("id") if _r23_emp else None
check("R23 X4 terminated-test employee record found", _r23_emp_id is not None, _r23_emp)
if _r23_emp_id:
    s, _r23_del_active = call("DELETE", f"/admin/employees/{_r23_emp_id}", admin)
    check("R23 X4 owner cannot delete a non-terminated employee (409)", s == 409, _r23_del_active)
    expect403("R23 X4 non-owner (accountant) cannot delete an employee", "DELETE", f"/admin/employees/{_r23_emp_id}", _r15_a_tok)
    s, _r23_term = call("PATCH", f"/admin/employees/{_r23_emp_id}", admin, {"accountStatus": "terminated"})
    check("R23 X4 employee terminated via PATCH", s == 200 and _r23_term.get("accountStatus") == "terminated", _r23_term)
    s, _r23_del = call("DELETE", f"/admin/employees/{_r23_emp_id}", admin)
    check("R23 X4 owner deletes a terminated employee (200)", s == 200 and _r23_del.get("deleted") is True and _r23_del.get("employeeId") == _r23_emp_id, _r23_del)
    s, _r23_emps2 = call("GET", "/admin/employees", admin)
    check("R23 X4 deleted employee record is gone from the list",
          s == 200 and all(e.get("id") != _r23_emp_id for e in _r23_emps2), f"count={len(_r23_emps2) if s == 200 else _r23_emps2}")
    s, _r23_users = call("GET", "/admin/users", admin)
    check("R23 X4 deleting the employee record leaves the user account intact",
          s == 200 and any(u.get("id") == _r23_e_uid for u in _r23_users), f"users={len(_r23_users) if s == 200 else _r23_users}")
    s, _r23_del2 = call("DELETE", f"/admin/employees/{_r23_emp_id}", admin)
    check("R23 X4 deleting the same record again is 404", s == 404, _r23_del2)
# ================= END FIX ROUND 23 — X1 + X2 + X4-backend =================

# ================= FIX ROUND 24 — Y1 (7-day window) + Y5 (delete-merchant purge) =================
# Y1 root causes (live 2026-12-01: owner 5 vs accountant 4 on the week cards):
#   (a) bookingsCounts.windows bucketed bookings by SLOT date (b.date) while the
#       owner dashboard buckets by CREATION instant — a booking made in-window
#       for a future slot (live BK-MX24JDYP-7ZVQ: created 29 Nov 19:39 Cairo,
#       slot 9 Dec) counted for the owner and not for the accountant.
#   (b) the owner dashboard counts CANCELLED orders in its week cards
#       (frontend statsAgg has no cancelled exclusion); the server excludes
#       them — live DN-MX22B4JM-BM0R (cancelled, created 29 Nov 18:37).
#   (c) revenueReport acc.week was a rolling now-7d instant while
#       windows.week was 7 Cairo calendar days — a third definition.
# Agreed definition (server-side, this round): today = current Cairo calendar
# day; week = last 7 Cairo calendar days incl. today; bucket by CREATION day
# (dayStr(createdAt), Africa/Cairo); cancelled excluded everywhere. The
# frontend owner path must read the same server windows (frontend follow-up
# in the round report — the owner half of (b) lives in statsAgg, not here).
# Y5: deleteVendor hard-deletes the vendor AND its products in one
# transaction, and every public product path already requires an approved
# vendor; these checks prove no public endpoint serves a deleted (or
# suspended) vendor's product afterwards.
# Fixtures in scope: admin, _r15_a_tok (accountant), customer, vendor,
# rest, pharm, field_res, p1; helpers call/check/psql/pay_order/_cairo_today.
# NOTE: backdated createdAt/paidAt rows use psql (local DB only).
def _r24_cairo_ts(d, hh=12, mm=0):
    dt = datetime.datetime(d.year, d.month, d.day, hh, mm, tzinfo=_CAIRO_TZ)
    off = dt.strftime("%z")  # '+0200' in winter, '+0300' in summer
    return dt.strftime("%Y-%m-%d %H:%M:%S") + off[:3] + ":" + off[3:]
def _r24_windows():
    s, _b = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
    assert s == 200, f"R24 bookings-counts -> {s} {_b}"
    return (_b or {}).get("windows") or {}, (_b or {}).get("totals") or {}
def _r24_acc():
    s, _r = call("GET", "/admin/reports/revenue", _r15_a_tok)
    assert s == 200, f"R24 revenue -> {s} {_r}"
    return (_r or {}).get("today") or {}, (_r or {}).get("week") or {}, (_r or {}).get("all") or {}
def _r24_mk_rest_order():
    s, _o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "useWalletCredit": False})
    return _o if s in (200, 201) and _o.get("id") else None

_r24_today = _cairo_today()
_r24_week_start = _r24_today - datetime.timedelta(days=6)
_r24_out_day = _r24_today - datetime.timedelta(days=7)
_r24_win0, _r24_tot0 = _r24_windows()
s, _r24_bc0f = call("GET", f"/admin/reports/bookings-counts?from={_r24_today.isoformat()}&to={_r24_today.isoformat()}", _r15_a_tok)
_r24_tot0f = (_r24_bc0f or {}).get("totals") or {}
_r24_win0f = (_r24_bc0f or {}).get("windows") or {}
s, _r24_bc0a = call("GET", "/admin/reports/bookings-counts", admin)
check("R24 Y1 owner and accountant read identical server windows (one computation)",
      s == 200 and (_r24_bc0a or {}).get("windows") == _r24_win0,
      {"accountant": _r24_win0, "owner": (_r24_bc0a or {}).get("windows")})

# --- Y1: booking made today for a FUTURE slot (the live BK-MX24JDYP-7ZVQ shape) ---
s, _r24_fb = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "11:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("R24 Y1 future-slot field booking created (slot FIELD_DATE, made today)",
      s in (200, 201) and _r24_fb.get("id") and _r24_fb.get("status") == "awaiting_payment_confirmation", _r24_fb)
if _r24_fb.get("id"):
    _r24_win1, _r24_tot1 = _r24_windows()
    check("R24 Y1 booking made today for a future slot lands in windows.today + week (fields +1)",
          _r24_win1.get("today", {}).get("bookings") == _r24_win0.get("today", {}).get("bookings", 0) + 1
          and _r24_win1.get("today", {}).get("sections", {}).get("fields") == _r24_win0.get("today", {}).get("sections", {}).get("fields", 0) + 1
          and _r24_win1.get("week", {}).get("bookings") == _r24_win0.get("week", {}).get("bookings", 0) + 1
          and _r24_tot1.get("bookings") == _r24_tot0.get("bookings") + 1,
          {"today_before": _r24_win0.get("today"), "today_after": _r24_win1.get("today")})
    s, _r24_bc_f = call("GET", f"/admin/reports/bookings-counts?from={_r24_today.isoformat()}&to={_r24_today.isoformat()}", _r15_a_tok)
    _r24_tot_f = (_r24_bc_f or {}).get("totals") or {}
    _r24_win_f = (_r24_bc_f or {}).get("windows") or {}
    check("R24 Y1 future-slot booking is NOT in the from=to=today filtered totals (slot-date gate)",
          s == 200 and _r24_tot_f.get("bookings") == _r24_tot0f.get("bookings")
          and _r24_win_f.get("all", {}).get("bookings") == _r24_win0f.get("all", {}).get("bookings"),
          {"filtered_totals": _r24_tot_f, "filtered_before": _r24_tot0f})
else:
    _r24_win1, _r24_tot1 = _r24_win0, _r24_tot0

# --- Y1: boundary seeds — exactly at the week edge, just inside, just outside ---
_r24_bk_ids = {}
for _r24_h, _r24_key in (("12:00", "exact"), ("13:00", "inside"), ("14:00", "outside")):
    s, _r24_b = call("POST", "/bookings", customer, {
        "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": _r24_h,
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    if s in (200, 201) and _r24_b.get("id"):
        _r24_bk_ids[_r24_key] = _r24_b["id"]
check("R24 Y1 three boundary field bookings created (FIELD_DATE 12/13/14:00)",
      len(_r24_bk_ids) == 3, _r24_bk_ids)
if len(_r24_bk_ids) == 3:
    # exact: week-start day 00:00 Cairo (inclusive boundary); inside: same
    # day 00:30 Cairo (00:30 Cairo = 22:30 UTC the day before — a UTC-day
    # computation would misplace it outside the week); outside: the day
    # before the week, 23:59 Cairo (just outside).
    psql(f"UPDATE bookings SET \"createdAt\"='{_r24_cairo_ts(_r24_week_start, 0, 0)}' WHERE id='{_r24_bk_ids['exact']}';")
    psql(f"UPDATE bookings SET \"createdAt\"='{_r24_cairo_ts(_r24_week_start, 0, 30)}' WHERE id='{_r24_bk_ids['inside']}';")
    psql(f"UPDATE bookings SET \"createdAt\"='{_r24_cairo_ts(_r24_out_day, 23, 59)}' WHERE id='{_r24_bk_ids['outside']}';")
    _r24_win2, _r24_tot2 = _r24_windows()
    check("R24 Y1 boundary bookings: exact-boundary + just-inside in week, just-outside only in all",
          _r24_win2.get("week", {}).get("bookings") == _r24_win1.get("week", {}).get("bookings", 0) + 2
          and _r24_win2.get("week", {}).get("sections", {}).get("fields") == _r24_win1.get("week", {}).get("sections", {}).get("fields", 0) + 2
          and _r24_win2.get("today", {}).get("bookings") == _r24_win1.get("today", {}).get("bookings", 0)
          and _r24_win2.get("all", {}).get("bookings") == _r24_win1.get("all", {}).get("bookings", 0) + 3
          and _r24_tot2.get("bookings") == _r24_tot1.get("bookings") + 3,
          {"week_before": _r24_win1.get("week"), "week_after": _r24_win2.get("week")})
else:
    _r24_win2, _r24_tot2 = _r24_win1, _r24_tot1

# --- Y1: boundary orders (creation-day buckets, same rule) ---
_r24_o_in = _r24_mk_rest_order()
_r24_o_out = _r24_mk_rest_order()
check("R24 Y1 two boundary orders created (restaurant COD)",
      _r24_o_in is not None and _r24_o_out is not None, {"in": _r24_o_in, "out": _r24_o_out})
if _r24_o_in and _r24_o_out:
    psql(f"UPDATE orders SET \"createdAt\"='{_r24_cairo_ts(_r24_week_start, 12, 0)}' WHERE id='{_r24_o_in['id']}';")
    psql(f"UPDATE orders SET \"createdAt\"='{_r24_cairo_ts(_r24_out_day, 12, 0)}' WHERE id='{_r24_o_out['id']}';")
    _r24_win3, _r24_tot3 = _r24_windows()
    check("R24 Y1 boundary orders: week-start-day order in week, day-before order only in all",
          _r24_win3.get("week", {}).get("orders") == _r24_win2.get("week", {}).get("orders", 0) + 1
          and _r24_win3.get("today", {}).get("orders") == _r24_win2.get("today", {}).get("orders", 0)
          and _r24_win3.get("all", {}).get("orders") == _r24_win2.get("all", {}).get("orders", 0) + 2
          and _r24_tot3.get("orders") == _r24_tot2.get("orders") + 2,
          {"week_before": _r24_win2.get("week"), "week_after": _r24_win3.get("week")})
else:
    _r24_win3, _r24_tot3 = _r24_win2, _r24_tot2

# --- Y1: a cancelled order inside the window counts for NEITHER path ---
_r24_o_cx = _r24_mk_rest_order()
check("R24 Y1 cancellable order created", _r24_o_cx is not None, _r24_o_cx)
if _r24_o_cx:
    _r24_win_pre, _r24_tot_pre = _r24_windows()
    check("R24 Y1 fresh order lands in windows.today + week while active",
          _r24_win_pre.get("today", {}).get("orders") == _r24_win3.get("today", {}).get("orders", 0) + 1
          and _r24_win_pre.get("week", {}).get("orders") == _r24_win3.get("week", {}).get("orders", 0) + 1
          and _r24_tot_pre.get("orders") == _r24_tot3.get("orders") + 1,
          {"today_before": _r24_win3.get("today"), "today_after": _r24_win_pre.get("today")})
    s, _r24_cx = call("POST", f"/orders/{_r24_o_cx['id']}/cancel", customer, {"reason": "اختبار جولة 24"})
    check("R24 Y1 order cancelled", s in (200, 201) and _r24_cx.get("status") == "cancelled", _r24_cx)
    _r24_win_post, _r24_tot_post = _r24_windows()
    check("R24 Y1 cancelled order drops out of windows.today + week + totals (identical for both paths)",
          _r24_win_post.get("today", {}).get("orders") == _r24_win3.get("today", {}).get("orders", 0)
          and _r24_win_post.get("week", {}).get("orders") == _r24_win3.get("week", {}).get("orders", 0)
          and _r24_tot_post.get("orders") == _r24_tot3.get("orders"),
          {"today_after_cancel": _r24_win_post.get("today"), "today_baseline": _r24_win3.get("today")})

# --- Y1: a cancelled booking inside the window drops out the same way ---
s, _r24_bcx = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": FIELD_DATE, "startTime": "16:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("R24 Y1 cancellable booking created", s in (200, 201) and _r24_bcx.get("id"), _r24_bcx)
if _r24_bcx.get("id"):
    _r24_win_bpre, _r24_tot_bpre = _r24_windows()
    check("R24 Y1 fresh booking lands in windows.today + week while active",
          _r24_win_bpre.get("today", {}).get("bookings") == _r24_win2.get("today", {}).get("bookings", 0) + 1
          and _r24_win_bpre.get("week", {}).get("bookings") == _r24_win2.get("week", {}).get("bookings", 0) + 1,
          {"today_after": _r24_win_bpre.get("today")})
    s, _r24_bcx2 = call("POST", f"/bookings/{_r24_bcx['id']}/cancel", customer)
    check("R24 Y1 booking cancelled", s in (200, 201) and _r24_bcx2.get("status") == "cancelled", _r24_bcx2)
    _r24_win_bpost, _r24_tot_bpost = _r24_windows()
    check("R24 Y1 cancelled booking drops out of windows.today + week + totals",
          _r24_win_bpost.get("today", {}).get("bookings") == _r24_win2.get("today", {}).get("bookings", 0)
          and _r24_win_bpost.get("week", {}).get("bookings") == _r24_win2.get("week", {}).get("bookings", 0)
          and _r24_tot_bpost.get("bookings") == _r24_tot2.get("bookings"),
          {"today_after_cancel": _r24_win_bpost.get("today")})

# --- Y1: revenueReport acc.week now uses the same calendar-day week ---
# A paid order, paid today, then paidAt backdated: week-start day keeps it
# in acc.week (calendar-day rule, not the old rolling now-7d instant),
# the day before the week drops it; windows never move with paidAt
# (they bucket by creation, still today).
s, _r24_po = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
_r24_pay = None
if s in (200, 201) and _r24_po.get("id"):
    s, _r24_pay = pay_order(_r24_po, vendor, customer)
check("R24 Y1 paid order created for the acc.week shape test",
      _r24_pay is not None and s in (200, 201) and _r24_pay.get("paymentStatus") == "paid", _r24_pay)
if _r24_pay is not None and _r24_pay.get("paymentStatus") == "paid":
    _r24_acc_t0, _r24_acc_w0, _r24_acc_a0 = _r24_acc()
    _r24_win_p0, _r24_tot_p0 = _r24_windows()
    psql(f"UPDATE orders SET \"paidAt\"='{_r24_cairo_ts(_r24_week_start, 15, 0)}' WHERE id='{_r24_po['id']}';")
    _r24_acc_t1, _r24_acc_w1, _r24_acc_a1 = _r24_acc()
    check("R24 Y1 paidAt on the week-start day leaves acc.week but drops acc.today",
          _r24_acc_w1.get("orders") == _r24_acc_w0.get("orders")
          and _r24_acc_t1.get("orders") == _r24_acc_t0.get("orders") - 1
          and _r24_acc_a1.get("orders") == _r24_acc_a0.get("orders"),
          {"acc_week_before": _r24_acc_w0, "acc_week_after": _r24_acc_w1})
    _r24_win_p1, _r24_tot_p1 = _r24_windows()
    check("R24 Y1 backdating paidAt does not move windows (creation-day buckets)",
          _r24_win_p1.get("week", {}).get("orders") == _r24_win_p0.get("week", {}).get("orders", 0)
          and _r24_win_p1.get("today", {}).get("orders") == _r24_win_p0.get("today", {}).get("orders", 0),
          {"windows_week": _r24_win_p1.get("week")})
    psql(f"UPDATE orders SET \"paidAt\"='{_r24_cairo_ts(_r24_out_day, 15, 0)}' WHERE id='{_r24_po['id']}';")
    _r24_acc_t2, _r24_acc_w2, _r24_acc_a2 = _r24_acc()
    check("R24 Y1 paidAt a day before the week drops acc.week but not acc.all",
          _r24_acc_w2.get("orders") == _r24_acc_w0.get("orders") - 1
          and _r24_acc_t2.get("orders") == _r24_acc_t0.get("orders") - 1
          and _r24_acc_a2.get("orders") == _r24_acc_a0.get("orders"),
          {"acc_week_before": _r24_acc_w0, "acc_week_after": _r24_acc_w2})

# --- Y5: delete-merchant product purge (server side) ---
# Restaurant vendor variant: /products, /products?vendorId=, /products/:id,
# /products/compare, /vendors/:id/products. A second pharmacy variant below
# covers /drugs. Suspended (terminated-equivalent: no 'terminated' vendor
# status exists) is checked before the delete.
_r24_tag = str(int(time.time()))[-6:]
s, _r24_v = call("POST", "/vendors", customer, {"nameAr": f"متجر اختبار جولة 24 {_r24_tag}", "categoryId": rest["categoryId"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_r24_vid = _r24_v.get("id") if s in (200, 201) else None
check("R24 Y5 test vendor created (pending)", _r24_vid is not None, _r24_v)
_r24_pid = None
if _r24_vid:
    s, _r24_p = call("POST", f"/vendors/{_r24_vid}/products", customer, {"description": "وصف منتج اختبار", "nameAr": f"منتج اختبار جولة 24 {_r24_tag}", "categoryId": rest["categoryId"], "price": 42, "stock": 5})
    _r24_pid = _r24_p.get("id") if s in (200, 201) else None
    check("R24 Y5 test product created under the pending vendor", _r24_pid is not None, _r24_p)
if _r24_pid:
    s, _r24_pub = call("GET", "/products")
    check("R24 Y5 pending vendor's product invisible in public /products",
          s == 200 and all(p.get("id") != _r24_pid for p in _r24_pub), f"products={len(_r24_pub) if s == 200 else _r24_pub}")
    s, _r24_ap = call("PATCH", f"/vendors/{_r24_vid}/status", admin, {"status": "approved"})
    check("R24 Y5 test vendor approved", s == 200 and _r24_ap.get("status") == "approved", _r24_ap)
    s, _r24_pub2 = call("GET", "/products")
    check("R24 Y5 approved vendor's product visible in public /products",
          s == 200 and any(p.get("id") == _r24_pid for p in _r24_pub2), f"products={len(_r24_pub2) if s == 200 else _r24_pub2}")
    _r24_pname = f"منتج اختبار جولة 24 {_r24_tag}"
    s, _r24_cmp = call("GET", f"/products/compare?nameAr={_r24_pname}")
    check("R24 Y5 approved product appears in /products/compare",
          s == 200 and any(r.get("productId") == _r24_pid for r in _r24_cmp), _r24_cmp)
    s, _r24_su = call("PATCH", f"/vendors/{_r24_vid}/status", admin, {"status": "suspended"})
    check("R24 Y5 vendor suspended", s == 200 and _r24_su.get("status") == "suspended", _r24_su)
    s, _r24_pub3 = call("GET", "/products")
    check("R24 Y5 suspended vendor's product invisible in public /products",
          s == 200 and all(p.get("id") != _r24_pid for p in _r24_pub3), f"products={len(_r24_pub3) if s == 200 else _r24_pub3}")
    s, _r24_one = call("GET", f"/products/{_r24_pid}")
    check("R24 Y5 suspended vendor's product is 404 by id for the public", s == 404, _r24_one)
    s, _r24_own = call("GET", f"/vendors/{_r24_vid}/products", customer)
    check("R24 Y5 owner still reads own suspended vendor's products (privileged read kept)",
          s == 200 and any(p.get("id") == _r24_pid for p in _r24_own), _r24_own)
    s, _r24_del = call("DELETE", f"/vendors/{_r24_vid}", admin)
    check("R24 Y5 vendor deleted (200, hard delete)", s == 200 and _r24_del.get("deleted") is True, _r24_del)
    s, _r24_pub4 = call("GET", "/products")
    check("R24 Y5 deleted vendor's product gone from public /products",
          s == 200 and all(p.get("id") != _r24_pid for p in _r24_pub4), f"products={len(_r24_pub4) if s == 200 else _r24_pub4}")
    s, _r24_pub4v = call("GET", f"/products?vendorId={_r24_vid}")
    check("R24 Y5 deleted vendor's product gone from /products?vendorId=",
          s == 200 and all(p.get("id") != _r24_pid for p in _r24_pub4v), _r24_pub4v)
    s, _r24_one2 = call("GET", f"/products/{_r24_pid}")
    check("R24 Y5 deleted vendor's product is 404 by id", s == 404, _r24_one2)
    s, _r24_cmp2 = call("GET", f"/products/compare?nameAr={_r24_pname}")
    check("R24 Y5 deleted vendor's product gone from /products/compare",
          s == 200 and all(r.get("productId") != _r24_pid for r in _r24_cmp2), _r24_cmp2)
    s, _r24_vp2 = call("GET", f"/vendors/{_r24_vid}/products")
    check("R24 Y5 deleted vendor's products list is empty", s == 200 and _r24_vp2 == [], _r24_vp2)
# Pharmacy vendor variant: /drugs search + browse.
s, _r24_vd = call("POST", "/vendors", customer, {"nameAr": f"صيدلية اختبار جولة 24 {_r24_tag}", "categoryId": pharm["categoryId"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
_r24_vdid = _r24_vd.get("id") if s in (200, 201) else None
check("R24 Y5 test pharmacy created (pending)", _r24_vdid is not None, _r24_vd)
_r24_dpid = None
if _r24_vdid:
    s, _r24_dp = call("POST", f"/vendors/{_r24_vdid}/products", customer, {"description": "وصف منتج اختبار", "nameAr": f"دواء اختبار جولة 24 {_r24_tag}", "categoryId": pharm["categoryId"], "price": 30, "stock": 5})
    _r24_dpid = _r24_dp.get("id") if s in (200, 201) else None
    check("R24 Y5 test drug product created under the pending pharmacy", _r24_dpid is not None, _r24_dp)
if _r24_dpid:
    s, _r24_ap2 = call("PATCH", f"/vendors/{_r24_vdid}/status", admin, {"status": "approved"})
    check("R24 Y5 test pharmacy approved", s == 200 and _r24_ap2.get("status") == "approved", _r24_ap2)
    _r24_dname = f"دواء اختبار جولة 24 {_r24_tag}"
    s, _r24_dr = call("GET", f"/drugs?q={_r24_dname}")
    check("R24 Y5 approved drug appears in /drugs search",
          s == 200 and any(r.get("id") == _r24_dpid for r in _r24_dr), _r24_dr)
    s, _r24_ddel = call("DELETE", f"/vendors/{_r24_vdid}", admin)
    check("R24 Y5 test pharmacy deleted", s == 200 and _r24_ddel.get("deleted") is True, _r24_ddel)
    s, _r24_dr2 = call("GET", f"/drugs?q={_r24_dname}")
    check("R24 Y5 deleted pharmacy's drug gone from /drugs search",
          s == 200 and all(r.get("id") != _r24_dpid for r in _r24_dr2), _r24_dr2)
    s, _r24_dr3 = call("GET", "/drugs")
    check("R24 Y5 deleted pharmacy's drug gone from /drugs browse",
          s == 200 and all(r.get("id") != _r24_dpid for r in _r24_dr3), f"drugs={len(_r24_dr3) if s == 200 else _r24_dr3}")
# ================= END FIX ROUND 24 — Y1 + Y5 =================
_r15_s_phone, _r15_s_temp, _r15_s_uid = _r15_mk_employee("دعم", "موظف دعم فني")
_r15_rs_id = _r15_rs["id"]
s, _r15_asg3 = call("POST", f"/admin/users/{_r15_s_uid}/assign-role", admin, {"customRoleId": _r15_rs_id})
check("R15 R-10 assign-role by UUID id also works",
      s in (200, 201) and _r15_asg3.get("customRoleId") == _r15_rs_id, _r15_asg3)
s, _r15_bad = call("POST", f"/admin/users/{_r15_s_uid}/assign-role", admin, {"customRoleId": "role-no-such-role"})
check("R15 R-10 unknown role name is a clean 404, never a 500",
      s == 404, _r15_bad)
s, _r15_bad2 = call("POST", f"/admin/users/{_r15_s_uid}/assign-role", admin, {"customRoleId": "not-a-uuid-at-all"})
check("R15 R-10 garbage non-UUID identifier is a clean 404, never a 500",
      s == 404, _r15_bad2)
s, _r15_revoke = call("POST", f"/admin/users/{_r15_c_uid}/assign-role", admin, {"customRoleId": None})
check("R15 R-10 revoke (customRoleId null) clears the role",
      s in (200, 201) and _r15_revoke.get("customRoleId") is None, _r15_revoke)
s, _r15_c_login2 = call("POST", "/auth/login", body={"phone": _r15_c_phone, "password": "ContentPass123"})
_r15_c_tok2 = _r15_c_login2.get("token") if s in (200, 201) else None
s, _r15_c_perms2 = call("GET", "/auth/permissions", _r15_c_tok2)
check("R15 R-10 after revoke the fresh login is back to plain customer permissions",
      s == 200 and "ads.manage" not in (_r15_c_perms2.get("permissions") or [])
      and "vendors.create" in (_r15_c_perms2.get("permissions") or []), _r15_c_perms2)

# --- R-31a: one-call approval honours the chosen publishing section ---
_r15_j1_tok, _r15_j1_uid, _ = _mk_email_user("r15j1", "صاحب مطعم اختبار R15")
s, _r15_j1v = call("POST", "/vendors", _r15_j1_tok, {"nameAr": "مطعم اختبار R15 — قسم", "categoryId": _SPORT_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345680", "lat": 30.751545, "lng": 31.457491})
_r15_j1_vid = _r15_j1v["id"]
s, _r15_appr = call("POST", f"/vendors/{_r15_j1_vid}/approve", admin,
                    {"categoryId": _REST_CAT["id"], "amountMonthly": 500, "commissionPercent": 10})
check("R15 R-31a one-call approve with categoryId=restaurants moves the sports request into restaurants",
      s in (200, 201) and (_r15_appr.get("vendor") or {}).get("categoryId") == _REST_CAT["id"]
      and (_r15_appr.get("vendor") or {}).get("status") == "approved", _r15_appr)
s, _r15_j1g = call("GET", f"/vendors/{_r15_j1_vid}", admin)
check("R15 R-31a re-read confirms the vendor sits in the chosen section (not the requested one)",
      s == 200 and _r15_j1g.get("categoryId") == _REST_CAT["id"], _r15_j1g)
s, _r15_badcat = call("POST", f"/vendors/{_r15_j1_vid}/approve", admin, {"categoryId": "00000000-0000-0000-0000-000000000000"})
check("R15 R-31a approve with an unknown categoryId is 404 (409 already-approved also acceptable, never silent keep)",
      s in (404, 409), _r15_badcat)
# --- R-31a: two-step path — terms call carries the section choice ---
_r15_j2_tok, _r15_j2_uid, _ = _mk_email_user("r15j2", "صاحب صيدلية اختبار R15")
s, _r15_j2v = call("POST", "/vendors", _r15_j2_tok, {"nameAr": "صيدلية اختبار R15 — قسم", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345681", "lat": 30.751545, "lng": 31.457491})
_r15_j2_vid = _r15_j2v["id"]
s, _r15_st = call("PATCH", f"/vendors/{_r15_j2_vid}/status", admin, {"status": "approved"})
check("R15 R-31a two-step: status approve succeeds",
      s == 200 and _r15_st.get("status") == "approved", _r15_st)
s, _r15_tm = call("PATCH", f"/vendors/{_r15_j2_vid}/terms", admin,
                  {"categoryId": _R15_PHARM_CAT["id"], "amountMonthly": 350, "commissionPercent": 10})
check("R15 R-31a two-step: PATCH terms with categoryId=pharmacies moves the restaurant request into pharmacies",
      s == 200 and (_r15_tm.get("vendor") or {}).get("categoryId") == _R15_PHARM_CAT["id"], _r15_tm)
s, _r15_j2g = call("GET", f"/vendors/{_r15_j2_vid}", admin)
check("R15 R-31a re-read confirms the terms-path section change persisted",
      s == 200 and _r15_j2g.get("categoryId") == _R15_PHARM_CAT["id"], _r15_j2g)
s, _r15_badcat2 = call("PATCH", f"/vendors/{_r15_j2_vid}/terms", admin, {"categoryId": "00000000-0000-0000-0000-000000000000"})
check("R15 R-31a terms with an unknown categoryId is 404",
      s == 404, _r15_badcat2)

# --- R-31b: same price (350), the plan must follow the SECTION, not the price ---
# (Assertions read each vendor's OWN bound plan, so they hold even if
# two same-price plans of one section exist.)
s, _r15_j2sub = call("GET", f"/subscriptions/vendor/{_r15_j2_vid}", admin)
_r15_j2_plan_id = _r15_j2sub.get("planId") if s == 200 else None
s, _r15_plans = call("GET", "/subscriptions/plans", admin)
_r15_plan_by_id = {p["id"]: p for p in _r15_plans} if s == 200 else {}
_r15_j2_plan = _r15_plan_by_id.get(_r15_j2_plan_id or "")
check("R15 R-31b pharmacy vendor approved at 350 is bound to a PHARMACIES-category plan (not mobiles)",
      s == 200 and _r15_j2_plan is not None
      and (_r15_j2_plan.get("features") or {}).get("category") == "pharmacies"
      and float(_r15_j2sub.get("amountMonthly") or 0) == 350, (_r15_j2sub, _r15_j2_plan))
_r15_j3_tok, _r15_j3_uid, _ = _mk_email_user("r15j3", "صاحب موبايلات اختبار R15")
s, _r15_j3v = call("POST", "/vendors", _r15_j3_tok, {"nameAr": "محل موبايلات اختبار R15", "categoryId": _R15_MOB_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345682", "lat": 30.751545, "lng": 31.457491})
_r15_j3_vid = _r15_j3v["id"]
s, _r15_appr3 = call("POST", f"/vendors/{_r15_j3_vid}/approve", admin,
                     {"amountMonthly": 350, "commissionPercent": 10})
s, _r15_j3sub = call("GET", f"/subscriptions/vendor/{_r15_j3_vid}", admin)
_r15_j3_plan_id = _r15_j3sub.get("planId") if s == 200 else None
_r15_j3_plan = _r15_plan_by_id.get(_r15_j3_plan_id or "")
check("R15 R-31b control: mobiles vendor approved at the SAME 350 is bound to a MOBILES-category plan, a different plan",
      s == 200 and _r15_j3_plan is not None
      and (_r15_j3_plan.get("features") or {}).get("category") == "mobiles"
      and _r15_j3_plan_id != _r15_j2_plan_id, (_r15_j3sub, _r15_j3_plan))
# --- R-31b: editing the pharmacy plan price now moves the pharmacy vendor (ADM1 Flow 4 rep 2) ---
s, _r15_pe = call("PATCH", f"/subscriptions/plans/{_r15_j2_plan_id}", admin, {"priceMonthly": 380})
s, _r15_j2sub2 = call("GET", f"/subscriptions/vendor/{_r15_j2_vid}", admin)
s, _r15_j3sub2 = call("GET", f"/subscriptions/vendor/{_r15_j3_vid}", admin)
check("R15 R-31b pharmacy plan 350->380 moves the pharmacy vendor to 380 and leaves the mobiles vendor at 350",
      s == 200 and float(_r15_j2sub2.get("amountMonthly") or 0) == 380
      and float(_r15_j3sub2.get("amountMonthly") or 0) == 350, (_r15_j2sub2, _r15_j3sub2))
s, _r15_pr = call("PATCH", f"/subscriptions/plans/{_r15_j2_plan_id}", admin, {"priceMonthly": 350})
check("R15 R-31b pharmacy plan price restored to 350",
      s == 200 and float(_r15_pr.get("priceMonthly") or 0) == 350, _r15_pr)
# --- R-31b: heal — corrupt the binding the way J2 was, then heal it ---
s, _r15_j2sub3 = call("GET", f"/subscriptions/vendor/{_r15_j2_vid}", admin)
_r15_j2_sub_id = _r15_j2sub3.get("id") if s == 200 else None
psql(f"UPDATE subscriptions SET \"planId\"='{_r15_j3_plan_id}' WHERE id='{_r15_j2_sub_id}';")
s, _r15_corrupt = call("GET", f"/subscriptions/vendor/{_r15_j2_vid}", admin)
check("R15 R-31b corruption staged: pharmacy vendor now points at the mobiles plan (J2 state)",
      s == 200 and _r15_corrupt.get("planId") == _r15_j3_plan_id, _r15_corrupt)
s, _r15_heal = call("POST", "/subscriptions/admin/heal-plan-bindings", admin, {})
_r15_heal_corr = [c for c in (_r15_heal.get("corrections") or []) if c.get("vendorId") == _r15_j2_vid]
check("R15 R-31b heal corrects the pharmacy vendor back to the pharmacies plan",
      s in (200, 201) and _r15_heal.get("corrected", 0) >= 1 and len(_r15_heal_corr) == 1
      and _r15_heal_corr[0].get("toPlanId") == _r15_j2_plan_id
      and _r15_heal_corr[0].get("fromPlanId") == _r15_j3_plan_id, _r15_heal)
s, _r15_j2sub4 = call("GET", f"/subscriptions/vendor/{_r15_j2_vid}", admin)
check("R15 R-31b re-read confirms the healed binding (pharmacies plan, 350)",
      s == 200 and _r15_j2sub4.get("planId") == _r15_j2_plan_id
      and float(_r15_j2sub4.get("amountMonthly") or 0) == 350, _r15_j2sub4)
s, _r15_heal2 = call("POST", "/subscriptions/admin/heal-plan-bindings", admin, {})
check("R15 R-31b heal is idempotent: second run corrects 0",
      s in (200, 201) and _r15_heal2.get("corrected") == 0, _r15_heal2)
s, _r15_heal403 = call("POST", "/subscriptions/admin/heal-plan-bindings", customer, {})
check("R15 R-31b heal is owner-only (customer 403)",
      s == 403, _r15_heal403)
# ================= FIX ROUND 15 — REPORTS (R-16 slug filter + R-22 CSV) =================
# R-16: GET /admin/reports/bookings-counts?category=<slug> used to compare
# the slug against a category UUID, so the activity filter always returned
# zero rows. R-22: the CSV export was built client-side from a different
# aggregation (hall bookings dropped, every vendor revenue 0, cancelled
# rows counted, «اليوم» a third count). The server now exposes
# GET /admin/reports/bookings-counts.csv serialising the SAME rows+totals
# as the JSON report. These checks run on a seeded dataset (seeded field
# booking + restaurant orders + a fresh hall booking) with cancelled rows.
import csv as _csv15, io as _io15
def _r15_parse_csv(text):
    """Parse the R15 report CSV -> (summary dict, [row dicts], totals dict)."""
    rows = list(_csv15.reader(_io15.StringIO(text)))
    summary, data, totals, header_i = {}, [], None, None
    for i, r in enumerate(rows):
        # Vendor titles (2026-12-06): the detail header is now
        # «اللقب,النشاط,القسم,...» — the old first header «التاجر»
        # mislabelled a business-name column as a person title.
        if r and r[0] == "اللقب":
            header_i = i
            break
        if len(r) >= 2 and r[0]:
            summary[r[0]] = r[1]
    if header_i is not None:
        # 583d1bf: resolve columns by header name, never positions.
        _hdr = rows[header_i]
        _col = {name: _hdr.index(name) for name in
                ("النشاط", "القسم", "الحجوزات", "الطلبات",
                 "إجمالي قيمة الطلبات (ج.م)", "العمولات (ج.م)", "المستردات (ج.م)")}
        for r in rows[header_i + 1:]:
            if not r or not r[0]:
                # R35 (S12-D-08): the details table ends at the blank
                # line after the TOTAL row — the per-section + summary
                # blocks that follow are separate tables, not detail rows.
                break
            # Priorities audit 2026-12-15: CSV detail = on-screen columns
            # (اللقب,صاحب النشاط,النشاط,القسم,نموذج الإيراد,الحجوزات,الطلبات,
            # إجمالي قيمة الطلبات,العمولات,المستردات,مستردات معتمدة,مستحق معلّق)
            if r[0] == "الإجمالي":
                totals = {"bookings": int(float(r[_col["الحجوزات"]])), "orders": int(float(r[_col["الطلبات"]])),
                          "revenue": float(r[_col["إجمالي قيمة الطلبات (ج.م)"]]), "commissions": float(r[_col["العمولات (ج.م)"]]), "refunds": float(r[_col["المستردات (ج.م)"]])}
            else:
                data.append({"vendorName": r[_col["النشاط"]], "categoryName": r[_col["القسم"]],
                             "bookings": int(float(r[_col["الحجوزات"]])), "orders": int(float(r[_col["الطلبات"]])),
                             "revenue": float(r[_col["إجمالي قيمة الطلبات (ج.م)"]]), "commissions": float(r[_col["العمولات (ج.م)"]]), "refunds": float(r[_col["المستردات (ج.م)"]])})
    return summary, data, totals
def _r15_close(a, b):
    return abs(float(a) - float(b)) < 0.01
_r15_cats = {c["slug"]: c for c in cats}
_r15_rest_id = _r15_cats["restaurants"]["id"]
_r15_pharm_id = _r15_cats["pharmacies"]["id"]
_r15_sports_id = _r15_cats["sports"]["id"]
_r15_events_id = _r15_cats["events"]["id"]
# --- R-16: slug == UUID (same rows, same totals) ---
s, _r15_by_id = call("GET", f"/admin/reports/bookings-counts?category={_r15_rest_id}", admin)
s, _r15_by_slug = call("GET", "/admin/reports/bookings-counts?category=restaurants", admin)
check("R15 R-16 slug filter == UUID filter (same rows, same totals)",
      s == 200 and _r15_by_slug.get("rows") == _r15_by_id.get("rows")
      and _r15_by_slug.get("totals") == _r15_by_id.get("totals")
      and len(_r15_by_slug.get("rows") or []) >= 1
      and all(r["category"] == _r15_rest_id for r in (_r15_by_slug.get("rows") or [])),
      f"slug={len(_r15_by_slug.get('rows') or [])} id={len(_r15_by_id.get('rows') or [])}")
check("R15 R-16 filters echo the resolved categoryId",
      (_r15_by_slug.get("filters") or {}).get("categoryId") == _r15_rest_id
      and (_r15_by_slug.get("filters") or {}).get("category") == "restaurants",
      _r15_by_slug.get("filters"))
s, _r15_ph = call("GET", "/admin/reports/bookings-counts?category=pharmacies", admin)
check("R15 R-16 pharmacies slug returns rows, all in that category",
      s == 200 and len(_r15_ph.get("rows") or []) >= 1
      and all(r["category"] == _r15_pharm_id for r in (_r15_ph.get("rows") or [])), len(_r15_ph.get("rows") or []))
s, _r15_ph_sg = call("GET", "/admin/reports/bookings-counts?category=pharmacy", admin)
check("R15 R-16 singular 'pharmacy' resolves to the same rows as 'pharmacies'",
      s == 200 and _r15_ph_sg.get("rows") == _r15_ph.get("rows"), len(_r15_ph_sg.get("rows") or []))
s, _r15_food = call("GET", "/admin/reports/bookings-counts?category=food", admin)
check("R15 R-16 frontend local key 'food' resolves to restaurants (same rows as UUID)",
      s == 200 and _r15_food.get("rows") == _r15_by_id.get("rows"), len(_r15_food.get("rows") or []))
s, _r15_ar = call("GET", "/admin/reports/bookings-counts?category=الملاعب والرياضة", admin)
s, _r15_sp_id = call("GET", f"/admin/reports/bookings-counts?category={_r15_sports_id}", admin)
check("R15 R-16 Arabic category name resolves to the same rows as the sports UUID",
      s == 200 and _r15_ar.get("rows") == _r15_sp_id.get("rows")
      and len(_r15_ar.get("rows") or []) >= 1, len(_r15_ar.get("rows") or []))
s, _r15_unk = call("GET", "/admin/reports/bookings-counts?category=zzz-no-such-category", admin)
check("R15 R-16 unknown category value returns empty rows + zero totals (not an error)",
      s == 200 and _r15_unk.get("rows") == []
      and _r15_unk.get("totals") == {"bookings": 0, "orders": 0, "revenue": 0, "commissions": 0, "refunds": 0, "refundsOwed": 0, "pendingOwed": 0},
      _r15_unk.get("totals"))
# --- R-22 fixtures: a hall booking + cancelled rows on a seeded dataset ---
_R15_TODAY = _cairo_today().isoformat()
_R15_HALL_DATE = (_cairo_today() + datetime.timedelta(days=_OFF + 5)).isoformat()
_R15_BK_DATE = (_cairo_today() + datetime.timedelta(days=_OFF + 6)).isoformat()
# Range covers today (orders) through the cancelled-booking date, so both
# cancelled fixtures actually fall inside the totals being compared.
_r15_range = f"from={_R15_TODAY}&to={_R15_BK_DATE}"
s, _r15_halls = call("GET", "/resources?type=hall")
_r15_hall = _r15_halls[0] if s == 200 and _r15_halls else {}
check("R15 R-22 seeded hall resource exists (قاعة ليالينا)", bool(_r15_hall.get("id")), _r15_hall.get("nameAr"))
s, _r15_base = call("GET", f"/admin/reports/bookings-counts?{_r15_range}", admin)
_r15_t0 = _r15_base.get("totals") or {}
check("R15 R-22 baseline report readable for the fixture range", s == 200 and _r15_t0, _r15_t0)
# Cancelled order must NOT move the totals (was counted in the old CSV).
# Own fixture product (price 100, stock 10) + cash on delivery, so the
# fixtures never depend on shared seed-product stock or on a vendor's
# wallet configuration, both of which earlier suite sections mutate.
# No addressId: `customer` is reassigned mid-suite (line 2488, R14
# refund user), so the top-of-suite `addr` belongs to a different user
# by the time this section runs and the lookup 404s — the R14 orders
# just before this section likewise pass no addressId.
s, _r15_prod = call("POST", f"/vendors/{rest['id']}/products", vendor,
                   {"description": "وصف منتج اختبار", "nameAr": "منتج اختبار تقارير R15", "categoryId": rest["categoryId"], "price": 100, "stock": 10})
check("R15 R-22 fixture product created (own stock, no shared-product race)",
      s in (200, 201) and _r15_prod.get("id"), _r15_prod)
_r15_pid = _r15_prod.get("id")
s, _r15_co = call("POST", "/orders", customer, {
    "vendorId": rest["id"], "items": [{"productId": _r15_pid, "quantity": 1}],
    "deliveryType": "delivery",
    "paymentMethod": "cash_on_delivery", "place": "ديرب نجم",
}) if _r15_pid else (0, {})
check("R15 R-22 fixture order created (to be cancelled)", s in (200, 201) and _r15_co.get("id"), _r15_co)
_r15_co_id = _r15_co.get("id")
if _r15_co_id:
    s, _r15_cx = call("POST", f"/orders/{_r15_co_id}/cancel", customer, {"reason": "R15 cancelled-row fixture"})
    check("R15 R-22 fixture order cancelled", s in (200, 201), _r15_cx)
else:
    check("R15 R-22 fixture order cancelled", False, "order was never created")
s, _r15_after_cx = call("GET", f"/admin/reports/bookings-counts?{_r15_range}", admin)
_r15_t1 = _r15_after_cx.get("totals") or {}
check("R15 R-22 cancelled order excluded: totals unchanged after cancelling it",
      _r15_t1.get("orders") == _r15_t0.get("orders") and _r15_close(_r15_t1.get("revenue"), _r15_t0.get("revenue")),
      f"before={_r15_t0} after={_r15_t1}")
# Cancelled booking must NOT move the totals either.
s, _r15_cb = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _R15_BK_DATE, "startTime": "20:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("R15 R-22 fixture field booking created (to be cancelled)", s in (200, 201) and _r15_cb.get("id"), _r15_cb)
_r15_cb_id = _r15_cb.get("id")
if _r15_cb_id:
    s, _r15_cbx = call("POST", f"/bookings/{_r15_cb_id}/cancel", customer, {"reason": "R15 cancelled-row fixture"})
    check("R15 R-22 fixture field booking cancelled", s in (200, 201), _r15_cbx)
else:
    check("R15 R-22 fixture field booking cancelled", False, "booking was never created")
s, _r15_after_cbx = call("GET", f"/admin/reports/bookings-counts?{_r15_range}", admin)
_r15_t2 = _r15_after_cbx.get("totals") or {}
check("R15 R-22 cancelled booking excluded: totals unchanged after cancelling it",
      _r15_t2.get("bookings") == _r15_t1.get("bookings") and _r15_close(_r15_t2.get("revenue"), _r15_t1.get("revenue")),
      f"before={_r15_t1} after={_r15_t2}")
# Live order (real revenue) + hall booking (hall must be counted).
s, _r15_live = call("POST", "/orders", customer, {
    "vendorId": rest["id"], "items": [{"productId": _r15_pid, "quantity": 2}],
    "deliveryType": "delivery",
    "paymentMethod": "cash_on_delivery", "place": "ديرب نجم",
}) if _r15_pid else (0, {})
check("R15 R-22 live fixture order created (2x100 = 200 EGP)", s in (200, 201) and float(_r15_live.get("total") or 0) == 200, _r15_live)
s, _r15_hb = call("POST", "/bookings", customer, {
    "resourceId": _r15_hall["id"], "date": _R15_HALL_DATE, "startTime": "12:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r15_hall_price = float(_r15_hb.get("totalPrice") or 0) if s in (200, 201) else 0
check("R15 R-22 hall booking created with a real price (not dropped like the old CSV)",
      s in (200, 201) and _r15_hall_price > 0, _r15_hb.get("totalPrice"))
s, _r15_json = call("GET", f"/admin/reports/bookings-counts?{_r15_range}", admin)
_r15_jt = _r15_json.get("totals") or {}
check("R15 R-22 hall booking counted: bookings +1 and revenue += hall price + live order vs baseline",
      _r15_jt.get("bookings") == _r15_t2.get("bookings") + 1
      and _r15_close(_r15_jt.get("revenue"), float(_r15_t2.get("revenue") or 0) + _r15_hall_price + 200),
      f"before={_r15_t2} after={_r15_jt} hall={_r15_hall_price}")
_r15_hall_rows = [r for r in (_r15_json.get("rows") or []) if r.get("category") == _r15_events_id]
check("R15 R-22 hall booking attributed to the events category row (not dropped)",
      len(_r15_hall_rows) >= 1 and sum(r["bookings"] for r in _r15_hall_rows) >= 1
      and sum(float(r["revenue"]) for r in _r15_hall_rows) >= _r15_hall_price, _r15_hall_rows)
# --- CSV == JSON on the same range, same filters ---
s, _r15_csv_h, _r15_csv = call_raw("GET", f"/admin/reports/bookings-counts.csv?{_r15_range}", admin)
check("R15 R-22 CSV endpoint returns text/csv", s == 200 and "text/csv" in (_r15_csv_h.get("Content-Type") or _r15_csv_h.get("content-type") or ""), _r15_csv_h.get("Content-Type"))
_r15_sum, _r15_crows, _r15_ctot = _r15_parse_csv(_r15_csv)
check("R15 R-22 CSV TOTAL row == JSON totals (bookings/orders/revenue/commissions/refunds)",
      _r15_ctot is not None and _r15_ctot["bookings"] == _r15_jt.get("bookings")
      and _r15_ctot["orders"] == _r15_jt.get("orders")
      and _r15_close(_r15_ctot["revenue"], _r15_jt.get("revenue"))
      and _r15_close(_r15_ctot["commissions"], _r15_jt.get("commissions"))
      and _r15_close(_r15_ctot["refunds"], _r15_jt.get("refunds")),
      f"csv={_r15_ctot} json={_r15_jt}")
_r15_jmap = {(r["vendorName"], r["categoryName"]): r for r in (_r15_json.get("rows") or [])}
_r15_cmap = {(r["vendorName"], r["categoryName"]): r for r in _r15_crows}
check("R15 R-22 CSV rows == JSON rows per vendor (same set, same bookings/orders/revenue)",
      set(_r15_cmap) == set(_r15_jmap) and all(
          _r15_cmap[k]["bookings"] == v["bookings"] and _r15_cmap[k]["orders"] == v["orders"]
          and _r15_close(_r15_cmap[k]["revenue"], v["revenue"]) for k, v in _r15_jmap.items()),
      f"csv_rows={len(_r15_crows)} json_rows={len(_r15_jmap)}")
_r15_csv_hall = [r for r in _r15_crows if r["categoryName"] == "المناسبات والأفراح"]
check("R15 R-22 CSV includes the hall bookings (events row present, bookings >= 1)",
      len(_r15_csv_hall) >= 1 and sum(r["bookings"] for r in _r15_csv_hall) >= 1, _r15_csv_hall)
_r15_csv_rest = [r for r in _r15_crows if r["vendorName"] == rest["nameAr"]]
check("R15 R-22 CSV per-vendor revenue is real (restaurant row > 0, not 0 like the old CSV)",
      len(_r15_csv_rest) >= 1 and sum(r["revenue"] for r in _r15_csv_rest) >= 200, _r15_csv_rest)
# --- single consistent «today» count: CSV today == JSON from=to=today ---
s, _r15_today_json = call("GET", f"/admin/reports/bookings-counts?from={_R15_TODAY}&to={_R15_TODAY}", admin)
_r15_tt = _r15_today_json.get("totals") or {}
check("R15 R-22 CSV 'today' == JSON today totals (one consistent count, Cairo day)",
      _r15_sum.get("اليوم") == _R15_TODAY
      and int(float(_r15_sum.get("حجوزات اليوم", -1))) == _r15_tt.get("bookings")
      and int(float(_r15_sum.get("طلبات اليوم", -1))) == _r15_tt.get("orders")
      and _r15_close(_r15_sum.get("إجمالي قيمة طلبات/حجوزات اليوم (ج.م) — تشمل غير المدفوع", -1), _r15_tt.get("revenue")),
      f"csv_today={_r15_sum} json_today={_r15_tt}")
# --- CSV honours the same filters + RBAC ---
s, _r15_csv_cat_h, _r15_csv_cat = call_raw("GET", "/admin/reports/bookings-counts.csv?category=restaurants", admin)
_r15_csum, _r15_ccrows, _r15_cctot = _r15_parse_csv(_r15_csv_cat)
s, _r15_jcat = call("GET", "/admin/reports/bookings-counts?category=restaurants", admin)
check("R15 R-22 CSV with a slug filter == JSON with the same slug filter",
      s == 200 and _r15_cctot is not None and _r15_cctot["bookings"] == _r15_jcat.get("totals", {}).get("bookings")
      and _r15_cctot["orders"] == _r15_jcat.get("totals", {}).get("orders")
      and _r15_close(_r15_cctot["revenue"], _r15_jcat.get("totals", {}).get("revenue")),
      f"csv={_r15_cctot} json={_r15_jcat.get('totals')}")
s, _r15_csv403_h, _r15_csv403 = call_raw("GET", "/admin/reports/bookings-counts.csv", customer)
check("R15 R-22 customer cannot download the CSV (403)", s == 403, s)
# --- cleanup: delete the hall booking, cancel the live order, drop the fixture product ---
if _r15_hb.get("id"):
    s, _r15_hdel = call("DELETE", f"/bookings/{_r15_hb['id']}", admin)
    check("R15 cleanup: hall fixture booking deleted", s in (200, 404), _r15_hdel)
if _r15_live.get("id"):
    s, _r15_lcx = call("POST", f"/orders/{_r15_live['id']}/cancel", customer, {"reason": "R15 cleanup"})
    check("R15 cleanup: live fixture order cancelled", s in (200, 201), _r15_lcx)
else:
    check("R15 cleanup: live fixture order cancelled", False, "live order was never created")
if _r15_pid:
    s, _r15_pdel = call("DELETE", f"/products/{_r15_pid}", vendor)
    check("R15 cleanup: fixture product deleted", s in (200, 404), _r15_pdel)

# ===== FIX ROUND 15 — FOLLOW-UP (B15-2, B15-6, BD-NEW-1, R-26, BD-V1, B-R12, PATCH-status bypass) =====
# All checks use fresh users (zero wallet balance) so the R-06
# auto-confirm and the seed customer's 120 refund balance never
# interfere; every order that must stay unpaid is created with
# useWalletCredit=False, and every paid order goes through the
# pay_order / pay_booking receipt helpers (R-30 is the law).
_f15_vendors = call("GET", "/vendors", admin)[1]
_f15_rest_cat = next(c for c in cats if c["slug"] == "restaurants")
_f15_fash_cat = next(c for c in cats if c["slug"] == "fashion")
_f15_fash = next(v for v in _f15_vendors if "الأميرة" in v["nameAr"])
_f15_hsv1 = next(v for v in _f15_vendors if "أبو يوسف" in v["nameAr"])
_f15_hsv2 = next(v for v in _f15_vendors if "اللمسة للنظافة" in v["nameAr"])
_f15_evt1 = next(v for v in _f15_vendors if "ليالينا" in v["nameAr"])
_f15_hsv_owner = login("01000000011", SEED_PW)
# Services-extra P2-5: server horizon is 30 days (same as the form).
_f15_svc_date = (_cairo_today() + datetime.timedelta(days=20)).isoformat()
_f15_view_date = _cairo_today() + datetime.timedelta(days=45)
_f15_view_day = (_f15_view_date.weekday() + 1) % 7  # JS getUTCDay: Sunday=0
_f15_view_s = _f15_view_date.isoformat()

def _f15_perms(token):
    s, b = call("GET", "/auth/permissions", token)
    assert s == 200, f"/auth/permissions -> {s} {b}"
    return b.get("permissions") or []

# --- B15-2 grant/revoke: sell ---
_f15u_tok, _f15u_id, _ = _mk_email_user("f15grant", "مستخدم اختبار المنح")
check("F15 B15-2 fresh user has no products.create before the grant",
      "products.create" not in _f15_perms(_f15u_tok), _f15_perms(_f15u_tok))
s, _f15g_v403 = call("POST", f"/admin/users/{_f15u_id}/grant", vendor, {"kind": "sell", "categoryIds": [_f15_rest_cat["id"]]})
check("F15 B15-2 vendor cannot grant (owner only) -> 403", s == 403, s)
s, _f15g_nocat = call("POST", f"/admin/users/{_f15u_id}/grant", admin, {"kind": "sell"})
check("F15 B15-2 sell grant without a section -> 400", s == 400, _f15g_nocat)
s, _f15g_badcat = call("POST", f"/admin/users/{_f15u_id}/grant", admin, {"kind": "sell", "categoryIds": ["00000000-0000-0000-0000-000000000000"]})
check("F15 B15-2 sell grant with an unknown section -> 404", s == 404, _f15g_badcat)
s, _f15g_404 = call("POST", "/admin/users/00000000-0000-0000-0000-000000000000/grant", admin, {"kind": "sell", "categoryIds": [_f15_rest_cat["id"]]})
check("F15 B15-2 grant for an unknown user -> 404", s == 404, _f15g_404)
s, _f15g = call("POST", f"/admin/users/{_f15u_id}/grant", admin, {"kind": "sell", "categoryIds": [_f15_rest_cat["id"]]})
check("F15 B15-2 owner grants sell with a section -> 200, role vendor",
      s in (200, 201) and _f15g.get("role") == "vendor" and len(_f15g.get("vendorIds") or []) == 1, _f15g)
_f15g_vid = (_f15g.get("vendorIds") or [None])[0]
check("F15 B15-2 grant changes effective permissions (products.create appears)",
      "products.create" in _f15_perms(_f15u_tok), _f15_perms(_f15u_tok))
# «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الممنوح
# ده معتمَد باشتراك ولم يدفع بعد — المالك يسمح له بالنشر الأول
# عشان اختبار المنح ينشئ منتجه.
s, _f15g_allow = call("POST", f"/subscriptions/vendor/{_f15g_vid}/grant-trial", admin, {"days": 365})
check("F15 B15-2 pay-first: owner allows first listing", s in (200, 201) and _f15g_allow.get("powersOn") is True, _f15g_allow)
s, _f15g_prod = call("POST", f"/vendors/{_f15g_vid}/products", _f15u_tok,
                    {"description": "وصف منتج اختبار", "nameAr": "منتج اختبار المنح", "categoryId": _f15_rest_cat["id"], "price": 50, "stock": 5})
check("F15 B15-2 granted user can create a product in his business (permission-gated endpoint)",
      s in (200, 201) and _f15g_prod.get("id"), _f15g_prod)
s, _f15g2 = call("POST", f"/admin/users/{_f15u_id}/grant", admin, {"kind": "sell", "categoryId": _f15_rest_cat["id"]})
check("F15 B15-2 re-grant is idempotent (same vendor, still vendor)",
      s in (200, 201) and _f15g2.get("vendorIds") == [_f15g_vid] and _f15g2.get("role") == "vendor", _f15g2)
s, _f15r = call("POST", f"/admin/users/{_f15u_id}/revoke", admin, {"kind": "sell", "categoryIds": [_f15_rest_cat["id"]]})
check("F15 B15-2 owner revokes sell -> 200, role back to customer",
      s in (200, 201) and _f15r.get("role") == "customer", _f15r)
check("F15 B15-2 revoke removes the permission (products.create gone)",
      "products.create" not in _f15_perms(_f15u_tok), _f15_perms(_f15u_tok))
s, _f15g3 = call("POST", f"/admin/users/{_f15u_id}/grant", admin, {"kind": "sell", "categoryIds": [_f15_rest_cat["id"]]})
check("F15 B15-2 re-grant after revoke works (suspended business re-approved)",
      s in (200, 201) and _f15g3.get("role") == "vendor", _f15g3)
s, _f15r_all = call("POST", f"/admin/users/{_f15u_id}/revoke", admin, {"kind": "sell"})
check("F15 B15-2 revoke with no sections revokes all -> customer",
      s in (200, 201) and _f15r_all.get("role") == "customer", _f15r_all)

# --- B15-2 grant/revoke: deliver ---
_f15d_tok, _f15d_id, _ = _mk_email_user("f15deliv", "مندوب اختبار المنح")
s, _f15jr = call("POST", "/couriers/join-request", _f15d_tok,
                {"gpsAcknowledged": True, "vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"]})
check("F15 B15-2 courier join request created (pending_approval)",
      s in (200, 201) and _f15jr.get("status") == "pending_approval", _f15jr)
check("F15 B15-2 fresh courier has no deliveries.accept before the grant",
      "deliveries.accept" not in _f15_perms(_f15d_tok), _f15_perms(_f15d_tok))
s, _f15gd = call("POST", f"/admin/users/{_f15d_id}/grant", admin, {"kind": "deliver"})
check("F15 B15-2 owner grants deliver -> 200, role courier",
      s in (200, 201) and _f15gd.get("role") == "courier" and len(_f15gd.get("courierIds") or []) == 1, _f15gd)
check("F15 B15-2 deliver grant changes effective permissions (deliveries.accept appears)",
      "deliveries.accept" in _f15_perms(_f15d_tok), _f15_perms(_f15d_tok))
s, _f15rd = call("POST", f"/admin/users/{_f15d_id}/revoke", admin, {"kind": "deliver"})
check("F15 B15-2 owner revokes deliver -> 200, role back to customer",
      s in (200, 201) and _f15rd.get("role") == "customer", _f15rd)
check("F15 B15-2 deliver revoke removes the permission",
      "deliveries.accept" not in _f15_perms(_f15d_tok), _f15_perms(_f15d_tok))
_f15d2_tok, _f15d2_id, _ = _mk_email_user("f15deliv2", "مندوب بلا طلب انضمام")
s, _f15gd2 = call("POST", f"/admin/users/{_f15d2_id}/grant", admin, {"kind": "deliver"})
check("F15 B15-2 deliver grant with no prior join request still works (owner creates the record)",
      s in (200, 201) and _f15gd2.get("role") == "courier", _f15gd2)
s, _f15rd2 = call("POST", f"/admin/users/{_f15d2_id}/revoke", admin, {"kind": "deliver"})
check("F15 B15-2 revoke of the owner-created courier -> customer",
      s in (200, 201) and _f15rd2.get("role") == "customer", _f15rd2)

# --- B15-6 role-write endpoints ---
s, _f15role403 = call("POST", "/admin/roles", vendor, {"name": "role-f15-nope", "permissions": []})
check("F15 B15-6 vendor cannot create a role (owner only) -> 403", s == 403, s)
s, _f15role = call("POST", "/admin/roles", admin,
                  {"name": "role-f15-test", "permissions": {"orders": {"r": 1, "w": 0, "a": 0, "d": 0}, "bookings": {"r": 1, "w": 0, "a": 0, "d": 0}}})
check("F15 B15-6 create role with the frontend map shape -> 201, array holds orders.view + bookings.view only",
      s in (200, 201) and "orders.view" in (_f15role.get("permissions") or [])
      and "bookings.view" in (_f15role.get("permissions") or [])
      and "orders.create" not in (_f15role.get("permissions") or [])
      and (_f15role.get("permissionsMap") or {}).get("orders", {}).get("r") == 1, _f15role)
_f15_role_id = _f15role.get("id")
s, _f15role_dup = call("POST", "/admin/roles", admin, {"name": "role-f15-test", "permissions": []})
check("F15 B15-6 duplicate role name -> 409 (not 500)", s == 409, s)
s, _f15role_bad = call("POST", "/admin/roles", admin, {"name": "role-f15-bad", "permissions": ["", "orders.view"]})
check("F15 B15-6 blank permission code -> 400 (never silently dropped)", s == 400, s)
s, _f15roles = call("GET", "/admin/roles", admin)
check("F15 B15-6 GET /admin/roles lists the new role with its map view",
      s == 200 and any(r.get("id") == _f15_role_id and r.get("permissionsMap", {}).get("bookings", {}).get("r") == 1 for r in _f15roles), _f15roles)
s, _f15role_up = call("PATCH", f"/admin/roles/{_f15_role_id}", admin, {"permissions": {"orders": {"r": 1, "w": 1, "a": 0, "d": 0}}})
check("F15 B15-6 patch role permissions (map) -> orders.create+update appear, bookings.view gone",
      s in (200, 201) and "orders.create" in (_f15role_up.get("permissions") or [])
      and "orders.update" in (_f15role_up.get("permissions") or [])
      and "bookings.view" not in (_f15role_up.get("permissions") or []), _f15role_up)
_f15e_tok, _f15e_id, _ = _mk_email_user("f15emp", "موظف اختبار الدور")
s, _f15asg = call("POST", f"/admin/users/{_f15e_id}/assign-role", admin, {"customRoleId": _f15_role_id})
check("F15 B15-6 assign the patched role to a user -> 200",
      s in (200, 201) and _f15asg.get("customRoleId") == _f15_role_id, _f15asg)
check("F15 B15-6 patched role propagates to its holder (orders.create in, bookings.view out)",
      "orders.create" in _f15_perms(_f15e_tok) and "bookings.view" not in _f15_perms(_f15e_tok), _f15_perms(_f15e_tok))
s, _f15role_del409 = call("DELETE", f"/admin/roles/{_f15_role_id}", admin)
check("F15 B15-6 deleting a role in use -> 409", s == 409, _f15role_del409)
s, _f15unasg = call("POST", f"/admin/users/{_f15e_id}/assign-role", admin, {"customRoleId": None})
check("F15 B15-6 unassign the role -> 200, holder back to customer permissions (orders.update gone; orders.create stays as a customer base permission)",
      s in (200, 201) and _f15unasg.get("customRoleId") is None
      and "orders.update" not in _f15_perms(_f15e_tok) and "orders.create" in _f15_perms(_f15e_tok), _f15_perms(_f15e_tok))
s, _f15role_del = call("DELETE", f"/admin/roles/{_f15_role_id}", admin)
check("F15 B15-6 delete the unassigned role -> 200", s in (200, 201) and _f15role_del.get("deleted") is True, _f15role_del)
s, _f15roles2 = call("GET", "/admin/roles", admin)
check("F15 B15-6 role is gone from the list after delete",
      s == 200 and not any(r.get("id") == _f15_role_id for r in _f15roles2), _f15roles2)
s, _f15role_404 = call("PATCH", "/admin/roles/00000000-0000-0000-0000-000000000000", admin, {"permissions": []})
check("F15 B15-6 patch an unknown role -> 404", s == 404, s)
s, _f15role_d404 = call("DELETE", "/admin/roles/00000000-0000-0000-0000-000000000000", admin)
check("F15 B15-6 delete an unknown role -> 404", s == 404, s)

# --- BD-NEW-1 service requests ---
_f15s_tok, _f15s_id, _ = _mk_email_user("f15svc", "عميل طلب خدمة")
s, _f15sr_unauth = call("POST", "/service-requests", None,
                       {"type": "كهرباء", "area": "ديرب نجم", "date": _f15_svc_date, "timeHour": 14, "description": "عطل"})
check("F15 BD-NEW-1 unauthenticated service request -> 401", s == 401, s)
s, _f15sr_bad = call("POST", "/service-requests", _f15s_tok,
                    {"type": "سباكة-وهمية", "area": "ديرب نجم", "date": _f15_svc_date, "timeHour": 14, "description": "x"})
check("F15 BD-NEW-1 unknown service type -> 400", s == 400, _f15sr_bad)
s, _f15sr_badh = call("POST", "/service-requests", _f15s_tok,
                     {"type": "كهرباء", "area": "ديرب نجم", "date": _f15_svc_date, "timeHour": 25, "description": "x"})
check("F15 BD-NEW-1 timeHour 25 -> 400", s == 400, _f15sr_badh)
s, _f15sr = call("POST", "/service-requests", _f15s_tok,
                {"type": "كهرباء", "area": "ديرب نجم", "date": _f15_svc_date, "timeHour": 14, "description": "عطل كهرباء في الشقة"})
_f15sr_offers = _f15sr.get("offers") or []
check("F15 BD-NEW-1 create electricity request -> 201, SR- number, open, offers matched by TYPE (electricity only)",
      s in (200, 201) and str(_f15sr.get("no", "")).startswith("SR-") and _f15sr.get("status") == "open"
      and len(_f15sr_offers) == 2
      and {o.get("name") for o in _f15sr_offers} == {"أبو يوسف — كهرباء وصيانة", "م. سامح — كهربائي معتمد"}
      and all(o.get("vendorId") == _f15_hsv1["id"] for o in _f15sr_offers), _f15sr)
_f15sr_id = _f15sr.get("id")
s, _f15sr_mine = call("GET", "/service-requests/mine", _f15s_tok)
check("F15 BD-NEW-1 GET /service-requests/mine lists my request (reload-proof)",
      s == 200 and any(r.get("id") == _f15sr_id and r.get("no") == _f15sr.get("no") for r in _f15sr_mine), _f15sr_mine)
s, _f15sr_all = call("GET", "/service-requests", admin)
check("F15 BD-NEW-1 owner list shows the request with the customer name",
      s == 200 and any(r.get("id") == _f15sr_id and r.get("customerName") for r in _f15sr_all), _f15sr_all)
s, _f15sr_c403 = call("GET", "/service-requests", _f15s_tok)
check("F15 BD-NEW-1 customer cannot list all requests -> 403", s == 403, s)
s, _f15sr_ven = call("GET", "/service-requests/vendor", _f15_hsv_owner)
check("F15 BD-NEW-1 matching vendor (home-services owner) sees the electricity request",
      s == 200 and any(r.get("id") == _f15sr_id for r in _f15sr_ven), _f15sr_ven)
s, _f15sr_ven_no = call("GET", "/service-requests/vendor", vendor)
check("F15 BD-NEW-1 restaurant owner sees NO home-service request (type-matched, not all)",
      s == 200 and not any(r.get("id") == _f15sr_id for r in _f15sr_ven_no), _f15sr_ven_no)
s, _f15sr2 = call("POST", "/service-requests", _f15s_tok,
                 {"type": "تنظيف", "area": "ديرب نجم", "date": _f15_svc_date, "timeHour": 10, "description": "تنظيف شقة"})
check("F15 BD-NEW-1 cleaning request offers are cleaning only (2, from the cleaning vendor)",
      s in (200, 201) and len(_f15sr2.get("offers") or []) == 2
      and all(o.get("vendorId") == _f15_hsv2["id"] for o in (_f15sr2.get("offers") or [])), _f15sr2)
_f15sr2_id = _f15sr2.get("id")
s, _f15sr_acc = call("PATCH", f"/service-requests/{_f15sr2_id}", _f15_hsv_owner, {"status": "accepted"})
check("F15 BD-NEW-1 matching vendor accepts the request -> 200 accepted",
      s in (200, 201) and _f15sr_acc.get("status") == "accepted", _f15sr_acc)
s, _f15sr_badmove = call("PATCH", f"/service-requests/{_f15sr2_id}", _f15_hsv_owner, {"status": "open"})
check("F15 BD-NEW-1 accepted -> open is an illegal move -> 400", s == 400, _f15sr_badmove)
s, _f15sr_v403 = call("PATCH", f"/service-requests/{_f15sr_id}", vendor, {"status": "accepted"})
check("F15 BD-NEW-1 non-matching vendor cannot accept -> 403", s == 403, _f15sr_v403)
# Phase4 workflows hardening: bookingId must be a REAL booking owned
# by the requester — a fake/other-customer id is rejected, never
# stored. Negatives first (request stays open), then book the chosen
# offer for real and attach that own booking.
s, _f15sr_fake = call("PATCH", f"/service-requests/{_f15sr_id}", _f15s_tok, {"status": "confirmed", "bookingId": "bk-f15-test"})
check("F15 BD-NEW-1 confirm with a fake non-UUID bookingId -> 400 (never stored)",
      s == 400, _f15sr_fake)
s, _f15sr_unknown = call("PATCH", f"/service-requests/{_f15sr_id}", _f15s_tok, {"status": "confirmed", "bookingId": "00000000-0000-0000-0000-000000000000"})
check("F15 BD-NEW-1 confirm with an unknown booking UUID -> 400",
      s == 400, _f15sr_unknown)
s, _f15sr_other = call("PATCH", f"/service-requests/{_f15sr_id}", _f15s_tok, {"status": "confirmed", "bookingId": bk["id"]})
check("F15 BD-NEW-1 confirm with ANOTHER customer's booking -> 403",
      s == 403, _f15sr_other)
_f15_offer = _f15sr_offers[0]
s, _f15sr_bk = call("POST", "/bookings/service", _f15s_tok,
                    {"vendorId": _f15_offer["vendorId"], "productId": _f15_offer["productId"],
                     "date": _f15_svc_date,  # P1-7: booking must match the request date+hour
                     "timeSlot": "14:00", "paymentMethod": "vodafone_cash"})
check("F15 BD-NEW-1 customer books the chosen offer for real (own booking)",
      s in (200, 201) and _f15sr_bk.get("id"), _f15sr_bk)
s, _f15sr_conf = call("PATCH", f"/service-requests/{_f15sr_id}", _f15s_tok, {"status": "confirmed", "bookingId": _f15sr_bk.get("id")})
check("F15 BD-NEW-1 customer confirms his request (offer chosen) -> 200, bookingId stored",
      s in (200, 201) and _f15sr_conf.get("status") == "confirmed" and _f15sr_bk.get("id") and _f15sr_conf.get("bookingId") == _f15sr_bk.get("id"), _f15sr_conf)
s, _f15sr_done403 = call("PATCH", f"/service-requests/{_f15sr_id}", _f15s_tok, {"status": "done"})
check("F15 BD-NEW-1 customer cannot mark done (owner/vendor only) -> 403", s == 403, s)
s, _f15sr_done = call("PATCH", f"/service-requests/{_f15sr_id}", admin, {"status": "done"})
# Services-extra P1-7: done on a confirmed request requires the linked
# booking itself confirmed (paid) — this booking still awaits payment.
check("F15 BD-NEW-1 owner cannot mark done before booking payment confirms -> 400",
      s == 400, _f15sr_done)

# --- R35 D-22 transport requests (spec §14: حجز مندوب) ---
# Transport requests are service-requests with a transport type plus
# pickup/destination, matched against transport vendors (D-22).
_r35_trn1 = next(v for v in _f15_vendors if "ديرب إكسبريس" in v["nameAr"])
_r35_trn2 = next(v for v in _f15_vendors if "النور لنقل الأثاث" in v["nameAr"])
_r35_trn_owner = _f15_hsv_owner  # seed owner3 owns homesvc AND transport vendors
# A homesvc-ONLY vendor owner (fresh user + fresh approved vendor) for
# the negative test: a transport request must never reach him.
_r35_hsv_tok, _r35_hsv_uid, _ = _mk_email_user("r35trn", "بائع خدمات R35")
_r35_hsv_cat = next(c for c in cats if c["slug"] == "home-services")
s, _r35_hsv = call("POST", "/vendors", _r35_hsv_tok,
                  {"nameAr": "نشاط خدمات اختبار R35", "categoryId": _r35_hsv_cat["id"],
                   "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345678", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201) and _r35_hsv.get("id"), f"R35 homesvc vendor create -> {s} {_r35_hsv}"
s, _r35_hsv_ap = call("POST", f"/vendors/{_r35_hsv['id']}/approve", admin,
                     {"amountMonthly": 500, "commissionPercent": 0})  # home-services vendor approved with commission 0% as typed (D-8 gate gone, Ahmed 2026-12-09)
assert s in (200, 201), f"R35 homesvc vendor approve -> {s} {_r35_hsv_ap}"
s, _r35_bad_vid = call("POST", "/service-requests", _f15s_tok,
                      {"type": "توصيل طلبات", "area": "ديرب نجم", "date": _f15_svc_date, "timeHour": 14,
                       "description": "طرد", "pickup": "وسط البلد", "destination": "صفط زريق",
                       "vendorId": "00000000-0000-0000-0000-000000000000"})
check("R35 D-22 unknown vendorId on a transport request -> 400",
      s == 400, _r35_bad_vid)
s, _r35tr = call("POST", "/service-requests", _f15s_tok,
                {"type": "توصيل طلبات", "area": "وسط البلد", "date": _f15_svc_date, "timeHour": 14,
                 "description": "طرد صغير", "pickup": "شارع النصر، وسط البلد", "destination": "صفط زريق"})
_r35tr_offers = _r35tr.get("offers") or []
check("R35 D-22 broadcast توصيل طلبات -> 201, SR- number, open, pickup/destination stored, offer ONLY from the transport vendor",
      s in (200, 201) and str(_r35tr.get("no", "")).startswith("SR-") and _r35tr.get("status") == "open"
      and _r35tr.get("pickup") == "شارع النصر، وسط البلد" and _r35tr.get("destination") == "صفط زريق"
      and len(_r35tr_offers) == 1 and _r35tr_offers[0].get("vendorId") == _r35_trn1["id"]
      and _r35tr_offers[0].get("price") == 25, _r35tr)
_r35tr_id = _r35tr.get("id")
s, _r35tr_ven = call("GET", "/service-requests/vendor", _r35_trn_owner)
check("R35 D-22 transport vendor owner sees the توصيل طلبات request in his inbox",
      s == 200 and any(r.get("id") == _r35tr_id for r in _r35tr_ven), _r35tr_ven)
s, _r35tr_ven_no = call("GET", "/service-requests/vendor", _r35_hsv_tok)
check("R35 D-22 homesvc-only vendor owner does NOT see the توصيل طلبات request (negative)",
      s == 200 and not any(r.get("id") == _r35tr_id for r in _r35tr_ven_no), _r35tr_ven_no)
s, _r35tr_acc = call("PATCH", f"/service-requests/{_r35tr_id}", _r35_trn_owner, {"status": "accepted"})
check("R35 D-22 transport vendor accepts the request -> 200 accepted",
      s in (200, 201) and _r35tr_acc.get("status") == "accepted", _r35tr_acc)
s, _r35tr_fake = call("PATCH", f"/service-requests/{_r35tr_id}", _f15s_tok, {"status": "confirmed", "bookingId": "bk-r35-trn"})
check("R35 D-22 confirm with a fake non-UUID bookingId -> 400 (never stored)",
      s == 400, _r35tr_fake)
_r35tr_offer = _r35tr_offers[0]
s, _r35tr_bk = call("POST", "/bookings/service", _f15s_tok,
                    {"vendorId": _r35tr_offer["vendorId"], "productId": _r35tr_offer["productId"],
                     "date": _f15_svc_date,  # P1-7: booking must match the request date+hour
                     "timeSlot": "14:00", "paymentMethod": "instapay"})
check("R35 D-22 customer books the chosen transport offer for real (own booking)",
      s in (200, 201) and _r35tr_bk.get("id"), _r35tr_bk)
s, _r35tr_conf = call("PATCH", f"/service-requests/{_r35tr_id}", _f15s_tok, {"status": "confirmed", "bookingId": _r35tr_bk.get("id")})
check("R35 D-22 customer confirms the accepted transport request (offer chosen) -> 200, bookingId stored",
      s in (200, 201) and _r35tr_conf.get("status") == "confirmed" and _r35tr_bk.get("id") and _r35tr_conf.get("bookingId") == _r35tr_bk.get("id"), _r35tr_conf)
# Broadcast requests have no per-vendor reject: one vendor cancelling
# would close the job for every other matching vendor.
s, _r35bc = call("POST", "/service-requests", _f15s_tok,
                {"type": "نقل بضائع", "area": "وسط البلد", "date": _f15_svc_date, "timeHour": 10,
                 "description": "بضاعة محل", "pickup": "وسط البلد", "destination": "الزقازيق"})
_r35bc_id = _r35bc.get("id")
s, _r35bc_rej = call("PATCH", f"/service-requests/{_r35bc_id}", _r35_trn_owner, {"status": "cancelled"})
check("R35 D-22 matching vendor cannot cancel (reject) a BROADCAST transport request -> 403",
      s == 403, _r35bc_rej)
s, _r35bc_cx = call("PATCH", f"/service-requests/{_r35bc_id}", _f15s_tok, {"status": "cancelled"})
check("R35 D-22 customer cancels his own broadcast request -> 200 cancelled",
      s in (200, 201) and _r35bc_cx.get("status") == "cancelled", _r35bc_cx)
# Targeted request (vendor page): offers from that vendor only, and
# the targeted vendor may accept OR reject it.
s, _r35tg = call("POST", "/service-requests", _f15s_tok,
                {"type": "نقل أثاث", "area": "وسط البلد", "date": _f15_svc_date, "timeHour": 12,
                 "description": "غرفة نوم", "pickup": "وسط البلد", "destination": "الزقازيق",
                 "vendorId": _r35_trn2["id"]})
_r35tg_offers = _r35tg.get("offers") or []
check("R35 D-22 targeted نقل أثاث (vendorId=b-trn2) -> offers ONLY from that vendor",
      s in (200, 201) and len(_r35tg_offers) == 1
      and _r35tg_offers[0].get("vendorId") == _r35_trn2["id"]
      and _r35tg_offers[0].get("price") == 600, _r35tg)
_r35tg_id = _r35tg.get("id")
s, _r35tg_rej = call("PATCH", f"/service-requests/{_r35tg_id}", _r35_trn_owner, {"status": "cancelled"})
check("R35 D-22 targeted vendor rejects (declines) his targeted request -> 200 cancelled",
      s in (200, 201) and _r35tg_rej.get("status") == "cancelled", _r35tg_rej)
s, _r35tg2 = call("POST", "/service-requests", _f15s_tok,
                 {"type": "نقل أثاث", "area": "وسط البلد", "date": _f15_svc_date, "timeHour": 12,
                  "description": "غرفة نوم", "pickup": "وسط البلد", "destination": "الزقازيق",
                  "vendorId": _r35_trn2["id"]})
_r35tg2_id = _r35tg2.get("id")
s, _r35tg2_acc = call("PATCH", f"/service-requests/{_r35tg2_id}", _r35_trn_owner, {"status": "accepted"})
check("R35 D-22 targeted vendor accepts his targeted request -> 200 accepted",
      s in (200, 201) and _r35tg2_acc.get("status") == "accepted", _r35tg2_acc)
s, _r35tg2_no = call("PATCH", f"/service-requests/{_r35tg2_id}", _r35_hsv_tok, {"status": "assigned"})
check("R35 D-22 a vendor who is NOT the target cannot accept the targeted request -> 403",
      s == 403, _r35tg2_no)
# Shared type, broadcast: نقل أثاث reaches BOTH home-services and
# transport vendors (category-aware both ways).
s, _r35sh = call("POST", "/service-requests", _f15s_tok,
                {"type": "نقل أثاث", "area": "وسط البلد", "date": _f15_svc_date, "timeHour": 12,
                 "description": "غرفة نوم", "pickup": "وسط البلد", "destination": "الزقازيق"})
_r35sh_offers = _r35sh.get("offers") or []
_r35sh_vendors = {o.get("vendorId") for o in _r35sh_offers}
check("R35 D-22 broadcast نقل أثاث -> offers from BOTH the homesvc and the transport vendor (3 offers)",
      s in (200, 201) and len(_r35sh_offers) == 3
      and _r35sh_vendors == {_f15_hsv2["id"], _r35_trn2["id"]}, _r35sh)
s, _r35sh_ven = call("GET", "/service-requests/vendor", _r35_trn_owner)
check("R35 D-22 broadcast نقل أثاث is visible in a matching vendor owner's inbox",
      s == 200 and any(r.get("id") == _r35sh.get("id") for r in _r35sh_ven), _r35sh_ven)

# --- R-26 Product.sizes ---
s, _f15fprods = call("GET", f"/vendors/{_f15_fash['id']}/products")
_f15abaya = next((p for p in _f15fprods if "عباية خليجية" in p["nameAr"]), None)
_f15dress = next((p for p in _f15fprods if "فستان سهرة" in p["nameAr"]), None)
check("F15 R-26 seeded abaya carries real sizes 52-60 (not a hardcoded list)",
      _f15abaya is not None and _f15abaya.get("sizes") == ["52", "54", "56", "58", "60"], _f15abaya)
check("F15 R-26 seeded dress carries real sizes 38-46",
      _f15dress is not None and _f15dress.get("sizes") == ["38", "40", "42", "44", "46"], _f15dress)
s, _f15p1 = call("GET", f"/products/{p1['id']}")
check("F15 R-26 non-sized product reads sizes null",
      s == 200 and _f15p1.get("sizes") in (None, []), _f15p1)
s, _f15np = call("POST", f"/vendors/{_f15_fash['id']}/products", vendor,
                {"description": "وصف منتج اختبار", "nameAr": "عباية اختبار مقاسات", "categoryId": _f15_fash_cat["id"], "price": 500, "stock": 3, "sizes": ["S", "M", "L"]})
check("F15 R-26 create a product with sizes -> 201, sizes stored",
      s in (200, 201) and _f15np.get("sizes") == ["S", "M", "L"], _f15np)
_f15np_id = _f15np.get("id")
s, _f15np_get = call("GET", f"/products/{_f15np_id}")
check("F15 R-26 read the product back -> sizes round-trip",
      s == 200 and _f15np_get.get("sizes") == ["S", "M", "L"], _f15np_get)
s, _f15np_up = call("PATCH", f"/products/{_f15np_id}", vendor, {"sizes": "XL، XXL"})
check("F15 R-26 update sizes from comma text -> normalised array",
      s in (200, 201) and _f15np_up.get("sizes") == ["XL", "XXL"], _f15np_up)
s, _f15np_clr = call("PATCH", f"/products/{_f15np_id}", vendor, {"sizes": []})
check("F15 R-26 clear sizes with an empty list -> null",
      s in (200, 201) and _f15np_clr.get("sizes") in (None, []), _f15np_clr)
s, _f15np_del = call("DELETE", f"/products/{_f15np_id}", vendor)
check("F15 R-26 fixture product deleted", s in (200, 404), _f15np_del)

# --- BD-V1 viewing-booked ---
s, _f15vh = call("PATCH", f"/vendors/{_f15_evt1['id']}/viewing-hours", _f15_hsv_owner,
                {"fromTime": "10:00", "toTime": "18:00", "slotMinutes": 60, "days": [_f15_view_day]})
check("F15 BD-V1 hall owner sets viewing hours for the test day",
      s in (200, 201) and _f15vh.get("fromTime") == "10:00", _f15vh)
_f15va_tok, _f15va_id, _ = _mk_email_user("f15viewa", "عميل معاينة أ")
s, _f15vr = call("POST", "/viewing-requests", _f15va_tok,
                {"vendorId": _f15_evt1["id"], "date": _f15_view_s, "startTime": "12:00"})
check("F15 BD-V1 customer books a viewing slot 12:00 -> 201",
      s in (200, 201) and _f15vr.get("status") == "pending", _f15vr)
_f15vr_id = _f15vr.get("id")
s, _f15vb = call("GET", f"/vendors/{_f15_evt1['id']}/viewing-booked?date={_f15_view_s}")
check("F15 BD-V1 booked endpoint lists 12:00 (public, no token)",
      s == 200 and _f15vb.get("bookedStartTimes") == ["12:00"], _f15vb)
_f15_free_date = (_cairo_today() + datetime.timedelta(days=46)).isoformat()
s, _f15vb_free = call("GET", f"/vendors/{_f15_evt1['id']}/viewing-booked?date={_f15_free_date}")
check("F15 BD-V1 a free date returns an empty booked list",
      s == 200 and _f15vb_free.get("bookedStartTimes") == [], _f15vb_free)
s, _f15vb_404 = call("GET", "/vendors/00000000-0000-0000-0000-000000000000/viewing-booked?date=" + _f15_view_s)
check("F15 BD-V1 unknown vendor -> 404 (not 500)", s == 404, _f15vb_404)
s, _f15vb_leg = call("GET", f"/vendors/b-food1/viewing-booked?date={_f15_view_s}")
check("F15 BD-V1 legacy non-UUID vendor id -> 404 (not 500)", s == 404, _f15vb_leg)
s, _f15vb_nodate = call("GET", f"/vendors/{_f15_evt1['id']}/viewing-booked")
check("F15 BD-V1 missing date -> 400", s == 400, s)
s, _f15vr_cxl = call("PATCH", f"/viewing-requests/{_f15vr_id}/status", _f15va_tok, {"status": "cancelled"})
check("F15 BD-V1 customer cancels his viewing request",
      s in (200, 201) and _f15vr_cxl.get("status") == "cancelled", _f15vr_cxl)
s, _f15vb_after = call("GET", f"/vendors/{_f15_evt1['id']}/viewing-booked?date={_f15_view_s}")
check("F15 BD-V1 cancelled slot frees again (booked list empty)",
      s == 200 and _f15vb_after.get("bookedStartTimes") == [], _f15vb_after)
_f15vb_tok, _, _ = _mk_email_user("f15viewb", "عميل معاينة ب")
s, _f15vr2 = call("POST", "/viewing-requests", _f15vb_tok,
                 {"vendorId": _f15_evt1["id"], "date": _f15_view_s, "startTime": "12:00"})
check("F15 BD-V1 freed slot books again -> 201",
      s in (200, 201) and _f15vr2.get("status") == "pending", _f15vr2)
if _f15vr2.get("id"):
    s, _f15vr2_cxl = call("PATCH", f"/viewing-requests/{_f15vr2['id']}/status", _f15vb_tok, {"status": "cancelled"})
    check("F15 BD-V1 second viewing request cancelled (fixture tidy)",
          s in (200, 201) and _f15vr2_cxl.get("status") == "cancelled", _f15vr2_cxl)

# --- B-R12 anchor-only stored delivery fee ---
_f15g_tok, _f15g_id, _ = _mk_email_user("f15grp", "عميل مجموعة التوصيل")
s, _f15phprods = call("GET", f"/vendors/{pharm['id']}/products")
_f15php = (_f15phprods or [{}])[0]
_f15grp = f"f15-{int(time.time())}"
s, _f15leg1 = call("POST", "/orders", _f15g_tok,
                  {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
                   "deliveryType": "delivery", "paymentMethod": "instapay", "place": "ديرب نجم",
                   "deliveryGroupId": _f15grp, "useWalletCredit": False})
check("F15 B-R12 anchor (first) order stores the full fee 15",
      s in (200, 201) and float(_f15leg1.get("deliveryFee") or 0) == 15
      and float(_f15leg1.get("cashOnDeliveryFee") or 0) == 15, _f15leg1)
_f15leg1_id = _f15leg1.get("id")
s, _f15leg2 = call("POST", "/orders", _f15g_tok,
                  {"vendorId": pharm["id"], "items": [{"productId": _f15php.get("id"), "quantity": 1}],
                   "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
                   "deliveryGroupId": _f15grp, "useWalletCredit": False})
check("F15 B-R12 second order in the NEAR group stores NO fee (anchor-only)",
      s in (200, 201) and float(_f15leg2.get("deliveryFee") or 0) == 0
      and float(_f15leg2.get("cashOnDeliveryFee") or 0) == 0, _f15leg2)
_f15leg2_id = _f15leg2.get("id")
s, _f15leg1_r = call("GET", f"/orders/{_f15leg1_id}", _f15g_tok)
s, _f15leg2_r = call("GET", f"/orders/{_f15leg2_id}", _f15g_tok)
_f15_fee_sum = float(_f15leg1_r.get("deliveryFee") or 0) + float(_f15leg2_r.get("deliveryFee") or 0)
_f15_cash_sum = float(_f15leg1_r.get("cashOnDeliveryFee") or 0) + float(_f15leg2_r.get("cashOnDeliveryFee") or 0)
check("F15 B-R12 group total counts the fee exactly once (stored 15, cash 15)",
      _f15_fee_sum == 15 and _f15_cash_sum == 15, f"deliveryFee sum={_f15_fee_sum} cash sum={_f15_cash_sum}")
s, _f15lc1 = pay_order(_f15leg1, vendor, _f15g_tok)
s, _f15ls2 = call("POST", f"/orders/{_f15leg2_id}/receipt", _f15g_tok,
                 {"method": "vodafone_cash", "receiptNumber": _r15_receipt(),
                  "amount": float(_f15leg2.get("amountDueOnline") or 0)})
assert s in (200, 201), f"F15 leg2 receipt -> {s} {_f15ls2}"
s, _f15lc2 = call("POST", f"/orders/{_f15leg2_id}/confirm-receipt", admin)
check("F15 B-R12 both legs confirm via the receipt flow",
      _f15lc1.get("paymentStatus") == "paid" and _f15lc2.get("paymentStatus") == "paid", (_f15lc1, _f15lc2))
s, _f15leg1_c = call("GET", f"/orders/{_f15leg1_id}", _f15g_tok)
s, _f15leg2_c = call("GET", f"/orders/{_f15leg2_id}", _f15g_tok)
check("F15 B-R12 after confirm the joiner still stores 0 (fee stays anchor-only)",
      float(_f15leg1_c.get("deliveryFee") or 0) == 15 and float(_f15leg2_c.get("deliveryFee") or 0) == 0
      and float(_f15leg2_c.get("cashOnDeliveryFee") or 0) == 0, (_f15leg1_c, _f15leg2_c))
# --- anchor cancelled before any job: the fee moves to the next member ---
_f15grp2 = f"f15b-{int(time.time())}"
s, _f15b1 = call("POST", "/orders", _f15g_tok,
                {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
                 "deliveryType": "delivery", "paymentMethod": "instapay", "place": "ديرب نجم",
                 "deliveryGroupId": _f15grp2, "useWalletCredit": False})
s, _f15b2 = call("POST", "/orders", _f15g_tok,
                {"vendorId": pharm["id"], "items": [{"productId": _f15php.get("id"), "quantity": 1}],
                 "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
                 "deliveryGroupId": _f15grp2, "useWalletCredit": False})
_f15b1_id, _f15b2_id = _f15b1.get("id"), _f15b2.get("id")
s, _f15b_cx = call("POST", f"/orders/{_f15b1_id}/cancel", _f15g_tok, {"reason": "F15 anchor cancel"})
check("F15 B-R12 anchor cancelled while awaiting -> 200",
      s in (200, 201) and _f15b_cx.get("status") == "cancelled", _f15b_cx)
s, _f15b2_r = call("GET", f"/orders/{_f15b2_id}", _f15g_tok)
check("F15 B-R12 fee moves to the next member when the anchor leaves (15, not 0)",
      float(_f15b2_r.get("deliveryFee") or 0) == 15 and float(_f15b2_r.get("cashOnDeliveryFee") or 0) == 15, _f15b2_r)
s, _f15b2_cx = call("POST", f"/orders/{_f15b2_id}/cancel", _f15g_tok, {"reason": "F15 tidy"})
check("F15 B-R12 second group order cancelled (fixture tidy)", s in (200, 201), _f15b2_cx)

# --- PATCH-status bypass: confirmed-without-paid is refused ---
_f15p_tok, _f15p_id, _ = _mk_email_user("f15patch", "عميل فحص التأكيد")
s, _f15po = call("POST", "/orders", _f15p_tok,
                {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
                 "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
                 "useWalletCredit": False})
check("F15 PATCH-bypass unpaid order starts awaiting_payment_confirmation",
      s in (200, 201) and _f15po.get("status") == "awaiting_payment_confirmation", _f15po)
_f15po_id = _f15po.get("id")
s, _f15pb1 = call("PATCH", f"/orders/{_f15po_id}/status", vendor, {"status": "confirmed"})
check("F15 PATCH-bypass vendor PATCH to confirmed on an UNPAID order -> 400", s == 400, _f15pb1)
s, _f15pb2 = call("PATCH", f"/orders/{_f15po_id}/status", vendor, {"status": "confirmed", "force": True})
check("F15 PATCH-bypass vendor force flag is ignored -> still 400", s == 400, _f15pb2)
s, _f15po_r = call("GET", f"/orders/{_f15po_id}", _f15p_tok)
check("F15 PATCH-bypass the order stays unconfirmed after the refused flips",
      _f15po_r.get("status") == "awaiting_payment_confirmation"
      and _f15po_r.get("paymentStatus") == "awaiting_payment_confirmation", _f15po_r)
s, _f15pb3 = call("PATCH", f"/orders/{_f15po_id}/status", admin, {"status": "confirmed", "force": True})
check("F15 PATCH-bypass OWNER force confirms (explicit override, audit-logged) -> 200",
      s in (200, 201) and _f15pb3.get("status") == "confirmed"
      and _f15pb3.get("paymentStatus") == "awaiting_payment_confirmation", _f15pb3)
s, _f15po_cx = call("POST", f"/orders/{_f15po_id}/cancel", _f15p_tok, {"reason": "F15 tidy"})
check("F15 PATCH-bypass force-confirmed order cancels cleanly (fixture tidy)", s in (200, 201), _f15po_cx)
# --- paid order transitions still work end to end ---
s, _f15pp = call("POST", "/orders", _f15p_tok,
                {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
                 "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
                 "useWalletCredit": False})
_f15pp_id = _f15pp.get("id")
s, _f15pp_pay = pay_order(_f15pp, vendor, _f15p_tok)
check("F15 PATCH-bypass paid order confirms via the receipt flow",
      s in (200, 201) and _f15pp_pay.get("status") == "confirmed" and _f15pp_pay.get("paymentStatus") == "paid", _f15pp_pay)
s, _f15pp_prep = call("PATCH", f"/orders/{_f15pp_id}/status", vendor, {"status": "preparing"})
check("F15 PATCH-bypass paid order -> preparing still works",
      s in (200, 201) and _f15pp_prep.get("status") == "preparing", _f15pp_prep)
s, _f15pp_wc = call("PATCH", f"/orders/{_f15pp_id}/status", vendor, {"status": "with_courier"})
# Order-sequence audit 2026-12-14: with_courier via PATCH needs a
# courier who accepted the job — pool job alone is refused.
check("F15 PATCH-bypass paid order -> with_courier without accepted courier -> 400",
      s == 400, _f15pp_wc)
s, _f15pp_del = call("PATCH", f"/orders/{_f15pp_id}/status", vendor, {"status": "delivered"})
check("F15 PATCH-bypass paid order -> delivered still works",
      s in (200, 201) and _f15pp_del.get("status") == "delivered", _f15pp_del)
# --- COD orders keep their no-receipt confirm path ---
s, _f15cod = call("POST", "/orders", _f15p_tok,
                 {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
                  "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم",
                  "useWalletCredit": False})
_f15cod_id = _f15cod.get("id")
check("F15 PATCH-bypass COD order starts pending_cod",
      s in (200, 201) and _f15cod.get("paymentStatus") == "pending_cod", _f15cod)
s, _f15cod_conf = call("PATCH", f"/orders/{_f15cod_id}/status", vendor, {"status": "confirmed"})
check("F15 PATCH-bypass COD confirm still works (no receipt step for cash on delivery)",
      s in (200, 201) and _f15cod_conf.get("status") == "confirmed"
      and _f15cod_conf.get("paymentStatus") == "pending_cod", _f15cod_conf)

# ===== ROUND 16 (B16-D): default departments seed (D-ROL-6),
# merged-ads vendor description (R-18 seed), grants suspend
# PATCH /admin/users/:id/status (R15 re-test N49) =====
# --- D-ROL-6: the fresh seed carries the 13 starter departments
# (seed.ts DEFAULT_DEPARTMENTS — the spec's «13 قسمًا»; the seed used
# to plant only 3 of them, المحتوى/المحاسبة/الدعم, so the old
# expectation is stale). Subset only, never an exact count: earlier
# sections create departments of their own (e.g. «خدمة العملاء»),
# so the list legitimately holds more than 13 by this point. ---
s, _r16_deps = call("GET", "/admin/departments", admin)
_r16_dep_names = [d.get("nameAr") for d in _r16_deps] if s == 200 else []
check("R16 D-ROL-6 fresh seed has the 13 default departments",
      s == 200 and all(n in _r16_dep_names for n in ["خدمة المستخدمين", "المبيعات والأنشطة التجارية", "متابعة الطلبات", "العمليات والتشغيل", "إدارة فريق التوصيل", "الحسابات والمالية", "التسويق والإعلانات", "مراجعة وتوثيق الأنشطة", "الدعم الفني", "إدارة الشكاوى", "إدارة الاشتراكات", "إدارة البيانات", "الموارد البشرية"]), _r16_dep_names)
# --- R-18 seed: merged ads vendor description carries no old name ---
s, _r16_vendors = call("GET", "/vendors")
_r16_ads = next((v for v in _r16_vendors if v.get("nameAr") == "الإعلانات المبوبة"), None)
check("R16 R-18 merged ads vendor exists once, description has no old name",
      s == 200 and _r16_ads is not None
      and "إعلانات أهالي ديرب" not in (_r16_ads.get("description") or "")
      and "سوق أهالي ديرب" not in (_r16_ads.get("description") or "")
      and "سوق ديرب المستعمل" not in (_r16_ads.get("description") or "")
      and (_r16_ads.get("description") or "").startswith("الإعلانات المبوبة في ديرب نجم"),
      _r16_ads.get("description") if _r16_ads else _r16_vendors)
# --- server-only user: registered + activated via the API only, so the
# frontend's local S.customers mirror never sees him (the N49 case) ---
_R16_MAIL = f"r16suspend{int(time.time())}@example.com"
s, _r16_reg = call("POST", "/auth/register-email", body={"fullName": "مستخدم إيقاف اختبار عام", "email": _R16_MAIL, "password": FIXTURE_PW, "phone": _r61_phone()})
check("R16 suspend fixture: server-only user registered", s in (200, 201) and _r16_reg.get("sent") is True, _r16_reg)
s, _r16_ver = call("POST", "/auth/verify-email", body={"email": _R16_MAIL, "code": get_code(_R16_MAIL)})
check("R16 suspend fixture: server-only user activated", s in (200, 201) and _r16_ver.get("token"), _r16_ver)
_r16_uid = _r16_ver.get("user", {}).get("id") or _r16_ver.get("id")
if not _r16_uid:
    s, _r16_me = call("GET", "/auth/me", _r16_ver.get("token"))
    _r16_uid = _r16_me.get("id")
_r16_tok = _r16_ver.get("token")
# --- D-ROL-6: employee creation succeeds on a fresh seed with a SEEDED
# department only (no manual POST /admin/departments in this section) ---
# «المحتوى» was one of the old 3 starter departments and no longer
# exists in the seed (see the check above); use «الموارد البشرية»,
# one of the 13. None-safe lookup: a missing department must FAIL the
# check below, never crash the whole run with StopIteration.
_r16_dept = next((d for d in _r16_deps if d.get("nameAr") == "الموارد البشرية"), None)
s, _r16_emp = call("POST", "/admin/employees", admin, {"userId": _r16_uid, "jobTitle": "موظف موارد بشرية اختبار", "departmentId": (_r16_dept or {}).get("id"), "hireDate": "2026-11-30"})
check("R16 D-ROL-6 employee creation works with a seeded department (no manual department)",
      _r16_dept is not None and s in (200, 201) and _r16_emp.get("departmentId") == _r16_dept["id"], _r16_emp)
# --- suspend: owner suspends the server-only user ---
s, _r16_sus = call("PATCH", f"/admin/users/{_r16_uid}/status", admin, {"status": "suspended"})
check("R16 suspend: owner suspends a server-only user -> 200 + status flips",
      s in (200, 201) and _r16_sus.get("status") == "suspended", _r16_sus)
s, _r16_login = call("POST", "/auth/login-email", body={"email": _R16_MAIL, "password": FIXTURE_PW})
check("R16 suspend: suspended user cannot log in", s == 401, _r16_login)
s, _r16_audit = call("GET", "/admin/audit-log", admin)
check("R16 suspend: audit entry user.suspended written for the user",
      s == 200 and any(a.get("action") == "user.suspended" and a.get("resourceId") == _r16_uid for a in _r16_audit),
      f"entries={len(_r16_audit) if isinstance(_r16_audit, list) else '?'}")
# --- suspend guards: owner/self, non-owner, bad status, unknown user ---
s, _r16_self = call("PATCH", f"/admin/users/{admin_id}/status", admin, {"status": "suspended"})
check("R16 suspend: owner suspending himself/the owner account -> 403",
      s == 403, _r16_self)
expect403("R16 suspend: customer cannot suspend anyone", "PATCH", f"/admin/users/{_r16_uid}/status", customer, {"status": "suspended"})
# R45: 'banned' is now a VALID status (owner ban, audit G1-3) — the
# bad-status guard needs a genuinely unknown value, not 'banned'.
s, _r16_bad = call("PATCH", f"/admin/users/{_r16_uid}/status", admin, {"status": "ghost"})
check("R16 suspend: unknown status value -> 400 (only active|suspended|banned)",
      s == 400, _r16_bad)
s, _r16_nf = call("PATCH", "/admin/users/00000000-0000-0000-0000-000000000000/status", admin, {"status": "suspended"})
check("R16 suspend: unknown user -> 404", s == 404, _r16_nf)
# --- re-activate: the same user logs in again ---
s, _r16_re = call("PATCH", f"/admin/users/{_r16_uid}/status", admin, {"status": "active"})
check("R16 suspend: owner re-activates the user -> 200 + status active",
      s in (200, 201) and _r16_re.get("status") == "active", _r16_re)
s, _r16_login2 = call("POST", "/auth/login-email", body={"email": _R16_MAIL, "password": FIXTURE_PW})
check("R16 suspend: re-activated user logs in again", s in (200, 201) and _r16_login2.get("token"), _r16_login2)

# ===== FIX ROUND 16 — F3 (receipt numbers globally unique) + read-back =====
# R15 re-test proved receipt R15BU-RCPT-7103 was accepted for TWO different
# bookings (BK-MX2TT1DD-XIK0 and BK-MX2TW4BS-OJLC). The same number must now
# 409 for ANY other record — booking or order, pending or confirmed — while
# re-submitting the SAME number for the SAME record while pending is an
# idempotent success (the customer re-entry flow). Read-back: GET
# /orders/mine, /bookings/mine, /my-orders and /payments/mine must expose
# the pending/confirmed receiptNumber + receiptStatus.
# Dates: +7/+14 days from the proven R14 field booking date (same weekday,
# so the field's working-day rules behave identically).
_R16_BDATE1 = (datetime.date.fromisoformat(_R14_BDATE) + datetime.timedelta(days=7)).isoformat()
_R16_BDATE2 = (datetime.date.fromisoformat(_R14_BDATE) + datetime.timedelta(days=14)).isoformat()
s, _r16bk1 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _R16_BDATE1, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r16bk1id = _r16bk1.get("id") if s in (200, 201) else None
s, _r16bk2 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _R16_BDATE2, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
_r16bk2id = _r16bk2.get("id") if s in (200, 201) else None
check("R16 two field bookings created for the duplicate test",
      _r16bk1id is not None and _r16bk2id is not None, (_r16bk1, _r16bk2))
_r16dup = f"R16-DUP-{int(time.time())}"
s, _r16s1 = call("POST", f"/bookings/{_r16bk1id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r16dup, "amount": float(_r16bk1.get("totalPrice") or 0)}) if _r16bk1id else (0, {})
check("R16 booking A submits receipt -> pending",
      s in (200, 201) and _r16s1.get("receiptStatus") == "pending" and _r16s1.get("receiptNumber") == _r16dup, _r16s1)
s, _r16s2 = call("POST", f"/bookings/{_r16bk2id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r16dup, "amount": float(_r16bk2.get("totalPrice") or 0)}) if _r16bk2id else (0, {})
check("R16 same receipt number for a DIFFERENT booking -> 409 DUPLICATE_RECEIPT_NUMBER",
      s == 409 and "DUPLICATE_RECEIPT_NUMBER" in json.dumps(_r16s2), _r16s2)
s, _r16b2 = call("GET", f"/bookings/{_r16bk2id}", customer) if _r16bk2id else (0, {})
check("R16 rejected duplicate leaves booking B without a receipt",
      s == 200 and _r16b2.get("receiptNumber") is None and _r16b2.get("receiptStatus") is None
      and _r16b2.get("paymentStatus") == "awaiting_payment_confirmation", _r16b2)
s, _r16mp = call("POST", f"/bookings/{_r16bk2id}/mark-paid", customer, {"receiptNumber": _r16dup}) if _r16bk2id else (0, {})
check("R16 mark-paid with another record's receipt number -> 409 DUPLICATE_RECEIPT_NUMBER",
      s == 409 and "DUPLICATE_RECEIPT_NUMBER" in json.dumps(_r16mp), _r16mp)
s, _r16o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "place": "ديرب نجم", "useWalletCredit": False})
_r16oid = _r16o.get("id") if s in (200, 201) else None
# S4 (Ahmed's cross-method answer): strict rejection is inside the SAME
# payment method only — the same number under a DIFFERENT method is
# allowed, with a soft warning flag for the reviewer (the old R16
# global rule would have 409'd here).
s, _r16os = call("POST", f"/orders/{_r16oid}/receipt", customer, {"method": "instapay", "receiptNumber": _r16dup, "amount": float(_r16o.get("onlinePayableTotal") or 0)}) if _r16oid else (0, {})
check("S4 cross-method: same receipt number under a DIFFERENT method -> allowed (no rejection)",
      s in (200, 201) and _r16os.get("receiptStatus") == "pending", _r16os)
s, _r16pend0 = call("GET", "/payments/pending-receipts", admin)
_r16xrow = next((r for r in (_r16pend0 if isinstance(_r16pend0, list) else []) if r.get("orderId") == _r16oid), None)
check("S4 cross-method: pending row carries the soft warning flag",
      _r16xrow is not None and _r16xrow.get("crossMethodDuplicate") is True, _r16xrow)
# Reject the cross-method receipt so the order is free for its own
# number below (and the idempotent check sees exactly one _r16dup row).
s, _r16xrej = call("POST", f"/orders/{_r16oid}/reject-receipt", vendor, {"reason": "رقم ظهر مع وسيلة تانية — أرسل رقم إيصال إنستا باي الخاص بك", "reasonCode": "unclear"}) if _r16oid else (0, {})
check("S4 cross-method: vendor rejects the flagged receipt -> order back to awaiting",
      s in (200, 201) and _r16xrej.get("receiptStatus") == "rejected", _r16xrej)
s, _r16re = call("POST", f"/bookings/{_r16bk1id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r16dup, "amount": float(_r16bk1.get("totalPrice") or 0)}) if _r16bk1id else (0, {})
check("R16 same record + same number while pending -> idempotent success (still pending, same number)",
      s in (200, 201) and _r16re.get("receiptStatus") == "pending" and _r16re.get("receiptNumber") == _r16dup, _r16re)
s, _r16pend = call("GET", "/payments/pending-receipts", admin)
_r16rows = [r for r in (_r16pend if isinstance(_r16pend, list) else []) if r.get("receiptNumber") == _r16dup]
check("R16 idempotent re-submit created no second receipt row",
      s == 200 and len(_r16rows) == 1 and _r16rows[0].get("bookingId") == _r16bk1id, _r16rows)
s, _r16diff = call("POST", f"/bookings/{_r16bk1id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": f"R16-OTHER-{int(time.time())}", "amount": float(_r16bk1.get("totalPrice") or 0)}) if _r16bk1id else (0, {})
check("R16 same record + DIFFERENT number while pending -> 409 (R14 rule kept)",
      s == 409, _r16diff)
_r16orn = f"R16-ORD-{int(time.time())}"
s, _r16osub = call("POST", f"/orders/{_r16oid}/receipt", customer, {"method": "instapay", "receiptNumber": _r16orn, "amount": float(_r16o.get("onlinePayableTotal") or 0)}) if _r16oid else (0, {})
check("R16 order submits its own receipt -> pending",
      s in (200, 201) and _r16osub.get("receiptStatus") == "pending" and _r16osub.get("receiptNumber") == _r16orn, _r16osub)
s, _r16mine = call("GET", "/orders/mine", customer)
_r16mrow = next((r for r in (_r16mine if isinstance(_r16mine, list) else []) if r.get("id") == _r16oid), None)
check("R16 GET /orders/mine exposes pending receiptNumber + receiptStatus",
      s == 200 and _r16mrow is not None and _r16mrow.get("receiptNumber") == _r16orn
      and _r16mrow.get("receiptStatus") == "pending", _r16mrow)
s, _r16mineb = call("GET", "/bookings/mine", customer)
_r16mbrow = next((r for r in (_r16mineb if isinstance(_r16mineb, list) else []) if r.get("id") == _r16bk1id), None)
check("R16 GET /bookings/mine exposes pending receiptNumber + receiptStatus",
      s == 200 and _r16mbrow is not None and _r16mbrow.get("receiptNumber") == _r16dup
      and _r16mbrow.get("receiptStatus") == "pending", _r16mbrow)
s, _r16myo = call("GET", "/my-orders", customer)
_r16uyorow = next((r for r in (_r16myo if isinstance(_r16myo, list) else []) if r.get("id") == _r16oid), None)
_r16uybrow = next((r for r in (_r16myo if isinstance(_r16myo, list) else []) if r.get("id") == _r16bk1id), None)
check("R16 GET /my-orders exposes pending receiptNumber + receiptStatus (order + booking)",
      s == 200 and _r16uyorow is not None and _r16uyorow.get("receiptNumber") == _r16orn
      and _r16uyorow.get("receiptStatus") == "pending"
      and _r16uybrow is not None and _r16uybrow.get("receiptNumber") == _r16dup
      and _r16uybrow.get("receiptStatus") == "pending", (_r16uyorow, _r16uybrow))
s, _r16conf = call("POST", f"/bookings/{_r16bk1id}/confirm-receipt", _r14_field_owner) if _r16bk1id else (0, {})
check("R16 vendor confirms booking A receipt -> confirmed + paid",
      s in (200, 201) and _r16conf.get("status") == "confirmed"
      and _r16conf.get("paymentStatus") == "paid" and _r16conf.get("receiptStatus") == "confirmed", _r16conf)
s, _r16dup2 = call("POST", f"/bookings/{_r16bk2id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r16dup, "amount": float(_r16bk2.get("totalPrice") or 0)}) if _r16bk2id else (0, {})
check("R16 number of a CONFIRMED receipt still 409 for another booking",
      s == 409 and "DUPLICATE_RECEIPT_NUMBER" in json.dumps(_r16dup2), _r16dup2)
s, _r16oconf = call("POST", f"/orders/{_r16oid}/confirm-receipt", vendor) if _r16oid else (0, {})
check("R16 vendor confirms order receipt -> confirmed + paid",
      s in (200, 201) and _r16oconf.get("paymentStatus") == "paid"
      and _r16oconf.get("receiptStatus") == "confirmed", _r16oconf)
s, _r16pay = call("GET", "/payments/mine", customer)
_r16prow = next((r for r in (_r16pay if isinstance(_r16pay, list) else []) if r.get("id") == _r16bk1id), None)
_r16porow = next((r for r in (_r16pay if isinstance(_r16pay, list) else []) if r.get("id") == _r16oid), None)
check("R16 GET /payments/mine shows confirmed receiptNumber + receiptStatus (booking + order)",
      s == 200 and _r16prow is not None and _r16prow.get("receiptNumber") == _r16dup
      and _r16prow.get("receiptStatus") == "confirmed"
      and _r16porow is not None and _r16porow.get("receiptNumber") == _r16orn
      and _r16porow.get("receiptStatus") == "confirmed", (_r16prow, _r16porow))
# ===== FIX ROUND 16 — B16-B (R-12 delivery fees: stored == quoted == displayed) =====
# Repro pair from the R15 re-test: مطعم الشيف («وسط البلد») + سوبر ماركت
# الخير («وسط البلد — شارع النصر») — the UI shows «مشوار واحد» / 15, the
# old server rule called them FAR (exact area-string mismatch) and stored
# 15+15. The aligned rule (zone keywords, then normalised base area) must
# call them NEAR on BOTH quote endpoints, and order creation must store
# anchor 15 + joiner 0. Far pairs must still charge per leg, with the
# stored sum equal to the quoted total even when the FAR anchor was
# created first (creation-time leg reprice).
s, _f16_vendors = call("GET", "/vendors")
_f16_chef = next(v for v in _f16_vendors if "الشيف" in v["nameAr"])
_f16_kheir = next(v for v in _f16_vendors if "سوبر ماركت الخير" in v["nameAr"])
_f16_mob2 = next(v for v in _f16_vendors if "عالم الموبايلات" in v["nameAr"])
check("F16 R-12 seed areas are the repro pair (chef «وسط البلد», kheir «وسط البلد — شارع النصر»)",
      _f16_chef.get("area") == "وسط البلد" and _f16_kheir.get("area") == "وسط البلد — شارع النصر",
      (_f16_chef.get("area"), _f16_kheir.get("area")))
def _f16_first_product(vid):
    s, ps = call("GET", f"/vendors/{vid}/products")
    assert s == 200 and ps, f"f16 products {vid} -> {s} {ps}"
    in_stock = next((p for p in ps if float(p.get("stock", 0) or 0) > 0), None)
    if in_stock:
        return in_stock["id"]
    # Fixture age: thousands of earlier orders drained the seed stock
    # (chef 50+30) to zero. Restock the first product as owner so the
    # delivery-fee checks below test fees, not inventory exhaustion.
    pid = ps[0]["id"]
    rs, _rb = call("PATCH", f"/products/{pid}", admin, {"stock": 50})
    assert rs in (200, 201), f"f16 restock {pid} -> {rs} {_rb}"
    print(f"NOTE harness: restocked depleted fixture product {pid} to 50")
    return pid
_f16_chef_pid = _f16_first_product(_f16_chef["id"])
_f16_kheir_pid = _f16_first_product(_f16_kheir["id"])
_f16_mob2_pid = _f16_first_product(_f16_mob2["id"])
s, _f16_q_near = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_f16_chef["id"], _f16_kheir["id"]], "place": "ديرب نجم"})
check("F16 R-12 quote NEAR pair: singleTrip=true, totalFee=15 (was 30)",
      s in (200, 201) and _f16_q_near.get("singleTrip") is True and float(_f16_q_near.get("totalFee")) == 15
      and _f16_q_near.get("courierCount") == 1, _f16_q_near)
s, _f16_c_near = call("POST", "/delivery-fees/calculate", customer, {"vendorIds": [_f16_chef["id"], _f16_kheir["id"]], "place": "ديرب نجم"})
check("F16 R-12 /calculate agrees with /quote on the near pair (singleTrip, total 15, single-trip legs)",
      s in (200, 201) and _f16_c_near.get("singleTrip") is True and float(_f16_c_near.get("totalFee")) == 15
      and all(l.get("reason") == "single-trip" for l in _f16_c_near.get("legs") or []), _f16_c_near)
_f16_gn = f"f16-near-{int(time.time())}"
s, _f16_n1 = call("POST", "/orders", customer, {"vendorId": _f16_chef["id"], "items": [{"productId": _f16_chef_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم", "deliveryGroupId": _f16_gn})
s, _f16_n2 = call("POST", "/orders", customer, {"vendorId": _f16_kheir["id"], "items": [{"productId": _f16_kheir_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم", "deliveryGroupId": _f16_gn})
check("F16 R-12 near-group orders at creation: anchor 15, joiner 0 (stored total 15, not 30)",
      s in (200, 201) and float(_f16_n1.get("deliveryFee")) == 15 and float(_f16_n1.get("cashOnDeliveryFee")) == 15
      and float(_f16_n2.get("deliveryFee")) == 0 and float(_f16_n2.get("cashOnDeliveryFee")) == 0
      and _f16_n1.get("deliveryGroupId") == _f16_n2.get("deliveryGroupId"), (_f16_n1, _f16_n2))
s, _f16_n1r = call("GET", f"/orders/{_f16_n1['id']}", customer)
s, _f16_n2r = call("GET", f"/orders/{_f16_n2['id']}", customer)
check("F16 R-12 stored fees on re-read still sum to the quoted total (15 == quote totalFee)",
      s == 200 and float(_f16_n1r.get("deliveryFee")) + float(_f16_n2r.get("deliveryFee")) == float(_f16_q_near.get("totalFee")) == 15,
      (_f16_n1r.get("deliveryFee"), _f16_n2r.get("deliveryFee")))
s, _f16_q_far = call("POST", "/delivery-fees/quote", customer, {"vendorIds": [_f16_mob2["id"], _f16_chef["id"]], "place": "ديرب نجم"})
check("F16 far pair (بهنيا + وسط البلد): singleTrip=false, totalFee=50 (legs 35+15)",
      s in (200, 201) and _f16_q_far.get("singleTrip") is False and float(_f16_q_far.get("totalFee")) == 50
      and _f16_q_far.get("courierCount") == 2, _f16_q_far)
# Far anchor created FIRST: its creation-time fee is the customer-area fee
# (15) — the creation-time reprice must correct it to its own leg (35),
# so the stored sum equals the quoted total even in this order.
_f16_gf = f"f16-far-{int(time.time())}"
s, _f16_f1 = call("POST", "/orders", customer, {"vendorId": _f16_mob2["id"], "items": [{"productId": _f16_mob2_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم", "deliveryGroupId": _f16_gf})
s, _f16_f2 = call("POST", "/orders", customer, {"vendorId": _f16_chef["id"], "items": [{"productId": _f16_chef_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم", "deliveryGroupId": _f16_gf})
s, _f16_f1r = call("GET", f"/orders/{_f16_f1['id']}", customer)
s, _f16_f2r = call("GET", f"/orders/{_f16_f2['id']}", customer)
check("F16 far-group orders: far anchor repriced to its own leg 35 at creation, chef leg 15 (stored sum 50 == quote)",
      s == 200 and float(_f16_f1r.get("deliveryFee")) == 35 and float(_f16_f1r.get("cashOnDeliveryFee")) == 35
      and float(_f16_f2r.get("deliveryFee")) == 15 and float(_f16_f2r.get("cashOnDeliveryFee")) == 15
      and float(_f16_f1r.get("deliveryFee")) + float(_f16_f2r.get("deliveryFee")) == float(_f16_q_far.get("totalFee")), (_f16_f1r, _f16_f2r))
# ================= FIX ROUND 16 — NAMING / NOTIFICATIONS (R-33) =================
# B16-C. Re-test findings (RESULTS-LIVE-2026-11-28.md, RE-TEST ROUND 15):
# (1) GET /deliveries/pool carried NO customer field — enrichDelivery never
# loaded the order's user, so courier task rows showed «صاحب الطلب»;
# (2) courier-join notifications carried only {courierId, actionKind} — no
# name anywhere, so the bell showed the generic label «مسؤول توصيل» as
# the person; (3) an order + 3 bookings created ZERO owner notifications
# (order notified the vendor owner only, booking creation notified nobody,
# receipts notified the vendor owner only); (4) refund notifications
# already carry customerName — verified here, not regressed.
_r16_cust_tok, _r16_cust_uid, _ = _mk_email_user("r16cust", "عميل اختبار R16")
_r16_name = _pad_name("عميل اختبار R16")
s, _r16_addr = call("POST", "/addresses", _r16_cust_tok, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 2", "phone": "01000000003", "isDefault": True})
check("R16 named customer address created", s in (200, 201) and _r16_addr.get("id"), _r16_addr)
s, _r16_order = call("POST", "/orders", _r16_cust_tok, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
    "addressId": _r16_addr["id"], "deliveryType": "delivery",
    "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
})
check("R16 named customer order created", s in (200, 201) and _r16_order.get("id"), _r16_order)
_r16_oid = _r16_order.get("id")
if _r16_oid:
    s, _r16_anotes = call("GET", "/notifications", admin)
    _r16_on = next((n for n in _r16_anotes if n.get("type") == "order" and (n.get("data") or {}).get("orderId") == _r16_oid), None)
    check("R16 owner notification exists for a new order and names the customer (body + data)",
          _r16_on is not None and (_r16_on.get("data") or {}).get("customerName") == _r16_name
          and (_r16_on.get("data") or {}).get("customerId") == _r16_cust_uid
          and _r16_name in (_r16_on.get("bodyAr") or ""), _r16_on)
    s, _r16_vnotes = call("GET", "/notifications", vendor)
    _r16_von = next((n for n in _r16_vnotes if n.get("type") == "order" and (n.get("data") or {}).get("orderId") == _r16_oid), None)
    check("R16 vendor owner still notified of the new order (no regression)",
          _r16_von is not None and (_r16_von.get("data") or {}).get("customerName") == _r16_name, _r16_von)
    # Payment receipt: submit it, check the owner's bell, then confirm.
    _r16_rn = _r15_receipt()
    s, _r16_rc = call("POST", f"/orders/{_r16_oid}/receipt", _r16_cust_tok, {
        "method": _r16_order["paymentMethod"], "receiptNumber": _r16_rn,
        "amount": float(_r16_order.get("amountDueOnline") if _r16_order.get("amountDueOnline") is not None else _r16_order.get("total")),
    })
    check("R16 receipt submitted for the order", s in (200, 201), _r16_rc)
    if s in (200, 201):
        s, _r16_anotes2 = call("GET", "/notifications", admin)
        _r16_rn_not = next((n for n in _r16_anotes2 if n.get("type") == "payment" and (n.get("data") or {}).get("orderId") == _r16_oid), None)
        check("R16 owner notification exists for a payment receipt and names the customer (body + data)",
              _r16_rn_not is not None and (_r16_rn_not.get("data") or {}).get("customerName") == _r16_name
              and (_r16_rn_not.get("data") or {}).get("receiptNumber") == _r16_rn
              and _r16_name in (_r16_rn_not.get("bodyAr") or ""), _r16_rn_not)
    s, _r16_conf = call("POST", f"/orders/{_r16_oid}/confirm-payment", vendor)
    check("R16 vendor confirms the order payment", s in (200, 201) and _r16_conf.get("status") == "confirmed", _r16_conf)
    # Pool delivery: the confirmed order's job must carry the customer.
    s, _r16_pool = call("GET", "/deliveries/pool", admin)
    _r16_job = next((d for d in _r16_pool if d.get("orderId") == _r16_oid), None)
    check("R16 pool delivery carries customerName + customerId matching the order's customer",
          _r16_job is not None and _r16_job.get("customerName") == _r16_name
          and _r16_job.get("customerId") == _r16_cust_uid, _r16_job)
    s, _r16_vdel = call("GET", "/deliveries/vendor", vendor)
    _r16_vjob = next((d for d in _r16_vdel if d.get("orderId") == _r16_oid), None)
    check("R16 vendor delivery list carries the same customerName + customerId",
          _r16_vjob is not None and _r16_vjob.get("customerName") == _r16_name
          and _r16_vjob.get("customerId") == _r16_cust_uid, _r16_vjob)
    s, _r16_anotes3 = call("GET", "/notifications", admin)
    _r16_dn = next((n for n in _r16_anotes3 if n.get("type") == "delivery" and (n.get("data") or {}).get("orderId") == _r16_oid), None)
    check("R16 owner notification exists for the new delivery task and names the customer",
          _r16_dn is not None and (_r16_dn.get("data") or {}).get("customerName") == _r16_name
          and _r16_name in (_r16_dn.get("bodyAr") or ""), _r16_dn)
# Booking: named customer books the no-matrix hall (winter Thursday 12:00 —
# the R15 hall cases booked other slots and were deleted, so this is free).
if _r15_hall:
    s, _r16_bk = call("POST", "/bookings", _r16_cust_tok,
                      {"resourceId": _r15_hall["id"], "date": _R14_WINTER_THU.isoformat(), "startTime": "12:00",
                       "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    check("R16 named customer books the hall", s in (200, 201) and _r16_bk.get("id"), _r16_bk)
    _r16_bkid = _r16_bk.get("id")
    if _r16_bkid:
        s, _r16_anotes4 = call("GET", "/notifications", admin)
        _r16_bn = next((n for n in _r16_anotes4 if n.get("type") == "booking" and (n.get("data") or {}).get("bookingId") == _r16_bkid), None)
        check("R16 owner notification exists for a new booking and names the customer (body + data)",
              _r16_bn is not None and (_r16_bn.get("data") or {}).get("customerName") == _r16_name
              and (_r16_bn.get("data") or {}).get("customerId") == _r16_cust_uid
              and _r16_name in (_r16_bn.get("bodyAr") or ""), _r16_bn)
        s, _r16_bconf = pay_booking(_r16_bk, hsv_owner, _r16_cust_tok)
        check("R16 hall owner confirms the booking (cleanup)", s in (200, 201) and _r16_bconf.get("status") == "confirmed", _r16_bconf)
# Courier-join: both entry points (register + join-request) must name the applicant.
_r16_cour_tok, _r16_cour_uid, _ = _mk_email_user("r16cour", "مندوب اختبار R16")
s, _r16_creg = call("POST", "/couriers/register", _r16_cour_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("R16 fresh courier registered", s in (200, 201) and _r16_creg.get("id"), _r16_creg)
if _r16_creg.get("id"):
    s, _r16_anotes5 = call("GET", "/notifications", admin)
    _r16_cn = next((n for n in _r16_anotes5 if n.get("type") == "courier" and (n.get("data") or {}).get("courierId") == _r16_creg["id"]), None)
    check("R16 courier-join notification data carries the applicant name + userId (body too)",
          _r16_cn is not None and (_r16_cn.get("data") or {}).get("customerName") == _pad_name("مندوب اختبار R16")
          and (_r16_cn.get("data") or {}).get("userId") == _r16_cour_uid
          and _pad_name("مندوب اختبار R16") in (_r16_cn.get("bodyAr") or ""), _r16_cn)
_r16_cour2_tok, _r16_cour2_uid, _ = _mk_email_user("r16cour2", "مندوب طلب انضمام R16")
s, _r16_cjr = call("POST", "/couriers/join-request", _r16_cour2_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("R16 courier join-request submitted", s in (200, 201) and _r16_cjr.get("id"), _r16_cjr)
if _r16_cjr.get("id"):
    s, _r16_anotes6 = call("GET", "/notifications", admin)
    _r16_cn2 = next((n for n in _r16_anotes6 if n.get("type") == "courier" and (n.get("data") or {}).get("courierId") == _r16_cjr["id"]), None)
    check("R16 join-request notification data carries the applicant name + userId (body too)",
          _r16_cn2 is not None and (_r16_cn2.get("data") or {}).get("customerName") == _pad_name("مندوب طلب انضمام R16")
          and (_r16_cn2.get("data") or {}).get("userId") == _r16_cour2_uid
          and _pad_name("مندوب طلب انضمام R16") in (_r16_cn2.get("bodyAr") or ""), _r16_cn2)
# Refund: cancelling the paid R16 order must create a refund request whose
# owner notification still carries the customer name (no regression).
if _r16_oid:
    s, _r16_cancel = call("POST", f"/orders/{_r16_oid}/cancel", _r16_cust_tok, {"reason": "اختبار R16 — إلغاء بعد الدفع"})
    check("R16 paid order cancelled (refund path)", s in (200, 201), _r16_cancel)
    s, _r16_anotes7 = call("GET", "/notifications", admin)
    _r16_rf = next((n for n in _r16_anotes7 if n.get("type") == "refund" and (n.get("data") or {}).get("customerId") == _r16_cust_uid), None)
    check("R16 refund notification data still carries customerName (no regression)",
          _r16_rf is not None and (_r16_rf.get("data") or {}).get("customerName") == _r16_name
          and _r16_name in (_r16_rf.get("bodyAr") or ""), _r16_rf)

# ===== FIX ROUND 17 — owner user-delete + plan-delete controls =====
# (live re-check round 16: the owner panel had NO way to delete a user
# or a plan — stray plan «باقة الملاعب والرياضة — 601 ج.م» and test
# accounts r14-r1-417887 / r16-cust1 / r16-courier1 could not be removed)
_R17_PRICE = 700 + (int(time.time()) % 89)  # unique per run: 700-788

# --- R17 user delete: plain user, 200 + summary + counts + audit + gone ---
_r17_tok, _r17_uid, _r17_mail = _mk_email_user("r17plain", "مستخدم حذف R17")
expect403("R17 customer cannot delete a user", "DELETE", f"/admin/users/{_r17_uid}", mail_token)
s, _r17_del = delete_user_previewed(_r17_uid, admin)
check("R17 owner deletes a plain user (summary + counts)", s == 200 and _r17_del.get("deleted") is True
      and _r17_del.get("email") == _r17_mail and isinstance(_r17_del.get("counts"), dict)
      and _r17_del.get("counts", {}).get("users") == 1, _r17_del)
s, _r17_det = call("GET", f"/admin/users/{_r17_uid}/details", admin)
check("R17 deleted user is gone from the directory", s == 404, f"got {s}")
s, _r17_login = call("POST", "/auth/login-email", body={"email": _r17_mail, "password": FIXTURE_PW})
check("R17 deleted user can no longer log in", s == 401, f"got {s}")
s, _r17_audit = call("GET", "/admin/audit-log", admin)
_r17_arow = next((a for a in (_r17_audit if isinstance(_r17_audit, list) else []) if a.get("action") == "user.deleted" and a.get("resourceId") == _r17_uid), None) if s == 200 else None
check("R17 user.deleted audit row carries id + name, email redacted on read", _r17_arow is not None and (_r17_arow.get("details") or {}).get("email") == "[redacted]" and _r17_mail not in str(_r17_arow) and _r17_arow.get("resourceName") == _pad_name("مستخدم حذف R17"), _r17_arow)

# --- R17 user delete: a suspended account deletes fine (live r16-courier1 case) ---
_r17s_tok, _r17s_uid, _r17s_mail = _mk_email_user("r17susp", "مستخدم موقوف R17")
s, _b = call("PATCH", f"/admin/users/{_r17s_uid}/status", admin, {"status": "suspended"})
check("R17 scratch user suspended first", s == 200 and _b.get("status") == "suspended", _b)
s, _b = delete_user_previewed(_r17s_uid, admin)
check("R17 owner deletes a suspended account", s == 200 and _b.get("deleted") is True, _b)

# --- R17 user-delete guards: unknown user 404, owner self-delete 403 ---
s, _b = call("DELETE", "/admin/users/00000000-0000-0000-0000-000000000000", admin, {"confirmText": "احذف", "previewHash": "0" * 64})
check("R17 unknown user delete is 404", s == 404, f"got {s}")
s, _b = call("DELETE", f"/admin/users/{admin_id}", admin, {"confirmText": "احذف", "previewHash": "0" * 64})
check("R17 owner self-delete is 403", s == 403, f"got {s}: {str(_b)[:120]}")

# --- R17 user delete: user with a cancelled PAID order (live case:
# r14-r1-417887 had 3 cancelled orders). Gap 2026-12-17: his own
# UNSETTLED refund now blocks the delete (409 UNSETTLED_OWN_REFUND —
# deleting used to silently destroy the pending refund); once the
# refund is settled the delete cascades as before. ---
_r17c_tok, _r17c_uid, _r17c_mail = _mk_email_user("r17cx", "مستخدم طلب ملغي R17")
s, _r17c_ord = call("POST", "/orders", _r17c_tok, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
check("R17 cancelled-order user order created", s in (200, 201) and _r17c_ord.get("id"), _r17c_ord)
_r17c_oid = _r17c_ord["id"]
s, _b = pay_order(_r17c_ord, vendor, _r17c_tok)
check("R17 cancelled-order user order paid (receipt + confirm)", s in (200, 201), _b)
s, _r17c_cx = call("POST", f"/orders/{_r17c_oid}/cancel", _r17c_tok, {"reason": "اختبار R17 — إلغاء بعد الدفع"})
check("R17 paid order cancelled", s in (200, 201) and _r17c_cx.get("status") == "cancelled", _r17c_cx)
_r17c_refid = (_r17c_cx.get("refund") or {}).get("refundRequestId")
check("R17 cancelled paid order created a refund request", _r17c_refid is not None, _r17c_cx.get("refund"))
s, _r17c_del = delete_user_previewed(_r17c_uid, admin)
check("R17 delete with an unsettled own refund is 409 UNSETTLED_OWN_REFUND",
      s == 409 and _r17c_del.get("code") == "UNSETTLED_OWN_REFUND", _r17c_del)
s, _b = call("GET", f"/orders/{_r17c_oid}", admin)
check("R17 refused delete leaves the cancelled order in place", s == 200, f"got {s}")
check("R17 refused delete leaves the refund row in place",
      psql(f"SELECT COUNT(*) FROM refund_requests WHERE \"userId\"='{_r17c_uid}'").strip() == "1")
check("R17 no wallet ledger rows for the refused-delete user",
      psql(f"SELECT COUNT(*) FROM wallet_ledger WHERE \"userId\"='{_r17c_uid}'").strip() == "0")
s, _b = call("POST", f"/refunds/{_r17c_refid}/reject", admin, {"reason": "اختبار R17 — رفض لتمكين الحذف"})
check("R17 own pending refund rejected (settled)", s in (200, 201), _b)
s, _r17c_del = delete_user_previewed(_r17c_uid, admin)
check("R17 owner deletes the user once the refund is settled", s == 200 and _r17c_del.get("deleted") is True
      and _r17c_del.get("counts", {}).get("orders", 0) >= 1
      and _r17c_del.get("counts", {}).get("refundRequests", 0) >= 1, _r17c_del)
s, _b = call("GET", f"/orders/{_r17c_oid}", admin)
check("R17 cancelled order is gone with its user", s == 404, f"got {s}")
check("R17 no refund rows survive for the deleted user",
      psql(f"SELECT COUNT(*) FROM refund_requests WHERE \"userId\"='{_r17c_uid}'").strip() == "0")

# --- R17 user delete: wallet ledger rows go with the account (psql
# fixture — the same pattern the G2 employee-activity check uses).
# Gap 2026-12-17: a NON-ZERO balance blocks the delete first (409
# WALLET_BALANCE_NOT_ZERO — the balance must never silently vanish);
# at zero the delete cascades over the ledger rows as before. ---
_r17w_tok, _r17w_uid, _r17w_mail = _mk_email_user("r17wal", "مستخدم محفظة R17")
psql(f"INSERT INTO wallet_ledger (\"id\", \"userId\", \"vendorId\", \"kind\", \"amount\", \"balanceAfter\", \"createdAt\") "
     f"VALUES (gen_random_uuid(), '{_r17w_uid}', '{rest['id']}', 'refund_credit', 50, 50, NOW());")
check("R17 wallet fixture row exists before the delete",
      psql(f"SELECT COUNT(*) FROM wallet_ledger WHERE \"userId\"='{_r17w_uid}'").strip() == "1")
s, _r17w_del = delete_user_previewed(_r17w_uid, admin)
check("R17 delete with a wallet balance is 409 WALLET_BALANCE_NOT_ZERO",
      s == 409 and _r17w_del.get("code") == "WALLET_BALANCE_NOT_ZERO", _r17w_del)
check("R17 refused delete leaves the wallet ledger row in place",
      psql(f"SELECT COUNT(*) FROM wallet_ledger WHERE \"userId\"='{_r17w_uid}'").strip() == "1")
# Zero the balance (the fixture's own spend row), then delete.
psql(f"INSERT INTO wallet_ledger (\"id\", \"userId\", \"vendorId\", \"kind\", \"amount\", \"balanceAfter\", \"createdAt\") "
     f"VALUES (gen_random_uuid(), '{_r17w_uid}', '{rest['id']}', 'wallet_spend', -50, 0, NOW());")
s, _r17w_del = delete_user_previewed(_r17w_uid, admin)
check("R17 owner deletes the wallet user once the balance is zero", s == 200 and _r17w_del.get("deleted") is True
      and _r17w_del.get("counts", {}).get("walletLedger", 0) >= 2, _r17w_del)
check("R17 wallet ledger rows are gone with their user",
      psql(f"SELECT COUNT(*) FROM wallet_ledger WHERE \"userId\"='{_r17w_uid}'").strip() == "0")

# --- R17 user delete: merchant with a LIVE order from another customer -> 409 ---
_r17m_tok, _r17m_uid, _r17m_mail = _mk_email_user("r17merch", "تاجر طلب حي R17")
s, _r17m_v = call("POST", "/vendors", _r17m_tok, {"nameAr": "نشاط حذف R17 — طلب حي", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R17 scratch merchant vendor created", s in (200, 201) and _r17m_v.get("id"), _r17m_v)
_r17m_vid = _r17m_v["id"]
s, _b = call("PATCH", f"/vendors/{_r17m_vid}/status", admin, {"status": "approved"})
check("R17 scratch merchant vendor approved", s == 200 and _b.get("status") == "approved", _b)
# «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر ده
# معتمَد باشتراك ولم يدفع بعد — المالك يسمح له بالنشر الأول
# عشان اختبار الحذف ينشئ منتجه وطلبه الحي.
s, _r17m_allow = call("POST", f"/subscriptions/vendor/{_r17m_vid}/grant-trial", admin, {"days": 365})
check("R17 pay-first: owner allows first listing", s in (200, 201) and _r17m_allow.get("powersOn") is True, _r17m_allow)
s, _r17m_p = call("POST", f"/vendors/{_r17m_vid}/products", _r17m_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج حذف R17", "categoryId": _REST_CAT["id"], "price": 40, "stock": 5})
check("R17 product on scratch merchant vendor", s in (200, 201) and _r17m_p.get("id"), _r17m_p)
s, _r17m_o = call("POST", "/orders", customer, {"vendorId": _r17m_vid, "items": [{"productId": _r17m_p["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "useWalletCredit": False})
check("R17 live order from another customer created", s in (200, 201) and _r17m_o.get("id"), _r17m_o)
_r17m_oid = _r17m_o["id"]
s, _b = delete_user_previewed(_r17m_uid, admin)
check("R17 merchant with a live order from another customer is 409", s == 409 and "طلب نشط من عملاء تانيين" in str(_b.get("message", "")), f"got {s}: {str(_b)[:160]}")
s, _b = call("GET", f"/vendors/{_r17m_vid}")
check("R17 refused delete leaves the business untouched", s == 200 and _b.get("id") == _r17m_vid, f"got {s}")
s, _b = call("POST", f"/orders/{_r17m_oid}/cancel", customer, {"reason": "اختبار R17 — إلغاء الطلب الحي"})
check("R17 live order cancelled", s in (200, 201) and _b.get("status") == "cancelled", _b)
s, _r17m_del = delete_user_previewed(_r17m_uid, admin)
check("R17 merchant deletes once the order is cancelled", s == 200 and _r17m_del.get("deleted") is True
      and _r17m_del.get("counts", {}).get("vendors", 0) == 1
      and _r17m_del.get("counts", {}).get("orders", 0) >= 1, _r17m_del)
s, _b = call("GET", f"/vendors/{_r17m_vid}")
check("R17 deleted merchant's business is gone with him", s == 404, f"got {s}")

# --- R17 user delete: merchant with an UNSETTLED refund from another customer -> 409 ---
_r17r_tok, _r17r_uid, _r17r_mail = _mk_email_user("r17ref", "تاجر استرداد R17")
s, _r17r_v = call("POST", "/vendors", _r17r_tok, {"nameAr": "نشاط حذف R17 — استرداد", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "paymentDetails": {"wallets": {"vodafone": "01009998877"}}, "lat": 30.751545, "lng": 31.457491})
check("R17 refund-test vendor created", s in (200, 201) and _r17r_v.get("id"), _r17r_v)
_r17r_vid = _r17r_v["id"]
s, _b = call("PATCH", f"/vendors/{_r17r_vid}/status", admin, {"status": "approved"})
check("R17 refund-test vendor approved", s == 200 and _b.get("status") == "approved", _b)
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي ده
# معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر عشان
# سيناريو الحذف/الاسترداد يكمل (نفس نمط F15/R17 أعلاه).
s, _b = call("POST", f"/subscriptions/vendor/{_r17r_vid}/grant-trial", admin, {"days": 365})
check("R17 refund-test vendor first-listing allowance", s in (200, 201), _b)
s, _r17r_p = call("POST", f"/vendors/{_r17r_vid}/products", _r17r_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج استرداد R17", "categoryId": _REST_CAT["id"], "price": 60, "stock": 5})
check("R17 product on refund-test vendor", s in (200, 201) and _r17r_p.get("id"), _r17r_p)
s, _r17r_login = call("POST", "/auth/login-email", body={"email": _r17r_mail, "password": FIXTURE_PW})
check("R17 merchant re-login after approval (fresh vendor role)", s in (200, 201) and _r17r_login.get("token"), _r17r_login)
_r17r_vtok = _r17r_login["token"]
_r17q_tok, _r17q_uid, _r17q_mail = _mk_email_user("r17refc", "عميل استرداد R17")
s, _r17r_o = call("POST", "/orders", _r17q_tok, {"vendorId": _r17r_vid, "items": [{"productId": _r17r_p["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
check("R17 refund-test order created", s in (200, 201) and _r17r_o.get("id"), _r17r_o)
_r17r_oid = _r17r_o["id"]
s, _b = pay_order(_r17r_o, _r17r_vtok, _r17q_tok)
check("R17 refund-test order paid", s in (200, 201), _b)
s, _r17r_cx = call("POST", f"/orders/{_r17r_oid}/cancel", _r17q_tok, {"reason": "اختبار R17 — إلغاء بعد الدفع"})
check("R17 refund-test paid order cancelled", s in (200, 201) and _r17r_cx.get("status") == "cancelled", _r17r_cx)
_r17r_refid = (_r17r_cx.get("refund") or {}).get("refundRequestId")
check("R17 cancelled paid order left a pending refund", _r17r_refid is not None, _r17r_cx.get("refund"))
s, _b = delete_user_previewed(_r17r_uid, admin)
check("R17 merchant with an unsettled refund is 409", s == 409 and "طلب استرداد لم يُحسم من عملاء تانيين" in str(_b.get("message", "")), f"got {s}: {str(_b)[:160]}")
s, _b = call("POST", f"/refunds/{_r17r_refid}/reject", admin, {"reason": "اختبار R17 — رفض لتمكين الحذف"})
check("R17 pending refund rejected", s in (200, 201), _b)
s, _b = delete_user_previewed(_r17r_uid, admin)
check("R17 merchant deletes once the refund is settled", s == 200 and _b.get("deleted") is True, _b)
check("R17 rejected refund row is gone with the vendor",
      psql(f"SELECT COUNT(*) FROM refund_requests WHERE \"vendorId\"='{_r17r_vid}'").strip() == "0")

# --- R17 plan delete: no subscribers -> 200 + audit; unknown -> 404; non-owner -> 403 ---
s, _r17_plans0 = call("GET", "/subscriptions/plans", admin)
for _lp in (_r17_plans0 if isinstance(_r17_plans0, list) else []):
    if _lp.get("nameAr") in ("باقة حذف R17 — بلا مشتركين", "باقة حذف R17 — مشترك"):
        call("DELETE", f"/subscriptions/plans/{_lp['id']}", admin)
s, _r17p1 = call("POST", "/subscriptions/plans", admin, {"nameAr": "باقة حذف R17 — بلا مشتركين", "priceMonthly": _R17_PRICE, "features": {"category": "sports"}})
check("R17 scratch plan created", s in (200, 201) and _r17p1.get("id"), _r17p1)
_r17p1_id = _r17p1["id"]
expect403("R17 customer cannot delete a plan", "DELETE", f"/subscriptions/plans/{_r17p1_id}", mail_token)
s, _b = call("DELETE", f"/subscriptions/plans/{_r17p1_id}", admin)
check("R17 owner deletes a plan with no subscribers", s == 200 and _b.get("deleted") is True and _b.get("planId") == _r17p1_id, _b)
s, _r17_plans = call("GET", "/subscriptions/plans", admin)
check("R17 deleted plan is gone from the plans list", s == 200 and not any(p.get("id") == _r17p1_id for p in _r17_plans), _r17_plans)
s, _r17_audit2 = call("GET", "/admin/audit-log", admin)
_r17_prow = next((a for a in (_r17_audit2 if isinstance(_r17_audit2, list) else []) if a.get("action") == "plan.deleted" and a.get("resourceId") == _r17p1_id), None) if s == 200 else None
check("R17 plan.deleted audit row recorded", _r17_prow is not None and _r17_prow.get("resourceName") == "باقة حذف R17 — بلا مشتركين", _r17_prow)
s, _b = call("DELETE", "/subscriptions/plans/00000000-0000-0000-0000-000000000000", admin)
check("R17 unknown plan delete is 404", s == 404, f"got {s}")

# --- R17 plan delete: plan WITH a subscriber -> 409, then 200 after the vendor goes ---
s, _r17p2 = call("POST", "/subscriptions/plans", admin, {"nameAr": "باقة حذف R17 — مشترك", "priceMonthly": _R17_PRICE + 1, "categoryId": _SPORT_CAT["id"], "features": {"category": "sports"}})
check("R17 second scratch plan created", s in (200, 201) and _r17p2.get("id"), _r17p2)
_r17p2_id = _r17p2["id"]
_r17v_tok, _r17v_uid, _r17v_mail = _mk_email_user("r17plan", "صاحب باقة R17")
s, _r17v = call("POST", "/vendors", _r17v_tok, {"nameAr": "نشاط باقة R17", "categoryId": _SPORT_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R17 plan-test vendor created", s in (200, 201) and _r17v.get("id"), _r17v)
_r17v_vid = _r17v["id"]
s, _b = call("PATCH", f"/vendors/{_r17v_vid}/status", admin, {"status": "approved"})
check("R17 plan-test vendor approved", s == 200 and _b.get("status") == "approved", _b)
# The plan binding below is what R17 tests, so set 0% first; then the
# D-8 gate is gone (Ahmed 2026-12-09: the model is open for every
# vendor) — commission 10% on a booking-only vendor stores fine now.
s, _r17_terms = call("PATCH", f"/vendors/{_r17v_vid}/terms", admin, {"commissionPercent": 0, "amountMonthly": _R17_PRICE + 1})
check("R17 plan-test vendor terms set", s == 200 and _r17_terms.get("subscription", {}).get("status") == "active", _r17_terms)
s, _r17_gate = call("PATCH", f"/vendors/{_r17v_vid}/terms", admin, {"commissionPercent": 10})
check("R17 commission 10% on the booking-only vendor -> 200 (D-8 gate removed, Ahmed 2026-12-09)", s == 200, _r17_gate)
s, _r17_gv = call("GET", f"/vendors/{_r17v_vid}", admin)
check("R17 commission 10% stored on the booking-only vendor", s == 200 and float(_r17_gv.get("commissionPercent") or 0) == 10, _r17_gv)
s, _r17_vsub = call("GET", f"/subscriptions/vendor/{_r17v_vid}", admin)
check("R17 subscription is bound to the scratch plan", s == 200 and _r17_vsub.get("planId") == _r17p2_id, _r17_vsub)
s, _b = call("DELETE", f"/subscriptions/plans/{_r17p2_id}", admin)
check("R17 plan with a subscriber is 409", s == 409 and "اشتراك — انقل الاشتراكات دي أو شيلها الأول" in str(_b.get("message", "")), f"got {s}: {str(_b)[:160]}")
s, _b = call("DELETE", f"/vendors/{_r17v_vid}", admin)
check("R17 plan-test vendor deleted (subscription goes with it)", s == 200 and _b.get("deleted") is True, _b)
s, _b = call("DELETE", f"/subscriptions/plans/{_r17p2_id}", admin)
check("R17 plan deletes once its subscriber is gone", s == 200 and _b.get("deleted") is True, _b)
s, _b = delete_user_previewed(_r17v_uid, admin)
check("R17 plan-test user cleaned up", s == 200 and _b.get("deleted") is True, _b)

# --- Round 18 (B-01..B-08) ---
# B-01: vendor_approval notification enrichment (applicant name + ids).
_r18b_tok, _r18b_uid, _r18b_mail = _mk_email_user("r18b", "اسم اختبار B01")
psql(f"UPDATE users SET \"fullName\" = '  اسم اختبار B01  ' WHERE id = '{_r18b_uid}';")
s, _r18b_v = call("POST", "/vendors", _r18b_tok, {"nameAr": "نشاط اختبار B01", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "lat": 30.751545, "lng": 31.457491})
check("R18 B-01 join request created", s in (200, 201) and _r18b_v.get("status") == "pending", _r18b_v)
s, _r18b_notes = call("GET", "/notifications?limit=100", admin)
_r18b_row = next((n for n in _r18b_notes if (n.get("data") or {}).get("vendorId") == _r18b_v["id"] and (n.get("data") or {}).get("actionKind") == "vendor_approval"), None)
check("R18 B-01 vendor_approval carries trimmed customerName + userId + ownerId, bodyAr names the applicant",
      s == 200 and _r18b_row is not None
      and (_r18b_row.get("data") or {}).get("customerName") == "اسم اختبار B01"
      and (_r18b_row.get("data") or {}).get("userId") == _r18b_uid
      and (_r18b_row.get("data") or {}).get("ownerId") == _r18b_uid
      and "اسم اختبار B01" in (_r18b_row.get("bodyAr") or ""), _r18b_row)

# B-01 regression + B-03 courier: one fresh courier serves both.
_r18c_tok, _r18c_uid, _r18c_mail = _mk_email_user("r18cour", "مندوب اختبار R18")
s, _r18c_reg = call("POST", "/couriers/register", _r18c_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
check("R18 B-01/B-03 setup: courier registered pending", s in (200, 201) and _r18c_reg.get("status") == "pending_approval", _r18c_reg)
_r18c_id = _r18c_reg["id"]
s, _r18c_notes = call("GET", "/notifications?limit=100", admin)
_r18c_row = next((n for n in _r18c_notes if (n.get("data") or {}).get("courierId") == _r18c_id and (n.get("data") or {}).get("actionKind") == "courier_approval"), None)
check("R18 B-01 regression: courier-join notification still carries customerName",
      s == 200 and _r18c_row is not None and (_r18c_row.get("data") or {}).get("customerName") == _pad_name("مندوب اختبار R18"), _r18c_row)

# B-02: vendor payments endpoint. Dedicated vendor with exact-price products.
_r18v_tok, _r18v_uid, _r18v_mail = _mk_email_user("r18vend", "صاحب نشاط R18")
s, _r18v = call("POST", "/vendors", _r18v_tok, {"nameAr": "نشاط اختبار R18", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "lat": 30.751545, "lng": 31.457491})
_r18v_id = _r18v["id"]
s, _r18v_appr = call("POST", f"/vendors/{_r18v_id}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
check("R18 B-02 setup: vendor approved", s in (200, 201) and (_r18v_appr.get("vendor") or {}).get("status") == "approved", _r18v_appr)
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي ده
# معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر عشان
# سيناريو مدفوعات التاجر يكمل (نفس نمط F15/R17/R18 أعلاه).
s, _b = call("POST", f"/subscriptions/vendor/{_r18v_id}/grant-trial", admin, {"days": 365})
check("R18 B-02 vendor first-listing allowance", s in (200, 201), _b)
# R35 (D-48) — the fresh vendor has no registered payment details, so
# the 50 EGP order below would 400. Register the owner's wallet first.
s, _r18v_pd = call("PATCH", f"/vendors/{_r18v_id}/payment-details", _r18v_tok,
                   {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
assert s == 200, f"R18 vendor payment-details -> {s} {_r18v_pd}"
def _r18_prod(name, price, kind="product"):
    s, p = call("POST", f"/vendors/{_r18v_id}/products", _r18v_tok, {"description": "وصف منتج اختبار", "nameAr": name, "categoryId": _REST_CAT["id"], "price": price, "stock": 50, "kind": kind})
    assert s in (200, 201), f"r18 product {name} -> {s} {p}"
    return p
_r18p50 = _r18_prod("منتج R18 خمسون", 50)
_r18p30 = _r18_prod("منتج R18 ثلاثون", 30)
_r18p100 = _r18_prod("خدمة R18 مئة", 100, kind="service")  # service booking refuses kind=product
_r18p200 = _r18_prod("منتج R18 مئتان", 200)
s, _r18o50 = call("POST", "/orders", customer, {"vendorId": _r18v_id, "items": [{"productId": _r18p50["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
assert s in (200, 201), f"r18 order 50 -> {s} {_r18o50}"
s, _r18o50c = pay_order(_r18o50, _r18v_tok, customer)
check("R18 B-02 setup: 50 EGP order paid", s in (200, 201) and _r18o50c.get("paymentStatus") == "paid", _r18o50c)
s, _r18b100 = call("POST", "/bookings/service", customer, {"vendorId": _r18v_id, "productId": _r18p100["id"], "date": FIELD_DATE, "timeSlot": "morning", "paymentMethod": "vodafone_cash"})
assert s in (200, 201), f"r18 service booking -> {s} {_r18b100}"
s, _r18b100c = pay_booking(_r18b100, _r18v_tok, customer)
check("R18 B-02 setup: 100 EGP service booking paid", s in (200, 201) and _r18b100c.get("paymentStatus") == "paid", _r18b100c)
s, _r18vp = call("GET", f"/payments/vendor?vendorId={_r18v_id}", _r18v_tok)
_r18vp_rows = _r18vp if isinstance(_r18vp, list) else []
check("R18 B-02 vendor payments: 2 rows, amounts 50 + 100, customerName on both, newest first",
      s == 200 and len(_r18vp_rows) == 2
      and sorted([float(r.get("amount")) for r in _r18vp_rows]) == [50.0, 100.0]
      and all(r.get("customerName") for r in _r18vp_rows)
      and str(_r18vp_rows[0].get("date")) >= str(_r18vp_rows[1].get("date")), _r18vp_rows)
_r18vp_ord = next((r for r in _r18vp_rows if r.get("kind") == "order"), None)
check("R18 B-02 order row carries receiptNumber + confirmed receiptStatus",
      _r18vp_ord is not None and _r18vp_ord.get("receiptNumber") and _r18vp_ord.get("receiptStatus") == "confirmed", _r18vp_ord)
expect403("R18 B-02 other vendor owner -> 403", "GET", f"/payments/vendor?vendorId={_r18v_id}", vendor)
s, _r18vp_adm = call("GET", f"/payments/vendor?vendorId={_r18v_id}", admin)
check("R18 B-02 owner reads any vendor", s == 200 and len(_r18vp_adm) == 2, _r18vp_adm)
s, _r18vp_404 = call("GET", "/payments/vendor?vendorId=00000000-0000-0000-0000-000000000000", admin)
check("R18 B-02 unknown vendorId -> 404", s == 404, _r18vp_404)
s, _r18vp_400 = call("GET", "/payments/vendor", admin)
check("R18 B-02 missing vendorId -> 400", s == 400, _r18vp_400)
_r18e_tok, _r18e_uid, _r18e_mail = _mk_email_user("r18empty", "صاحب نشاط فارغ R18")
s, _r18e_v = call("POST", "/vendors", _r18e_tok, {"nameAr": "نشاط اختبار R18 فارغ", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345681", "lat": 30.751545, "lng": 31.457491})
s, _r18e_a = call("POST", f"/vendors/{_r18e_v['id']}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
s, _r18e_p = call("GET", f"/payments/vendor?vendorId={_r18e_v['id']}", _r18e_tok)
check("R18 B-02 vendor with no paid rows -> 200 []", s == 200 and _r18e_p == [], _r18e_p)
s, _r18mine = call("GET", "/payments/mine", customer)
check("R18 B-02 regression: /payments/mine still only the caller's own rows (incl. the R18 order, no customerName key)",
      s == 200 and any(r.get("code") == _r18o50.get("orderNumber") for r in _r18mine)
      and all("customerName" not in r for r in _r18mine), f"rows={len(_r18mine)}")

# B-03: courier suspend / unsuspend.
s, _r18c_appr = call("PATCH", f"/couriers/{_r18c_id}/approve", admin)
check("R18 B-03 approve courier", s == 200 and _r18c_appr.get("status") == "approved", _r18c_appr)
s, _r18c_me = call("GET", "/auth/me", _r18c_tok)
check("R18 B-03 regression: approve promotes role to courier", s == 200 and _r18c_me.get("role") == "courier", _r18c_me)
s, _r18c_n1 = call("GET", "/notifications", _r18c_tok)
check("R18 B-03 regression: approve notifies exactly once",
      s == 200 and len([n for n in _r18c_n1 if n.get("titleAr") == "تم اعتماد حساب التوصيل"]) == 1, f"notes={len(_r18c_n1)}")
s, _r18c_susp = call("PATCH", f"/couriers/{_r18c_id}/suspend", admin)
check("R18 B-03 suspend -> 200 suspended", s == 200 and _r18c_susp.get("status") == "suspended", _r18c_susp)
s, _r18c_audit = call("GET", "/admin/audit-log", admin)
check("R18 B-03 audit row courier.suspended exists",
      s == 200 and any(x.get("action") == "courier.suspended" for x in _r18c_audit), f"entries={len(_r18c_audit)}")
s, _r18c_n2 = call("GET", "/notifications", _r18c_tok)
check("R18 B-03 courier receives the suspend notification",
      s == 200 and any("تم إيقاف" in (n.get("titleAr") or "") for n in _r18c_n2), _r18c_n2)
s, _r18c_free = call("GET", "/deliveries/available-couriers", admin)
check("R18 B-03 suspended courier excluded from available-couriers",
      s == 200 and all(c.get("id") != _r18c_id for c in _r18c_free), f"free={len(_r18c_free)}")
s, _r18c_loc = call("POST", "/couriers/me/location", _r18c_tok, {"lat": 30.75, "lng": 31.45})
check("R18 B-03 suspended courier location -> 403", s == 403, _r18c_loc)
s, _r18c_s2 = call("PATCH", f"/couriers/{_r18c_id}/suspend", admin)
check("R18 B-03 second suspend -> 409", s == 409, _r18c_s2)
_r18p_tok, _r18p_uid, _r18p_mail = _mk_email_user("r18pend", "مندوب معلق R18")
s, _r18p_reg = call("POST", "/couriers/register", _r18p_tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
s, _r18p_s = call("PATCH", f"/couriers/{_r18p_reg['id']}/suspend", admin)
check("R18 B-03 suspend a pending courier -> 409", s == 409, _r18p_s)
s, _r18c_uns = call("PATCH", f"/couriers/{_r18c_id}/unsuspend", admin)
check("R18 B-03 unsuspend -> 200 approved", s == 200 and _r18c_uns.get("status") == "approved", _r18c_uns)
s, _r18c_free2 = call("GET", "/deliveries/available-couriers", admin)
check("R18 B-03 unsuspended courier back in available-couriers",
      s == 200 and any(c.get("id") == _r18c_id for c in _r18c_free2), f"free={len(_r18c_free2)}")
s, _r18c_n3 = call("GET", "/notifications", _r18c_tok)
check("R18 B-03 unsuspend sends NO second approval notification",
      s == 200 and len([n for n in _r18c_n3 if n.get("titleAr") == "تم اعتماد حساب التوصيل"]) == 1, f"notes={len(_r18c_n3)}")
s, _r18c_u2 = call("PATCH", f"/couriers/{_r18c_id}/unsuspend", admin)
check("R18 B-03 unsuspend a non-suspended courier -> 409", s == 409, _r18c_u2)
expect403("R18 B-03 suspend as non-owner -> 403", "PATCH", f"/couriers/{_r18c_id}/suspend", vendor)
s, _r18c_404 = call("PATCH", "/couriers/00000000-0000-0000-0000-000000000000/suspend", admin)
check("R18 B-03 suspend unknown id -> 404", s == 404, _r18c_404)

# B-04: notifications pagination (120 seeded rows: 50 + 50 + 20 pages).
_r18n_tok, _r18n_uid, _r18n_mail = _mk_email_user("r18notif", "مستخدم إشعارات R18")
s, _r18n_base = call("GET", "/notifications", _r18n_tok)
check("R18 B-04 baseline: fresh user has 0 notifications", s == 200 and _r18n_base == [], _r18n_base)
for _i in range(120):
    psql(f"INSERT INTO notifications (id, \"userId\", type, \"titleAr\", \"bodyAr\", data, \"isRead\", \"createdAt\") VALUES (gen_random_uuid(), '{_r18n_uid}', 'test', 'تنبيه {_i}', 'نص {_i}', '{{}}'::jsonb, false, NOW() - INTERVAL '{_i} minutes');")
s, _r18n_p1 = call("GET", "/notifications", _r18n_tok)
check("R18 B-04 page 1: 50 rows, newest first",
      s == 200 and len(_r18n_p1) == 50 and _r18n_p1[0].get("titleAr") == "تنبيه 0"
      and _r18n_p1[0].get("createdAt") >= _r18n_p1[-1].get("createdAt"), f"n={len(_r18n_p1)}")
_r18n_before1 = _r18n_p1[-1].get("createdAt")
s, _r18n_p2 = call("GET", f"/notifications?before={_r18n_before1}&limit=50", _r18n_tok)
_r18n_ids12 = {n.get("id") for n in _r18n_p1} | {n.get("id") for n in _r18n_p2}
check("R18 B-04 page 2: 50 more, no overlap, still DESC",
      s == 200 and len(_r18n_p2) == 50 and len(_r18n_ids12) == 100
      and _r18n_p2[0].get("createdAt") >= _r18n_p2[-1].get("createdAt"), f"n={len(_r18n_p2)}")
_r18n_before2 = _r18n_p2[-1].get("createdAt")
s, _r18n_p3 = call("GET", f"/notifications?before={_r18n_before2}&limit=50", _r18n_tok)
_r18n_ids123 = _r18n_ids12 | {n.get("id") for n in _r18n_p3}
check("R18 B-04 page 3: remaining 20, 120 total, no overlap",
      s == 200 and len(_r18n_p3) == 20 and len(_r18n_ids123) == 120, f"n={len(_r18n_p3)}")
s, _r18n_l20 = call("GET", "/notifications?limit=20", _r18n_tok)
check("R18 B-04 limit=20 returns 20", s == 200 and len(_r18n_l20) == 20, f"n={len(_r18n_l20)}")
s, _r18n_l500 = call("GET", "/notifications?limit=500", _r18n_tok)
check("R18 B-04 limit=500 clamps to 100", s == 200 and len(_r18n_l500) == 100, f"n={len(_r18n_l500)}")
s, _r18n_bad = call("GET", "/notifications?before=not-a-date", _r18n_tok)
check("R18 B-04 before=garbage -> 400", s == 400, _r18n_bad)
s, _r18n_small = call("GET", "/notifications", _r18e_tok)
check("R18 B-04 regression: a user with < 50 notifications sees one page, DESC",
      s == 200 and len(_r18n_small) < 50
      and all(_r18n_small[i].get("createdAt") >= _r18n_small[i + 1].get("createdAt") for i in range(len(_r18n_small) - 1)), f"n={len(_r18n_small)}")

# B-05: product create/update on a suspended vendor -> 400; delete stays allowed.
_r18s_tok, _r18s_uid, _r18s_mail = _mk_email_user("r18susp", "صاحب نشاط موقوف R18")
s, _r18s_v = call("POST", "/vendors", _r18s_tok, {"nameAr": "نشاط اختبار B05", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345680", "lat": 30.751545, "lng": 31.457491})
s, _r18s_a = call("POST", f"/vendors/{_r18s_v['id']}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي ده
# معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر عشان
# سيناريو الإيقاف يكمل (المنتج لازم يتخلق قبل الإيقاف).
s, _b = call("POST", f"/subscriptions/vendor/{_r18s_v['id']}/grant-trial", admin, {"days": 365})
check("R18 B-05 vendor first-listing allowance", s in (200, 201), _b)
s, _r18s_p = call("POST", f"/vendors/{_r18s_v['id']}/products", _r18s_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج B05", "categoryId": _REST_CAT["id"], "price": 10, "stock": 5})
_r18s_pid = _r18s_p["id"]
s, _r18s_susp = call("PATCH", f"/vendors/{_r18s_v['id']}/status", admin, {"status": "suspended"})
check("R18 B-05 setup: vendor suspended", s == 200 and _r18s_susp.get("status") == "suspended", _r18s_susp)
s, _r18s_c = call("POST", f"/vendors/{_r18s_v['id']}/products", _r18s_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج B05 جديد", "categoryId": _REST_CAT["id"], "price": 11, "stock": 5})
check("R18 B-05 create product on suspended vendor -> 400 Arabic suspended (R4-D502)",
      s == 400 and "النشاط موقوف مؤقتًا" in str(_r18s_c.get("message", "")), _r18s_c)
s, _r18s_u = call("PATCH", f"/products/{_r18s_pid}", _r18s_tok, {"price": 12})
check("R18 B-05 update product on suspended vendor -> 400 Arabic suspended (R4-D502)",
      s == 400 and "النشاط موقوف مؤقتًا" in str(_r18s_u.get("message", "")), _r18s_u)
s, _r18s_o2 = call("POST", "/orders", customer, {"vendorId": _r18s_v["id"], "items": [{"productId": _r18s_pid, "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
check("R18 B-05 regression: order from suspended vendor still 400",
      s == 400 and "النشاط موقوف مؤقتًا" in str(_r18s_o2.get("message", "")), _r18s_o2)
s, _r18s_d = call("DELETE", f"/products/{_r18s_pid}", _r18s_tok)
check("R18 B-05 delete on suspended vendor stays allowed", s == 200 and _r18s_d.get("deleted") is True, _r18s_d)
s, _r18s_g = call("GET", f"/products/{_r18s_pid}")
check("R18 B-05 deleted product is gone", s == 404, _r18s_g)
s, _r18s_un = call("PATCH", f"/vendors/{_r18s_v['id']}/status", admin, {"status": "approved"})
s, _r18s_c2 = call("POST", f"/vendors/{_r18s_v['id']}/products", _r18s_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج B05 بعد التفعيل", "categoryId": _REST_CAT["id"], "price": 11, "stock": 5})
check("R18 B-05 unsuspend: create works again (201)", s in (200, 201), _r18s_c2)
s, _r18s_u2 = call("PATCH", f"/products/{_r18s_c2['id']}", _r18s_tok, {"price": 13})
check("R18 B-05 unsuspend: update works again (200)", s == 200 and float(_r18s_u2.get("price")) == 13, _r18s_u2)

# B-06: owner revenue report (same V2 vendor as B-02: 50 order + 100 booking paid today).
s, _r18o30 = call("POST", "/orders", customer, {"vendorId": _r18v_id, "items": [{"productId": _r18p30["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
assert s in (200, 201), f"r18 order 30 -> {s} {_r18o30}"
s, _r18o30c = pay_order(_r18o30, _r18v_tok, customer)
check("R18 B-06 setup: 30 EGP order paid", s in (200, 201) and _r18o30c.get("paymentStatus") == "paid", _r18o30c)
psql(f"UPDATE orders SET \"createdAt\" = NOW() - INTERVAL '10 days', \"paidAt\" = NOW() - INTERVAL '10 days' WHERE id = '{_r18o30['id']}';")
s, _r18o200 = call("POST", "/orders", customer, {"vendorId": _r18v_id, "items": [{"productId": _r18p200["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
assert s in (200, 201), f"r18 order 200 -> {s} {_r18o200}"
s, _r18o200c = pay_order(_r18o200, _r18v_tok, customer)
s, _r18o200r = call("POST", f"/orders/{_r18o200['id']}/refund", admin, {"reason": "R18 revenue test refund", "idempotencyKey": f"r18-ref-{int(time.time())}"})
check("R18 B-06 setup: 200 EGP order refunded", s in (200, 201) and _r18o200r.get("paymentStatus") == "refunded", _r18o200r)
s, _r18oCx = call("POST", "/orders", customer, {"vendorId": _r18v_id, "items": [{"productId": _r18p50["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
s, _r18oCx2 = call("POST", f"/orders/{_r18oCx['id']}/cancel", customer, {"reason": "R18 revenue test cancel"})
check("R18 B-06 setup: order cancelled", s in (200, 201) and _r18oCx2.get("status") == "cancelled", _r18oCx2)
s, _r18rev = call("GET", f"/admin/reports/revenue?vendorId={_r18v_id}", admin)
check("R18 B-06 revenue: today 150, week 150, all 180 (refunded/cancelled excluded)",
      s == 200 and float(_r18rev.get("today", {}).get("revenue")) == 150
      and float(_r18rev.get("week", {}).get("revenue")) == 150
      and float(_r18rev.get("all", {}).get("revenue")) == 180
      and _r18rev.get("today", {}).get("orders") == 1 and _r18rev.get("today", {}).get("bookings") == 1
      and _r18rev.get("all", {}).get("orders") == 2 and _r18rev.get("all", {}).get("bookings") == 1, _r18rev)
_today = _cairo_today().isoformat()
s, _r18rev_r = call("GET", f"/admin/reports/revenue?vendorId={_r18v_id}&from={_today}&to={_today}", admin)
check("R18 B-06 revenue range today..today: all = 150",
      s == 200 and float(_r18rev_r.get("all", {}).get("revenue")) == 150, _r18rev_r)
expect403("R18 B-06 non-owner -> 403", "GET", "/admin/reports/revenue", vendor)
s, _r18bc = call("GET", "/admin/reports/bookings-counts", admin)
check("R18 B-06 regression: bookings-counts unchanged (200 + totals + rows)",
      s == 200 and "totals" in _r18bc and "rows" in _r18bc, f"keys={list(_r18bc.keys())[:6]}")

# B-07: admin courier-availability endpoint (same courier as B-03, approved + available).
s, _r18a_b = call("PATCH", f"/couriers/{_r18c_id}/availability", admin, {"availability": "busy"})
check("R18 B-07 owner sets courier busy -> 200, availability busy, source manual",
      s == 200 and _r18a_b.get("availability") == "busy" and _r18a_b.get("availabilitySource") == "manual", _r18a_b)
s, _r18a_free = call("GET", "/deliveries/available-couriers", admin)
check("R18 B-07 busy courier excluded from available-couriers",
      s == 200 and all(c.get("id") != _r18c_id for c in _r18a_free), f"free={len(_r18a_free)}")
s, _r18a_a = call("PATCH", f"/couriers/{_r18c_id}/availability", admin, {"availability": "available"})
s, _r18a_free2 = call("GET", "/deliveries/available-couriers", admin)
check("R18 B-07 back to available -> listed again",
      s == 200 and _r18a_a.get("availability") == "available"
      and any(c.get("id") == _r18c_id for c in _r18a_free2), f"free={len(_r18a_free2)}")
expect403("R18 B-07 non-owner -> 403", "PATCH", f"/couriers/{_r18c_id}/availability", vendor, {"availability": "busy"})
s, _r18a_404 = call("PATCH", "/couriers/00000000-0000-0000-0000-000000000000/availability", admin, {"availability": "busy"})
check("R18 B-07 unknown id -> 404", s == 404, _r18a_404)
s, _r18a_400 = call("PATCH", f"/couriers/{_r18c_id}/availability", admin, {"availability": "x"})
check("R18 B-07 bad availability -> 400", s == 400, _r18a_400)
s, _r18a_self = call("PATCH", "/couriers/me/availability", _r18c_tok, {"availability": "busy"})
check("R18 B-07 regression: courier's own availability still works", s == 200 and _r18a_self.get("availability") == "busy", _r18a_self)
s, _r18a_self2 = call("PATCH", "/couriers/me/availability", _r18c_tok, {"availability": "available"})
check("R18 B-07 regression: courier back to available for B-08", s == 200 and _r18a_self2.get("availability") == "available", _r18a_self2)

# B-08: owner deliveries list (+ B-03 accept-path verification: a suspended courier cannot accept).
_r18d_tok, _r18d_uid, _r18d_mail = _mk_email_user("r18del", "صاحب نشاط توصيل R18")
s, _r18d_v = call("POST", "/vendors", _r18d_tok, {"nameAr": "نشاط اختبار B08", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345682", "lat": 30.751545, "lng": 31.457491})
s, _r18d_a = call("POST", f"/vendors/{_r18d_v['id']}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي ده
# معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر عشان
# سيناريو قائمة توصيلات المالك يكمل.
s, _b = call("POST", f"/subscriptions/vendor/{_r18d_v['id']}/grant-trial", admin, {"days": 365})
check("R18 B-08 vendor first-listing allowance", s in (200, 201), _b)
# R35 (D-48) — the fresh vendor offers no direct method until its
# wallets are configured (same pattern as the R25/R26 helpers).
s, _r18d_pd = call("PATCH", f"/vendors/{_r18d_v['id']}/payment-details", _r18d_tok,
                   {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
assert s == 200, f"r18 B-08 payment-details -> {s} {_r18d_pd}"
s, _r18d_p = call("POST", f"/vendors/{_r18d_v['id']}/products", _r18d_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج B08", "categoryId": _REST_CAT["id"], "price": 25, "stock": 50})
s, _r18d_addr = call("POST", "/addresses", customer, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 12", "phone": "01000000003", "isDefault": True})
assert s in (200, 201), f"r18 delivery address -> {s} {_r18d_addr}"
# NOTE: `addr` (line 138) belongs to the SEED customer, but `customer` was
# reassigned at line 2540 (R14B wallet user) — the order's address lookup
# is scoped to the caller, so R18 creates its own address here.
s, _r18d_o = call("POST", "/orders", customer, {"vendorId": _r18d_v["id"], "items": [{"productId": _r18d_p["id"], "quantity": 1}], "addressId": _r18d_addr["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
assert s in (200, 201), f"r18 delivery order -> {s} {_r18d_o}"
s, _r18d_oc = pay_order(_r18d_o, _r18d_tok, customer)
check("R18 B-08 setup: paid delivery order confirmed", s in (200, 201) and _r18d_oc.get("paymentStatus") == "paid", _r18d_oc)
s, _r18d_list = call("GET", "/deliveries", admin)
_r18d_row = next((d for d in _r18d_list if d.get("orderId") == _r18d_o["id"]), None)
check("R18 B-08 owner list returns the pending unassigned delivery (courierId null)",
      s == 200 and _r18d_row is not None and _r18d_row.get("courierId") is None
      and _r18d_row.get("status") == "pending" and _r18d_row.get("orderNumber") == _r18d_o.get("orderNumber"), _r18d_row)
s, _r18d_pend = call("GET", "/deliveries?status=pending", admin)
check("R18 B-08 ?status=pending includes it",
      s == 200 and any(d.get("orderId") == _r18d_o["id"] for d in _r18d_pend), f"n={len(_r18d_pend)}")
expect403("R18 B-08 vendor (non-owner) -> 403", "GET", "/deliveries", vendor)
s, _r18d_susp = call("PATCH", f"/couriers/{_r18c_id}/suspend", admin)
s, _r18d_acc = call("POST", f"/deliveries/{_r18d_row['id']}/accept", _r18c_tok)
check("R18 B-03 accept-path: suspended courier accept -> 403", s == 403, _r18d_acc)
s, _r18d_uns = call("PATCH", f"/couriers/{_r18c_id}/unsuspend", admin)
check("R18 B-08 setup: courier unsuspended again", s == 200 and _r18d_uns.get("status") == "approved", _r18d_uns)
s, _r18d_asg = call("POST", f"/deliveries/{_r18d_row['id']}/assign", admin, {"courierId": _r18c_id})
check("R18 B-08 owner assigns courier -> 200", s in (200, 201), _r18d_asg)
s, _r18d_list2 = call("GET", "/deliveries", admin)
_r18d_row2 = next((d for d in _r18d_list2 if d.get("orderId") == _r18d_o["id"]), None)
check("R18 B-08 assigned row shows the courier",
      _r18d_row2 is not None and _r18d_row2.get("courierId") == _r18c_id, _r18d_row2)
s, _r18d_vl = call("GET", "/deliveries/vendor", _r18d_tok)
check("R18 B-08 regression: /deliveries/vendor unchanged (200, has the row)",
      s == 200 and any(d.get("orderId") == _r18d_o["id"] for d in _r18d_vl), f"n={len(_r18d_vl)}")
s, _r18d_pool = call("GET", "/deliveries/pool", _r18c_tok)
check("R18 B-08 regression: /deliveries/pool unchanged (200)", s == 200, f"n={len(_r18d_pool)}")
s, _r18d_mine = call("GET", "/deliveries/mine", _r18c_tok)
check("R18 B-08 regression: /deliveries/mine unchanged (200, has the assigned row)",
      s == 200 and any(d.get("orderId") == _r18d_o["id"] for d in _r18d_mine), f"n={len(_r18d_mine)}")

# --- Round 19 (B-01 profile PATCH, B-02 approved-refund delete guard, X8 accountant reports) ---
def _r19_wallet_bal(vendor_id, cust_tok):
    s, w = call("GET", "/wallet/mine", cust_tok)
    assert s == 200, f"r19 wallet -> {s} {w}"
    row = next((p for p in w.get("perVendor", []) if p.get("vendorId") == vendor_id), None)
    return float(row["balance"]) if row else 0.0

def _r19_mk_merchant(tag):
    tok, uid, _ = _mk_email_user(f"r19m{tag}", f"صاحب نشاط R19 {tag}")
    s, v = call("POST", "/vendors", tok, {"nameAr": f"نشاط اختبار R19 {tag}", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "lat": 30.751545, "lng": 31.457491})
    assert s in (200, 201), f"r19 vendor {tag} -> {s} {v}"
    vid = v["id"]
    s, appr = call("POST", f"/vendors/{vid}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
    assert s in (200, 201) and (appr.get("vendor") or {}).get("status") == "approved", f"r19 approve {tag} -> {s} {appr}"
    # بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي
    # معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر.
    s, _b = call("POST", f"/subscriptions/vendor/{vid}/grant-trial", admin, {"days": 365})
    assert s in (200, 201), f"r19 first-listing allowance {tag} -> {s} {_b}"
    # R35 (D-48) — the fresh vendor offers no direct method until its
    # wallets are configured (same pattern as the R25/R26 helpers).
    s, _pd = call("PATCH", f"/vendors/{vid}/payment-details", tok,
                  {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s == 200, f"r19 payment-details {tag} -> {s} {_pd}"
    s, p = call("POST", f"/vendors/{vid}/products", tok, {"description": "وصف منتج اختبار", "nameAr": f"منتج R19 {tag}", "categoryId": _REST_CAT["id"], "price": 50, "stock": 50})
    assert s in (200, 201), f"r19 product {tag} -> {s} {p}"
    return tok, uid, vid, p

def _r19_paid_order(vid, prod, cust_tok, merchant_tok):
    s, o = call("POST", "/orders", cust_tok, {"vendorId": vid, "items": [{"productId": prod["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
    assert s in (200, 201), f"r19 order -> {s} {o}"
    s, paid = pay_order(o, merchant_tok, cust_tok)
    assert s in (200, 201) and paid.get("paymentStatus") == "paid", f"r19 pay -> {s} {paid}"
    return o

def _r19_cancel_refund(order_id, cust_tok):
    s, cx = call("POST", f"/orders/{order_id}/cancel", cust_tok, {"reason": "غيرت رأيي R19"})
    assert s in (200, 201), f"r19 cancel -> {s} {cx}"
    rf = cx.get("refund") or {}
    assert rf.get("refundRequestId"), f"r19 cancel has no refund request: {cx}"
    return rf["refundRequestId"]

# B-01: approved-vendor flow — the wizard's step-1 fields land on the server now.
_r19_tok, _r19_uid, _r19_mail = _mk_email_user("r19vend", "صاحب نشاط R19")
s, _r19_v = call("POST", "/vendors", _r19_tok, {"nameAr": "نشاط اختبار R19", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "lat": 30.751545, "lng": 31.457491})
_r19_vid = _r19_v.get("id") if s in (200, 201) else None
check("R19 B-01 join request created (pending, no desc/hours yet)",
      s in (200, 201) and _r19_v.get("status") == "pending" and _r19_v.get("description") is None and _r19_v.get("hours") is None, _r19_v)
s, _r19_appr = call("POST", f"/vendors/{_r19_vid}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
check("R19 B-01 setup: vendor approved", s in (200, 201) and (_r19_appr.get("vendor") or {}).get("status") == "approved", _r19_appr)
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي ده
# معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر عشان
# سيناريو معالج الانضمام يكمل.
s, _b = call("POST", f"/subscriptions/vendor/{_r19_vid}/grant-trial", admin, {"days": 365})
check("R19 B-01 vendor first-listing allowance", s in (200, 201), _b)
s, _r19_patch = call("PATCH", f"/vendors/{_r19_vid}", _r19_tok, {"nameAr": "نشاط اختبار R19", "description": "وصف النشاط R19", "hours": "9 صباحًا - 10 مساءً", "area": "حي النور", "phone": "01012345679"})
check("R19 B-01 owner PATCH profile -> 200 with all five fields",
      s == 200 and _r19_patch.get("description") == "وصف النشاط R19" and _r19_patch.get("hours") == "9 صباحًا - 10 مساءً"
      and _r19_patch.get("area") == "حي النور" and _r19_patch.get("phone") == "01012345679" and _r19_patch.get("nameAr") == "نشاط اختبار R19", _r19_patch)
s, _r19_get = call("GET", f"/vendors/{_r19_vid}", _r19_tok)
check("R19 B-01 GET persists all five fields",
      s == 200 and _r19_get.get("description") == "وصف النشاط R19" and _r19_get.get("hours") == "9 صباحًا - 10 مساءً"
      and _r19_get.get("area") == "حي النور" and _r19_get.get("phone") == "01012345679" and _r19_get.get("nameAr") == "نشاط اختبار R19", _r19_get)
s, _r19_part = call("PATCH", f"/vendors/{_r19_vid}", _r19_tok, {"hours": "8 صباحًا - 11 مساءً"})
check("R19 B-01 partial PATCH {hours} leaves description unchanged",
      s == 200 and _r19_part.get("hours") == "8 صباحًا - 11 مساءً" and _r19_part.get("description") == "وصف النشاط R19", _r19_part)
_r19_other_tok, _r19_other_uid, _ = _mk_email_user("r19other", "مستخدم آخر R19")
expect403("R19 B-01 other ordinary user PATCH -> 403", "PATCH", f"/vendors/{_r19_vid}", _r19_other_tok, {"description": "x"})
s, _r19_adm = call("PATCH", f"/vendors/{_r19_vid}", admin, {"city": "الزقازيق"})
check("R19 B-01 platform owner PATCH -> 200", s == 200 and _r19_adm.get("city") == "الزقازيق", _r19_adm)
s, _r19_nf = call("PATCH", "/vendors/00000000-0000-0000-0000-000000000000", _r19_tok, {"description": "x"})
check("R19 B-01 PATCH unknown id -> 404", s == 404, s)
s, _r19_bad = call("PATCH", f"/vendors/{_r19_vid}", _r19_tok, {"nameAr": "   "})
check("R19 B-01 PATCH empty nameAr -> 400", s == 400, s)
s, _r19_badph = call("PATCH", f"/vendors/{_r19_vid}", _r19_tok, {"phone": "12345"})
check("R19 B-01 PATCH bad phone -> 400", s == 400, s)
s, _r19_pd = call("PATCH", f"/vendors/{_r19_vid}/payment-details", _r19_tok, {"paymentDetails": {"wallets": {"vodafone": "01012345679"}, "walletNames": {"vodafone": "اسم اختبار"}}})
check("R19 B-01 regression: PATCH payment-details still works", s in (200, 201), _r19_pd)
s, _r19_v2 = call("POST", "/vendors", _r19_other_tok, {"nameAr": "نشاط R19 فرعي", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "description": "وصف أولي", "hours": "10 صباحًا - 9 مساءً", "lat": 30.751545, "lng": 31.457491})
check("R19 B-01 regression: POST /vendors still accepts desc/hours/area/phone",
      s in (200, 201) and _r19_v2.get("description") == "وصف أولي" and _r19_v2.get("hours") == "10 صباحًا - 9 مساءً", _r19_v2)
s, _r19_clr = call("PATCH", f"/vendors/{_r19_vid}", _r19_tok, {"description": ""})
check("R19 B-01 empty-string description clears (not a 400)",
      s == 200 and _r19_clr.get("description") == "", _r19_clr)
# Restore the description so later reads of this fixture stay sane.
s, _r19_rst = call("PATCH", f"/vendors/{_r19_vid}", _r19_tok, {"description": "وصف النشاط R19"})
check("R19 B-01 description restored after clear check", s == 200 and _r19_rst.get("description") == "وصف النشاط R19", _r19_rst)

# B-02 (reconciled 2026-12-22 with wallet-extra P2-3): an approved refund's
# UNSPENT per-vendor wallet balance blocks the merchant delete (it would be
# stranded unspendable); once spent/settled to zero the historical approved
# refund alone does not block. Pending / cash_pending_admin still do.
_r19a_tok, _r19a_uid, _r19a_vid, _r19a_prod = _r19_mk_merchant("a")
_r19a_cust, _r19a_cuid, _ = _mk_email_user("r19custA", "عميل R19 أ")
_r19a_o = _r19_paid_order(_r19a_vid, _r19a_prod, _r19a_cust, _r19a_tok)
_r19a_req = _r19_cancel_refund(_r19a_o["id"], _r19a_cust)
s, _r19a_ap = call("POST", f"/refunds/{_r19a_req}/approve", admin)
check("R19 B-02 setup: refund approved, wallet credited (+50)",
      s in (200, 201) and _r19a_ap.get("status") == "approved" and _r19_wallet_bal(_r19a_vid, _r19a_cust) == 50, _r19a_ap)
_r19a_bal_before = _r19_wallet_bal(_r19a_vid, _r19a_cust)
s, _r19a_del = delete_user_previewed(_r19a_uid, admin)
check("R19 B-02 merchant with an UNSPENT approved-refund balance -> 409 (wallet guard)",
      s == 409 and "برصيد محفظة" in str(_r19a_del.get("message", "")), _r19a_del)
check("R19 B-02 customer wallet balance unchanged by the refused merchant delete",
      _r19_wallet_bal(_r19a_vid, _r19a_cust) == _r19a_bal_before == 50, _r19_wallet_bal(_r19a_vid, _r19a_cust))
# Spend/settle the fixture balance to zero (same psql fixture as B-02e
# below): the historical approved refund alone must not block forever.
psql(f"INSERT INTO wallet_ledger (\"id\", \"userId\", \"vendorId\", \"kind\", \"amount\", \"balanceAfter\", \"createdAt\") "
     f"VALUES (gen_random_uuid(), '{_r19a_cuid}', '{_r19a_vid}', 'wallet_spend', -50, 0, NOW());")
s, _r19a_del = delete_user_previewed(_r19a_uid, admin)
check("R19 B-02 merchant deletes once the approved-refund balance is zero -> 200",
      s == 200 and _r19a_del.get("deleted") is True, _r19a_del)

_r19b_tok, _r19b_uid, _r19b_vid, _r19b_prod = _r19_mk_merchant("b")
_r19b_cust, _r19b_cuid, _ = _mk_email_user("r19custB", "عميل R19 ب")
_r19b_o = _r19_paid_order(_r19b_vid, _r19b_prod, _r19b_cust, _r19b_tok)
_r19b_req = _r19_cancel_refund(_r19b_o["id"], _r19b_cust)
s, _r19b_del = delete_user_previewed(_r19b_uid, admin)
check("R19 B-02 merchant with a PENDING refund still -> 409 with the existing message",
      s == 409 and "طلب استرداد لم يُحسم من عملاء تانيين" in str(_r19b_del.get("message", "")), _r19b_del)

_r19c_tok, _r19c_uid, _r19c_vid, _r19c_prod = _r19_mk_merchant("c")
_r19c_cust, _r19c_cuid, _ = _mk_email_user("r19custC", "عميل R19 ج")
_r19c_o = _r19_paid_order(_r19c_vid, _r19c_prod, _r19c_cust, _r19c_tok)
_r19c_req = _r19_cancel_refund(_r19c_o["id"], _r19c_cust)
s, _r19c_ap = call("POST", f"/refunds/{_r19c_req}/approve", admin)
assert s in (200, 201) and _r19c_ap.get("status") == "approved", f"r19c approve -> {s} {_r19c_ap}"
s, _r19c_cp = call("POST", f"/refunds/{_r19c_req}/cash-proof", _r19c_tok, {"proofImageUrl": _receipt_ref(_r19c_tok, "dddddddd-dddd-4ddd-8ddd-dddddddddddd.jpg"), "proofNote": "سلّمت العميل 50 جنيه نقدًا"})
check("R19 B-02 setup: cash proof -> cash_pending_admin",
      s in (200, 201) and _r19c_cp.get("status") == "cash_pending_admin", _r19c_cp)
s, _r19c_del = delete_user_previewed(_r19c_uid, admin)
check("R19 B-02 merchant with a cash_pending_admin refund still -> 409",
      s == 409 and "طلب استرداد لم يُحسم من عملاء تانيين" in str(_r19c_del.get("message", "")), _r19c_del)

_r19d_tok, _r19d_uid, _r19d_vid, _r19d_prod = _r19_mk_merchant("d")
_r19d_cust, _r19d_cuid, _ = _mk_email_user("r19custD", "عميل R19 د")
s, _r19d_o = call("POST", "/orders", _r19d_cust, {"vendorId": _r19d_vid, "items": [{"productId": _r19d_prod["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
assert s in (200, 201), f"r19d live order -> {s} {_r19d_o}"
s, _r19d_del = delete_user_previewed(_r19d_uid, admin)
check("R19 B-02 regression: merchant with a LIVE order still -> 409 (live-order guard untouched)",
      s == 409 and "طلب نشط من عملاء تانيين" in str(_r19d_del.get("message", "")), _r19d_del)

_r19e_tok, _r19e_uid, _r19e_vid, _r19e_prod = _r19_mk_merchant("e")
_r19e_cust, _r19e_cuid, _ = _mk_email_user("r19custE", "عميل R19 هـ")
_r19e_o = _r19_paid_order(_r19e_vid, _r19e_prod, _r19e_cust, _r19e_tok)
_r19e_req = _r19_cancel_refund(_r19e_o["id"], _r19e_cust)
s, _r19e_ap = call("POST", f"/refunds/{_r19e_req}/approve", admin)
assert s in (200, 201) and _r19e_ap.get("status") == "approved", f"r19e approve -> {s} {_r19e_ap}"
s, _r19e_del = delete_user_previewed(_r19e_cuid, admin)
# Gap 2026-12-17: the approved refund already credited his wallet
# (+50), and a non-zero balance blocks the delete (409, no 500) —
# the money must be spent/paid out first, never silently destroyed.
check("R19 B-02 customer delete with an APPROVED refund balance -> 409 WALLET_BALANCE_NOT_ZERO (no 500)",
      s == 409 and _r19e_del.get("code") == "WALLET_BALANCE_NOT_ZERO", _r19e_del)
check("R19 B-02 refused delete leaves the customer wallet balance at 50",
      _r19_wallet_bal(_r19e_vid, _r19e_cust) == 50, _r19_wallet_bal(_r19e_vid, _r19e_cust))
# Zero the fixture balance, then the delete cascades as before.
psql(f"INSERT INTO wallet_ledger (\"id\", \"userId\", \"vendorId\", \"kind\", \"amount\", \"balanceAfter\", \"createdAt\") "
     f"VALUES (gen_random_uuid(), '{_r19e_cuid}', '{_r19e_vid}', 'wallet_spend', -50, 0, NOW());")
s, _r19e_del = delete_user_previewed(_r19e_cuid, admin)
check("R19 B-02 customer deletes once the wallet balance is zero -> 200 (no 500)",
      s == 200 and _r19e_del.get("deleted") is True, _r19e_del)

# X8 (backend side): the accountant (role-accountant, holds admin.reports) reads both reports.
_r19_acc_phone = "0109999" + str(random.randint(1000, 9999))
s, _r19_acc = call("POST", "/admin/employees/with-user", admin,
                   {"fullName": "محاسب اختبار R واحد تسعة", "phone": _r19_acc_phone, "jobTitle": "محاسب"})
assert s in (200, 201), f"r19 accountant employee -> {s} {_r19_acc}"
_r19_acc_uid = (_r19_acc.get("employee") or {}).get("userId")
s, _r19_acc_asg = call("POST", f"/admin/users/{_r19_acc_uid}/assign-role", admin, {"customRoleId": "role-accountant"})
assert s in (200, 201), f"r19 accountant assign-role -> {s} {_r19_acc_asg}"
s, _r19_acc_login = call("POST", "/auth/login", body={"phone": _r19_acc_phone, "password": _r19_acc.get("tempPassword")})
assert s in (200, 201) and _r19_acc_login.get("token"), f"r19 accountant login -> {s} {_r19_acc_login}"
# R35 (S11-D-03): temp-password tokens are refused service server-side —
# change first, then re-login for the report reads below.
s, _r19_acc_chg = call("POST", "/auth/change-password", _r19_acc_login.get("token"), {"currentPassword": _r19_acc.get("tempPassword"), "newPassword": "AccPass123"})
assert s in (200, 201), f"r19 accountant forced change -> {s} {_r19_acc_chg}"
s, _r19_acc_login = call("POST", "/auth/login", body={"phone": _r19_acc_phone, "password": "AccPass123"})
assert s in (200, 201) and _r19_acc_login.get("token"), f"r19 accountant re-login -> {s} {_r19_acc_login}"
_r19_acc_tok = _r19_acc_login["token"]
s, _r19_bc = call("GET", "/admin/reports/bookings-counts", _r19_acc_tok)
check("R19 X8 accountant reads bookings-counts -> 200 with real data",
      s == 200 and isinstance(_r19_bc.get("total"), (int, float)) and isinstance(_r19_bc.get("rows"), list), _r19_bc)
s, _r19_rv = call("GET", "/admin/reports/revenue", _r19_acc_tok)
check("R19 X8 accountant reads revenue -> 200 with real data",
      s == 200 and isinstance(_r19_rv.get("today"), dict) and isinstance(_r19_rv.get("all"), dict)
      and isinstance((_r19_rv.get("all") or {}).get("revenue"), (int, float)), _r19_rv)

# --- Round 20 (Y1: COD order cancel — the live round-19 defect) ---
# Root cause (frontend, v109): the unified «طلباتي» list passes the LOCAL
# mirror id (srv-<uuid>) to w4CancelUnified, which compared it against
# ent.serverId and never matched, so it always fell through to
# w4CancelDirect posting /orders/srv-<uuid>/cancel -> 404, and the confirm
# dialog never closed. The API itself was never the problem — these checks
# pin the API side (COD cancel + wallet-credit reversal + the merchant-delete
# chain the stuck COD order blocked live), so a future backend regression
# cannot hide behind the frontend again.
def _r20_cod_order(vid, prod, cust_tok):
    s, o = call("POST", "/orders", cust_tok, {"vendorId": vid, "items": [{"productId": prod["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
    assert s in (200, 201), f"r20 COD order -> {s} {o}"
    return o

# Y1-a: plain COD order (status new / pending_cod) cancels from the customer.
_r20_tok, _r20_uid, _r20_vid, _r20_prod = _r19_mk_merchant("r20a")
_r20_cust, _r20_cuid, _ = _mk_email_user("r20custA", "عميل R20 أ")
_r20_o = _r20_cod_order(_r20_vid, _r20_prod, _r20_cust)
check("R20 Y1 COD order created (status new, pending_cod)",
      _r20_o.get("status") == "new" and _r20_o.get("paymentStatus") == "pending_cod", _r20_o)
s, _r20_cx = call("POST", f"/orders/{_r20_o['id']}/cancel", _r20_cust, {"reason": "غيرت رأيي"})
_r20_rf = _r20_cx.get("refund") or {}
check("R26 W1 (ex-R20 Y1) customer cancels a COD order -> cancelled, rejected zero-amount request (not_paid)",
      s in (200, 201) and _r20_cx.get("status") == "cancelled" and _r20_cx.get("cancelReason") == "غيرت رأيي"
      and float(_r20_rf.get("amount") or 0) == 0 and _r20_rf.get("rule") == "not_paid" and _r20_rf.get("refundRequestId") is not None
      and (_r20_rf.get("request") or {}).get("status") == "rejected", _r20_cx)

# Y1-a2: the exact live blocker — a merchant WITH a live COD order cannot be
# deleted (409); once the COD order is cancelled the delete succeeds.
_r20a2_tok, _r20a2_uid, _r20a2_vid, _r20a2_prod = _r19_mk_merchant("r20a2")
_r20a2_cust, _r20a2_cuid, _ = _mk_email_user("r20custA2", "عميل R20 أ2")
_r20a2_o = _r20_cod_order(_r20a2_vid, _r20a2_prod, _r20a2_cust)
s, _r20a2_del1 = delete_user_previewed(_r20a2_uid, admin)
check("R20 Y1 merchant with a LIVE COD order still -> 409 (live-order guard)",
      s == 409 and "طلب نشط من عملاء تانيين" in str(_r20a2_del1.get("message", "")), _r20a2_del1)
s, _r20a2_cx = call("POST", f"/orders/{_r20a2_o['id']}/cancel", _r20a2_cust, {"reason": "غيرت رأيي"})
assert s in (200, 201) and _r20a2_cx.get("status") == "cancelled", f"r20a2 COD cancel -> {s} {_r20a2_cx}"
s, _r20a2_del2 = delete_user_previewed(_r20a2_uid, admin)
check("R20 Y1 merchant delete succeeds once his COD order is cancelled (round-19 chain)",
      s == 200 and _r20a2_del2.get("deleted") is True, _r20a2_del2)

# Y1-b: the exact round-19 scenario — the customer holds an approved refund
# balance, the next COD order auto-applies the wallet credit, then cancels:
# the credit must come back.
_r20b_tok, _r20b_uid, _r20b_vid, _r20b_prod = _r19_mk_merchant("r20b")
_r20b_cust, _r20b_cuid, _ = _mk_email_user("r20custB", "عميل R20 ب")
_r20b_paid = _r19_paid_order(_r20b_vid, _r20b_prod, _r20b_cust, _r20b_tok)
_r20b_req = _r19_cancel_refund(_r20b_paid["id"], _r20b_cust)
s, _r20b_ap = call("POST", f"/refunds/{_r20b_req}/approve", admin)
assert s in (200, 201), f"r20b approve -> {s} {_r20b_ap}"
check("R20 Y1 setup: approved refund gives a wallet balance of 50",
      _r19_wallet_bal(_r20b_vid, _r20b_cust) == 50, _r19_wallet_bal(_r20b_vid, _r20b_cust))
_r20b_cod = _r20_cod_order(_r20b_vid, _r20b_prod, _r20b_cust)
# Money audit 2026-12-14: wallet credit on a COD order double-charged
# (balance deducted AND full cash at delivery) — COD never spends it.
check("R20 Y1 COD order does NOT spend the refund balance (credit 0, balance 50)",
      float(_r20b_cod.get("walletCreditApplied") or 0) == 0 and _r19_wallet_bal(_r20b_vid, _r20b_cust) == 50, _r20b_cod)
s, _r20b_cx = call("POST", f"/orders/{_r20b_cod['id']}/cancel", _r20b_cust, {"reason": "غيرت رأيي"})
check("R20 Y1 COD order (wallet untouched) cancels -> 200 cancelled",
      s in (200, 201) and _r20b_cx.get("status") == "cancelled", _r20b_cx)
check("R20 Y1 cancelling the COD order leaves the balance at 50",
      _r19_wallet_bal(_r20b_vid, _r20b_cust) == 50, _r19_wallet_bal(_r20b_vid, _r20b_cust))

# --- Round 21 (Z3: cancel restores stock; Z4: wallet vendor-name snapshot) ---
# Root cause Z3: doCancelOrder never returned the stock reserved at
# placement (owner hard-delete was the only path that did), so the
# live round-20 re-check saw stock 10 -> 8 stay 8 after both orders
# were cancelled. Root cause Z4: getWallet resolved the vendor name
# via a live join, so a deleted business left an empty name «» in the
# history (balance itself was correct).
def _r21_stock(vid, pid, tok):
    s, prods = call("GET", f"/vendors/{vid}/products", tok)
    assert s == 200, f"r21 products -> {s} {prods}"
    p = next((x for x in prods if x["id"] == pid), None)
    assert p is not None, "r21 product missing from vendor list"
    return float(p.get("stock"))

def _r21_wallet_entries(vid, cust_tok):
    s, w = call("GET", "/wallet/mine", cust_tok)
    assert s == 200, f"r21 wallet -> {s} {w}"
    return w, [e for e in w.get("entries", []) if e.get("vendorId") == vid]

# Z3: the R19 fixture product carries stock 50 (price 50).
_r21_tok, _r21_uid, _r21_vid, _r21_prod = _r19_mk_merchant("r21z3")
_r21_cust, _r21_cuid, _ = _mk_email_user("r21custZ3", "عميل R21 Z3")
_r21_stock0 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 fixture product stock is 50", _r21_stock0 == 50, _r21_stock0)
# Paid order qty 2 -> 48; cancel -> 50 again.
s, _r21_paid = call("POST", "/orders", _r21_cust, {"vendorId": _r21_vid, "items": [{"productId": _r21_prod["id"], "quantity": 2}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم"})
assert s in (200, 201), f"r21 paid order -> {s} {_r21_paid}"
s, _r21_paid2 = pay_order(_r21_paid, _r21_tok, _r21_cust)
assert s in (200, 201) and _r21_paid2.get("paymentStatus") == "paid", f"r21 pay -> {s} {_r21_paid2}"
_r21_stock1 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 paid order qty 2 reserves stock (50 -> 48)", _r21_stock1 == 48, _r21_stock1)
s, _r21_cx1 = call("POST", f"/orders/{_r21_paid['id']}/cancel", _r21_cust, {"reason": "إلغاء اختبار Z3 — مدفوع"})
_r21_stock2 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 cancelling the PAID order restores its stock (48 -> 50)",
      s in (200, 201) and _r21_cx1.get("status") == "cancelled" and _r21_stock2 == 50, (_r21_cx1.get("status"), _r21_stock2))
# COD order qty 3 -> 47; cancel -> 50 again.
s, _r21_cod = call("POST", "/orders", _r21_cust, {"vendorId": _r21_vid, "items": [{"productId": _r21_prod["id"], "quantity": 3}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
assert s in (200, 201), f"r21 COD order -> {s} {_r21_cod}"
_r21_stock3 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 COD order qty 3 reserves stock (50 -> 47)", _r21_stock3 == 47, _r21_stock3)
s, _r21_cx2 = call("POST", f"/orders/{_r21_cod['id']}/cancel", _r21_cust, {"reason": "إلغاء اختبار Z3 — COD"})
_r21_stock4 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 cancelling the COD order restores its stock (47 -> 50)",
      s in (200, 201) and _r21_cx2.get("status") == "cancelled" and _r21_stock4 == 50, (_r21_cx2.get("status"), _r21_stock4))
# Double-cancel must fail (400) and must NOT restore twice.
s, _r21_cx3 = call("POST", f"/orders/{_r21_cod['id']}/cancel", _r21_cust, {"reason": "إلغاء مكرر"})
_r21_stock5 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 double-cancel -> 400 and stock stays 50 (no double-restore)",
      s == 400 and _r21_stock5 == 50, (s, _r21_stock5))
# Owner hard-delete of an already-cancelled order must not restore again.
s, _r21_del = call("DELETE", f"/orders/{_r21_cod['id']}", admin)
_r21_stock6 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 owner hard-delete of a cancelled order keeps stock at 50 (no double-restore)",
      s == 200 and _r21_del.get("deleted") is True and _r21_stock6 == 50, (_r21_del, _r21_stock6))
# Admin direct refund of a paid order cancels it — stock comes back too.
_r21_paid3 = _r19_paid_order(_r21_vid, _r21_prod, _r21_cust, _r21_tok)
_r21_stock7 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 second paid order qty 1 reserves stock (50 -> 49)", _r21_stock7 == 49, _r21_stock7)
s, _r21_rf = call("POST", f"/orders/{_r21_paid3['id']}/refund", admin, {"amount": 50, "reason": "استرداد مباشر اختبار Z3"})
_r21_stock8 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 admin direct refund of a paid order restores its stock (49 -> 50)",
      s in (200, 201) and _r21_rf.get("status") == "cancelled" and _r21_rf.get("paymentStatus") == "refunded" and _r21_stock8 == 50, (_r21_rf.get("status"), _r21_rf.get("paymentStatus"), _r21_stock8))
# Vendor PATCH-cancelling an order via /orders/:id/status is a cancel too.
s, _r21_cod2 = call("POST", "/orders", _r21_cust, {"vendorId": _r21_vid, "items": [{"productId": _r21_prod["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
assert s in (200, 201), f"r21 COD order 2 -> {s} {_r21_cod2}"
_r21_stock9 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 third COD order qty 1 reserves stock (50 -> 49)", _r21_stock9 == 49, _r21_stock9)
s, _r21_patch = call("PATCH", f"/orders/{_r21_cod2['id']}/status", _r21_tok, {"status": "cancelled"})
_r21_stock10 = _r21_stock(_r21_vid, _r21_prod["id"], _r21_tok)
check("R21 Z3 vendor PATCH to cancelled also restores stock (49 -> 50)",
      s == 200 and _r21_patch.get("status") == "cancelled" and _r21_stock10 == 50, (_r21_patch.get("status"), _r21_stock10))

# Z4: approved refund credits the wallet; the unspent balance blocks
# the merchant delete (wallet-extra P2-3), and after it is spent to
# zero and the merchant is deleted the credit entry must still carry
# his name (snapshot).
_r21b_tok, _r21b_uid, _r21b_vid, _r21b_prod = _r19_mk_merchant("r21z4")
_r21b_cust, _r21b_cuid, _ = _mk_email_user("r21custZ4", "عميل R21 Z4")
_r21b_o = _r19_paid_order(_r21b_vid, _r21b_prod, _r21b_cust, _r21b_tok)
_r21b_req = _r19_cancel_refund(_r21b_o["id"], _r21b_cust)
s, _r21b_ap = call("POST", f"/refunds/{_r21b_req}/approve", admin)
assert s in (200, 201) and _r21b_ap.get("status") == "approved", f"r21b approve -> {s} {_r21b_ap}"
_r21b_w, _r21b_ents = _r21_wallet_entries(_r21b_vid, _r21b_cust)
check("R21 Z4 wallet entry carries the vendor name before delete",
      len(_r21b_ents) == 1 and _r21b_ents[0].get("vendorName") == "نشاط اختبار R19 r21z4" and _r21b_w.get("totalBalance") == 50, _r21b_ents)
s, _r21b_del = delete_user_previewed(_r21b_uid, admin)
check("R21 Z4 merchant delete blocked while the refund balance is unspent -> 409",
      s == 409 and "برصيد محفظة" in str(_r21b_del.get("message", "")), _r21b_del)
psql(f"INSERT INTO wallet_ledger (\"id\", \"userId\", \"vendorId\", \"kind\", \"amount\", \"balanceAfter\", \"createdAt\") "
     f"VALUES (gen_random_uuid(), '{_r21b_cuid}', '{_r21b_vid}', 'wallet_spend', -50, 0, NOW());")
s, _r21b_del = delete_user_previewed(_r21b_uid, admin)
assert s == 200 and _r21b_del.get("deleted") is True, f"r21b merchant delete -> {s} {_r21b_del}"
_r21b_w2, _r21b_ents2 = _r21_wallet_entries(_r21b_vid, _r21b_cust)
_r21b_credit = [e for e in _r21b_ents2 if float(e.get("amount") or 0) == 50]
check("R21 Z4 wallet entry KEEPS the vendor name after the business is deleted (snapshot)",
      len(_r21b_credit) == 1 and _r21b_credit[0].get("vendorName") == "نشاط اختبار R19 r21z4" and _r21b_w2.get("totalBalance") == 0, _r21b_ents2)

# --- Round 21, pass 2 (D1: unapproved-branch onboarding product lost) ---
# Root cause: POST /vendors/:id/products required `products.create`,
# which only the vendor role holds — but a join requester is still
# role customer until his vendor is APPROVED, so the onboarding
# sheet's unapproved branch (vendor 201 pending, then product POST)
# always 403'd and the entered product was lost (pre-existing since
# R18). Fix: CreateProductGuard also allows the vendor's OWNER while
# the vendor is still pending; the public catalog (GET /products)
# only lists APPROVED vendors' products, so the pending product
# stays invisible until approval.
_r21d_tok, _r21d_uid, _ = _mk_email_user("r21d1", "صاحب نشاط R21 D1")
_r21d_other, _r21d_other_uid, _ = _mk_email_user("r21d1o", "عميل آخر R21 D1")
s, _r21d_me = call("GET", "/auth/me", _r21d_tok)
check("R21 D1 requester is still role customer before approval",
      s == 200 and _r21d_me.get("role") == "customer", _r21d_me.get("role"))
s, _r21d_v = call("POST", "/vendors", _r21d_tok, {"nameAr": "نشاط اختبار R21 D1 — معلق", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345679", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201) and _r21d_v.get("status") == "pending", f"r21d vendor -> {s} {_r21d_v}"
_r21d_vid = _r21d_v["id"]
# (a) pending-vendor owner creates a product -> 201, and it persists.
s, _r21d_p = call("POST", f"/vendors/{_r21d_vid}/products", _r21d_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج R21 D1 معلق", "categoryId": _REST_CAT["id"], "price": 80, "stock": 5})
check("R21 D1 pending-vendor owner creates a product -> 201",
      s in (200, 201) and _r21d_p.get("id"), (_r21d_p, s))
s, _r21d_list = call("GET", f"/vendors/{_r21d_vid}/products", _r21d_tok)
check("R21 D1 pending-vendor product persists (owner list)",
      s == 200 and any(p.get("id") == _r21d_p.get("id") for p in _r21d_list), _r21d_list)
# (b) a different customer on the same pending vendor -> 403.
s, _r21d_no = call("POST", f"/vendors/{_r21d_vid}/products", _r21d_other, {"description": "وصف منتج اختبار", "nameAr": "منتج دخيل R21 D1", "categoryId": _REST_CAT["id"], "price": 1, "stock": 1})
check("R21 D1 other customer cannot create on the pending vendor -> 403",
      s == 403, (_r21d_no, s))
"""R22 W1 E2E snippet — DO NOT RUN STANDALONE. Splice into backend/test-e2e.py.

SPLICE POINT: immediately after the Round 21 pass 2 (D1) block — i.e. after
the check "R21 D1 other customer cannot create on the pending vendor -> 403".
Requires the helpers already defined above that point in test-e2e.py:
call(), check(), _mk_email_user(prefix, full_name), _REST_CAT, _SPORT_CAT.
No new imports, no new helpers. Run as part of the full suite against a
fresh seeded local backend on http://localhost:3000 (SEED=true).

Covers W1 backend fix (B1 + B2):
  B1 — POST /vendors dedups on (ownerId, categoryId, nameAr): same
       owner+category+NAME returns the EXISTING row with 200 and creates
       no second row; the key includes nameAr because the sheet duplicate
       always carries the same business name as the join-request vendor
       (the wizard prefills it), while the suite (and the product)
       legitimately hold several same-owner+category vendors with
       DIFFERENT names — a merchant may run two restaurants, just not
       the same one twice. A DIFFERENT name in the same category still
       creates a second row, and a DIFFERENT category too.
  B2 — GET /products?vendorId=<id> drops the approved-only filter ONLY
       for the vendor's owner: owner sees his own pending products,
       another user and logged-out callers do not; after approval the
       product becomes publicly visible.
"""

# --- Round 22, W1 (B1: POST /vendors dedup + B2: owner read of own pending products) ---
_r22w1_tok, _r22w1_uid, _ = _mk_email_user("r22w1", "صاحب نشاط R22 W1")
_r22w1_other, _r22w1_other_uid, _ = _mk_email_user("r22w1o", "عميل آخر R22 W1")
# (B1) first create in restaurants -> 201 pending, join-request vendor.
s, _r22w1_v1 = call("POST", "/vendors", _r22w1_tok, {"nameAr": "نشاط اختبار R22 W1 — مطعم", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345678", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201) and _r22w1_v1.get("status") == "pending", f"r22w1 vendor1 -> {s} {_r22w1_v1}"
_r22w1_vid1 = _r22w1_v1["id"]
# (B1) second create, SAME owner + SAME category + SAME name (the old
# finishOnboarding else branch did exactly this on every sheet finish —
# the wizard prefills the business name from the join-request vendor) ->
# 200, SAME id, no new row.
s, _r22w1_dup = call("POST", "/vendors", _r22w1_tok, {"nameAr": "نشاط اختبار R22 W1 — مطعم", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345678", "lat": 30.751545, "lng": 31.457491})
check("R22 W1 B1 duplicate POST /vendors same owner+category+name -> 200 same id",
      s == 200 and _r22w1_dup.get("id") == _r22w1_vid1, (_r22w1_dup, s))
check("R22 W1 B1 dedup marker does not leak into the response body",
      "__deduped" not in _r22w1_dup, _r22w1_dup)
s, _r22w1_mine = call("GET", f"/vendors?ownerId={_r22w1_uid}", _r22w1_tok)
_r22w1_mine_rest = [v for v in _r22w1_mine if v.get("categoryId") == _REST_CAT["id"]]
check("R22 W1 B1 exactly one vendor row per merchant+category+name after duplicate POST",
      s == 200 and len(_r22w1_mine_rest) == 1, _r22w1_mine_rest)
# (B1) DIFFERENT name in the SAME category -> a genuinely different
# business, so a real second row (the G1 fixtures rely on this).
s, _r22w1_v1b = call("POST", "/vendors", _r22w1_tok, {"nameAr": "نشاط اختبار R22 W1 — مطعم آخر", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345678", "lat": 30.751545, "lng": 31.457491})
check("R22 W1 B1 different name same category still creates a second vendor -> 201 new id",
      s in (200, 201) and _r22w1_v1b.get("id") and _r22w1_v1b.get("id") != _r22w1_vid1, (_r22w1_v1b, s))
# (B1) DIFFERENT category -> a real second row (two activities are legitimate).
s, _r22w1_v2 = call("POST", "/vendors", _r22w1_tok, {"nameAr": "نشاط اختبار R22 W1 — رياضة", "categoryId": _SPORT_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345678", "lat": 30.751545, "lng": 31.457491})
check("R22 W1 B1 different category still creates a second vendor -> 201 new id",
      s in (200, 201) and _r22w1_v2.get("id") and _r22w1_v2.get("id") != _r22w1_vid1, (_r22w1_v2, s))
# (B2) owner creates a product on the PENDING vendor (R21 D1 guard allows it).
s, _r22w1_p = call("POST", f"/vendors/{_r22w1_vid1}/products", _r22w1_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج R22 W1 معلق", "categoryId": _REST_CAT["id"], "price": 100, "stock": 10})
assert s in (200, 201) and _r22w1_p.get("id"), f"r22w1 product -> {s} {_r22w1_p}"
_r22w1_pid = _r22w1_p["id"]
s, _r22w1_list_owner = call("GET", f"/products?vendorId={_r22w1_vid1}", _r22w1_tok)
check("R22 W1 B2 GET /products?vendorId as OWNER returns own pending product",
      s == 200 and any(p.get("id") == _r22w1_pid for p in _r22w1_list_owner), _r22w1_list_owner)
s, _r22w1_list_other = call("GET", f"/products?vendorId={_r22w1_vid1}", _r22w1_other)
check("R22 W1 B2 GET /products?vendorId as ANOTHER user hides the pending product",
      s == 200 and not any(p.get("id") == _r22w1_pid for p in _r22w1_list_other), _r22w1_list_other)
s, _r22w1_list_guest = call("GET", f"/products?vendorId={_r22w1_vid1}")
check("R22 W1 B2 GET /products?vendorId LOGGED OUT hides the pending product",
      s == 200 and not any(p.get("id") == _r22w1_pid for p in _r22w1_list_guest), _r22w1_list_guest)
s, _r22w1_list_public = call("GET", "/products")
check("R22 W1 B2 public GET /products (no vendorId) hides the pending product",
      s == 200 and not any(p.get("id") == _r22w1_pid for p in _r22w1_list_public), len(_r22w1_list_public))
# (B2 regression) after approval the same product IS publicly visible.
s, _r22w1_appr = call("POST", f"/vendors/{_r22w1_vid1}/approve", admin, {"amountMonthly": 0, "commissionPercent": 10})
assert s in (200, 201), f"r22w1 approve -> {s} {_r22w1_appr}"
s, _r22w1_list_pub2 = call("GET", f"/products?vendorId={_r22w1_vid1}")
check("R22 W1 B2 after approval, GET /products?vendorId logged out shows the product",
      s == 200 and any(p.get("id") == _r22w1_pid for p in _r22w1_list_pub2), _r22w1_list_pub2)
# Cleanup: the different-name second vendor is a fixture only — the
# same-name vendor + the sports vendor stay, as in the original snippet.
s, _r22w1_del1b = call("DELETE", f"/vendors/{_r22w1_v1b['id']}", admin)
check("R22 W1 B1 different-name fixture vendor cleaned up",
      s == 200 and _r22w1_del1b.get("deleted") is True, _r22w1_del1b)
# (d) pending vendor's products are NOT in the public store listing.
s, _r21d_all = call("GET", "/products")
check("R21 D1 pending vendor's product is NOT in the public store listing (GET /products)",
      s == 200 and not any(p.get("id") == _r21d_p.get("id") for p in _r21d_all), len(_r21d_all))
s, _r21d_filt = call("GET", f"/products?vendorId={_r21d_vid}")
check("R21 D1 pending vendor's product is NOT in GET /products?vendorId=<pending>",
      s == 200 and not any(p.get("id") == _r21d_p.get("id") for p in _r21d_filt), _r21d_filt)
# (c) after approval the owner (now vendor role) still creates -> 201,
# and the pending-created product becomes publicly visible.
s, _r21d_appr = call("POST", f"/vendors/{_r21d_vid}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
assert s in (200, 201) and (_r21d_appr.get("vendor") or {}).get("status") == "approved", f"r21d approve -> {s} {_r21d_appr}"
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر معتمَد
# باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر عشان الاختبار
# ده يقيس انتقال الاعتماد (مش الدفع).
s, _b = call("POST", f"/subscriptions/vendor/{_r21d_vid}/grant-trial", admin, {"days": 365})
check("R21 D1 vendor first-listing allowance", s in (200, 201), _b)
s, _r21d_p2 = call("POST", f"/vendors/{_r21d_vid}/products", _r21d_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج R21 D1 بعد الاعتماد", "categoryId": _REST_CAT["id"], "price": 90, "stock": 5})
check("R21 D1 approved vendor still creates a product -> 201",
      s in (200, 201) and _r21d_p2.get("id"), (_r21d_p2, s))
s, _r21d_all2 = call("GET", "/products")
check("R21 D1 pending-created product appears in the public listing AFTER approval",
      s == 200 and any(p.get("id") == _r21d_p.get("id") for p in _r21d_all2) and any(p.get("id") == _r21d_p2.get("id") for p in _r21d_all2), len(_r21d_all2))

# --- Round 23, X3 (pending-vendor product server guards) ---
# The R21 D1 filter closed the server discovery endpoints, but the
# pending product still leaked via GET /vendors/:id/products (no auth,
# no status filter) and GET /products/:id, and checkout accepted a
# pending vendor's order server-side. Fix: owner-or-admin reads
# unfiltered, everyone else approved-only; GET /products/:id is 404
# for the public while the vendor is unapproved; checkout rejects
# status !== 'approved' with 400.
_r23x3_tok, _r23x3_uid, _ = _mk_email_user("r23x3", "صاحب نشاط R23 X3")
_r23x3_cust, _r23x3_cuid, _ = _mk_email_user("r23x3c", "عميل R23 X3")
_r23x3_other, _r23x3_other_uid, _ = _mk_email_user("r23x3o", "عميل آخر R23 X3")
s, _r23x3_v = call("POST", "/vendors", _r23x3_tok, {"nameAr": "نشاط اختبار R23 X3 — معلق", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "phone": "01012345670", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201) and _r23x3_v.get("status") == "pending", f"r23x3 vendor -> {s} {_r23x3_v}"
_r23x3_vid = _r23x3_v["id"]
s, _r23x3_p = call("POST", f"/vendors/{_r23x3_vid}/products", _r23x3_tok, {"description": "وصف منتج اختبار", "nameAr": "منتج R23 X3 معلق", "categoryId": _REST_CAT["id"], "price": 60, "stock": 5})
assert s in (200, 201) and _r23x3_p.get("id"), f"r23x3 product -> {s} {_r23x3_p}"
_r23x3_pid = _r23x3_p["id"]
# (a) logged-out / other-user vendor product list is empty; the owner
# still sees his own pending product; public GET /products hides it.
s, _r23x3_list_guest = call("GET", f"/vendors/{_r23x3_vid}/products")
check("R23 X3 logged-out GET /vendors/:id/products on a PENDING vendor returns []",
      s == 200 and _r23x3_list_guest == [], (_r23x3_list_guest, s))
s, _r23x3_list_other = call("GET", f"/vendors/{_r23x3_vid}/products", _r23x3_other)
check("R23 X3 another user GET /vendors/:id/products on a PENDING vendor returns []",
      s == 200 and _r23x3_list_other == [], (_r23x3_list_other, s))
s, _r23x3_list_owner = call("GET", f"/vendors/{_r23x3_vid}/products", _r23x3_tok)
check("R23 X3 owner GET /vendors/:id/products still lists his own pending product",
      s == 200 and any(p.get("id") == _r23x3_pid for p in _r23x3_list_owner), _r23x3_list_owner)
s, _r23x3_all = call("GET", "/products")
check("R23 X3 pending product is NOT in public GET /products",
      s == 200 and not any(p.get("id") == _r23x3_pid for p in _r23x3_all), len(_r23x3_all))
# (c) GET /products/:id: logged-out and another user -> 404, owner -> 200.
s, _r23x3_g_guest = call("GET", f"/products/{_r23x3_pid}")
check("R23 X3 logged-out GET /products/:id on a pending product -> 404",
      s == 404, (_r23x3_g_guest, s))
s, _r23x3_g_other = call("GET", f"/products/{_r23x3_pid}", _r23x3_other)
check("R23 X3 another user GET /products/:id on a pending product -> 404",
      s == 404, (_r23x3_g_other, s))
s, _r23x3_g_owner = call("GET", f"/products/{_r23x3_pid}", _r23x3_tok)
check("R23 X3 owner GET /products/:id on his pending product -> 200",
      s == 200 and _r23x3_g_owner.get("id") == _r23x3_pid, (_r23x3_g_owner, s))
# (b) checkout: an order for a pending vendor's product -> 400, and a
# service booking for the pending vendor -> 400.
s, _r23x3_ord = call("POST", "/orders", _r23x3_cust, {"vendorId": _r23x3_vid, "items": [{"productId": _r23x3_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
check("R23 X3 POST /orders for a PENDING vendor's product -> 400",
      s == 400, (_r23x3_ord, s))
_r23x3_date = (_cairo_today() + datetime.timedelta(days=_OFF + 12)).isoformat()
s, _r23x3_sb = call("POST", "/bookings/service", _r23x3_cust, {
    "vendorId": _r23x3_vid, "productId": _r23x3_pid, "date": _r23x3_date,
    "timeSlot": "morning", "paymentMethod": "vodafone_cash"})
check("R23 X3 POST /bookings/service for a PENDING vendor -> 400",
      s == 400, (_r23x3_sb, s))
# After approval the same order succeeds and the product goes public.
s, _r23x3_appr = call("POST", f"/vendors/{_r23x3_vid}/approve", admin, {"amountMonthly": 0, "commissionPercent": 10})
assert s in (200, 201), f"r23x3 approve -> {s} {_r23x3_appr}"
s, _r23x3_ord2 = call("POST", "/orders", _r23x3_cust, {"vendorId": _r23x3_vid, "items": [{"productId": _r23x3_pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
check("R23 X3 POST /orders succeeds AFTER approval",
      s in (200, 201) and _r23x3_ord2.get("id"), (_r23x3_ord2, s))
s, _r23x3_g_pub = call("GET", f"/products/{_r23x3_pid}")
check("R23 X3 logged-out GET /products/:id -> 200 AFTER approval",
      s == 200 and _r23x3_g_pub.get("id") == _r23x3_pid, (_r23x3_g_pub, s))
s, _r23x3_list_pub = call("GET", f"/vendors/{_r23x3_vid}/products")
check("R23 X3 logged-out GET /vendors/:id/products lists it AFTER approval",
      s == 200 and any(p.get("id") == _r23x3_pid for p in _r23x3_list_pub), _r23x3_list_pub)

# ================= FIX ROUND 25 — Z2 (unpaid refund must not 500/cancel) + Z4 (wallet requestNumber survives merchant delete) =================
# Z2 repro (exact): fresh customer order, paymentMethod vodafone_cash
# (status awaiting_payment_confirmation, paymentStatus unpaid), then
# POST /refunds {orderId} as that customer. Pre-fix: 500
# {"statusCode":500,"message":"Internal server error"} AND the order
# was silently cancelled first (doCancelOrder creates a request for
# paid orders only, so presentRefund(null) threw). Fixed: the request
# is recorded as a visible rejected zero-amount outcome (rule
# 'not_paid') and the order stays active awaiting payment.
# The booking twin had the identical crash (cancelBooking also
# creates a request for paid bookings only) and is fixed the same way.
# Z4: after a merchant is deleted the buyer's wallet JSON diff was
# only entries[0].requestNumber 'RF-…' -> null — the user-delete
# cascade deleted the refund-request row the ledger entry linked to.
# Preserving the ROW was tried and reverted: R17 pins the opposite
# contract ("rejected refund row is gone with the vendor" — the
# cascade deletes settled/rejected request rows with the business,
# and the pending deduction dies with it), so keeping the rows would
# break the merchant-delete flow. The fix is the number instead:
# every ledger entry snapshots its requestNumber at write time (same
# pattern as the round-21 vendorName snapshot), so the wallet history
# keeps its reference even though the row is gone. Both
# merchant-delete paths are covered below: DELETE /admin/users/:id
# (the path that deletes the rows — the row is asserted GONE here,
# which is what proves the snapshot, not a live join, carries the
# number) and DELETE /vendors/:id (owner hard-delete, which never
# deleted request rows).
def _r25_wallet_entry(req_id):
    s, _w = call("GET", "/wallet/mine", customer)
    assert s == 200, f"R25 wallet mine -> {s} {_w}"
    return next((e for e in (_w.get("entries") or []) if e.get("refundRequestId") == req_id), None), _w

# --- Z2: unpaid order refund ---
s, _r25_w0 = call("GET", "/wallet/mine", customer)
_r25_bal0 = float(_r25_w0.get("totalBalance") or 0) if s == 200 else None
s, _r25_o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
_r25_oid = _r25_o.get("id") if s in (200, 201) else None
check("R25 Z2 unpaid order created (awaiting_payment_confirmation / unpaid)",
      s in (200, 201) and _r25_oid is not None and _r25_o.get("status") == "awaiting_payment_confirmation"
      and _r25_o.get("paymentStatus") == "awaiting_payment_confirmation", _r25_o)
if _r25_oid:
    s, _r25_rf = call("POST", "/refunds", customer, {"orderId": _r25_oid, "reason": "اختبار R25"})
    check("R25 Z2 POST /refunds on UNPAID order is NOT a 500 (rejected zero-amount request)",
          s in (200, 201) and str(_r25_rf.get("requestNumber") or "").startswith("RF-")
          and _r25_rf.get("status") == "rejected" and float(_r25_rf.get("amount") or 0) == 0
          and _r25_rf.get("rule") == "not_paid", (_r25_rf, s))
    s, _r25_og = call("GET", f"/orders/{_r25_oid}", customer)
    check("R25 Z2 unpaid order is NOT cancelled by the refund request (still awaiting payment)",
          s == 200 and _r25_og.get("status") == "awaiting_payment_confirmation"
          and _r25_og.get("paymentStatus") == "awaiting_payment_confirmation", _r25_og)
    s, _r25_rf2 = call("POST", "/refunds", customer, {"orderId": _r25_oid, "reason": "اختبار R25"})
    check("R25 Z2 repeat refund on the unpaid order is idempotent (same rejected request, order still active)",
          s in (200, 201) and _r25_rf2.get("id") == _r25_rf.get("id")
          and _r25_rf2.get("status") == "rejected", (_r25_rf2, s))
    s, _r25_og2 = call("GET", f"/orders/{_r25_oid}", customer)
    check("R25 Z2 order still active after the repeat refund request",
          s == 200 and _r25_og2.get("status") == "awaiting_payment_confirmation", _r25_og2)
    s, _r25_w1 = call("GET", "/wallet/mine", customer)
    check("R25 Z2 unpaid refund moves no wallet money",
          s == 200 and float(_r25_w1.get("totalBalance") or 0) == _r25_bal0, _r25_w1)
    # Cleanup: cancel the still-active unpaid order so it leaves no
    # live order behind for later delete-guard checks.
    s, _r25_cx = call("POST", f"/orders/{_r25_oid}/cancel", customer, {"reason": "تنظيف اختبار R25"})
    check("R25 Z2 unpaid order cancels cleanly afterwards",
          s in (200, 201) and _r25_cx.get("status") == "cancelled", _r25_cx)

# --- Z2 twin: unpaid booking refund ---
# NOTE: own date (_OFF+4, unused anywhere else in the suite) + 10:00 —
# FIELD_DATE 11:00 is held by the R24 Y1 booking and 10:00/12:00-14:00
# by earlier field bookings, so a fresh slot avoids a 409 here.
_r25_bdate = (_cairo_today() + datetime.timedelta(days=_OFF + 4)).isoformat()
s, _r25_b = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r25_bdate, "startTime": "10:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r25_bid = _r25_b.get("id") if s in (200, 201) else None
check("R25 Z2 unpaid booking created (awaiting_payment_confirmation)",
      s in (200, 201) and _r25_bid is not None and _r25_b.get("status") == "awaiting_payment_confirmation", _r25_b)
if _r25_bid:
    s, _r25_brf = call("POST", "/refunds", customer, {"bookingId": _r25_bid, "reason": "اختبار R25"})
    check("R25 Z2 POST /refunds on UNPAID booking is NOT a 500 (rejected zero-amount request)",
          s in (200, 201) and str(_r25_brf.get("requestNumber") or "").startswith("RF-")
          and _r25_brf.get("status") == "rejected" and float(_r25_brf.get("amount") or 0) == 0
          and _r25_brf.get("rule") == "not_paid", (_r25_brf, s))
    s, _r25_bg = call("GET", f"/bookings/{_r25_bid}", customer)
    check("R25 Z2 unpaid booking is NOT cancelled by the refund request",
          s == 200 and _r25_bg.get("status") == "awaiting_payment_confirmation", _r25_bg)

# --- Z4 helper: one merchant + paid order -> approved refund -> wallet credit ---
def _r25_merchant_with_credit(tag):
    """Create a merchant user + approved vendor + product, place a paid
    order as the seed customer, cancel it, approve the refund. Returns
    (merchant_token, merchant_uid, vendor_id, request_id, request_number)."""
    mtok, muid, _ = _mk_email_user(f"r25{tag}", f"تاجر اختبار R25 {tag}")
    s, _v = call("POST", "/vendors", mtok, {"nameAr": f"نشاط اختبار R25 {tag}", "categoryId": rest["categoryId"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
    assert s in (200, 201) and _v.get("id"), f"R25 {tag} vendor create -> {s} {_v}"
    _vid = _v["id"]
    s, _ap = call("PATCH", f"/vendors/{_vid}/status", admin, {"status": "approved"})
    assert s == 200 and _ap.get("status") == "approved", f"R25 {tag} vendor approve -> {s} {_ap}"
    # بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي
    # معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر.
    s, _b = call("POST", f"/subscriptions/vendor/{_vid}/grant-trial", admin, {"days": 365})
    assert s in (200, 201), f"R25 {tag} first-listing allowance -> {s} {_b}"
    # A fresh vendor offers no direct payment method until its wallets
    # are configured (createOrder 400s otherwise) — give it a Vodafone
    # wallet so vodafone_cash orders can be placed on it.
    s, _pd = call("PATCH", f"/vendors/{_vid}/payment-details", mtok,
                  {"paymentDetails": {"wallets": {"vodafone": "01012345678"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s in (200, 201), f"R25 {tag} payment-details -> {s} {_pd}"
    s, _p = call("POST", f"/vendors/{_vid}/products", mtok, {"description": "وصف منتج اختبار", "nameAr": f"منتج اختبار R25 {tag}", "categoryId": rest["categoryId"], "price": 60, "stock": 10})
    assert s in (200, 201) and _p.get("id"), f"R25 {tag} product create -> {s} {_p}"
    s, _o = call("POST", "/orders", customer, {"vendorId": _vid, "items": [{"productId": _p["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
    assert s in (200, 201) and _o.get("id"), f"R25 {tag} order create -> {s} {_o}"
    s, _pay = pay_order(_o, mtok, customer)
    assert s in (200, 201) and _pay.get("paymentStatus") == "paid", f"R25 {tag} order paid -> {s} {_pay}"
    s, _cx = call("POST", f"/orders/{_o['id']}/cancel", customer, {"reason": "اختبار R25 Z4"})
    assert s in (200, 201) and _cx.get("status") == "cancelled", f"R25 {tag} order cancel -> {s} {_cx}"
    _req = (_cx.get("refund") or {}).get("refundRequestId")
    assert _req, f"R25 {tag} refund request missing: {_cx}"
    s, _apr = call("POST", f"/refunds/{_req}/approve", admin)
    assert s in (200, 201) and _apr.get("status") == "approved", f"R25 {tag} refund approve -> {s} {_apr}"
    _rn = _apr.get("requestNumber")
    _ent, _w = _r25_wallet_entry(_req)
    assert _ent is not None and _ent.get("requestNumber") == _rn, f"R25 {tag} wallet entry before delete: {_ent} vs {_rn}"
    return mtok, muid, _vid, _req, _rn

def _zero_vendor_wallet(vid):
    """Settle/spend every customer's per-vendor balance to zero
    (psql fixture, same pattern as R19 B-02e): wallet-extra P2-3
    blocks merchant/vendor delete while an unspent balance would
    be stranded; the historical approved refund then no longer
    blocks (2026-12-22)."""
    psql(f"INSERT INTO wallet_ledger (\"id\", \"userId\", \"vendorId\", \"kind\", \"amount\", \"balanceAfter\", \"createdAt\") "
         f"SELECT gen_random_uuid(), \"userId\", \"vendorId\", 'wallet_spend', -SUM(amount), 0, NOW() "
         f"FROM wallet_ledger WHERE \"vendorId\"='{vid}' GROUP BY \"userId\", \"vendorId\" "
         f"HAVING ABS(SUM(amount)) > 0.004;")

# --- Z4 path A: DELETE /admin/users/:id (the merchant's account) ---
_r25a_mtok, _r25a_muid, _r25a_vid, _r25a_req, _r25a_rn = _r25_merchant_with_credit("a")
check("R25 Z4-A merchant fixture ready (approved refund credited, wallet entry carries RF-…)",
      str(_r25a_rn or "").startswith("RF-"), _r25a_rn)
s, _r25a_wpre = call("GET", "/wallet/mine", customer)
_r25a_bal_pre = float(next((p.get("balance") for p in (_r25a_wpre.get("perVendor") or []) if p.get("vendorId") == _r25a_vid), 0))
_zero_vendor_wallet(_r25a_vid)
s, _r25a_del = delete_user_previewed(_r25a_muid, admin)
check("R25 Z4-A merchant user deleted (200)",
      s == 200 and _r25a_del.get("deleted") is True, (_r25a_del, s))
_r25a_ent, _r25a_wpost = _r25_wallet_entry(_r25a_req)
check("R25 Z4-A wallet entry keeps its requestNumber after the merchant user is deleted",
      _r25a_ent is not None and _r25a_ent.get("requestNumber") == _r25a_rn, _r25a_ent)
check("R25 Z4-A wallet entry amount + vendor name unchanged after delete (balance settled to zero first)",
      _r25a_ent is not None and float(_r25a_ent.get("amount") or 0) == 60
      and float(next((p.get("balance") for p in (_r25a_wpost.get("perVendor") or []) if p.get("vendorId") == _r25a_vid), 0)) == 0
      and _r25a_ent.get("vendorName"), _r25a_ent)
# The request ROW itself is gone with the vendor (R17 contract —
# the user-delete cascade deletes settled/rejected request rows;
# the R17 check "rejected refund row is gone with the vendor" pins
# it). The wallet entry still carries the number: that is the
# snapshot doing the work, not a live join — the row being gone is
# what proves it.
s, _r25a_mine = call("GET", "/refunds/mine", customer)
check("R25 Z4-A refund request row is gone with the vendor (R17 contract kept)",
      s == 200 and all(r.get("id") != _r25a_req
                       for r in (_r25a_mine if isinstance(_r25a_mine, list) else [])), _r25a_mine)
check("R25 Z4-A refund_requests row is gone in the DB (psql) yet the wallet keeps the number",
      psql(f"SELECT COUNT(*) FROM refund_requests WHERE id='{_r25a_req}'").strip() == "0"
      and _r25a_ent is not None and _r25a_ent.get("requestNumber") == _r25a_rn)

# --- Z4 path B: DELETE /vendors/:id (owner hard-delete of the business) ---
_r25b_mtok, _r25b_muid, _r25b_vid, _r25b_req, _r25b_rn = _r25_merchant_with_credit("b")
check("R25 Z4-B merchant fixture ready (approved refund credited, wallet entry carries RF-…)",
      str(_r25b_rn or "").startswith("RF-"), _r25b_rn)
_zero_vendor_wallet(_r25b_vid)
s, _r25b_del = call("DELETE", f"/vendors/{_r25b_vid}", admin)
check("R25 Z4-B vendor hard-deleted (200)",
      s == 200 and _r25b_del.get("deleted") is True, (_r25b_del, s))
_r25b_ent, _r25b_wpost = _r25_wallet_entry(_r25b_req)
check("R25 Z4-B wallet entry keeps its requestNumber after the vendor is hard-deleted",
      _r25b_ent is not None and _r25b_ent.get("requestNumber") == _r25b_rn, _r25b_ent)
check("R25 Z4-B wallet entry amount unchanged after the vendor is hard-deleted",
      _r25b_ent is not None and float(_r25b_ent.get("amount") or 0) == 60, _r25b_ent)
# Cleanup: the path-B merchant user no longer owns a vendor; remove the
# account so the run leaves no stray users behind.
s, _r25b_cudel = delete_user_previewed(_r25b_muid, admin)
check("R25 Z4-B merchant user deleted in cleanup (200)",
      s == 200 and _r25b_cudel.get("deleted") is True, (_r25b_cudel, s))

# ================= FIX ROUND 26 — W1 (unpaid cancel leaves a visible rejected zero-amount refund) + W2 (RefundRequest vendorName snapshot) + W3 (live-order guard on DELETE /vendors/:id) + W7 (role-accountant badge diagnosis) =================
# W1: the UI cancel dialog calls POST /orders/:id/cancel (doCancelOrder),
# not POST /refunds — before this round an unpaid cancel left NO refund
# row anywhere (response only carried a computed {amount 0, rule
# 'not_paid', request: null}). Now doCancelOrder (and the booking twin
# cancelBooking) also create the rejected zero-amount request via the
# deduping createRefundRequest; the order/booking still ends up
# 'cancelled'. POST /refunds on unpaid is unchanged (R25 Z2: 201 +
# order stays active).
# W2: RefundRequest now snapshots vendorName at creation (presentRefund
# reads the snapshot first). DELETE /vendors/:id keeps the request rows
# (unlike DELETE /admin/users/:id, which deletes them per the R17
# contract) — so the surviving surface after a business hard-delete is
# GET /refunds, asserted here. After a user delete the surviving surface
# is the wallet ledger (R25 Z4), asserted here with the name EQUAL to
# the business name (R25 only asserted it truthy).
# W3: DELETE /vendors/:id had no live-order guard — it cascade-deleted
# a live unpaid order. The guard (same rule as deleteUser) is now
# first inside its transaction.
# W7: diagnosis probe only — the backend is NOT stale: a plain user can
# legitimately hold customRoleId=role-accountant with no Employee row
# (the R19 accountant pattern), the directory data shows it, and the
# Roles card counts employees only (frontend). Nothing is changed on
# the seed customer 01000000003 here (psql read only).

def _r26_merchant(tag):
    """Minimal approved merchant: returns (token, uid, vendor_id, product_id, name)."""
    mtok, muid, _ = _mk_email_user(f"r26{tag}", f"تاجر اختبار R26 {tag}")
    _vname = f"نشاط اختبار R26 {tag}"
    s, _v = call("POST", "/vendors", mtok, {"nameAr": _vname, "categoryId": rest["categoryId"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
    assert s in (200, 201) and _v.get("id"), f"R26 {tag} vendor create -> {s} {_v}"
    _vid = _v["id"]
    s, _ap = call("PATCH", f"/vendors/{_vid}/status", admin, {"status": "approved"})
    assert s == 200 and _ap.get("status") == "approved", f"R26 {tag} vendor approve -> {s} {_ap}"
    # بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي
    # معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر.
    s, _b = call("POST", f"/subscriptions/vendor/{_vid}/grant-trial", admin, {"days": 365})
    assert s in (200, 201), f"R26 {tag} first-listing allowance -> {s} {_b}"
    s, _pd = call("PATCH", f"/vendors/{_vid}/payment-details", mtok,
                  {"paymentDetails": {"wallets": {"vodafone": "01012345678"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s in (200, 201), f"R26 {tag} payment-details -> {s} {_pd}"
    s, _p = call("POST", f"/vendors/{_vid}/products", mtok, {"description": "وصف منتج اختبار", "nameAr": f"منتج اختبار R26 {tag}", "categoryId": rest["categoryId"], "price": 60, "stock": 10})
    assert s in (200, 201) and _p.get("id"), f"R26 {tag} product create -> {s} {_p}"
    return mtok, muid, _vid, _p["id"], _vname

def _r26_unpaid_order(vid, pid, tok=None):
    s, _o = call("POST", "/orders", tok or customer, {"vendorId": vid, "items": [{"productId": pid, "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
    assert s in (200, 201) and _o.get("id"), f"R26 unpaid order -> {s} {_o}"
    return _o

def _r26_refunds_mine():
    s, _m = call("GET", "/refunds/mine", customer)
    assert s == 200, f"R26 /refunds/mine -> {s} {_m}"
    return _m if isinstance(_m, list) else []

def _r26_refunds_admin():
    s, _a = call("GET", "/refunds", admin)
    assert s == 200, f"R26 /refunds (admin) -> {s} {_a}"
    return _a if isinstance(_a, list) else []

# --- W1: unpaid ORDER cancel leaves a visible rejected zero-amount request ---
s, _w1_o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
_w1_oid = _w1_o.get("id") if s in (200, 201) else None
check("R26 W1 unpaid order created (awaiting_payment_confirmation)",
      s in (200, 201) and _w1_oid is not None and _w1_o.get("status") == "awaiting_payment_confirmation", _w1_o)
if _w1_oid:
    s, _w1_cx = call("POST", f"/orders/{_w1_oid}/cancel", customer, {"reason": "اختبار R26 W1"})
    _w1_rf = (_w1_cx.get("refund") or {})
    _w1_req = _w1_rf.get("request") or {}
    check("R26 W1 unpaid order cancel returns a rejected zero-amount request row (not null)",
          s in (200, 201) and _w1_cx.get("status") == "cancelled"
          and float(_w1_rf.get("amount") or 0) == 0 and _w1_rf.get("rule") == "not_paid"
          and str(_w1_rf.get("requestNumber") or "").startswith("RF-")
          and _w1_req.get("status") == "rejected" and float(_w1_req.get("amount") or 0) == 0, (_w1_cx, s))
    _w1_rid = _w1_rf.get("refundRequestId")
    s, _w1_mine = call("GET", "/refunds/mine", customer)
    _w1_row = next((r for r in (_w1_mine if isinstance(_w1_mine, list) else []) if r.get("id") == _w1_rid), None)
    check("R26 W1 rejected zero-amount request is visible via /refunds/mine",
          s == 200 and _w1_row is not None and _w1_row.get("status") == "rejected"
          and _w1_row.get("rule") == "not_paid" and float(_w1_row.get("amount") or 0) == 0, _w1_row)
    s, _w1_all = call("GET", "/refunds", admin)
    _w1_arow = next((r for r in (_w1_all if isinstance(_w1_all, list) else []) if r.get("id") == _w1_rid), None)
    check("R26 W1 rejected zero-amount request is visible in the owner's Refunds list",
          s == 200 and _w1_arow is not None and _w1_arow.get("status") == "rejected", _w1_arow)
    s, _w1_cx2 = call("POST", f"/orders/{_w1_oid}/cancel", customer, {"reason": "تكرار"})
    check("R26 W1 re-cancelling an already-cancelled order is a 400 (no second row)",
          s == 400, (_w1_cx2, s))
    _w1_rows = [r for r in _r26_refunds_mine() if r.get("orderId") == _w1_oid]
    check("R26 W1 exactly ONE refund row exists for the cancelled unpaid order",
          len(_w1_rows) == 1, _w1_rows)

# --- W1: POST /refunds on unpaid still 201 + order stays; then cancel dedups ---
_w1b_o = _r26_unpaid_order(rest["id"], p1["id"])
_w1b_oid = _w1b_o["id"]
s, _w1b_rf = call("POST", "/refunds", customer, {"orderId": _w1b_oid, "reason": "اختبار R26"})
check("R26 W1 POST /refunds on unpaid still 201 rejected zero-amount (R25 Z2 unchanged)",
      s in (200, 201) and str(_w1b_rf.get("requestNumber") or "").startswith("RF-")
      and _w1b_rf.get("status") == "rejected" and float(_w1b_rf.get("amount") or 0) == 0
      and _w1b_rf.get("rule") == "not_paid", (_w1b_rf, s))
s, _w1b_og = call("GET", f"/orders/{_w1b_oid}", customer)
check("R26 W1 order stays active after POST /refunds on unpaid",
      s == 200 and _w1b_og.get("status") == "awaiting_payment_confirmation", _w1b_og)
s, _w1b_rf2 = call("POST", "/refunds", customer, {"orderId": _w1b_oid, "reason": "اختبار R26"})
check("R26 W1 repeat POST /refunds on unpaid is idempotent (same request)",
      s in (200, 201) and _w1b_rf2.get("id") == _w1b_rf.get("id"), (_w1b_rf2, s))
s, _w1b_cx = call("POST", f"/orders/{_w1b_oid}/cancel", customer, {"reason": "اختبار R26 W1"})
_w1b_cxrf = (_w1b_cx.get("refund") or {})
check("R26 W1 cancel after POST /refunds reuses the same rejected request (dedup, no second row)",
      s in (200, 201) and _w1b_cx.get("status") == "cancelled"
      and _w1b_cxrf.get("refundRequestId") == _w1b_rf.get("id"), (_w1b_cx, s))
_w1b_rows = [r for r in _r26_refunds_mine() if r.get("orderId") == _w1b_oid]
check("R26 W1 exactly ONE refund row exists after refund-then-cancel on the unpaid order",
      len(_w1b_rows) == 1 and _w1b_rows[0].get("id") == _w1b_rf.get("id"), _w1b_rows)

# --- W1: paid cancel still creates exactly ONE pending request ---
_w1c_mtok, _w1c_muid, _w1c_vid, _w1c_pid, _w1c_name = _r26_merchant("w1c")
_w1c_o = _r26_unpaid_order(_w1c_vid, _w1c_pid)
s, _w1c_pay = pay_order(_w1c_o, _w1c_mtok, customer)
check("R26 W1 paid-cancel fixture: order paid",
      s in (200, 201) and _w1c_pay.get("paymentStatus") == "paid", (_w1c_pay, s))
s, _w1c_cx = call("POST", f"/orders/{_w1c_o['id']}/cancel", customer, {"reason": "اختبار R26 W1"})
_w1c_rf = (_w1c_cx.get("refund") or {})
_w1c_req = _w1c_rf.get("request") or {}
check("R26 W1 paid cancel creates ONE pending request (amount 60)",
      s in (200, 201) and _w1c_cx.get("status") == "cancelled"
      and _w1c_req.get("status") == "pending" and float(_w1c_req.get("amount") or 0) == 60, (_w1c_cx, s))
_w1c_rows = [r for r in _r26_refunds_mine() if r.get("orderId") == _w1c_o["id"]]
check("R26 W1 exactly ONE refund row exists for the cancelled paid order",
      len(_w1c_rows) == 1, _w1c_rows)
# Cleanup: approve the pending request (so the vendor delete is not
# blocked by an unsettled refund), then remove the fixture vendor + user.
s, _w1c_apr = call("POST", f"/refunds/{_w1c_rf.get('refundRequestId')}/approve", admin)
check("R26 W1 paid-cancel fixture: refund approved in cleanup",
      s in (200, 201) and _w1c_apr.get("status") == "approved", (_w1c_apr, s))
_zero_vendor_wallet(_w1c_vid)
s, _w1c_del = call("DELETE", f"/vendors/{_w1c_vid}", admin)
check("R26 W1 paid-cancel fixture: vendor deleted in cleanup",
      s == 200 and _w1c_del.get("deleted") is True, (_w1c_del, s))
s, _w1c_udel = delete_user_previewed(_w1c_muid, admin)
check("R26 W1 paid-cancel fixture: merchant user deleted in cleanup",
      s == 200 and _w1c_udel.get("deleted") is True, (_w1c_udel, s))

# --- W1 twin: unpaid BOOKING cancel leaves a visible rejected zero-amount request ---
_w1bk_date = (_cairo_today() + datetime.timedelta(days=_OFF + 5)).isoformat()
s, _w1bk = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _w1bk_date, "startTime": "10:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_w1bk_id = _w1bk.get("id") if s in (200, 201) else None
check("R26 W1 unpaid booking created (awaiting_payment_confirmation)",
      s in (200, 201) and _w1bk_id is not None and _w1bk.get("status") == "awaiting_payment_confirmation", _w1bk)
if _w1bk_id:
    s, _w1bk_cx = call("POST", f"/bookings/{_w1bk_id}/cancel", customer)
    _w1bk_rf = (_w1bk_cx.get("refund") or {})
    _w1bk_req = _w1bk_rf.get("request") or {}
    check("R26 W1 unpaid booking cancel returns a rejected zero-amount request row",
          s in (200, 201) and _w1bk_cx.get("status") == "cancelled"
          and float(_w1bk_rf.get("amount") or 0) == 0 and _w1bk_rf.get("rule") == "not_paid"
          and str(_w1bk_rf.get("requestNumber") or "").startswith("RF-")
          and _w1bk_req.get("status") == "rejected", (_w1bk_cx, s))
    _w1bk_rows = [r for r in _r26_refunds_mine() if r.get("bookingId") == _w1bk_id]
    check("R26 W1 rejected request for the unpaid booking is visible via /refunds/mine",
          len(_w1bk_rows) == 1 and _w1bk_rows[0].get("status") == "rejected", _w1bk_rows)
    # Refund-then-cancel dedup on the booking twin (fresh slot).
    _w1bk2_date = (_cairo_today() + datetime.timedelta(days=_OFF + 6)).isoformat()
    s, _w1bk2 = call("POST", "/bookings", customer, {
        "resourceId": field_res["id"], "date": _w1bk2_date, "startTime": "10:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    _w1bk2_id = _w1bk2.get("id") if s in (200, 201) else None
    check("R26 W1 second unpaid booking created for refund-then-cancel",
          s in (200, 201) and _w1bk2_id is not None, _w1bk2)
    if _w1bk2_id:
        s, _w1bk2_rf = call("POST", "/refunds", customer, {"bookingId": _w1bk2_id, "reason": "اختبار R26"})
        check("R26 W1 POST /refunds on unpaid booking still 201 rejected (R25 Z2 twin unchanged)",
              s in (200, 201) and _w1bk2_rf.get("status") == "rejected"
              and _w1bk2_rf.get("rule") == "not_paid", (_w1bk2_rf, s))
        s, _w1bk2_cx = call("POST", f"/bookings/{_w1bk2_id}/cancel", customer)
        _w1bk2_cxrf = (_w1bk2_cx.get("refund") or {})
        check("R26 W1 booking cancel after POST /refunds reuses the same rejected request",
              s in (200, 201) and _w1bk2_cx.get("status") == "cancelled"
              and _w1bk2_cxrf.get("refundRequestId") == _w1bk2_rf.get("id"), (_w1bk2_cx, s))
        _w1bk2_rows = [r for r in _r26_refunds_mine() if r.get("bookingId") == _w1bk2_id]
        check("R26 W1 exactly ONE refund row exists after refund-then-cancel on the unpaid booking",
              len(_w1bk2_rows) == 1, _w1bk2_rows)

# --- W2 path B: refund approved -> business hard-deleted -> GET /refunds keeps vendor name ---
_w2b_mtok, _w2b_muid, _w2b_vid, _w2b_req, _w2b_rn = _r25_merchant_with_credit("r26w2b")
_w2b_name = "نشاط اختبار R25 r26w2b"
check("R26 W2-B fixture ready (approved refund, wallet credited)",
      str(_w2b_rn or "").startswith("RF-"), _w2b_rn)
# (product id for the fixture vendor: re-read it from the vendor's products)
s, _w2b_prods = call("GET", f"/vendors/{_w2b_vid}/products", _w2b_mtok)
_w2b_pid = _w2b_prods[0]["id"] if s == 200 and _w2b_prods else None
check("R26 W2-B fixture product resolvable", _w2b_pid is not None, _w2b_prods)
if _w2b_pid:
    _w2b_uo = _r26_unpaid_order(_w2b_vid, _w2b_pid)
    s, _w2b_ucx = call("POST", f"/orders/{_w2b_uo['id']}/cancel", customer, {"reason": "اختبار R26 W2"})
    _w2b_urf = (_w2b_ucx.get("refund") or {})
    check("R26 W2-B unpaid order cancelled first (W1 rejected row on the same vendor)",
          s in (200, 201) and _w2b_urf.get("refundRequestId"), (_w2b_ucx, s))
    _w2b_urid = _w2b_urf.get("refundRequestId")
else:
    _w2b_urid = None
_zero_vendor_wallet(_w2b_vid)
s, _w2b_del = call("DELETE", f"/vendors/{_w2b_vid}", admin)
check("R26 W2-B vendor hard-deleted (200)",
      s == 200 and _w2b_del.get("deleted") is True, (_w2b_del, s))
_w2b_mine = _r26_refunds_mine()
_w2b_row = next((r for r in _w2b_mine if r.get("id") == _w2b_req), None)
check("R26 W2-B GET /refunds/mine still shows the approved request with the vendor NAME after the business is deleted",
      _w2b_row is not None and _w2b_row.get("vendorName") == _w2b_name
      and _w2b_row.get("requestNumber") == _w2b_rn and float(_w2b_row.get("amount") or 0) == 60, _w2b_row)
_w2b_admin_rows = _r26_refunds_admin()
_w2b_arow = next((r for r in _w2b_admin_rows if r.get("id") == _w2b_req), None)
check("R26 W2-B owner's Refunds list still shows the vendor NAME after the business is deleted",
      _w2b_arow is not None and _w2b_arow.get("vendorName") == _w2b_name
      and _w2b_arow.get("requestNumber") == _w2b_rn, _w2b_arow)
if _w2b_urid:
    _w2b_urow = next((r for r in _w2b_mine if r.get("id") == _w2b_urid), None)
    check("R26 W2-B the zero-amount rejected row also keeps the vendor NAME after the business is deleted",
          _w2b_urow is not None and _w2b_urow.get("vendorName") == _w2b_name
          and _w2b_urow.get("status") == "rejected", _w2b_urow)
s, _w2b_udel = delete_user_previewed(_w2b_muid, admin)
check("R26 W2-B merchant user deleted in cleanup",
      s == 200 and _w2b_udel.get("deleted") is True, (_w2b_udel, s))

# --- W2 path A: refund approved -> merchant USER deleted -> wallet keeps name + number ---
_w2a_mtok, _w2a_muid, _w2a_vid, _w2a_req, _w2a_rn = _r25_merchant_with_credit("r26w2a")
_w2a_name = "نشاط اختبار R25 r26w2a"
_w2a_ent_pre, _w2a_wpre = _r25_wallet_entry(_w2a_req)
check("R26 W2-A fixture ready (wallet entry carries the vendor name before delete)",
      _w2a_ent_pre is not None and _w2a_ent_pre.get("vendorName") == _w2a_name
      and _w2a_ent_pre.get("requestNumber") == _w2a_rn, _w2a_ent_pre)
_zero_vendor_wallet(_w2a_vid)
s, _w2a_del = delete_user_previewed(_w2a_muid, admin)
check("R26 W2-A merchant user deleted (200)",
      s == 200 and _w2a_del.get("deleted") is True, (_w2a_del, s))
_w2a_ent, _w2a_wpost = _r25_wallet_entry(_w2a_req)
check("R26 W2-A wallet entry keeps the vendor NAME (equal to the business name) after the merchant user is deleted",
      _w2a_ent is not None and _w2a_ent.get("vendorName") == _w2a_name
      and _w2a_ent.get("requestNumber") == _w2a_rn and float(_w2a_ent.get("amount") or 0) == 60, _w2a_ent)
# The request ROW itself is gone by the R17 contract (user-delete
# cascade) — the wallet is the surviving surface on this path, not
# GET /refunds. Asserting the absence pins that contract.
_w2a_mine = _r26_refunds_mine()
check("R26 W2-A refund request row is gone with the user delete (R17 contract kept)",
      all(r.get("id") != _w2a_req for r in _w2a_mine), _w2a_mine)

# --- W3: live-order guard on DELETE /vendors/:id ---
_w3a_mtok, _w3a_muid, _w3a_vid, _w3a_pid, _w3a_name = _r26_merchant("w3a")
_w3a_o = _r26_unpaid_order(_w3a_vid, _w3a_pid)
s, _w3a_del = call("DELETE", f"/vendors/{_w3a_vid}", admin)
check("R26 W3 business delete with a live order from another customer is 409",
      s == 409 and "طلب نشط من عملاء تانيين" in json.dumps(_w3a_del, ensure_ascii=False), (_w3a_del, s))
s, _w3a_vget = call("GET", f"/vendors/{_w3a_vid}", admin)
check("R26 W3 business is intact after the refused delete",
      s == 200 and _w3a_vget.get("id") == _w3a_vid, (_w3a_vget, s))
s, _w3a_oget = call("GET", f"/orders/{_w3a_o['id']}", customer)
check("R26 W3 the live order is intact after the refused delete",
      s == 200 and _w3a_oget.get("status") == "awaiting_payment_confirmation", _w3a_oget)
s, _w3a_cx = call("POST", f"/orders/{_w3a_o['id']}/cancel", customer, {"reason": "اختبار R26 W3"})
check("R26 W3 the live order cancels cleanly",
      s in (200, 201) and _w3a_cx.get("status") == "cancelled", (_w3a_cx, s))
s, _w3a_del2 = call("DELETE", f"/vendors/{_w3a_vid}", admin)
check("R26 W3 business delete succeeds after the order is cancelled",
      s == 200 and _w3a_del2.get("deleted") is True, (_w3a_del2, s))
s, _w3a_vget2 = call("GET", f"/vendors/{_w3a_vid}", admin)
check("R26 W3 business is gone after the allowed delete",
      s == 404, (_w3a_vget2, s))
s, _w3a_udel = delete_user_previewed(_w3a_muid, admin)
check("R26 W3-A merchant user deleted in cleanup",
      s == 200 and _w3a_udel.get("deleted") is True, (_w3a_udel, s))

# --- W3: unsettled-refund variant blocks too; approval unblocks ---
_w3b_mtok, _w3b_muid, _w3b_vid, _w3b_pid, _w3b_name = _r26_merchant("w3b")
_w3b_o = _r26_unpaid_order(_w3b_vid, _w3b_pid)
s, _w3b_pay = pay_order(_w3b_o, _w3b_mtok, customer)
check("R26 W3-B fixture: order paid",
      s in (200, 201) and _w3b_pay.get("paymentStatus") == "paid", (_w3b_pay, s))
s, _w3b_cx = call("POST", f"/orders/{_w3b_o['id']}/cancel", customer, {"reason": "اختبار R26 W3"})
_w3b_req = ((_w3b_cx.get("refund") or {}).get("refundRequestId"))
check("R26 W3-B fixture: paid cancel created a pending refund request",
      s in (200, 201) and _w3b_req, (_w3b_cx, s))
s, _w3b_del = call("DELETE", f"/vendors/{_w3b_vid}", admin)
check("R26 W3 business delete with an unsettled refund from another customer is 409",
      s == 409 and "طلب استرداد لم يُحسم من عملاء تانيين" in json.dumps(_w3b_del, ensure_ascii=False), (_w3b_del, s))
s, _w3b_vget = call("GET", f"/vendors/{_w3b_vid}", admin)
check("R26 W3-B business is intact after the refused delete",
      s == 200 and _w3b_vget.get("id") == _w3b_vid, (_w3b_vget, s))
s, _w3b_apr = call("POST", f"/refunds/{_w3b_req}/approve", admin)
check("R26 W3-B fixture: refund approved (approved is NOT unsettled, R19)",
      s in (200, 201) and _w3b_apr.get("status") == "approved", (_w3b_apr, s))
_zero_vendor_wallet(_w3b_vid)
s, _w3b_del2 = call("DELETE", f"/vendors/{_w3b_vid}", admin)
check("R26 W3 business delete succeeds once the refund is approved and its balance settled",
      s == 200 and _w3b_del2.get("deleted") is True, (_w3b_del2, s))
s, _w3b_udel = delete_user_previewed(_w3b_muid, admin)
check("R26 W3-B merchant user deleted in cleanup",
      s == 200 and _w3b_udel.get("deleted") is True, (_w3b_udel, s))

# --- W3: the owner's OWN orders never block ---
# CUS-101 (2026-12-17): the owner can no longer place that order via
# the API at all (403 «ده نشاطك» — pin it), so the live own-order
# fixture is a legacy row inserted directly (psql fixture pattern,
# like the W2 bulk orders). The delete guard must still treat it as
# the owner's own data, never as another customer's live order.
_w3c_mtok, _w3c_muid, _w3c_vid, _w3c_pid, _w3c_name = _r26_merchant("w3c")
s, _w3c_self = call("POST", "/orders", _w3c_mtok, {"vendorId": _w3c_vid, "items": [{"productId": _w3c_pid, "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
check("R26 W3-C owner self-order refused 403 (CUS-101 guard)",
      s == 403 and "ده نشاطك" in str(_w3c_self.get("message", "")), (_w3c_self, s))
_w3c_onum = f"R26W3C-{int(time.time())}"
psql(f"""INSERT INTO orders (id, "orderNumber", "userId", "vendorId", status, "paymentStatus",
        subtotal, "deliveryFee", total, "deliveryType", "paymentMethod", place, "createdAt", "updatedAt")
        VALUES (uuid_generate_v4(), '{_w3c_onum}', '{_w3c_muid}', '{_w3c_vid}',
        'awaiting_payment_confirmation', 'awaiting_payment_confirmation', 60, 0, 60, 'pickup', 'vodafone_cash', 'ديرب نجم', now(), now());""")
check("R26 W3-C fixture: legacy own live order exists on his business (SQL fixture)",
      psql(f"SELECT COUNT(*) FROM orders WHERE \"orderNumber\"='{_w3c_onum}' AND \"userId\"='{_w3c_muid}' AND \"vendorId\"='{_w3c_vid}' AND status='awaiting_payment_confirmation'").strip() == "1")
s, _w3c_del = call("DELETE", f"/vendors/{_w3c_vid}", admin)
check("R26 W3 business delete with only the owner's own live order succeeds (own orders never block)",
      s == 200 and _w3c_del.get("deleted") is True, (_w3c_del, s))
s, _w3c_udel = delete_user_previewed(_w3c_muid, admin)
check("R26 W3-C merchant user deleted in cleanup",
      s == 200 and _w3c_udel.get("deleted") is True, (_w3c_udel, s))

# --- W7: diagnosis probe (backend surfaces are consistent; the divergence is the frontend's employee-only Roles count) ---
# The seed assigns NO custom role to 01000000003 (read-only psql — the
# account itself is never touched: no password reset, no delete, no
# role change on it).
check("R26 W7 seed customer 01000000003 holds no custom role on a fresh DB",
      psql("SELECT COUNT(*) FROM users WHERE phone='01000000003' AND \"customRoleId\" IS NOT NULL").strip() == "0")
_w7_tok, _w7_uid, _w7_mail = _mk_email_user("r26w7", "مستخدم اختبار R26 W7")
s, _w7_roles = call("GET", "/admin/roles", admin)
_w7_ra = next((r for r in (_w7_roles if isinstance(_w7_roles, list) else []) if r.get("name") == "role-accountant"), None)
check("R26 W7 role-accountant exists in GET /admin/roles",
      s == 200 and _w7_ra is not None, _w7_roles)
if _w7_ra:
    s, _w7_asg = call("POST", f"/admin/users/{_w7_uid}/assign-role", admin, {"customRoleId": "role-accountant"})
    check("R26 W7 a plain user (no employee record) can hold role-accountant via assign-role",
          s in (200, 201) and _w7_asg.get("customRoleName") == "role-accountant", (_w7_asg, s))
    s, _w7_users = call("GET", "/admin/users", admin)
    _w7_row = next((u for u in (_w7_users if isinstance(_w7_users, list) else []) if u.get("id") == _w7_uid), None)
    check("R26 W7 the directory data (GET /admin/users) shows the custom role on the user",
          s == 200 and _w7_row is not None and bool(_w7_row.get("customRoleId")), _w7_row)
    s, _w7_emps = call("GET", "/admin/employees", admin)
    _w7_emp = next((e for e in (_w7_emps if isinstance(_w7_emps, list) else []) if e.get("userId") == _w7_uid), None)
    check("R26 W7 the same user has NO employee record (GET /admin/employees)",
          s == 200 and _w7_emp is None, _w7_emps)
    check("R26 W7 no employee row in the DB for the role-holding user (psql)",
          psql(f"SELECT COUNT(*) FROM employees WHERE \"userId\"='{_w7_uid}'").strip() == "0")
    # Cleanup: revoke the role, then delete the probe user.
    s, _w7_rev = call("POST", f"/admin/users/{_w7_uid}/assign-role", admin, {"customRoleId": None})
    check("R26 W7 probe role revoked in cleanup",
          s in (200, 201) and _w7_rev.get("customRoleId") is None, (_w7_rev, s))
    s, _w7_del = delete_user_previewed(_w7_uid, admin)
    check("R26 W7 probe user deleted in cleanup",
          s == 200 and _w7_del.get("deleted") is True, (_w7_del, s))

# --- W7 FIX: deleting an employee record clears the user's custom role ---
# Live cause (frontend worker's trace, confirmed in code): the directory
# badge reads the live customRoleId from GET /admin/users, while the
# Roles section counts employee records only. deleteEmployee removed
# the record but left users.customRoleId (+ scopeVendorId) set, so
# «مستخدم» 01000000003 — whose record was deleted in R23 X4 — kept
# the role-accountant badge with "assigned to nobody" in Roles. The
# fix clears both columns on record-delete. The probe user below is a
# fresh scratch account; 01000000003 is never touched.
_w7f_phone, _w7f_temp, _w7f_uid = _r15_mk_employee("r26w7fix", "محاسب")
s, _w7f_emps = call("GET", "/admin/employees", admin)
_w7f_emp = next((e for e in _w7f_emps if e.get("userId") == _w7f_uid), None) if s == 200 else None
_w7f_emp_id = _w7f_emp.get("id") if _w7f_emp else None
check("R26 W7-fix employee record created for the probe user",
      _w7f_emp_id is not None, _w7f_emp)
if _w7f_emp_id:
    s, _w7f_asg = call("POST", f"/admin/users/{_w7f_uid}/assign-role", admin,
                       {"customRoleId": "role-accountant", "scopeVendorId": rest["id"]})
    check("R26 W7-fix role-accountant (+ scope) assigned to the employee's user",
          s in (200, 201) and _w7f_asg.get("customRoleName") == "role-accountant"
          and _w7f_asg.get("scopeVendorId") == rest["id"], (_w7f_asg, s))
    s, _w7f_users = call("GET", "/admin/users", admin)
    _w7f_row = next((u for u in (_w7f_users if isinstance(_w7f_users, list) else []) if u.get("id") == _w7f_uid), None)
    check("R26 W7-fix directory data shows the custom role before the record-delete",
          s == 200 and _w7f_row is not None and bool(_w7f_row.get("customRoleId"))
          and _w7f_row.get("scopeVendorId") == rest["id"], _w7f_row)
    s, _w7f_term = call("PATCH", f"/admin/employees/{_w7f_emp_id}", admin, {"accountStatus": "terminated"})
    check("R26 W7-fix employee terminated via PATCH",
          s == 200 and _w7f_term.get("accountStatus") == "terminated", _w7f_term)
    # Role-audit fix round: termination itself now auto-revokes the
    # directly assigned custom role (the audit caveat — a terminated
    # employee kept the role until the owner revoked it by hand). The
    # directory must already show no role right after the terminate,
    # BEFORE the record is deleted — so the record-delete below
    # honestly reports roleCleared False (nothing left for it to clear).
    s, _w7f_users_t = call("GET", "/admin/users", admin)
    _w7f_row_t = next((u for u in (_w7f_users_t if isinstance(_w7f_users_t, list) else []) if u.get("id") == _w7f_uid), None)
    check("R26 W7-fix termination already auto-revoked the custom role (directory clean before record-delete)",
          s == 200 and _w7f_row_t is not None and _w7f_row_t.get("customRoleId") is None
          and _w7f_row_t.get("scopeVendorId") is None, _w7f_row_t)
    s, _w7f_del = call("DELETE", f"/admin/employees/{_w7f_emp_id}", admin)
    check("R26 W7-fix record-delete reports roleCleared False (role was already auto-revoked at termination)",
          s == 200 and _w7f_del.get("deleted") is True and _w7f_del.get("roleCleared") is False, (_w7f_del, s))
    s, _w7f_users2 = call("GET", "/admin/users", admin)
    _w7f_row2 = next((u for u in (_w7f_users2 if isinstance(_w7f_users2, list) else []) if u.get("id") == _w7f_uid), None)
    check("R26 W7-fix directory data no longer shows any custom role after the record-delete",
          s == 200 and _w7f_row2 is not None and _w7f_row2.get("customRoleId") is None
          and _w7f_row2.get("scopeVendorId") is None, _w7f_row2)
    s, _w7f_emps2 = call("GET", "/admin/employees", admin)
    check("R26 W7-fix employee record is gone from the list",
          s == 200 and all(e.get("id") != _w7f_emp_id for e in _w7f_emps2), _w7f_emps2)
    check("R26 W7-fix the user account itself survives the record-delete (same phone, still listed)",
          _w7f_row2 is not None and _w7f_row2.get("phone") == _w7f_phone, _w7f_row2)
    # Cleanup: remove the probe account (no live orders, no record left).
    s, _w7f_udel = delete_user_previewed(_w7f_uid, admin)
    check("R26 W7-fix probe user deleted in cleanup",
          s == 200 and _w7f_udel.get("deleted") is True, (_w7f_udel, s))
    # Second probe — the record-delete path still clears a role of its
    # own when one is present at delete time: terminate (auto-revokes),
    # re-assign the role to the terminated record's user, then delete
    # the record and expect roleCleared True from the delete itself.
    _w7f2_phone, _w7f2_temp, _w7f2_uid = _r15_mk_employee("r26w7fix2", "محاسب")
    s, _w7f2_emps = call("GET", "/admin/employees", admin)
    _w7f2_emp = next((e for e in _w7f2_emps if e.get("userId") == _w7f2_uid), None) if s == 200 else None
    _w7f2_emp_id = _w7f2_emp.get("id") if _w7f2_emp else None
    check("R26 W7-fix second probe employee record created",
          _w7f2_emp_id is not None, _w7f2_emp)
    if _w7f2_emp_id:
        s, _w7f2_term = call("PATCH", f"/admin/employees/{_w7f2_emp_id}", admin, {"accountStatus": "terminated"})
        check("R26 W7-fix second probe employee terminated",
              s == 200 and _w7f2_term.get("accountStatus") == "terminated", _w7f2_term)
        s, _w7f2_asg = call("POST", f"/admin/users/{_w7f2_uid}/assign-role", admin,
                           {"customRoleId": "role-accountant", "scopeVendorId": rest["id"]})
        check("R26 W7-fix role re-assigned to the terminated record's user",
              s in (200, 201) and _w7f2_asg.get("customRoleName") == "role-accountant", (_w7f2_asg, s))
        s, _w7f2_del = call("DELETE", f"/admin/employees/{_w7f2_emp_id}", admin)
        check("R26 W7-fix record-delete clears a role assigned after termination (roleCleared True)",
              s == 200 and _w7f2_del.get("deleted") is True and _w7f2_del.get("roleCleared") is True, (_w7f2_del, s))
        s, _w7f2_udel = delete_user_previewed(_w7f2_uid, admin)
        check("R26 W7-fix second probe user deleted in cleanup",
              s == 200 and _w7f2_udel.get("deleted") is True, (_w7f2_udel, s))

# ================= FIX ROUND 28 — X1 + Z1-server =================
# X1: GET /admin/reports/bookings-counts `ordersTotal` (the «إجمالي
#   الطلبات» summary card) must equal the details table's
#   `totals.orders` — both exclude cancelled orders. Before the fix
#   ordersTotal was orders.count() (all statuses) while totals.orders
#   excluded cancelled, so live read 5 vs 4 (the unattributed order
#   was the cancelled DN-MX22B4JM-BM0R class; probe-x1.mjs proved a
#   cancelled order is the ONLY class that drops out — pharmacy orders
#   ARE attributed, deleted vendors' orders leave BOTH counts).
# Z1-server (gap found this round): the browser driver (drive-z13)
#   proves the UI discards an impersonation session when the employee
#   is terminated, and F3 proves issuance + bell scoping — but no HTTP
#   check pinned the SERVER half: after termination, re-impersonation
#   and the employee's own login must both be refused at issuance
#   (auth.module.ts impersonateEmployee / employeeLogin check
#   accountStatus). NOTE (pinned behaviour, not a fix): JwtAuthGuard
#   verifies only signature/expiry, so a token issued BEFORE the
#   termination stays technically valid until expiry — Z1 invalidation
#   is the frontend discarding it (drive-z13 Path A/B). If server-side
#   revocation is ever required, that is a separate auth decision.
# Fixtures in scope: admin, _r15_a_tok (accountant), customer, rest,
#   pharm, p1, _r15_mk_employee. NOTE: these checks use only HTTP calls.
_r28_bc0_s, _r28_bc0 = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
_r28_bc0 = _r28_bc0 or {}
check("R28 X1 summary ordersTotal == details totals.orders == windows.all.orders (baseline)",
      _r28_bc0_s == 200 and _r28_bc0.get("ordersTotal") == (_r28_bc0.get("totals") or {}).get("orders")
      and _r28_bc0.get("ordersTotal") == ((_r28_bc0.get("windows") or {}).get("all") or {}).get("orders"),
      {"ordersTotal": _r28_bc0.get("ordersTotal"), "totals": _r28_bc0.get("totals"), "windows_all": (_r28_bc0.get("windows") or {}).get("all")})
_r28_base_total = _r28_bc0.get("ordersTotal")
s, _r28_o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "useWalletCredit": False})
check("R28 X1 probe order created (COD, unpaid)", s in (200, 201) and _r28_o.get("id"), _r28_o)
if _r28_o.get("id"):
    s, _r28_bc1 = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
    _r28_bc1 = _r28_bc1 or {}
    check("R28 X1 a live order is counted in ordersTotal AND totals.orders (+1 both)",
          s == 200 and _r28_bc1.get("ordersTotal") == (_r28_base_total or 0) + 1
          and (_r28_bc1.get("totals") or {}).get("orders") == ((_r28_bc0.get("totals") or {}).get("orders") or 0) + 1,
          {"before": _r28_bc0.get("ordersTotal"), "after": _r28_bc1.get("ordersTotal")})
    s, _r28_cx = call("POST", f"/orders/{_r28_o['id']}/cancel", customer, {"reason": "بروب R28 X1"})
    check("R28 X1 probe order cancelled", s in (200, 201) and _r28_cx.get("status") == "cancelled", _r28_cx)
    s, _r28_bc2 = call("GET", "/admin/reports/bookings-counts", _r15_a_tok)
    _r28_bc2 = _r28_bc2 or {}
    check("R28 X1 a cancelled order leaves BOTH counts (ordersTotal back to baseline, still == totals.orders)",
          s == 200 and _r28_bc2.get("ordersTotal") == _r28_base_total
          and _r28_bc2.get("ordersTotal") == (_r28_bc2.get("totals") or {}).get("orders")
          and _r28_bc2.get("ordersTotal") == ((_r28_bc2.get("windows") or {}).get("all") or {}).get("orders"),
          {"ordersTotal": _r28_bc2.get("ordersTotal"), "totals": _r28_bc2.get("totals")})
    s, _r28_mine = call("GET", "/orders/mine", customer)
    check("R28 X1 the cancelled order still EXISTS (it is excluded from the counts, not deleted)",
          s == 200 and any(o.get("id") == _r28_o["id"] and o.get("status") == "cancelled" for o in (_r28_mine if isinstance(_r28_mine, list) else [])), f"mine={len(_r28_mine) if isinstance(_r28_mine, list) else _r28_mine}")

# --- Z1-server: termination refuses re-impersonation; the unified
# login keeps working for the underlying account (employee:null) ---
_r28_z_phone, _r28_z_temp, _r28_z_uid = _r15_mk_employee("r28z1", "موظف اختبار Z1")
s, _r28_z_emps = call("GET", "/admin/employees", admin)
_r28_z_emp = next((e for e in _r28_z_emps if e.get("userId") == _r28_z_uid), None) if s == 200 else None
_r28_z_emp_id = _r28_z_emp.get("id") if _r28_z_emp else None
check("R28 Z1 probe employee record found", _r28_z_emp_id is not None, _r28_z_emp)
if _r28_z_emp_id:
    s, _r28_z_imp = call("POST", "/auth/impersonate", admin, {"employeeId": _r28_z_emp_id})
    check("R28 Z1 owner impersonates the active probe employee (token issued)",
          s in (200, 201) and _r28_z_imp.get("token") and _r28_z_imp.get("impersonated") is True, f"got {s}")
    s, _r28_z_term = call("PATCH", f"/admin/employees/{_r28_z_emp_id}", admin, {"accountStatus": "terminated"})
    check("R28 Z1 probe employee terminated via PATCH",
          s == 200 and _r28_z_term.get("accountStatus") == "terminated", _r28_z_term)
    s, _r28_z_reimp = call("POST", "/auth/impersonate", admin, {"employeeId": _r28_z_emp_id})
    check("R28 Z1 re-impersonating a TERMINATED employee is refused (400)",
          s == 400, (_r28_z_reimp, s))
    # Unified login: termination ends the EMPLOYEE session, not the
    # account — the terminated employee still signs in through the
    # same POST /auth/login, as a plain customer (employee:null), and
    # employee-only endpoints 403 for him.
    s, _r28_z_elog = call("POST", "/auth/login", body={"phone": _r28_z_phone, "password": _r28_z_temp})
    check("R28 Z1 terminated employee still signs in via unified login — as plain customer, employee:null",
          s in (200, 201) and _r28_z_elog.get("token") and _r28_z_elog.get("employee") is None
          and _r28_z_elog.get("role") == "customer", (_r28_z_elog, s))
    s, _r28_z_me = call("GET", "/auth/me", _r28_z_elog.get("token"))
    check("R28 Z1 terminated employee's /auth/me carries no employee record",
          s == 200 and _r28_z_me.get("employee") is None, (_r28_z_me, s))
    s, _r28_z_ch = call("POST", "/auth/change-password", _r28_z_elog.get("token"),
                        {"currentPassword": _r28_z_temp, "newPassword": "TermZ1123"})
    check("R28 Z1 terminated employee can still change his temp password",
          s in (200, 201) and _r28_z_ch.get("changed") is True, (_r28_z_ch, s))
    s, _r28_z_re = call("POST", "/auth/login", body={"phone": _r28_z_phone, "password": "TermZ1123"})
    check("R28 Z1 terminated employee re-logs in with the new password, still no employee session",
          s in (200, 201) and _r28_z_re.get("token") and _r28_z_re.get("employee") is None
          and _r28_z_re.get("mustChangePassword") is False, (_r28_z_re, s))
    s, _r28_z_forbid = call("GET", "/admin/employees", _r28_z_re.get("token"))
    check("R28 Z1 terminated employee is 403 on the employee-only list",
          s == 403, (_r28_z_forbid, s))
    s, _r28_z_del = call("DELETE", f"/admin/employees/{_r28_z_emp_id}", admin)
    check("R28 Z1 terminated probe employee record deleted in cleanup",
          s == 200 and _r28_z_del.get("deleted") is True, (_r28_z_del, s))
    s, _r28_z_udel = delete_user_previewed(_r28_z_uid, admin)
    check("R28 Z1 probe user deleted in cleanup",
          s == 200 and _r28_z_udel.get("deleted") is True, (_r28_z_udel, s))
# ================= FIX ROUND 35 — R15 duplicate receipt pair (DB backstop) =================
# R15 proved R15BU-RCPT-7103 was accepted for TWO different bookings; R16
# added the app-level check (assertReceiptNumberFree) but it is
# check-then-insert with no transaction — a parallel burst reproduces the
# duplicate in 9/12 rounds on the pre-index code. The partial unique
# index on payment_receipts(receiptNumber) WHERE status IN
# ('pending','confirmed') is the backstop: the burst must now yield
# exactly ONE pending row per number, the loser a clean 409
# DUPLICATE_RECEIPT_NUMBER (saveReceiptRow maps the index's 23505 to
# the same 409 the service check returns), and a REJECTED row must not
# block reuse of the number (the partial WHERE clause excludes it).
# Dates: +21d from the R16 base, one fresh booking pair per round.
import concurrent.futures as _r35_futures
_R35_BASE = (datetime.date.fromisoformat(_R14_BDATE) + datetime.timedelta(days=21)).isoformat()
_r35_rounds = []
for _r35_r in range(6):
    _r35_date = (datetime.date.fromisoformat(_R35_BASE) + datetime.timedelta(days=_r35_r)).isoformat()
    s, _r35_b1 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _r35_date, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_b1id = _r35_b1.get("id") if s in (200, 201) else None
    s, _r35_b2 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _r35_date, "startTime": "11:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_b2id = _r35_b2.get("id") if s in (200, 201) else None
    check(f"R35 burst round {_r35_r}: two field bookings created",
          _r35_b1id is not None and _r35_b2id is not None, (_r35_b1, _r35_b2))
    if not (_r35_b1id and _r35_b2id):
        continue
    _r35_num = f"R35-BURST-{int(time.time())}-{_r35_r}"
    def _r35_submit(_bid, _amt):
        return call("POST", f"/bookings/{_bid}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r35_num, "amount": float(_amt)})
    with _r35_futures.ThreadPoolExecutor(max_workers=2) as _ex:
        _f1 = _ex.submit(_r35_submit, _r35_b1id, _r35_b1.get("totalPrice") or 0)
        _f2 = _ex.submit(_r35_submit, _r35_b2id, _r35_b2.get("totalPrice") or 0)
        _r35_s1, _r35_s2 = _f1.result(), _f2.result()
    _r35_statuses = sorted([_r35_s1[0], _r35_s2[0]])
    _r35_dup = "DUPLICATE_RECEIPT_NUMBER" in json.dumps(_r35_s1[1]) or "DUPLICATE_RECEIPT_NUMBER" in json.dumps(_r35_s2[1])
    check(f"R35 burst round {_r35_r}: parallel same-number submits -> exactly one 201 + one 409 DUPLICATE_RECEIPT_NUMBER (index backstop)",
          (_r35_statuses == [201, 409] or _r35_statuses == [200, 409]) and _r35_dup,
          (_r35_s1, _r35_s2))
    s, _r35_pend = call("GET", "/payments/pending-receipts", admin)
    _r35_rows = [r for r in (_r35_pend if isinstance(_r35_pend, list) else []) if r.get("receiptNumber") == _r35_num]
    check(f"R35 burst round {_r35_r}: pending-receipts lists the number exactly once",
          s == 200 and len(_r35_rows) == 1, _r35_rows)
    _r35_rounds.append({"num": _r35_num, "b1": _r35_b1id, "b2": _r35_b2id,
                        "winner": _r35_b1id if _r35_s1[0] in (200, 201) else _r35_b2id,
                        "loser": _r35_b2id if _r35_s1[0] in (200, 201) else _r35_b1id})
# Rejected-reuse: the round-0 loser takes the number after the vendor
# rejects the winner's receipt (rejected rows leave the partial index).
if _r35_rounds:
    _r35_r0 = _r35_rounds[0]
    s, _r35_loser = call("GET", f"/bookings/{_r35_r0['loser']}", customer)
    check("R35 burst loser booking untouched (no receipt, still awaiting)",
          s == 200 and _r35_loser.get("receiptNumber") is None and _r35_loser.get("receiptStatus") is None
          and _r35_loser.get("paymentStatus") == "awaiting_payment_confirmation", _r35_loser)
    s, _r35_rej = call("POST", f"/bookings/{_r35_r0['winner']}/reject-receipt", _r14_field_owner, {"reason": "R35 probe: duplicate-number reuse check"})
    check("R35 vendor rejects the winner receipt -> rejected + awaiting_payment_confirmation",
          s in (200, 201) and _r35_rej.get("receiptStatus") == "rejected"
          and _r35_rej.get("paymentStatus") == "awaiting_payment_confirmation", _r35_rej)
    s, _r35_lb = call("GET", f"/bookings/{_r35_r0['loser']}", customer)
    s, _r35_re = call("POST", f"/bookings/{_r35_r0['loser']}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r35_r0["num"], "amount": float(_r35_lb.get("totalPrice") or 0)})
    check("R35 rejected number is reusable: loser submits it -> pending (partial index excludes rejected rows)",
          s in (200, 201) and _r35_re.get("receiptStatus") == "pending" and _r35_re.get("receiptNumber") == _r35_r0["num"], _r35_re)
    s, _r35_pend2 = call("GET", "/payments/pending-receipts", admin)
    _r35_rows2 = [r for r in (_r35_pend2 if isinstance(_r35_pend2, list) else []) if r.get("receiptNumber") == _r35_r0["num"]]
    check("R35 after reuse the number is pending exactly once (on the loser booking)",
          s == 200 and len(_r35_rows2) == 1 and _r35_rows2[0].get("bookingId") == _r35_r0["loser"], _r35_rows2)
    _r35_date3 = (datetime.date.fromisoformat(_R35_BASE) + datetime.timedelta(days=30)).isoformat()
    s, _r35_b3 = call("POST", "/bookings", customer, {"resourceId": field_res["id"], "date": _r35_date3, "startTime": "10:00", "hoursCount": 1, "paymentMethod": "vodafone_cash"})
    _r35_b3id = _r35_b3.get("id") if s in (200, 201) else None
    s, _r35_third = call("POST", f"/bookings/{_r35_b3id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r35_r0["num"], "amount": float(_r35_b3.get("totalPrice") or 0)}) if _r35_b3id else (0, {})
    check("R35 a third booking with the now-pending number -> 409 DUPLICATE_RECEIPT_NUMBER",
          s == 409 and "DUPLICATE_RECEIPT_NUMBER" in json.dumps(_r35_third), _r35_third)
# ================= END FIX ROUND 35 — R15 duplicate receipt pair =================

# ================= FIX ROUND 35 — COURIER (S10-D1/D2/D3/D6/D7/D8, S9-D6/D7/D8) =================
# Refuse notifies vendor+owner, refuser is excluded from pool + re-offer,
# pool hides jobs offered to others, full address rides to courier/vendor.
def _r35_finish(did, ctok, cust_tok, oid, label):
    # Courier card §4/§5: stages in strict order; picked_up needs the
    # order ready (prep 0 is set on the seed restaurant for this block);
    # «تم التسليم» only requests handover — the customer confirms the code.
    for _st in ("picked_up", "on_way"):
        s, _b = call("PATCH", f"/deliveries/{did}/status", ctok, {"status": _st})
        assert s == 200, f"{label} {_st} -> {s} {_b}"
    s, _b = call("PATCH", f"/deliveries/{did}/status", ctok, {"status": "delivered"})
    assert s == 200 and _b.get("handoverPending") is True, f"{label} delivered -> {s} {_b}"
    s, _tr = call("GET", "/deliveries/my-orders", cust_tok)
    _t = next(x for x in _tr if x["orderId"] == oid)
    s, _b = call("POST", f"/deliveries/{did}/confirm-code", cust_tok, {"code": str(_t["deliveryCode"])})
    assert s in (200, 201) and _b.get("status") == "delivered", f"{label} confirm-code -> {s} {_b}"

# Courier card §5: readyAt = confirm + prep 30 — set prep 0 on the seed
# restaurant for this whole courier block, restore 30 after it.
s, _b = call("PATCH", f"/vendors/{rest['id']}/prep", vendor, {"prepMinutes": 0})
assert s in (200, 201), f"R35 prep 0 -> {s} {_b}"
_r35c_tok, _r35c_uid, _ = _mk_email_user("r35ccust", "عميل اختبار R35")
s, _r35c_addr = call("POST", "/addresses", _r35c_tok, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 9", "building": "7", "floor": "3", "apartment": "12", "phone": "01000000099", "isDefault": True})
check("R35 courier: full address created (building/floor/apt/phone)", s in (200, 201) and _r35c_addr.get("building") == "7" and _r35c_addr.get("apartment") == "12", _r35c_addr)
s, _r35c_order = call("POST", "/orders", _r35c_tok, {
    "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
    "addressId": _r35c_addr["id"], "deliveryType": "delivery",
    "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False,
})
check("R35 courier: order created", s in (200, 201) and _r35c_order.get("id"), _r35c_order)
_r35c_oid = _r35c_order["id"]
s, _r35c_conf = pay_order(_r35c_order, vendor, _r35c_tok)
check("R35 courier: order confirmed", s in (200, 201) and _r35c_conf.get("status") == "confirmed", _r35c_conf)
s, _r35c_pool = call("GET", "/deliveries/pool", courier)
_r35c_job = next((d for d in _r35c_pool if d.get("orderId") == _r35c_oid), None)
check("R35 courier: delivery job pooled", _r35c_job is not None, f"pool={len(_r35c_pool)}")
if _r35c_job:
    _r35c_did = _r35c_job["id"]
    _r35c_da = _r35c_job.get("deliveryAddress") or ""
    check("R35 D8: pool delivery carries FULL address (building/floor/apt/phone)",
          "7" in _r35c_da and "3" in _r35c_da and "12" in _r35c_da and "01000000099" in _r35c_da, _r35c_da)
    s, _r35c_vo = call("GET", f"/orders/{_r35c_oid}", vendor)
    _r35c_va = _r35c_vo.get("deliveryAddress") or ""
    check("R35 D8: vendor order read carries FULL delivery address",
          "7" in _r35c_va and "12" in _r35c_va and "01000000099" in _r35c_va, _r35c_va)
    # Two fresh couriers A (refuser) and B.
    _r35c_atok, _, _ = _mk_email_user("r35ca", "مندوب اختبار R35-A")
    _r35c_btok, _, _ = _mk_email_user("r35cb", "مندوب اختبار R35-B")
    _r35c_cids = []
    for _tok in (_r35c_atok, _r35c_btok):
        s, _reg = call("POST", "/couriers/register", _tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
        assert s in (200, 201) and _reg.get("id"), f"R35 courier register -> {s} {_reg}"
        s, _appr = call("PATCH", f"/couriers/{_reg['id']}/approve", admin)
        assert s in (200, 201) and _appr.get("status") == "approved", f"R35 courier approve -> {s} {_appr}"
        _r35c_cids.append(_reg["id"])
    _r35c_aid, _r35c_bid = _r35c_cids
    s, _r35c_asg = call("POST", f"/deliveries/{_r35c_did}/assign", vendor, {"courierId": _r35c_aid})
    check("R35 D7: vendor assigns courier A", s in (200, 201) and _r35c_asg.get("courierId") == _r35c_aid, _r35c_asg)
    s, _r35c_rej = call("POST", f"/deliveries/{_r35c_did}/reject", _r35c_atok)
    check("R35 D1/D2: courier A rejects the offered job", s in (200, 201) and _r35c_rej.get("courierId") is None, _r35c_rej)
    s, _r35c_vnotes = call("GET", "/notifications", vendor)
    _r35c_vn = next((n for n in _r35c_vnotes if n.get("type") == "delivery" and (n.get("data") or {}).get("deliveryId") == _r35c_did and "اعتذر" in (n.get("titleAr") or "")), None)
    check("R35 D1: vendor is notified of the refusal", _r35c_vn is not None, _r35c_vn)
    s, _r35c_anotes = call("GET", "/notifications", admin)
    _r35c_an = next((n for n in _r35c_anotes if n.get("type") == "delivery" and (n.get("data") or {}).get("deliveryId") == _r35c_did and "اعتذر" in (n.get("titleAr") or "")), None)
    check("R35 D1: owner is notified of the refusal", _r35c_an is not None, _r35c_an)
    s, _r35c_pa = call("GET", "/deliveries/pool", _r35c_atok)
    check("R35 D2: refused job leaves the refuser's pool", s == 200 and all(d.get("id") != _r35c_did for d in _r35c_pa), f"poolA={len(_r35c_pa)}")
    s, _r35c_pb = call("GET", "/deliveries/pool", _r35c_btok)
    check("R35 D2: refused job stays in another courier's pool", s == 200 and any(d.get("id") == _r35c_did for d in _r35c_pb), f"poolB={len(_r35c_pb)}")
    s, _r35c_reasg = call("POST", f"/deliveries/{_r35c_did}/assign", vendor, {"courierId": _r35c_aid})
    check("R35 D2: vendor cannot re-offer the job to the refuser (400)", s == 400, _r35c_reasg)
    s, _r35c_asgB = call("POST", f"/deliveries/{_r35c_did}/assign", vendor, {"courierId": _r35c_bid})
    check("R35 D2: vendor offers the job to courier B instead", s in (200, 201) and _r35c_asgB.get("courierId") == _r35c_bid, _r35c_asgB)
    s, _r35c_pa2 = call("GET", "/deliveries/pool", _r35c_atok)
    check("R35 D6: job offered to B is hidden from A's pool", s == 200 and all(d.get("id") != _r35c_did for d in _r35c_pa2), f"poolA={len(_r35c_pa2)}")
    s, _r35c_pb2 = call("GET", "/deliveries/pool", _r35c_btok)
    check("R35 D6: job offered to B still shows in B's pool", s == 200 and any(d.get("id") == _r35c_did for d in _r35c_pb2), f"poolB={len(_r35c_pb2)}")
    s, _r35c_acc = call("POST", f"/deliveries/{_r35c_did}/accept", _r35c_btok)
    check("R35: courier B accepts the re-offered job", s in (200, 201) and _r35c_acc.get("status") == "accepted", _r35c_acc)
    s, _r35c_vnotes2 = call("GET", "/notifications", vendor)
    _r35c_vn2 = next((n for n in _r35c_vnotes2 if n.get("type") == "delivery" and (n.get("data") or {}).get("deliveryId") == _r35c_did and "قَبِل" in (n.get("titleAr") or "")), None)
    check("R35 D-58: vendor is notified of the acceptance", _r35c_vn2 is not None, _r35c_vn2)
    s, _r35c_anotes2 = call("GET", "/notifications", admin)
    _r35c_an2 = next((n for n in _r35c_anotes2 if n.get("type") == "delivery" and (n.get("data") or {}).get("deliveryId") == _r35c_did and "قَبِل" in (n.get("titleAr") or "")), None)
    check("R35 D-58: owner is notified of the acceptance", _r35c_an2 is not None, _r35c_an2)
    _r35_finish(_r35c_did, _r35c_btok, _r35c_tok, _r35c_order["id"], "R35 deliver")
    check("R35: re-offered job delivered by B", True)
# R35 D-S3-08: no false free-delivery promise on سوبر ماركت الخير.
s, _r35c_vendors = call("GET", "/vendors")
_r35c_kheir = next((v for v in _r35c_vendors if "سوبر ماركت الخير" in v.get("nameAr", "")), None)
check("R35 D-S3-08: supermarket description carries no free-delivery-over-200 promise",
      _r35c_kheir is not None and "مجاني" not in (_r35c_kheir.get("description") or "") and "200" not in (_r35c_kheir.get("description") or ""), _r35c_kheir.get("description") if _r35c_kheir else None)
# ================= END FIX ROUND 35 — COURIER =================



# ================= R35 F-ADS — news, listings, D-05 paid ads, packages, N46 =================
# News persistence (S6-D1/D12): real entity + endpoints, no demo seed.
s, _n1 = call("POST", "/news", admin, {"title": "خبر اختبار R35", "body": "نص خبر الاختبار", "source": "إدارة المنصة", "cat": "أخبار المدينة"})
check("R35 news created by owner", s in (200, 201) and _n1.get("id") and _n1.get("source") == "إدارة المنصة", _n1)
s, _nbad = call("POST", "/news", admin, {"title": "بلا مصدر", "body": "x"})
check("R35 news without source rejected (400)", s == 400, _nbad)
expect403("R35 vendor cannot publish news", "POST", "/news", vendor, {"title": "x", "body": "y", "source": "z"})
# GAP-1 (audit-exec): GET /news is gated server-side on news_visible —
# the section is hidden by default, so enable it before asserting the
# public list, and restore hidden afterwards.
s, _nvis = call("POST", "/admin/config", admin, {"key": "news_visible", "value": {"visible": True}})
check("R35 news_visible enabled for the public-list checks", s in (200, 201), _nvis)
s, _nlist = call("GET", "/news", mail_token)
check("R35 news visible to a second account", s == 200 and any(n.get("id") == _n1["id"] for n in _nlist), f"count={len(_nlist) if isinstance(_nlist, list) else _nlist}")
s, _n2 = call("PATCH", f"/news/{_n1['id']}", admin, {"title": "خبر اختبار R35 — معدل"})
check("R35 news updated", s == 200 and _n2.get("title") == "خبر اختبار R35 — معدل", _n2)
s, _nd = call("DELETE", f"/news/{_n1['id']}", admin)
check("R35 news deleted in cleanup", s == 200 and _nd.get("deleted") is True, _nd)
s, _nlist2 = call("GET", "/news", mail_token)
check("R35 deleted news is gone for the second account", s == 200 and not any(n.get("id") == _n1["id"] for n in _nlist2), f"count={len(_nlist2) if isinstance(_nlist2, list) else _nlist2}")
call("POST", "/admin/config", admin, {"key": "news_visible", "value": {"visible": False}})

# Resident listing round-trip (S6-D2/D3/D4/D5/D6 + D-05): a brand-new
# customer with NO business posts a paid listing; price/description/
# contact/size/features survive to a second account after approval.
_r35_tok, _r35_uid, _r35_mail = _mk_email_user("r35lst", "مقيم اختبار R35")
s, _r35_lst = call("POST", "/ads", _r35_tok, {"package": "monthly", "titleAr": "شقة اختبار R35", "price": 200,
    "paidAmount": 200, "receiptNumber": "RC-R35-LST", "paymentMethod": "cash", "kind": "listing",
    "itemPrice": 75000, "description": "شقة 120م تشطيب سوبر لوكس", "contactPhone": "01012345678",
    "sizeSqm": 120, "features": "أسانسير، قريبة من الخدمات", "adType": "عقارات", "area": "بهنيا",
    "imageUrl": "data:image/png;base64,iVBORw0KGgo="})
check("R35 resident posts a paid listing without a business (201, not 403)", s in (200, 201) and _r35_lst.get("kind") == "listing" and _r35_lst.get("status") == "pending", _r35_lst)
s, _r35_lst_free = call("POST", "/ads", _r35_tok, {"package": "weekly", "titleAr": "إعلان مجاني", "price": 0, "paidAmount": 0, "kind": "listing", "itemPrice": 1000})
check("R35 free listing rejected (D-05: every ad is paid)", s == 400, _r35_lst_free)
s, _b = call("POST", f"/ads/{_r35_lst['id']}/review", admin, {"status": "approved"})
check("R35 owner approves the listing", s in (200, 201) and _b.get("status") == "approved", _b)
s, _r35_act = call("GET", "/ads/active", mail_token)
_r35_seen = next((a for a in _r35_act if a.get("id") == _r35_lst["id"]), None) if s == 200 else None
check("R35 approved listing visible to a second account with price/description/contact/size intact",
      _r35_seen is not None and float(_r35_seen.get("itemPrice") or 0) == 75000
      and "سوبر لوكس" in (_r35_seen.get("description") or "") and _r35_seen.get("contactPhone") == "01012345678"
      and int(_r35_seen.get("sizeSqm") or 0) == 120 and "أسانسير" in (_r35_seen.get("features") or ""),
      {k: (_r35_seen or {}).get(k) for k in ("itemPrice", "description", "contactPhone", "contactVisible", "sizeSqm", "features")})
s, _r35_uni = call("GET", "/ads/unified", mail_token)
check("R35 listing appears in the merged GET /ads/unified", s == 200 and any(a.get("id") == _r35_lst["id"] for a in (_r35_uni.get("ads") or [])), _r35_uni)
s, _b = call("DELETE", f"/ads/{_r35_lst['id']}", admin)
check("R35 listing cleaned up", s == 200 and _b.get("deleted") is True, _b)

# Package enforcement + owner edit durability (S6-D9 / D-52)
s, _r35_pkgs = call("GET", "/ads/packages", mail_token)
check("R35 GET /ads/packages public (ONE package: monthly 200)", s == 200 and len(_r35_pkgs.get("packages") or []) == 1 and any(p.get("id") == "mo" and float(p.get("price")) == 200 for p in (_r35_pkgs.get("packages") or [])), _r35_pkgs)
s, _r35_bad = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "x", "price": 150, "paidAmount": 150, "receiptNumber": "RC-X123456", "paymentMethod": "cash"})
check("R35 monthly price 150 rejected (package price is 200)", s == 400, _r35_bad)
s, _r35_set = call("PUT", "/ads/packages", admin, {"packages": [{"id": "mo", "days": 30, "price": 250}]})
check("R35 owner changes the single package price to 250", s == 200 and len(_r35_set.get("packages") or []) == 1 and any(p.get("id") == "mo" and float(p.get("price")) == 250 for p in (_r35_set.get("packages") or [])), _r35_set)
s, _r35_two = call("PUT", "/ads/packages", admin, {"packages": [{"id": "wk", "days": 7, "price": 150}, {"id": "mo", "days": 30, "price": 200}]})
check("R35 two packages rejected (one package only)", s == 400, _r35_two)
s, _r35_old = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "x", "price": 200, "paidAmount": 200, "receiptNumber": "RC-X123456", "paymentMethod": "cash"})
check("R35 old price 200 now rejected after owner edit", s == 400, _r35_old)
s, _r35_new = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R35 — سعر جديد", "price": 250, "paidAmount": 250, "receiptNumber": "RC-R35-PKG", "paymentMethod": "cash"})
check("R35 new price 250 accepted", s in (200, 201) and _r35_new.get("id"), _r35_new)
s, _b = call("DELETE", f"/ads/{_r35_new['id']}", admin)
check("R35 package-test ad cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _r35_rst = call("PUT", "/ads/packages", admin, {"packages": [{"id": "mo", "days": 30, "price": 200}]})
check("R35 package price restored (200)", s == 200 and any(p.get("id") == "mo" and float(p.get("price")) == 200 for p in (_r35_rst.get("packages") or [])), _r35_rst)

# Idempotency (R35-SCOPE): same key twice -> one campaign, one ledger row
s, _r35_rep0 = call("GET", "/ads/report", admin)
_r35_rp0 = float((_r35_rep0 or {}).get("revenuePaidTotal", 0))
_r35_key = "adk-r35-" + str(int(time.time()))
s, _r35_i1 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R35 — تكرار", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R35-IDEM", "paymentMethod": "cash", "idempotencyKey": _r35_key})
check("R35 idempotent ad created once", s in (200, 201) and _r35_i1.get("id"), _r35_i1)
s, _r35_i2 = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R35 — تكرار", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R35-IDEM", "paymentMethod": "cash", "idempotencyKey": _r35_key})
check("R35 same idempotency key returns the SAME ad (no duplicate)", s in (200, 201) and _r35_i2.get("id") == _r35_i1.get("id"), _r35_i2)
s, _r35_rep1 = call("GET", "/ads/report", admin)
check("R35 duplicate submit wrote no revenue before verification (+0)", s == 200 and abs(float(_r35_rep1.get("revenuePaidTotal", 0)) - _r35_rp0) < 0.01, (_r35_rep1.get("revenuePaidTotal"), _r35_rp0))
s, _b = call("DELETE", f"/ads/{_r35_i1['id']}", admin)
check("R35 idempotency-test ad cleaned up", s == 200 and _b.get("deleted") is True, _b)

# reviewAd payment gate (D2/D-05): a legacy unpaid row cannot be approved
s, _r35_g = call("POST", "/ads", vendor, {"vendorId": rest["id"], "package": "monthly", "titleAr": "إعلان اختبار R35 — بوابة الاعتماد", "price": 200, "paidAmount": 200, "receiptNumber": "RC-R35-GATE", "paymentMethod": "cash"})
check("R35 gate-test ad created paid", s in (200, 201) and _r35_g.get("id"), _r35_g)
psql(f"UPDATE ad_campaigns SET \"paidAmount\"=0, \"receiptNumber\"=NULL WHERE id='{_r35_g['id']}';")
s, _r35_gb = call("POST", f"/ads/{_r35_g['id']}/review", admin, {"status": "approved"})
check("R35 approving an unpaid ad is refused (400, D-05 gate)", s == 400, _r35_gb)
s, _b = call("DELETE", f"/ads/{_r35_g['id']}", admin)
check("R35 gate-test ad cleaned up", s == 200 and _b.get("deleted") is True, _b)

# N46 (أحمد 2026-12-09 — قسم واحد لكل تاجر): الاعتماد متعدد الأقسام
# أُلغي — approve مع categoryIds (قسمين) يترفض 400، والتاجر يفضل
# pending، ومفيش صف أخ في القسم التاني.
_r35_n46_tok, _r35_n46_uid, _r35_n46_mail = _mk_email_user("r35n46", "صاحب نشاط اختبار R35 N46")
_r35_cat1 = cats[1]["id"]
_r35_cat2 = next(c["id"] for c in cats if c["id"] != _r35_cat1 and c.get("slug") not in ("news",))
s, _r35_n46v = call("POST", "/vendors", _r35_n46_tok, {"nameAr": "نشاط اختبار R35 N46", "categoryId": _r35_cat1, "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R35 N46 join request created pending", s in (200, 201) and _r35_n46v.get("status") == "pending", _r35_n46v)
s, _r35_n46a = call("POST", f"/vendors/{_r35_n46v['id']}/approve", admin, {"ownerId": _r35_n46_uid, "amountMonthly": 100, "commissionPercent": 0, "categoryId": _r35_cat1, "categoryIds": [_r35_cat1, _r35_cat2]})
check("R35 N46 approve with categoryIds (2 sections) -> 400 one-section", s == 400 and "قسم واحد" in str(_r35_n46a.get("message") or ""), _r35_n46a)
s, _r35_n46v2 = call("GET", f"/vendors/{_r35_n46v['id']}", admin)
check("R35 N46 vendor stays pending after refused multi-section approve", s == 200 and _r35_n46v2.get("status") == "pending", _r35_n46v2)
s, _r35_n46all = call("GET", "/vendors", admin)
check("R35 N46 no sibling vendor created in the 2nd section", s == 200 and len([v for v in (_r35_n46all or []) if v.get("nameAr") == "نشاط اختبار R35 N46"]) == 1, _r35_n46all)
s, _b = call("DELETE", f"/vendors/{_r35_n46v['id']}", admin)
check("R35 N46 probe vendor cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _b = delete_user_previewed(_r35_n46_uid, admin)
check("R35 N46 probe user cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _b = delete_user_previewed(_r35_uid, admin)
check("R35 listing probe user cleaned up", s == 200 and _b.get("deleted") is True, _b)

# Gov directory seed (S6-D11): 8 directory entries
_r35_gov = psql("SELECT count(*) FROM vendors v JOIN categories c ON c.id::text = v.\"categoryId\" WHERE c.\"nameAr\" LIKE '%حكوم%';")
check("R35 gov directory seeded with 8 entries", _r35_gov.strip() == "8", _r35_gov)

# canAds server-backed (F-Reviews follow-up): owner toggle + createAd enforcement
_r35_ca_tok, _r35_ca_uid, _r35_ca_mail = _mk_email_user("r35ca", "مستخدم اختبار R35 canAds")
s, _r35_ca_me = call("GET", "/auth/me", _r35_ca_tok)
check("R35 /auth/me carries canAds (default true)", s == 200 and _r35_ca_me.get("canAds") is True, _r35_ca_me)
s, _r35_ca_off = call("PATCH", f"/admin/users/{_r35_ca_uid}/can-ads", admin, {"canAds": False})
check("R35 owner switches canAds off", s == 200 and _r35_ca_off.get("canAds") is False, _r35_ca_off)
s, _r35_ca_me2 = call("GET", "/auth/me", _r35_ca_tok)
check("R35 canAds false is visible to the user himself", s == 200 and _r35_ca_me2.get("canAds") is False, _r35_ca_me2)
s, _r35_ca_blk = call("POST", "/ads", _r35_ca_tok, {"package": "monthly", "titleAr": "إعلان محظور", "price": 200,
    "paidAmount": 200, "receiptNumber": "RC-R35-CA", "paymentMethod": "cash", "kind": "listing",
    "itemPrice": 1000, "adType": "إعلان عام", "area": "ديرب نجم"})
check("R35 user with canAds=false cannot post (403, server-enforced)", s == 403, _r35_ca_blk)
expect403("R35 non-owner cannot toggle canAds", "PATCH", f"/admin/users/{_r35_ca_uid}/can-ads", vendor, {"canAds": True})
s, _r35_ca_self = call("PATCH", f"/admin/users/{_r35_ca_uid}/can-ads", _r35_ca_tok, {"canAds": True})
check("R35 a user cannot toggle his own canAds (403)", s == 403, _r35_ca_self)
s, _r35_adm_me = call("GET", "/auth/me", admin)
s, _r35_ca_adm = call("PATCH", f"/admin/users/{_r35_adm_me['id']}/can-ads", admin, {"canAds": False})
check("R35 the owner account itself can never lose ads permission (403)", s == 403, _r35_ca_adm)
s, _r35_ca_on = call("PATCH", f"/admin/users/{_r35_ca_uid}/can-ads", admin, {"canAds": True})
check("R35 owner switches canAds back on", s == 200 and _r35_ca_on.get("canAds") is True, _r35_ca_on)
s, _r35_ca_ad = call("POST", "/ads", _r35_ca_tok, {"package": "monthly", "titleAr": "إعلان اختبار R35 canAds", "price": 200,
    "paidAmount": 200, "receiptNumber": "RC-R35-CA2", "paymentMethod": "cash", "kind": "listing",
    "itemPrice": 1000, "adType": "إعلان عام", "area": "ديرب نجم"})
check("R35 user with canAds=true posts again (201)", s in (200, 201) and _r35_ca_ad.get("id"), _r35_ca_ad)
s, _b = call("DELETE", f"/ads/{_r35_ca_ad['id']}", admin)
check("R35 canAds probe ad cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _b = delete_user_previewed(_r35_ca_uid, admin)
check("R35 canAds probe user cleaned up", s == 200 and _b.get("deleted") is True, _b)

# Reports / moderation (D-75): report submit + owner review actions hit the server
_r35_rp_tok, _r35_rp_uid, _r35_rp_mail = _mk_email_user("r35rp", "مُبلِّغ اختبار R35")
_r35_rv_tok, _r35_rv_uid, _r35_rv_mail = _mk_email_user("r35rv", "معلن اختبار R35")
# ad3 belongs to a DIFFERENT advertiser: the banOwner action below must
# ban advertiser 1's ads only, and must NOT touch ad3.
_r35_rv2_tok, _r35_rv2_uid, _r35_rv2_mail = _mk_email_user("r35rv2", "معلن ثانٍ اختبار R35")
def _r35_paid_listing(tok, title, rc):
    s, ad = call("POST", "/ads", tok, {"package": "monthly", "titleAr": title, "price": 200,
        "paidAmount": 200, "receiptNumber": rc, "paymentMethod": "cash", "kind": "listing",
        "itemPrice": 5000, "adType": "إعلان عام", "area": "ديرب نجم"})
    assert s in (200, 201), (title, s, ad)
    return ad
_r35_rep_ad1 = _r35_paid_listing(_r35_rv_tok, "إعلان اختبار R35 بلاغ 1", "RC-R35-RP1")
_r35_rep_ad2 = _r35_paid_listing(_r35_rv_tok, "إعلان اختبار R35 بلاغ 2", "RC-R35-RP2")
_r35_rep_ad3 = _r35_paid_listing(_r35_rv2_tok, "إعلان اختبار R35 بلاغ 3", "RC-R35-RP3")
for _ad in (_r35_rep_ad1, _r35_rep_ad2, _r35_rep_ad3):
    s, _b = call("POST", f"/ads/{_ad['id']}/review", admin, {"status": "approved"})
    assert s in (200, 201), (_ad["id"], s, _b)
s, _r35_rep1 = call("POST", "/reports", _r35_rp_tok, {"kind": "ad", "targetId": _r35_rep_ad1["id"], "reason": "إعلان وهمي للاختبار"})
check("R35 resident reports an ad (201, RP- number)", s in (200, 201) and _r35_rep1.get("id") and str(_r35_rep1.get("no") or "").startswith("RP-"), _r35_rep1)
s, _r35_rep_noauth = call("POST", "/reports", None, {"kind": "ad", "targetId": _r35_rep_ad1["id"], "reason": "x"})
check("R35 unauthenticated report rejected (401)", s == 401, _r35_rep_noauth)
s, _r35_rep_noreason = call("POST", "/reports", _r35_rp_tok, {"kind": "ad", "targetId": _r35_rep_ad1["id"], "reason": "  "})
check("R35 report without a reason rejected (400)", s == 400, _r35_rep_noreason)
s, _r35_rep_unk = call("POST", "/reports", _r35_rp_tok, {"kind": "ad", "targetId": "00000000-0000-0000-0000-000000000000", "reason": "x"})
check("R35 report of an unknown ad rejected (404)", s == 404, _r35_rep_unk)
s, _r35_rep_bad = call("POST", "/reports", _r35_rp_tok, {"kind": "spam", "targetId": _r35_rep_ad1["id"], "reason": "x"})
check("R35 report with a bad kind rejected (400)", s == 400, _r35_rep_bad)
expect403("R35 non-owner cannot list reports", "GET", "/reports", vendor)
s, _r35_rep_list = call("GET", "/reports", admin)
check("R35 owner lists reports (the new one is there)", s == 200 and any(r.get("id") == _r35_rep1["id"] for r in _r35_rep_list), f"count={len(_r35_rep_list) if isinstance(_r35_rep_list, list) else _r35_rep_list}")
s, _r35_rep_new = call("GET", "/reports?status=new", admin)
check("R35 owner filters reports by status=new", s == 200 and any(r.get("id") == _r35_rep1["id"] for r in _r35_rep_new), f"count={len(_r35_rep_new) if isinstance(_r35_rep_new, list) else _r35_rep_new}")
s, _r35_rep_ban = call("POST", f"/reports/{_r35_rep1['id']}/action", admin, {"action": "ban", "banOwner": True})
check("R35 owner bans the reported ad with banOwner", s in (200, 201) and _r35_rep_ban.get("status") == "actioned" and _r35_rep_ban.get("actionTaken") == "ban", _r35_rep_ban)
s, _r35_rep_ad1g = call("GET", f"/ads/{_r35_rep_ad1['id']}", admin)
check("R35 reported ad is banned on the server", s == 200 and _r35_rep_ad1g.get("status") == "banned", _r35_rep_ad1g)
s, _r35_rep_ad2g = call("GET", f"/ads/{_r35_rep_ad2['id']}", admin)
check("R35 banOwner also banned the advertiser's other ad", s == 200 and _r35_rep_ad2g.get("status") == "banned", _r35_rep_ad2g)
s, _r35_rep_act = call("GET", "/ads/active", _r35_rp_tok)
check("R35 banned ads are gone from the public list", s == 200 and not any(a.get("id") in (_r35_rep_ad1["id"], _r35_rep_ad2["id"]) for a in _r35_rep_act), f"count={len(_r35_rep_act) if isinstance(_r35_rep_act, list) else _r35_rep_act}")
s, _r35_rep_again = call("POST", f"/reports/{_r35_rep1['id']}/action", admin, {"action": "dismiss"})
check("R35 a decided report cannot be re-decided (409)", s == 409, _r35_rep_again)
# Dismiss path: report ad3, dismiss, ad3 stays approved and visible.
s, _r35_rep3 = call("POST", "/reports", _r35_rp_tok, {"kind": "ad", "targetId": _r35_rep_ad3["id"], "reason": "بلاغ اختبار للتجاهل"})
check("R35 second ad report created", s in (200, 201) and _r35_rep3.get("id"), _r35_rep3)
s, _r35_rep_dis = call("POST", f"/reports/{_r35_rep3['id']}/action", admin, {"action": "dismiss"})
check("R35 owner dismisses a report", s in (200, 201) and _r35_rep_dis.get("status") == "dismissed", _r35_rep_dis)
s, _r35_rep_ad3g = call("GET", f"/ads/{_r35_rep_ad3['id']}", admin)
check("R35 dismissed report leaves the ad approved", s == 200 and _r35_rep_ad3g.get("status") == "approved", _r35_rep_ad3g)
# Wrong-kind actions: disable on an ad report and ban on a content report -> 400.
s, _r35_rep4 = call("POST", "/reports", _r35_rp_tok, {"kind": "ad", "targetId": _r35_rep_ad3["id"], "reason": "بلاغ اختبار لنوع إجراء خاطئ"})
s, _r35_rep_wrong = call("POST", f"/reports/{_r35_rep4['id']}/action", admin, {"action": "disable"})
check("R35 disable on an ad report rejected (400)", s == 400, _r35_rep_wrong)
s, _r35_rep_dis2 = call("POST", f"/reports/{_r35_rep4['id']}/action", admin, {"action": "dismiss"})
check("R35 wrong-kind report dismissed in cleanup", s in (200, 201) and _r35_rep_dis2.get("status") == "dismissed", _r35_rep_dis2)
# Content report: report a vendor, disable it, re-enable in cleanup.
_r35_cv_tok, _r35_cv_uid, _r35_cv_mail = _mk_email_user("r35cv", "صاحب نشاط اختبار R35 بلاغ")
s, _r35_cv = call("POST", "/vendors", _r35_cv_tok, {"nameAr": "نشاط اختبار R35 بلاغ", "categoryId": _REST_CAT["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R35 content-report vendor created", s in (200, 201) and _r35_cv.get("id"), _r35_cv)
s, _r35_rep_c = call("POST", "/reports", _r35_rp_tok, {"kind": "content", "targetId": _r35_cv["id"], "reason": "محتوى مخالف للاختبار"})
check("R35 resident reports a vendor's content (201)", s in (200, 201) and _r35_rep_c.get("id"), _r35_rep_c)
s, _r35_rep_cban = call("POST", f"/reports/{_r35_rep_c['id']}/action", admin, {"action": "ban"})
check("R35 ban on a content report rejected (400)", s == 400, _r35_rep_cban)
s, _r35_rep_cdis = call("POST", f"/reports/{_r35_rep_c['id']}/action", admin, {"action": "disable"})
check("R35 owner disables the reported vendor", s in (200, 201) and _r35_rep_cdis.get("status") == "actioned" and _r35_rep_cdis.get("disabledVendorId") == _r35_cv["id"], _r35_rep_cdis)
s, _r35_cvg = call("GET", f"/vendors/{_r35_cv['id']}", admin)
check("R35 disabled vendor is suspended on the server", s == 200 and _r35_cvg.get("status") == "suspended", _r35_cvg)
s, _b = call("PATCH", f"/vendors/{_r35_cv['id']}/active", admin, {"active": True})
check("R35 disabled vendor re-enabled in cleanup", s in (200, 201), _b)
for _ad in (_r35_rep_ad1, _r35_rep_ad2, _r35_rep_ad3):
    s, _b = call("DELETE", f"/ads/{_ad['id']}", admin)
    check(f"R35 report probe ad {_ad['titleAr'][-1]} cleaned up", s == 200 and _b.get("deleted") is True, _b)
s, _b = call("DELETE", f"/vendors/{_r35_cv['id']}", admin)
check("R35 content-report probe vendor cleaned up", s == 200 and _b.get("deleted") is True, _b)
for _uid, _lbl in ((_r35_rp_uid, "reporter"), (_r35_rv_uid, "advertiser"), (_r35_rv2_uid, "advertiser2"), (_r35_cv_uid, "vendor")):
    s, _b = delete_user_previewed(_uid, admin)
    check(f"R35 reports probe user ({_lbl}) cleaned up", s == 200 and _b.get("deleted") is True, _b)

# ================= FIX ROUND 35 — live GPS verify + D1/D2/D3/D4/D5 =================
# The watchPosition loop + POST/GET /couriers/me/location PRE-EXISTED (R15/F17)
# — this section proves that pipeline and the R35 fixes: true nearest-by-
# distance (D4), refuse notifies + excludes (D1/D2), effective-availability
# assign/accept (D3), no-location visibility (D5), vendor place coordinates
# at registration (S3). Fixtures are fresh per-run users; seed state is
# restored at the end (rest coords cleared, seed courier back near).
def _r35_mk_courier(tag):
    tok, uid, _em = _mk_email_user(f"r35{tag}", f"مندوب اختبار R35 {tag}")
    s, c = call("POST", "/couriers/register", tok, {"vehicleType": "motorcycle", "coverageAreas": ["ديرب نجم"], "gpsAcknowledged": True})
    assert s in (200, 201) and c.get("id"), f"R35 register {tag} -> {s} {c}"
    s, b = call("PATCH", f"/couriers/{c['id']}/approve", admin)
    assert s == 200 and b.get("status") == "approved", f"R35 approve {tag} -> {s} {b}"
    return tok, c["id"]

def _r35_paid_order():
    # Fresh address per order: the suite's early `addr` fixture is deleted
    # by later sections (address-book tests), so a shared fixture 404s here.
    s, _r35a = call("POST", "/addresses", customer, {"label": "بيت R35", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 12", "phone": "01000000003", "isDefault": True})
    assert s in (200, 201), f"R35 address -> {s} {_r35a}"
    s, o = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "addressId": _r35a["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
    assert s in (200, 201), f"R35 order -> {s} {o}"
    s, b = pay_order(o, vendor, customer)
    assert s in (200, 201), f"R35 confirm -> {s} {b}"
    s, pool = call("GET", "/deliveries/pool", courier)
    d = next((x for x in pool if x["orderId"] == o["id"]), None)
    assert d is not None, "R35 delivery missing from pool"
    return o, d

_r35a_tok, _r35a_id = _r35_mk_courier("a")
check("R35 fresh courier A registered + approved", True)
_r35b_tok, _r35b_id = _r35_mk_courier("b")
check("R35 fresh courier B registered + approved (never posts a location)", True)

# --- vendor place coordinates: PATCH round-trip + validation (S3) ---
s, _r35v = call("PATCH", f"/vendors/{rest['id']}", vendor, {"lat": 30.751545, "lng": 31.457491})
check("R35 vendor sets place coordinates (city centre)", s == 200 and _r35v.get("lat") is not None and abs(float(_r35v.get("lat")) - 30.751545) < 1e-6 and abs(float(_r35v.get("lng")) - 31.457491) < 1e-6, _r35v.get("lat"))
s, _r35v2 = call("GET", f"/vendors/{rest['id']}", vendor)
check("R35 place coordinates persist on re-read", s == 200 and abs(float(_r35v2.get("lat")) - 30.751545) < 1e-6, _r35v2.get("lat"))
s, _r35bad = call("PATCH", f"/vendors/{rest['id']}", vendor, {"lat": 30.75})
check("R35 lat without lng rejected (400)", s == 400, _r35bad)
s, _r35bad2 = call("PATCH", f"/vendors/{rest['id']}", vendor, {"lat": 100, "lng": 31.4})
check("R35 out-of-range lat rejected (400)", s == 400, _r35bad2)
s, _r35bad3 = call("PATCH", f"/vendors/{rest['id']}", customer, {"lat": 30.75, "lng": 31.45})
check("R35 non-owner cannot set place coordinates (403)", s == 403, _r35bad3)

# --- D4: true nearest-by-distance (freshness must NOT outrank distance) ---
# Seed courier posts NEAR first, courier A posts FAR after him (fresher) —
# fresh-first order would rank the far courier first; distance must win.
s, _ = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4574})
assert s in (200, 201), f"R35 seed loc -> {s}"
s, _ = call("POST", "/couriers/me/location", _r35a_tok, {"lat": 30.85, "lng": 31.55})
assert s in (200, 201), f"R35 A loc -> {s}"
s, _r35free = call("GET", f"/deliveries/available-couriers?vendorId={rest['id']}", vendor)
_r35seed_row = next((c for c in _r35free if c.get("id") == (seed_courier or {}).get("id")), None)
_r35a_row = next((c for c in _r35free if c.get("id") == _r35a_id), None)
check("R35 distanceKm computed vendor place -> courier", s == 200 and _r35seed_row is not None and _r35seed_row.get("distanceKm") is not None and float(_r35seed_row["distanceKm"]) < 0.1 and _r35a_row is not None and float(_r35a_row["distanceKm"]) > 10, (_r35seed_row or {}).get("distanceKm"))
check("R35 nearest-first: near courier outranks fresher far courier (D4)", s == 200 and _r35seed_row is not None and _r35a_row is not None and _r35free.index(_r35seed_row) < _r35free.index(_r35a_row), [c.get("id") for c in _r35free[:3]])
# Swap the positions: the order must flip with them (distance, not identity).
s, _ = call("POST", "/couriers/me/location", courier, {"lat": 30.85, "lng": 31.55})
s, _ = call("POST", "/couriers/me/location", _r35a_tok, {"lat": 30.7515, "lng": 31.4574})
s, _r35free2 = call("GET", f"/deliveries/available-couriers?vendorId={rest['id']}", vendor)
_r35seed2 = next((c for c in _r35free2 if c.get("id") == (seed_courier or {}).get("id")), None)
_r35a2 = next((c for c in _r35free2 if c.get("id") == _r35a_id), None)
check("R35 order flips when positions swap (D4)", s == 200 and _r35seed2 is not None and _r35a2 is not None and _r35free2.index(_r35a2) < _r35free2.index(_r35seed2), [c.get("id") for c in _r35free2[:3]])
# Vendor without coordinates: distanceKm null everywhere, old fresh-first kept.
s, _r35free3 = call("GET", f"/deliveries/available-couriers?vendorId={nocoord['id']}", admin)
check("R35 vendor without coords: distanceKm null, fresh-first kept", s == 200 and all(c.get("distanceKm") is None for c in _r35free3), f"free={len(_r35free3)}")
s, _r35free4 = call("GET", f"/deliveries/available-couriers?vendorId={pharm['id']}", customer)
check("R35 non-vendor cannot list free couriers (403)", s == 403, _r35free4)

# --- D3 (assign): stale delivery-driven busy must not block assign ---
_r35o1, _r35d1 = _r35_paid_order()
psql(f"UPDATE couriers SET availability='busy', \"availabilitySource\"='delivery' WHERE id='{_r35a_id}'")
s, _r35free5 = call("GET", "/deliveries/available-couriers", vendor)
check("R35 stale delivery-busy courier still listed free", s == 200 and any(c["id"] == _r35a_id for c in _r35free5), f"free={len(_r35free5)}")
s, _r35asg = call("POST", f"/deliveries/{_r35d1['id']}/assign", vendor, {"courierId": _r35a_id})
check("R35 assign to stale-busy courier succeeds (D3)", s in (200, 201), _r35asg)

# --- D1 + D2: refusal notifies the vendor and excludes the refuser ---
s, _r35rej = call("POST", f"/deliveries/{_r35d1['id']}/reject", _r35a_tok)
check("R35 courier rejects offered delivery", s in (200, 201) and _r35rej.get("courierId") is None, _r35rej)
s, _r35vd = call("GET", "/deliveries/vendor", vendor)
_r35d1_row = next((d for d in _r35vd if d["id"] == _r35d1["id"]), None)
check("R35 refuser recorded on the delivery (declinedCourierIds)", s == 200 and _r35d1_row is not None and _r35a_id in (_r35d1_row.get("declinedCourierIds") or []), (_r35d1_row or {}).get("declinedCourierIds"))
s, _r35notes = call("GET", "/notifications", vendor)
check("R35 vendor notified of the refusal (D1)", s == 200 and any(n.get("data", {}).get("deliveryId") == _r35d1["id"] and "اعتذر" in (n.get("titleAr") or "") for n in _r35notes), f"notes={len(_r35notes)}")
s, _r35pool = call("GET", "/deliveries/pool", _r35a_tok)
check("R35 refused job hidden from refuser pool (D2)", s == 200 and not any(d["id"] == _r35d1["id"] for d in _r35pool), f"pool={len(_r35pool)}")
s, _r35asg2 = call("POST", f"/deliveries/{_r35d1['id']}/assign", vendor, {"courierId": _r35a_id})
check("R35 re-assign to refuser rejected (D2)", s == 400, _r35asg2)
s, _r35free6 = call("GET", f"/deliveries/available-couriers?vendorId={rest['id']}&deliveryId={_r35d1['id']}", vendor)
check("R35 assign list for this delivery excludes refuser (D2)", s == 200 and not any(c["id"] == _r35a_id for c in _r35free6), f"free={len(_r35free6)}")
s, _r35acc_ref = call("POST", f"/deliveries/{_r35d1['id']}/accept", _r35a_tok)
check("R35 refuser cannot self-accept the refused job (D2)", s == 409, _r35acc_ref)

# --- D3 (accept): stale delivery-driven busy must not block accept ---
_r35o2, _r35d2 = _r35_paid_order()
psql(f"UPDATE couriers SET availability='busy', \"availabilitySource\"='delivery' WHERE id='{_r35a_id}'")
s, _r35acc = call("POST", f"/deliveries/{_r35d2['id']}/accept", _r35a_tok)
check("R35 stale-busy courier accepts (D3)", s in (200, 201) and _r35acc.get("status") == "accepted", _r35acc)
# الموقع الحي يظهر أثناء المهمة النشطة بس — صف التاجر يُقرأ قبل التسليم.
s, _r35vd_fresh = call("GET", "/deliveries/vendor", vendor)
_r35d2_fresh_row = next((d for d in _r35vd_fresh if d["id"] == _r35d2["id"]), None) if s == 200 else None
check("R35 delivery row flags fresh location when courier shares it (D5)", s == 200 and _r35d2_fresh_row is not None and _r35d2_fresh_row.get("courierHasFreshLocation") is True, (_r35d2_fresh_row or {}).get("courierHasFreshLocation"))
_r35_finish(_r35d2["id"], _r35a_tok, customer, _r35o2["id"], "R35 deliver")

# --- D5: no-location accept is visible on the delivery row (R15 preserved: accept proceeds) ---
_r35o3, _r35d3 = _r35_paid_order()
s, _r35acc3 = call("POST", f"/deliveries/{_r35d3['id']}/accept", _r35b_tok)
check("R35 courier with NO location can still accept (R15 trade-off kept)", s in (200, 201) and _r35acc3.get("status") == "accepted", _r35acc3)
s, _r35vd2 = call("GET", "/deliveries/vendor", vendor)
_r35d2_row = next((d for d in _r35vd2 if d["id"] == _r35d2["id"]), None)
_r35d3_row = next((d for d in _r35vd2 if d["id"] == _r35d3["id"]), None)
check("R35 delivery row flags NO live location for the location-less accept (D5)", s == 200 and _r35d3_row is not None and _r35d3_row.get("courierHasFreshLocation") is False and _r35d3_row.get("courierHasLocation") is False, (_r35d3_row or {}))
_r35_finish(_r35d3["id"], _r35b_tok, customer, _r35o3["id"], "R35 deliver B")

# --- S5-D6: customer tracking sees the courier's LIVE position (GET /deliveries/my-orders) ---
_r35o4, _r35d4 = _r35_paid_order()
s, _ = call("POST", "/couriers/me/location", _r35a_tok, {"lat": 30.7520, "lng": 31.4580})
assert s in (200, 201), f"R35 A live loc -> {s}"
s, _r35acc4 = call("POST", f"/deliveries/{_r35d4['id']}/accept", _r35a_tok)
check("R35 accept for tracking order (D-58 notify below)", s in (200, 201) and _r35acc4.get("status") == "accepted", _r35acc4)
s, _r35myo = call("GET", "/deliveries/my-orders", customer)
_r35d4_row = next((d for d in _r35myo if d["id"] == _r35d4["id"]), None)
check("R35 my-orders returns the customer's own delivery (S5-D6)", s == 200 and _r35d4_row is not None, f"rows={len(_r35myo)}")
check("R35 tracking row carries the courier's live coords (S5-D6)", s == 200 and _r35d4_row is not None and _r35d4_row.get("courierLat") is not None and abs(float(_r35d4_row["courierLat"]) - 30.7520) < 1e-6 and abs(float(_r35d4_row["courierLng"]) - 31.4580) < 1e-6 and _r35d4_row.get("courierHasFreshLocation") is True, (_r35d4_row or {}))
s, _r35notes2 = call("GET", "/notifications", vendor)
check("R35 vendor notified of the accept (D-58)", s == 200 and any(n.get("data", {}).get("deliveryId") == _r35d4["id"] and "قَبِل" in (n.get("titleAr") or "") for n in _r35notes2), f"notes={len(_r35notes2)}")
check("R35 accept notification names the REAL courier, not the fallback (D-58)", s == 200 and any(n.get("data", {}).get("deliveryId") == _r35d4["id"] and _pad_name("مندوب اختبار R35 a") in (n.get("bodyAr") or "") for n in _r35notes2), "")
s, _r35asg3 = call("POST", f"/deliveries/{_r35d4['id']}/assign", vendor, {"courierId": _r35b_id})
check("R35 assign to an already-accepted delivery rejected (D-38 sequential)", s == 400, _r35asg3)
s, _r35acc5 = call("POST", f"/deliveries/{_r35d4['id']}/accept", _r35b_tok)
check("R35 second courier cannot accept an accepted delivery (D-38 sequential)", s == 409, _r35acc5)
_r35_finish(_r35d4["id"], _r35a_tok, customer, _r35o4["id"], "R35 deliver 4")
# Location-less accept: the tracking row honestly carries null coords.
_r35o5, _r35d5 = _r35_paid_order()
s, _r35acc6 = call("POST", f"/deliveries/{_r35d5['id']}/accept", _r35b_tok)
assert s in (200, 201), f"R35 B accept 5 -> {s} {_r35acc6}"
s, _r35myo2 = call("GET", "/deliveries/my-orders", customer)
_r35d5_row = next((d for d in _r35myo2 if d["id"] == _r35d5["id"]), None)
check("R35 tracking row is honestly null when the courier shares no position (S5-D6)", s == 200 and _r35d5_row is not None and _r35d5_row.get("courierLat") is None and _r35d5_row.get("courierHasLocation") is False, (_r35d5_row or {}))
# Scoping: a user with no orders sees no deliveries.
s, _r35myo3 = call("GET", "/deliveries/my-orders", _r35a_tok)
check("R35 my-orders scoped to the caller's own orders", s == 200 and _r35myo3 == [], f"rows={len(_r35myo3)}")
_r35_finish(_r35d5["id"], _r35b_tok, customer, _r35o5["id"], "R35 deliver 5")
# Restore the seed restaurant's prep (courier block done).
s, _b = call("PATCH", f"/vendors/{rest['id']}/prep", vendor, {"prepMinutes": 30, "pickupWindowMinutes": 30})
assert s in (200, 201), f"R35 prep restore -> {s} {_b}"

# --- GET /couriers/me/location empty state (never 404s) ---
s, _r35ml = call("GET", "/couriers/me/location", _r35b_tok)
check("R35 GET /couriers/me/location empty state for never-located courier", s == 200 and _r35ml.get("hasLocation") is False and _r35ml.get("lat") is None, _r35ml)

# --- static frontend checks: the pre-existing watch + the R35 wiring ---
_fx35 = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "index.html"), encoding="utf-8").read()
check("R35 frontend: watchPosition loop exists (R15, not re-implemented)", "navigator.geolocation.watchPosition" in _fx35 and "function w3GeoWatchStart" in _fx35, "")
check("R35 frontend: watch resumes on reload for available courier", "if(c && c.status==='approved' && c.availability==='available'" in _fx35 and "w3GeoWatchStart();" in _fx35, "")
check("R35 frontend: vendor GPS capture at registration (S3)", "function w3VendorGeoCapture" in _fx35 and "ob-geo-status" in _fx35 and "function w3GeoCurrentPosition" in _fx35, "")
check("R35 frontend: distance label + vendorId passthrough (D4)", "function w3CourierDistanceLabel" in _fx35 and "vendorId=" in _fx35 and "على بُعد" in _fx35, "")
check("R35 frontend: no-live-location badge on delivery rows (D5)", "courierHasFreshLocation===false" in _fx35, "")
check("R35 frontend: w11 join returns early when GPS denied (Fees D6)", "لم يُرسَل طلبك" in _fx35 and "function w11SubmitDeliverJoin" in _fx35, "")
check("R35 frontend: tracking shows the courier live position (S5-D6)", "function w3CourierLivePositionHTML" in _fx35 and "/deliveries/my-orders" in _fx35 and "افتح موقعه المُبلَّغ في جوجل مابس" in _fx35 and "_srvCourierName" in _fx35, "")
check("R35 frontend: no fabricated courier street in tracking text (S5-D6)", "موقعه الحالي: شارع النصر" not in _fx35 and "التتبع اللحظي على خريطة حية غير مفعّل" not in _fx35, "")
check("R35 frontend: vendor mirror coerces lat/lng to numbers (decimal-string trap)", "lat: (v.lat == null ? null : Number(v.lat))" in _fx35, "")

# --- restore seed state + cleanup ---
s, _r35clr = call("PATCH", f"/vendors/{rest['id']}", vendor, {"lat": None, "lng": None})
check("R35 place coordinates cleared with nulls (seed restored)", s == 200 and _r35clr.get("lat") is None and _r35clr.get("lng") is None, _r35clr)
s, _ = call("POST", "/couriers/me/location", courier, {"lat": 30.7515, "lng": 31.4574})
check("R35 seed courier location restored near", s in (200, 201), "")
for _cid in (_r35a_id, _r35b_id):
    s, _b = call("DELETE", f"/couriers/{_cid}", admin)
    check(f"R35 probe courier {_cid[:8]} cleaned up", s == 200 and _b.get("deleted") is True, _b)

# ================= FIX ROUND 35 — F-Jobs (S4-D01..D06, D08, D11, D12, D14 + cars D-S3-03, D10) =================
_r35_area = f"قرية اختبار R35-{int(time.time())}"
_r35_job_title = f"وظيفة اختبار R35-{int(time.time())}"
s, _r35_job = call("POST", "/jobs", vendor, {"vendorId": rest["id"], "title": _r35_job_title,
    "location": _r35_area, "salaryText": "4500 جنيه", "specialization": "صيانة",
    "description": "وظيفة تجريبية للجولة 35."})
check("R35 D01 vendor posts a job (server, survives reload)",
      s in (200, 201) and _r35_job.get("title") == _r35_job_title, _r35_job)
_r35_jid = _r35_job.get("id") if isinstance(_r35_job, dict) else None
s, _r35_q = call("GET", f"/jobs?q={urllib.parse.quote(_r35_area)}")
check("R35 D05 area search finds the job by location (q covers location)",
      s == 200 and any(j.get("id") == _r35_jid for j in _r35_q), f"count={len(_r35_q) if isinstance(_r35_q, list) else _r35_q}")
_r35_cvdata = "data:application/pdf;base64,JVBERi0xLjQK"  # tiny fake PDF data URL
s, _r35_app = call("POST", f"/jobs/{_r35_jid}/apply", customer, {"name": "متقدم تجريبي R35",
    "phone": "01000000003", "cv": "cv-r35-test.pdf", "cvData": _r35_cvdata, "summary": "خبرة سنتان في الصيانة."})
check("R35 D03 application stores the CV FILE (data URL) + filename + summary (D-55)",
      s in (200, 201) and _r35_app.get("cv") == "cv-r35-test.pdf"
      and _r35_app.get("cvData") == _r35_cvdata
      and _r35_app.get("summary") == "خبرة سنتان في الصيانة."
      and _r35_app.get("status") == "review", _r35_app)
_r35_aid = _r35_app.get("id") if isinstance(_r35_app, dict) else None
s, _r35_vapps = call("GET", "/jobs/applications", vendor)
check("R35 D06 vendor lists real applications (GET /jobs/applications)",
      s == 200 and any(a.get("id") == _r35_aid for a in _r35_vapps), f"count={len(_r35_vapps) if isinstance(_r35_vapps, list) else _r35_vapps}")
# base64 السيرة خارج القائمة (حتى 2MB/صف): علم hasCvFile بس،
# والملف نفسه من GET مفرد مصادق عند الفتح.
s, _r35_cv = call("GET", f"/jobs/applications/{_r35_aid}/cv", vendor)
check("R35 D55 vendor can open the CV file from the application (hasCvFile in list, cvData via single GET)",
      any(a.get("id") == _r35_aid and a.get("hasCvFile") is True and a.get("cvData") is None for a in _r35_vapps)
      and s == 200 and (_r35_cv.get("cvData") or "").startswith("data:application/pdf"), _r35_cv)
s, _r35_cust_set = call("PATCH", f"/jobs/applications/{_r35_aid}", customer, {"status": "accepted"})
check("R35 D02 applicant cannot set his own application status (403)",
      s == 403, f"got {s}")
s, _r35_set = call("PATCH", f"/jobs/applications/{_r35_aid}", vendor, {"status": "accepted"})
check("R35 D02 vendor sets application status -> accepted",
      s == 200 and _r35_set.get("status") == "accepted", _r35_set)
s, _r35_mine = call("GET", "/jobs/applications/mine", customer)
check("R35 D02 applicant sees the accepted status from /mine (any device)",
      s == 200 and any(a.get("id") == _r35_aid and a.get("status") == "accepted" for a in _r35_mine), _r35_mine)
s, _r35_edit = call("PATCH", f"/jobs/{_r35_jid}", vendor, {"title": _r35_job_title + " — معدلة",
    "salaryText": "5000 جنيه"})
check("R35 D04 vendor edits his job (PATCH /jobs/:id)",
      s == 200 and _r35_edit.get("title") == _r35_job_title + " — معدلة"
      and _r35_edit.get("salaryText") == "5000 جنيه", _r35_edit)
s, _r35_cust_edit = call("PATCH", f"/jobs/{_r35_jid}", customer, {"title": "ممنوعة"})
check("R35 D04 customer cannot edit a vendor's job (403)", s == 403, f"got {s}")
s, _r35_del_blocked = call("DELETE", f"/jobs/{_r35_jid}", vendor)
check("R35 D04 delete blocked while applications exist (409)",
      s == 409, f"got {s}")
s, _r35_wd = call("DELETE", f"/jobs/applications/{_r35_aid}", customer)
check("R35 D04 applicant withdraws, freeing the job", s == 200 and _r35_wd.get("deleted") is True, _r35_wd)
s, _r35_del = call("DELETE", f"/jobs/{_r35_jid}", vendor)
check("R35 D04 vendor deletes his job (DELETE /jobs/:id)",
      s == 200 and _r35_del.get("deleted") is True, _r35_del)
s, _r35_gone = call("GET", f"/jobs/{_r35_jid}")
check("R35 D04 deleted job is gone (404)", s == 404, f"got {s}")

# --- R35 D08/D14: a vendor-added kind='service' product is bookable and generates offers ---
# NOTE: POST /vendors/:id/products + PATCH /products/:id are owner-only
# (createProduct/updateProduct have NO admin bypass — the vendor owner
# adds his own products); posting as admin is a 403 by design.
hsv_owner = login("01000000011", SEED_PW)  # R36 D-40: seed passwords come from the env, never literals
_hsv_cat = _hsv1.get("categoryId")
s, _r35_svc_prod = call("POST", f"/vendors/{_hsv1['id']}/products", hsv_owner, {
    "nameAr": "صيانة تكييف — اختبار R35", "description": "خدمة صيانة تكييف للاختبار.",
    "categoryId": _hsv_cat, "price": 50, "stock": 99, "kind": "service"})
check("R35 D08/D14 vendor-added product stored with kind='service'",
      s in (200, 201) and _r35_svc_prod.get("kind") == "service", _r35_svc_prod)
_r35_spid = _r35_svc_prod.get("id") if isinstance(_r35_svc_prod, dict) else None
# adv6-backup P1-5 family: service requests have a 30-day horizon
# (P2-5) — _R8D3 (42-80d) always 400s here now.
_r35_req_date = (_cairo_today() + datetime.timedelta(days=20)).isoformat()
s, _r35_req = call("POST", "/service-requests", customer, {"type": "تكييف",
    "area": "ديرب نجم", "date": _r35_req_date, "timeHour": 10, "description": "تكييف لا يبرد."})
_r35_offers = _r35_req.get("offers", []) if isinstance(_r35_req, dict) else []
check("R35 D14 the new service product generates a home-service offer",
      s in (200, 201) and any(o.get("productId") == _r35_spid for o in _r35_offers), _r35_offers)
_r35_reqid = _r35_req.get("id") if isinstance(_r35_req, dict) else None
s, _r35_kind_flip = call("PATCH", f"/products/{_r35_spid}", hsv_owner, {"kind": "product"})
check("R35 D08 product kind is editable (PATCH /products/:id carries kind)",
      s == 200 and _r35_kind_flip.get("kind") == "product", _r35_kind_flip)
# --- R35 D12: vendor sees the request, accepts it; customer cancels his own open request ---
s, _r35_vreq = call("GET", "/service-requests/vendor", hsv_owner)
check("R35 D12 vendor sees the matching open request (GET /service-requests/vendor)",
      s == 200 and any(r.get("id") == _r35_reqid for r in _r35_vreq), f"count={len(_r35_vreq) if isinstance(_r35_vreq, list) else _r35_vreq}")
s, _r35_acc = call("PATCH", f"/service-requests/{_r35_reqid}", hsv_owner, {"status": "accepted"})
check("R35 D12 vendor accepts the request", s == 200 and _r35_acc.get("status") == "accepted", _r35_acc)
s, _r35_req2 = call("POST", "/service-requests", customer, {"type": "كهرباء",
    "area": "ديرب نجم", "date": _r35_req_date, "timeHour": 11, "description": "فيشة تالفة."})
_r35_req2id = _r35_req2.get("id") if isinstance(_r35_req2, dict) else None
s, _r35_cx = call("PATCH", f"/service-requests/{_r35_req2id}", customer, {"status": "cancelled"})
check("R35 D12 customer cancels his own open request",
      s == 200 and _r35_cx.get("status") == "cancelled", _r35_cx)

# --- R35 D11: customer cancel of a service booking reaches the server, with the real refund rule ---
s, _r35_bk_far = call("POST", "/bookings/service", customer, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _R8D3,
    "timeSlot": "morning", "paymentMethod": "vodafone_cash"})
assert s in (200, 201), f"R35 far service booking -> {s} {_r35_bk_far}"
s, _r35_mp = call("POST", f"/bookings/{_r35_bk_far['id']}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
# R36 (S9-D12): mark-paid is a receipt declaration (receipt_submitted);
# only the vendor confirm moves it to paid — then the cancel/refund below applies.
assert s in (200, 201) and _r35_mp.get("paymentStatus") == "receipt_submitted", f"R35 mark-paid -> {s} {_r35_mp}"
s, _r35_cf = call("POST", f"/bookings/{_r35_bk_far['id']}/confirm-payment", hsv_owner)
assert s in (200, 201) and _r35_cf.get("paymentStatus") == "paid", f"R35 vendor confirm -> {s} {_r35_cf}"
s, _r35_cx_far = call("POST", f"/bookings/{_r35_bk_far['id']}/cancel", customer, {})
check("R35 D11 customer cancels a >24h service booking on the server (full refund)",
      s in (200, 201) and _r35_cx_far.get("status") == "cancelled"
      and float(_r35_cx_far.get("refund", {}).get("amount") or 0) == 200
      and _r35_cx_far.get("refund", {}).get("rule") == "booking_full_24h"
      and _r35_cx_far.get("refund", {}).get("refundRequestId"), _r35_cx_far.get("refund"))
s, _r35_bk_v = call("GET", "/bookings", hsv_owner)
check("R35 D11 vendor sees the cancelled service booking (no longer live)",
      s == 200 and any(b.get("id") == _r35_bk_far["id"] and b.get("status") == "cancelled" for b in _r35_bk_v), len(_r35_bk_v) if isinstance(_r35_bk_v, list) else _r35_bk_v)
_r35_tomorrow = (_cairo_today() + datetime.timedelta(days=1)).isoformat()
# F32-bookings — the near case is now DETERMINISTIC: a service slot
# ~5h out is inside 24h at ANY hour of the day. (The old version
# booked tomorrow 09:00 and expected 0, which is only true when the
# suite runs after 09:00 Cairo — before that the booking is truly
# >24h away and the correct rule refunds in full. The refund is
# priced by TRUE time-to-booking, never by the hour the suite runs.)
_r35_near_dt = datetime.datetime.now(_CAIRO_TZ) + datetime.timedelta(hours=5)
_r35_near_date = _r35_near_dt.date().isoformat()
_r35_near_time = _r35_near_dt.strftime("%H:%M")
s, _r35_bk_near = call("POST", "/bookings/service", customer, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _r35_near_date,
    "timeSlot": _r35_near_time, "paymentMethod": "vodafone_cash"})
assert s in (200, 201), f"R35 near service booking -> {s} {_r35_bk_near}"
s, _r35_mp2 = call("POST", f"/bookings/{_r35_bk_near['id']}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
assert s in (200, 201) and _r35_mp2.get("paymentStatus") == "receipt_submitted", f"R35 mark-paid 2 -> {s} {_r35_mp2}"
s, _r35_cf2 = call("POST", f"/bookings/{_r35_bk_near['id']}/confirm-payment", hsv_owner)
assert s in (200, 201) and _r35_cf2.get("paymentStatus") == "paid", f"R35 vendor confirm 2 -> {s} {_r35_cf2}"
s, _r35_cx_near = call("POST", f"/bookings/{_r35_bk_near['id']}/cancel", customer, {})
check("R35 D11 customer cancels a ≤24h service booking on the server (ZERO refund)",
      s in (200, 201) and _r35_cx_near.get("status") == "cancelled"
      and float(_r35_cx_near.get("refund", {}).get("amount") or 0) == 0
      and _r35_cx_near.get("refund", {}).get("rule") == "booking_none_24h", _r35_cx_near.get("refund"))
# F32-bookings — tomorrow 09:00 Cairo: the expected refund follows
# TRUE time-to-booking, whatever hour the suite runs at (full when
# >24h away, zero when ≤24h). This pins the Cairo-time computation:
# the old naive-UTC parse read 2h long and refunded in full for a
# booking truly 22–24h away.
_r35_bnd_date = (_cairo_today() + datetime.timedelta(days=1)).isoformat()
_r35_bnd_appt = datetime.datetime.fromisoformat(_r35_bnd_date + "T09:00:00").replace(tzinfo=_CAIRO_TZ)
_r35_bnd_hours = (_r35_bnd_appt - datetime.datetime.now(_CAIRO_TZ)).total_seconds() / 3600
_r35_bnd_full = _r35_bnd_hours > 24
s, _r35_bk_bnd = call("POST", "/bookings/service", customer, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _r35_bnd_date,
    "timeSlot": "morning", "paymentMethod": "vodafone_cash"})
assert s in (200, 201), f"R35 boundary service booking -> {s} {_r35_bk_bnd}"
s, _r35_mp3 = call("POST", f"/bookings/{_r35_bk_bnd['id']}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
assert s in (200, 201) and _r35_mp3.get("paymentStatus") == "receipt_submitted", f"R35 mark-paid 3 -> {s} {_r35_mp3}"
s, _r35_cf3 = call("POST", f"/bookings/{_r35_bk_bnd['id']}/confirm-payment", hsv_owner)
assert s in (200, 201) and _r35_cf3.get("paymentStatus") == "paid", f"R35 vendor confirm 3 -> {s} {_r35_cf3}"
s, _r35_cx_bnd = call("POST", f"/bookings/{_r35_bk_bnd['id']}/cancel", customer, {})
check("R35 D11 tomorrow-09:00 cancel follows true time-to-booking (F32 Cairo fix)",
      s in (200, 201) and _r35_cx_bnd.get("status") == "cancelled"
      and float(_r35_cx_bnd.get("refund", {}).get("amount") or 0) == (200 if _r35_bnd_full else 0)
      and _r35_cx_bnd.get("refund", {}).get("rule") == ("booking_full_24h" if _r35_bnd_full else "booking_none_24h"),
      {"hours": round(_r35_bnd_hours, 2), "expect_full": _r35_bnd_full, "refund": _r35_cx_bnd.get("refund")})

# --- R35 D-44: news is published on the server, not local-only ---
_r35_news_title = f"خبر اختبار R35-{int(time.time())}"
s, _r35_news = call("POST", "/news", admin, {"title": _r35_news_title, "body": "تفاصيل خبر اختبار.", "source": "إدارة المنصة — اختبار", "cat": "أخبار المدينة"})
check("R35 D44 owner publishes news on the server (POST /news)",
      s in (200, 201) and _r35_news.get("title") == _r35_news_title and _r35_news.get("source"), _r35_news)
_r35_nid = _r35_news.get("id") if isinstance(_r35_news, dict) else None
# GAP-1 (audit-exec): GET /news is gated server-side on news_visible —
# enable it before asserting public visibility, restore hidden after.
call("POST", "/admin/config", admin, {"key": "news_visible", "value": {"visible": True}})
s, _r35_news_pub = call("GET", "/news")
check("R35 D44 published news is visible publicly (GET /news, any device)",
      s == 200 and any(n.get("id") == _r35_nid for n in _r35_news_pub), f"count={len(_r35_news_pub) if isinstance(_r35_news_pub, list) else _r35_news_pub}")
s, _r35_news_403 = call("POST", "/news", customer, {"title": "خبر ممنوع", "body": "x", "source": "x"})
check("R35 D44 a customer cannot publish news (403)", s == 403, f"got {s}")
s, _r35_news_upd = call("PATCH", f"/news/{_r35_nid}", admin, {"title": _r35_news_title + " — معدل"})
check("R35 D44 owner edits news (PATCH /news/:id)",
      s == 200 and _r35_news_upd.get("title") == _r35_news_title + " — معدل", _r35_news_upd)
s, _r35_news_del = call("DELETE", f"/news/{_r35_nid}", admin)
check("R35 D44 owner deletes news (DELETE /news/:id)", s == 200 and _r35_news_del.get("deleted") is True, _r35_news_del)
s, _r35_news_pub2 = call("GET", "/news")
check("R35 D44 deleted news is gone from the public list",
      s == 200 and not any(n.get("id") == _r35_nid for n in _r35_news_pub2), _r35_news_pub2)
call("POST", "/admin/config", admin, {"key": "news_visible", "value": {"visible": False}})

# --- R35 D-46: vendor quotes on a service request; customer chooses one at the quoted price ---
_r35_qdate = (_cairo_today() + datetime.timedelta(days=20)).isoformat()  # P2-5: 30-day horizon
s, _r35_qreq = call("POST", "/service-requests", customer, {"type": "سباكة",
    "area": "ديرب نجم", "date": _r35_qdate, "timeHour": 12, "description": "تسريب تحت الحوض — اختبار R35."})
_r35_qreqid = _r35_qreq.get("id") if isinstance(_r35_qreq, dict) else None
assert _r35_qreqid, f"R35 quote request -> {_r35_qreq}"
s, _r35_quote = call("POST", f"/service-requests/{_r35_qreqid}/quotes", hsv_owner, {
    "productId": _svc_prod["id"], "price": 180, "note": "يشمل التركيب."})
check("R35 D46 matching vendor submits a price quote (POST /service-requests/:id/quotes)",
      s in (200, 201) and float(_r35_quote.get("price") or 0) == 180 and _r35_quote.get("status") == "open", _r35_quote)
_r35_qid = _r35_quote.get("id") if isinstance(_r35_quote, dict) else None
s, _r35_quote_403 = call("POST", f"/service-requests/{_r35_qreqid}/quotes", vendor, {
    "productId": _svc_prod["id"], "price": 100})
check("R35 D46 a non-matching vendor cannot quote on the request (403)", s == 403, f"got {s}")
s, _r35_quote_dup = call("POST", f"/service-requests/{_r35_qreqid}/quotes", hsv_owner, {
    "productId": _svc_prod["id"], "price": 190})
check("R35 D46 a second open quote from the same vendor is refused (409)", s == 409, f"got {s}")
s, _r35_mine_q = call("GET", "/service-requests/mine", customer)
check("R35 D46 customer sees the vendor quote on his request (GET /service-requests/mine)",
      s == 200 and any(r.get("id") == _r35_qreqid and any(q.get("id") == _r35_qid and float(q.get("price") or 0) == 180 for q in r.get("quotes", [])) for r in _r35_mine_q), _r35_mine_q)
s, _r35_qbk = call("POST", "/bookings/service", customer, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _r35_qdate,
    "timeSlot": "12:00", "paymentMethod": "vodafone_cash", "quoteId": _r35_qid})  # P2-2: same date+hour as request
check("R35 D46 choosing the quote books at the QUOTED price (180, not catalog 200)",
      s in (200, 201) and float(_r35_qbk.get("totalPrice") or 0) == 180 and _r35_qbk.get("quoteId") == _r35_qid, _r35_qbk)
_r35_qbkid = _r35_qbk.get("id") if isinstance(_r35_qbk, dict) else None
s, _r35_mine_q2 = call("GET", "/service-requests/mine", customer)
check("R35 D46 the request is confirmed with the booking and the quote is chosen",
      s == 200 and any(r.get("id") == _r35_qreqid and r.get("status") == "confirmed" and r.get("bookingId") == _r35_qbkid and any(q.get("id") == _r35_qid and q.get("status") == "chosen" for q in r.get("quotes", [])) for r in _r35_mine_q2), _r35_mine_q2)
s, _r35_quote_late = call("POST", f"/service-requests/{_r35_qreqid}/quotes", hsv_owner, {
    "productId": _svc_prod["id"], "price": 150})
check("R35 D46 no quotes on a confirmed request (400)", s == 400, f"got {s}")

# --- R35 D-27: mobile repair is bookable ---
_mob2 = _v8("عالم الموبايلات")
# R36 (D-48): register an explicit wallet as the mobile vendor's real
# owner (01000000001) before the vodafone_cash bookings below.
if _mob2:
    s, _r36_mobpd = call("PATCH", f"/vendors/{_mob2['id']}/payment-details", vendor, {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s == 200, f"R36 mobile wallet -> {s} {_r36_mobpd}"
_mob2_prods = _prods(_mob2) if _mob2 else []
check("R35 D27 b-mob2 has kind='service' repair products (seeded)",
      _mob2 is not None and any(p.get("kind") == "service" for p in _mob2_prods), [p.get("nameAr") for p in _mob2_prods])
_r35_mob_svc = next((p for p in _mob2_prods if p.get("kind") == "service"), None)
s, _r35_mob_bk = (call("POST", "/bookings/service", customer, {
    "vendorId": _mob2["id"], "productId": _r35_mob_svc["id"], "date": _R8D3,
    "timeSlot": "morning", "paymentMethod": "vodafone_cash"}) if _r35_mob_svc else (0, None))
check("R35 D27 a mobile-repair service books like any service (POST /bookings/service)",
      s in (200, 201) and _r35_mob_bk and _r35_mob_bk.get("productId") == _r35_mob_svc["id"], _r35_mob_bk)

# --- R35 frontend static checks: the new wirings exist in the shipped file ---
_r35_fe_path = os.environ.get("R35_FE_PATH") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "index.html")
with open(_r35_fe_path, encoding="utf-8") as _r35_f:
    _r35_fe = _r35_f.read()
def _r35_has(needle, fn_name=None):
    if fn_name:
        _i = _r35_fe.find("function " + fn_name)
        _j = _r35_fe.find("\nfunction ", _i + 1)
        return _i >= 0 and needle in _r35_fe[_i:_j]
    return needle in _r35_fe
check("R35 FE employerAddJob posts to the server via dnCreatePost (D01)",
      _r35_has("dnCreatePost('/jobs'", "employerAddJob"))
check("R35 FE vendor applications load from the server (D06)",
      _r35_has("apiGet('/jobs/applications')", "w8LoadVendorApplications"))
check("R35 FE setAppStatus patches the server (D02)",
      _r35_has("apiPatch('/jobs/applications/'", "setAppStatus"))
check("R35 FE job edit/delete hit the server (D04)",
      _r35_has("apiPatch('/jobs/' + id", "saveJobEdit") and _r35_has("apiDelete('/jobs/' + id", "doDeleteJob"))
check("R35 FE product form carries a kind selector (D08/D14)",
      _r35_has("id=\"pf-kind\"") and _r35_has("kind: (document.getElementById('pf-kind')"))
check("R35 FE service cancel posts to the server with the general refund rule (D11)",
      _r35_has("apiPost('/bookings/'+sv.serverId+'/cancel'", "cancelSvc") and _r35_has("refundForSvc", "askCancelSvc"))
check("R35 FE shared 'svcreq' vendor inbox tab + accept/assign (D12)",
      _r35_has("apiGet('/service-requests/vendor')", "w3FetchVendorSvcReqs")
      and _r35_has("apiPatch('/service-requests/'+id", "w8VendorSvcReqSetStatus")
      and _r35_has("function vendorSvcReqTab")
      and _r35_has("vendorTab==='svcreq'", "renderVendor")
      and _r35_has("vendorSvcReqTab", "renderVendor"))
check("R35 FE the inbox lives in the shared tab, NOT in vendorSvcTab (D12 placement)",
      not _r35_has("W8_VENDOR_SVC_REQS", "vendorSvcTab")
      and not _r35_has("طلبات الخدمات المنزلية الواردة", "vendorSvcTab")
      and _r35_has("w8SubmitSvcQuote", "vendorSvcReqTab"))
check("R35 FE customer cancels his open service request (D12)",
      _r35_has("w3CancelSvcRequest", "homesvcExtraHTML"))
check("R35 FE car service products get a booking button + picker (D-S3-03)",
      _r35_has("openCarSvcBooking", "w8RequestService") and _r35_has("function openCarSvcBooking"))
check("R35 FE edu subtype/stage read from course tokens, not hardcoded empty (D10)",
      _r35_has("w8EduTokens(p)", "eduExtraHTML") and _r35_has("stage:tk.stage"))
check("R35 FE CV file is read as a data URL and sent (D-55), no filename-only field",
      _r35_has("readAsDataURL", "w8ReadCvFile") and _r35_has("cvData", "submitApplication")
      and _r35_has("w8OpenCv", "vendorJobsTab") and not _r35_has("id=\"ap-cvname\""))
check("R35 FE vendor quotes a price on a request; customer chooses a quote (D-46)",
      _r35_has("dnCreatePost('/service-requests/' + reqId + '/quotes'", "w8SubmitSvcQuote")
      and _r35_has("function chooseQuote") and _r35_has("quoteId", "w8ConfirmServiceBooking")
      and _r35_has("chooseQuote", "homesvcExtraHTML")
      and not _r35_has("matchAr(pName, type)", "submitSvcRequest"))
check("R35 FE news syncs from the server; save/delete are server-first (D-44)",
      _r35_has("dnGetDeduped(_adminNews ? '/news/admin' : '/news'", "w4SyncNews") and _r35_has("dnCreatePost('/news'", "saveNews")
      and _r35_has("apiDelete('/news/'", "deleteNews") and _r35_has("w4SyncNews", "w3RefreshAll"))
check("R35 FE mobile-repair services get a booking picker (D-27)",
      _r35_has("openMobSvcBooking", "w8RequestService") and _r35_has("function openMobSvcBooking"))
# --- R35 dnCreatePost (adopted from W-Create r35-create): every create this round touches goes through it ---
check("R35 FE dnCreatePost helper exists (60 s, retries 0) + refresh gates",
      _r35_has("function dnCreatePost(path, body){") and "timeoutMs: 60000, retries: 0" in _r35_fe
      and _r35_has("__dnMutCount", "w3RefreshAll") and _r35_has("__dnMutCount", "w3RefreshSoon"))
check("R35 FE this round's creates use dnCreatePost (not apiPost defaults)",
      _r35_has("dnCreatePost('/jobs/' + jobId + '/apply'", "submitApplication")
      and _r35_has("dnCreatePost('/service-requests'", "submitSvcRequest")
      and _r35_has("dnCreatePost('/bookings/service'", "w8ConfirmServiceBooking")
      # saveProduct / finishOnboarding have shadowed copies, so the whole-file
      # needle (unique in the file) is the check, not the first-definition slice
      and _r35_has("dnCreatePost('/vendors/' + bizId + '/products'")
      and _r35_has("dnCreatePost('/vendors/' + b.id + '/products'"))
# ================= END FIX ROUND 35 — F-Jobs =================

# ================= FIX ROUND 35 — F-PHARMACY =================
# Rx pricing/image/status (D-RX-1/2/5, ordering D3, items 1/5/39/51),
# doctor follow-up gates + hours + disabled slots (D1/D2/D3/D5/D6/D8/D9),
# add-doctor from the UI (item 35), mobiles repair booking (D-27).
_R35_BASE = _cairo_today() + _dt.timedelta(days=45)
_R35_DAY = _R35_BASE
while _js_weekday(_R35_DAY) == 5:  # never a Friday (doctors don't work Fridays)
    _R35_DAY += _dt.timedelta(days=1)
_R35_DAY_S = _R35_DAY.isoformat()
_R35_PAT = "مريض إعادات خمسة أحمد"
_R35_PAT2 = "مريض فجر اختبار أحمد"
_R35_PAT3 = "مريض تسعة اختبار أحمد"
_R35_PAT4 = "مريض إلغاء اختبار أحمد"
doctor = login("01000000005", SEED_PW)  # R36 D-40: seed passwords come from the env, never literals
clinic = next(v for v in vendors if "أحمد — أطفال" in v["nameAr"])

# --- Rx order: created with a real prescription image (D-13) ---
_R35_IMG = "data:image/jpeg;base64," + "A" * 200
s, _r35rx = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [], "deliveryType": "delivery", "place": "ديرب نجم", "notes": "روشتة مرفوعة — باراسيتامول 500", "rxImageDataUrl": _R35_IMG})
check("R35 Rx order created with total 0 + image stored",
      s in (200, 201) and float(_r35rx.get("total") or 0) == 0 and _r35rx.get("rxImageDataUrl") == _R35_IMG, _r35rx)
_r35rxid = _r35rx.get("id")
s, _b = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [], "deliveryType": "delivery", "place": "ديرب نجم", "notes": "روشتة مرفوعة", "rxImageDataUrl": "not-an-image"})
check("R35 Rx order with a non-image data URL rejected 400", s == 400, _b)
_R35_IMG_BIG = "data:image/jpeg;base64," + "A" * 50000
s, _r35rxbig = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [], "deliveryType": "delivery", "place": "ديرب نجم", "notes": "روشتة مرفوعة — صورة كبيرة", "rxImageDataUrl": _R35_IMG_BIG})
check("R35 a realistic large Rx image (~50KB) is accepted and round-trips",
      s in (200, 201) and _r35rxbig.get("rxImageDataUrl") == _R35_IMG_BIG, _r35rxbig)
# --- Rx pricing (item 1 / D-RX-1): pharmacist prices, re-prices, total survives ---
s, _b = call("POST", f"/orders/{_r35rxid}/price", customer, {"price": 120})
check("R35 customer cannot price an Rx order (403)", s == 403, _b)
s, _b = call("POST", f"/orders/{_r35rxid}/price", vendor, {"price": 0})
check("R35 zero price rejected 400", s == 400, _b)
s, _r35priced = call("POST", f"/orders/{_r35rxid}/price", vendor, {"price": 120, "itemsText": "باراسيتامول 500 — علبة"})
check("R35 pharmacist prices the Rx order (total 120)",
      s in (200, 201) and float(_r35priced.get("total") or 0) == 120, _r35priced)
s, _r35repriced = call("POST", f"/orders/{_r35rxid}/price", vendor, {"price": 135, "itemsText": "باراسيتامول 500 — علبة + فيتامين د"})
check("R35 pharmacist can re-price while awaiting payment (total 135)",
      s in (200, 201) and float(_r35repriced.get("total") or 0) == 135, _r35repriced)
s, _r35got = call("GET", f"/orders/{_r35rxid}", vendor)
check("R35 priced total survives a re-read (135) + image still present",
      s == 200 and float(_r35got.get("total") or 0) == 135 and _r35got.get("rxImageDataUrl") == _R35_IMG, _r35got)
# --- Rx pay flow: method -> receipt -> confirm -> vendor status steps (D-RX-2) ---
s, _b = call("POST", f"/orders/{_r35rxid}/payment-method", vendor, {"paymentMethod": "instapay"})
check("R35 vendor cannot set the customer's payment method (403)", s == 403, _b)
s, _r35pm = call("POST", f"/orders/{_r35rxid}/payment-method", customer, {"paymentMethod": "instapay"})
check("R35 customer sets instapay on the priced Rx order",
      s in (200, 201) and _r35pm.get("paymentMethod") == "instapay", _r35pm)
s, _g = call("GET", f"/orders/{_r35rxid}", customer)
_r35due = float(_g.get("onlinePayableTotal") if _g.get("onlinePayableTotal") is not None else _g.get("total") or 0)
s, _b = call("POST", f"/orders/{_r35rxid}/receipt", customer, {"method": "instapay", "receiptNumber": _r15_receipt(), "amount": _r35due})
check("R35 Rx receipt submitted for the priced total", s in (200, 201), _b)
s, _r35cf = call("POST", f"/orders/{_r35rxid}/confirm-receipt", vendor, {})
check("R35 vendor confirms receipt — Rx order confirmed + paid",
      s in (200, 201) and _r35cf.get("status") == "confirmed" and _r35cf.get("paymentStatus") == "paid", _r35cf)
s, _r35st = call("PATCH", f"/orders/{_r35rxid}/status", vendor, {"status": "preparing"})
check("R35 vendor moves the paid Rx order to preparing", s == 200 and _r35st.get("status") == "preparing", _r35st)
s, _r35st = call("PATCH", f"/orders/{_r35rxid}/status", vendor, {"status": "on_way"})
# Order-sequence audit 2026-12-14: on_way via PATCH needs a courier
# who picked up; vendor hand-over goes preparing -> delivered below.
check("R35 vendor PATCH on_way without courier pickup -> 400", s == 400, _r35st)
s, _r35st = call("PATCH", f"/orders/{_r35rxid}/status", vendor, {"status": "delivered"})
check("R35 vendor delivers the Rx order", s == 200 and _r35st.get("status") == "delivered", _r35st)
# --- D-RX-5: cancelling a paid Rx order creates a refund request ---
s, _r35rx2 = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [], "deliveryType": "delivery", "place": "ديرب نجم", "notes": "روشتة مرفوعة — فيتامين د", "rxImageDataUrl": _R35_IMG})
_r35rx2id = _r35rx2.get("id")
call("POST", f"/orders/{_r35rx2id}/price", vendor, {"price": 90})
call("POST", f"/orders/{_r35rx2id}/payment-method", customer, {"paymentMethod": "instapay"})
s, _g2 = call("GET", f"/orders/{_r35rx2id}", customer)
_due2 = float(_g2.get("onlinePayableTotal") if _g2.get("onlinePayableTotal") is not None else _g2.get("total") or 0)
call("POST", f"/orders/{_r35rx2id}/receipt", customer, {"method": "instapay", "receiptNumber": _r15_receipt(), "amount": _due2})
call("POST", f"/orders/{_r35rx2id}/confirm-receipt", vendor, {})
s, _r35cx = call("POST", f"/orders/{_r35rx2id}/cancel", customer, {"reason": "لم أعد أحتاجه"})
check("R35 paid Rx order cancels", s in (200, 201) and _r35cx.get("status") == "cancelled", _r35cx)
s, _r35refs = call("GET", "/refunds/mine", customer)
_r35rr = next((r for r in (_r35refs if isinstance(_r35refs, list) else []) if r.get("orderId") == _r35rx2id), None)
check("R35 cancelling a paid Rx order creates a refund request (D-RX-5)",
      s == 200 and _r35rr is not None and _r35rr.get("status") == "pending" and float(_r35rr.get("amount") or 0) == 90, _r35rr)
# --- drug images (item 51) ---
s, _r35drugs = call("GET", "/drugs?q=باراسيتامول")
_r35drug = next((d for d in (_r35drugs if isinstance(_r35drugs, list) else []) if "باراسيتامول" in str(d.get("name", ""))), None)
check("R35 /drugs returns an imageUrl for drug results (item 51)",
      s == 200 and _r35drug is not None and str(_r35drug.get("imageUrl") or "").startswith("http"), _r35drug)
# --- mobiles repair service product + booking (D-27) ---
s, _r35vendors = call("GET", "/vendors")
_mob2 = next((v for v in _r35vendors if "الصيانة" in v["nameAr"]), None)
s, _r35mprods = call("GET", f"/vendors/{_mob2['id']}/products")
_r35svc = next((p for p in (_r35mprods if isinstance(_r35mprods, list) else []) if p.get("kind") == "service"), None)
check("R35 mobiles repair service product seeded (kind=service, D-27)",
      s == 200 and _r35svc is not None and "صيانة" in _r35svc.get("nameAr", ""), _r35svc)
s, _r35svcbook = call("POST", "/bookings/service", customer, {"vendorId": _mob2["id"], "productId": _r35svc["id"], "date": _R35_DAY_S, "timeSlot": "10:00", "paymentMethod": "vodafone_cash"})
check("R35 mobile repair service books with a time slot (D-27)",
      s in (200, 201) and _r35svcbook.get("productId") == _r35svc["id"], _r35svcbook)
# --- R1 product contract: price must be > 0, services included (Ahmed
# 2026-12-10) — a free (price 0) service can no longer be created; the
# old D2 free-service auto-confirm path is unreachable for new products.
s, _r35freeprod = call("POST", f"/vendors/{_mob2['id']}/products", vendor, {"nameAr": "فحص مجاني — تشخيص فقط R35", "description": "فحص وتشخيص مجاني", "categoryId": _mob2["categoryId"], "price": 0, "stock": 99, "kind": "service"})
check("R35/R1 zero-price service product rejected 400 (price > 0 contract)",
      s == 400 and not _r35freeprod.get("id"), _r35freeprod)
s, _r35mprods2 = call("GET", f"/vendors/{_mob2['id']}/products")
check("R35/R1 rejected zero-price service was not stored",
      s == 200 and all("فحص مجاني" not in str(p.get("nameAr") or "") for p in _r35mprods2), _r35mprods2)
# --- R35 doctor profile + D5 create-side validation ---
s, _r35doc = call("POST", f"/resources/vendor/{clinic['id']}", admin, {
    "categoryId": clinic["categoryId"], "type": "doctor", "nameAr": "عيادة اختبار R35",
    "pricePerUnit": 150, "workingHours": {"from": "09:00", "to": "17:00", "slotMinutes": 60},
    "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [],
    "followUpCount": 2, "followUpPrices": [0, 60],
})
check("R35 doctor profile created", s in (200, 201) and _r35doc.get("id"), _r35doc)
_r35docid = _r35doc.get("id")
s, _b = call("POST", f"/resources/vendor/{clinic['id']}", admin, {
    "categoryId": clinic["categoryId"], "type": "doctor", "nameAr": "عيادة بلا ساعات R35",
    "pricePerUnit": 150, "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [],
    "followUpCount": 2, "followUpPrices": [0, 60],
})
check("R35/D5 doctor without workingHours rejected 400", s == 400, _b)
s, _b = call("POST", f"/resources/vendor/{clinic['id']}", admin, {
    "categoryId": clinic["categoryId"], "type": "doctor", "nameAr": "عيادة ساعات خاطئة R35",
    "pricePerUnit": 150, "workingHours": {"from": "25:00", "to": "26:00", "slotMinutes": 60},
    "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [],
    "followUpCount": 2, "followUpPrices": [0, 60],
})
check("R35/D5 doctor with malformed workingHours rejected 400", s == 400, _b)
s, _r35docnp = call("POST", f"/resources/vendor/{clinic['id']}", admin, {
    "categoryId": clinic["categoryId"], "type": "doctor", "nameAr": "عيادة ساعات غير مبطنة R35",
    "pricePerUnit": 150, "workingHours": {"from": "9:00", "to": "17:00", "slotMinutes": 60},
    "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [],
    "followUpCount": 2, "followUpPrices": [0, 60],
})
check("R35/D5 non-padded hours accepted on create", s in (200, 201) and _r35docnp.get("id"), _r35docnp)
s, _r35docnp_get = call("GET", f"/resources/{_r35docnp['id']}")
check("R35/D5 non-padded hours stored normalized (09:00)",
      s == 200 and (_r35docnp_get.get("workingHours") or {}).get("from") == "09:00", _r35docnp_get)
# --- D5 booking-side: outside hours + non-padded start ---
s, _b = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "03:00", "paymentMethod": "instapay", "patientName": _R35_PAT2, "visitReason": "new"})
check("R35/D5 booking at 03:00 (outside working hours) rejected 400", s == 400, _b)
s, _r35b9 = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "9:00", "paymentMethod": "instapay", "patientName": _R35_PAT3, "visitReason": "new"})
check("R35/D5 non-padded startTime accepted + normalized to 09:00",
      s in (200, 201) and _r35b9.get("startTime") == "09:00", _r35b9)
# --- D1: follow-up needs a prior consultation ---
s, _b = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R35_PAT, "visitReason": "followup"})
check("R35/D1 follow-up with no prior consultation rejected 409 followup_requires_consultation",
      s == 409 and _b.get("reason") == "followup_requires_consultation", _b)
s, _r35fu0 = call("GET", f"/resources/{_r35docid}/followups?patientName=" + urllib.parse.quote(_R35_PAT), admin)
check("R35/D1 followups endpoint flags requiresConsultation before any consultation",
      s == 200 and (_r35fu0.get("patient") or {}).get("requiresConsultation") is True, _r35fu0)
s, _r35new = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "10:00", "paymentMethod": "instapay", "patientName": _R35_PAT, "visitReason": "new"})
check("R35 new consultation (150)", s in (200, 201) and float(_r35new.get("totalPrice")) == 150, _r35new)
# --- D2: free 1st follow-up auto-confirms; 2nd charges; 3rd exhausts (D9 reason) ---
s, _r35fu1 = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "11:00", "paymentMethod": "instapay", "patientName": _R35_PAT, "visitReason": "followup"})
check("R35/D2 free 1st follow-up auto-confirmed (confirmed + paid, total 0)",
      s in (200, 201) and float(_r35fu1.get("totalPrice")) == 0 and _r35fu1.get("followUpOrdinal") == 1
      and _r35fu1.get("status") == "confirmed" and _r35fu1.get("paymentStatus") == "paid", _r35fu1)
s, _r35fu2 = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "12:00", "paymentMethod": "instapay", "patientName": _R35_PAT, "visitReason": "followup"})
check("R35 2nd follow-up charges 60 (ordinal 2)",
      s in (200, 201) and float(_r35fu2.get("totalPrice")) == 60 and _r35fu2.get("followUpOrdinal") == 2, _r35fu2)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "13:00", "paymentMethod": "instapay", "patientName": _R35_PAT, "visitReason": "followup"})
check("R35/D9 exhausted follow-ups carry reason followups_exhausted (409)",
      s == 409 and _b.get("reason") == "followups_exhausted", _b)
# --- D6: per-slot disable ---
s, _r35ds = call("PATCH", f"/resources/{_r35docid}", admin, {"disabledSlots": [14]})
check("R35/D6 doctor disables the 14:00 slot",
      s == 200 and 14 in (_r35ds.get("disabledSlots") or []), _r35ds)
s, _r35av = call("GET", f"/resources/{_r35docid}/availability?date={_R35_DAY_S}")
check("R35/D6 availability lists the disabled slot",
      s == 200 and "14:00" in (_r35av.get("disabledStartTimes") or []), _r35av)
s, _b = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "14:00", "paymentMethod": "instapay", "patientName": _R35_PAT2, "visitReason": "new"})
check("R35/D6 booking the disabled 14:00 slot rejected 400 doctor_slot_disabled",
      s == 400 and _b.get("reason") == "doctor_slot_disabled", _b)
# --- D8: count/price consistency on PATCH ---
s, _b = call("PATCH", f"/resources/{_r35docid}", admin, {"followUpCount": 5})
check("R35/D8 count-only PATCH past the priced ordinals rejected 400", s == 400, _b)
s, _b = call("PATCH", f"/resources/{_r35docid}", admin, {"followUpCount": 2, "followUpPrices": [0]})
check("R35/D8 prices shorter than the count rejected 400", s == 400, _b)
s, _r35ok = call("PATCH", f"/resources/{_r35docid}", admin, {"followUpCount": 2, "followUpPrices": [0, 60]})
check("R35/D8 fully-priced PATCH still accepted", s == 200 and _r35ok.get("followUpCount") == 2, _r35ok)
# --- D3: doctor cancels a paid booking from his panel ---
s, _r35cxbook = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "15:00", "paymentMethod": "instapay", "patientName": _R35_PAT4, "visitReason": "new"})
check("R35 cancel-test consultation booked (150)", s in (200, 201) and float(_r35cxbook.get("totalPrice")) == 150, _r35cxbook)
_r35cxid = _r35cxbook.get("id")
s, _b = call("POST", f"/bookings/{_r35cxid}/receipt", customer, {"method": "instapay", "receiptNumber": _r15_receipt(), "amount": 150})
check("R35 cancel-test receipt submitted", s in (200, 201), _b)
s, _b = call("POST", f"/bookings/{_r35cxid}/confirm-receipt", doctor, {})
check("R35 doctor confirms receipt — booking confirmed + paid",
      s in (200, 201) and _b.get("status") == "confirmed" and _b.get("paymentStatus") == "paid", _b)
s, _r35cxed = call("POST", f"/bookings/{_r35cxid}/cancel", doctor, {"reason": "ظرف طارئ عند الطبيب — إلغاء من لوحة الطبيب"})
check("R35/D3 doctor cancels from his panel (server-side)",
      s in (200, 201) and _r35cxed.get("status") == "cancelled", _r35cxed)
s, _r35crefs = call("GET", "/refunds/mine", customer)
_r35crr = next((r for r in (_r35crefs if isinstance(_r35crefs, list) else []) if r.get("bookingId") == _r35cxid), None)
# Refund loop (c1d8b31): a vendor/owner/employee cancel AUTO-APPROVES
# the refund to the wallet at once — the request is 'approved', not
# 'pending' (same change as w1-audit 1.14 for orders).
check("R35/D3 doctor cancel creates a full refund request (150, >24h rule)",
      s == 200 and _r35crr is not None and _r35crr.get("status") == "approved" and float(_r35crr.get("amount") or 0) == 150, _r35crr)
s, _r35rebook = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "15:00", "paymentMethod": "instapay", "patientName": _R35_PAT4, "visitReason": "new"})
check("R35/D3 cancelled slot is free again (rebook 15:00 succeeds)",
      s in (200, 201) and _r35rebook.get("id"), _r35rebook)
# --- D5 booking-side, legacy no-hours doctor (hours nulled directly — the API
#     can no longer create one, so the legacy row is simulated in the DB) ---
psql("UPDATE bookable_resources SET \"workingHours\" = NULL WHERE id = '" + _r35docid + "'")
s, _b = call("POST", "/bookings", customer, {"resourceId": _r35docid, "date": _R35_DAY_S, "startTime": "16:00", "paymentMethod": "instapay", "patientName": _R35_PAT2, "visitReason": "new"})
check("R35/D5 booking a doctor with no working hours rejected 400", s == 400, _b)
# --- item 35 (D-54): a vendor adds a doctor from the API ---
s, _r35add = call("POST", f"/resources/vendor/{clinic['id']}", doctor, {
    "categoryId": clinic["categoryId"], "type": "doctor", "nameAr": "عيادة اختبار إضافة R35",
    "pricePerUnit": 200, "workingHours": {"from": "10:00", "to": "18:00", "slotMinutes": 60},
    "workingDays": [0, 1, 2, 3, 4, 6], "daysOff": [],
    "followUpCount": 1, "followUpPrices": [30],
})
check("R35/item 35 a vendor can add a doctor from the API (doctor-resource creation)",
      s in (200, 201) and _r35add.get("id") and _r35add.get("type") == "doctor", _r35add)
# ================= END FIX ROUND 35 — F-PHARMACY =================


# ================= FIX ROUND 35 — booking-engine defects (F-Booking) =================
_r35_date = (_cairo_today() + datetime.timedelta(days=_OFF + 120)).isoformat()
_r35_date2 = (_cairo_today() + datetime.timedelta(days=_OFF + 121)).isoformat()

# --- S1-D1: multi-hour field price across the 18:00 night boundary (note 16) ---
s, _r35_av = call("GET", f"/resources/{field_res['id']}/availability?date={_r35_date}")
_r35_pbh = (_r35_av or {}).get("priceByHour") or {}
check("R35 S1-D1 availability priceByHour spells 17:00=150 day, 18:00=200 night",
      s == 200 and float(_r35_pbh.get("17") or 0) == 150 and float(_r35_pbh.get("18") or 0) == 200, _r35_pbh)
s, _r35_bk = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date, "startTime": "17:00",
    "hoursCount": 2, "paymentMethod": "vodafone_cash",
})
check("R35 S1-D1 17:00 2h field booking charges the per-hour sum 150+200=350 (quote == charge)",
      s in (200, 201) and float(_r35_bk.get("totalPrice") or 0) == 350, _r35_bk)

# --- S1-D2 / S9-D1: overlapping multi-hour bookings are rejected (409) ---
s, _r35_bk1 = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date, "startTime": "20:00",
    "hoursCount": 2, "paymentMethod": "vodafone_cash",
})
check("R35 S1-D2 20:00 2h field booking created", s in (200, 201) and _r35_bk1.get("id"), _r35_bk1)
s, _r35_ov = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date, "startTime": "21:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("R35 S1-D2 overlapping 21:00 1h booking on the same field/date -> 409", s == 409, _r35_ov)
s, _r35_adj = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date, "startTime": "22:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
check("R35 S1-D2 adjacent 22:00 1h booking (no overlap) still succeeds",
      s in (200, 201) and _r35_adj.get("id"), _r35_adj)
s, _r35_av2 = call("GET", f"/resources/{field_res['id']}/availability?date={_r35_date}")
_r35_bst = (_r35_av2 or {}).get("bookedStartTimes") or []
check("R35 S1-D2 availability expands covered hours (17,18,20,21,22 all booked)",
      s == 200 and all(h in _r35_bst for h in ("17:00", "18:00", "20:00", "21:00", "22:00")), _r35_bst)

# --- S9-D2: pharmacy COD rejected (prepaid only) ---
s, _r35_phcod = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r23_aw_item["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "useWalletCredit": False})
check("R35 S9-D2 pharmacy COD order -> 400", s == 400, _r35_phcod)
s, _r35_restcod = call("POST", "/orders", customer, {"vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "cash_on_delivery", "useWalletCredit": False})
check("R35 S9-D2 restaurant COD order still allowed (201, new/pending_cod)",
      s in (200, 201) and _r35_restcod.get("status") == "new" and _r35_restcod.get("paymentStatus") == "pending_cod", _r35_restcod)

# --- S9-D3: PATCH /orders/:id/status bypass closed ---
s, _r35_po = call("POST", "/orders", customer, {"vendorId": pharm["id"], "items": [{"productId": _r23_aw_item["id"], "quantity": 1}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
_r35_po_id = _r35_po.get("id") if s in (200, 201) else None
check("R35 S9-D3 direct pharmacy order created awaiting payment", _r35_po_id is not None, _r35_po)
if _r35_po_id:
    s, _r35_pdel = call("PATCH", f"/orders/{_r35_po_id}/status", admin, {"status": "delivered"})
    check("R35 S9-D3 PATCH delivered on an unpaid direct order -> 400", s == 400, _r35_pdel)
    s, _r35_pprep = call("PATCH", f"/orders/{_r35_po_id}/status", admin, {"status": "preparing"})
    check("R35 S9-D3 PATCH preparing on an unpaid direct order -> 400", s == 400, _r35_pprep)
    s, _r35_pwc = call("PATCH", f"/orders/{_r35_po_id}/status", admin, {"status": "with_courier"})
    check("R35 S9-D3 PATCH with_courier on an unpaid direct order -> 400 (forward move, receipt-gated)", s == 400, _r35_pwc)
    s, _r35_pban = call("PATCH", f"/orders/{_r35_po_id}/status", admin, {"status": "banana"})
    check("R35 S9-D3 PATCH arbitrary status string -> 400", s == 400, _r35_pban)
    s, _r35_pconf = call("PATCH", f"/orders/{_r35_po_id}/status", admin, {"status": "confirmed"})
    check("R35 S9-D3 PATCH confirmed on an unpaid direct order still -> 400", s == 400, _r35_pconf)
    _r35_rn = _r15_receipt()
    s, _r35_rc = call("POST", f"/orders/{_r35_po_id}/receipt", customer, {"method": "vodafone_cash", "receiptNumber": _r35_rn, "amount": float(_r35_po.get("total"))})
    check("R35 S9-D3 receipt submitted for the order", s in (200, 201) and _r35_rc.get("paymentStatus") == "receipt_submitted", _r35_rc)
    s, _r35_cf = call("POST", f"/orders/{_r35_po_id}/confirm-payment", admin)
    check("R35 S9-D3 vendor/admin confirms receipt -> confirmed + paid", s in (200, 201) and _r35_cf.get("status") == "confirmed" and _r35_cf.get("paymentStatus") == "paid", _r35_cf)
    s, _r35_pdel2 = call("PATCH", f"/orders/{_r35_po_id}/status", admin, {"status": "delivered"})
    check("R35 S9-D3 PATCH delivered AFTER payment -> 200", s == 200 and _r35_pdel2.get("status") == "delivered", _r35_pdel2)
if _r35_restcod.get("id"):
    s, _r35_codconf = call("PATCH", f"/orders/{_r35_restcod['id']}/status", admin, {"status": "confirmed"})
    check("R35 S9-D3 PATCH confirmed on a COD order still works (no receipt step)",
          s == 200 and _r35_codconf.get("status") == "confirmed", _r35_codconf)

# --- S9-D4 (REWRITTEN per DECISIONS.md D-02): the staged deposit flow
#      is F-Halls' diff. Until it lands, a hall booking charges the FULL
#      matrix price (quote == charge) and depositPaid stays 0; the seed
#      policy text keeps the original 7d/3d deposit bands (D-18 input
#      for the deposit portion, once F-Halls wires it). ---
s, _r35_halls = call("GET", "/resources?type=hall")
_r35_hall = _r35_halls[0] if s == 200 and _r35_halls else {}
_r35_hall_id = _r35_hall.get("id")
if _r35_hall_id:
    s, _r35_hq = call("GET", f"/resources/{_r35_hall_id}/hall-price?date={_r35_date2}&startTime=12:00")
    _r35_hprice = float((_r35_hq or {}).get("price") or 0)
    _r35_hdep = float(_r35_hall.get("depositAmount") or 0)
    s, _r35_hbk = call("POST", "/bookings", customer, {
        "resourceId": _r35_hall_id, "date": _r35_date2, "startTime": "12:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    check("R35 S9-D4 hall booking charges the FULL matrix price (quote == charge, deposit staged by F-Halls)",
          s in (200, 201) and _r35_hprice > 0 and float(_r35_hbk.get("totalPrice") or 0) == _r35_hprice
          and float(_r35_hbk.get("depositPaid") or 0) == 0,
          {"quote": _r35_hq, "booking": _r35_hbk, "deposit": _r35_hdep})
    check("R35 S9-D4 hall seed policy keeps the 7d/3d deposit bands (D-18 display)",
          "7 أيام" in (_r35_hall.get("depositRefundPolicy") or "") and "3 أيام" in (_r35_hall.get("depositRefundPolicy") or ""), _r35_hall.get("depositRefundPolicy"))
    # --- D-73: hall double-book 409 (same hall/date/start as the S9-D4 fixture) ---
    s, _r35_hdup = call("POST", "/bookings", customer, {
        "resourceId": _r35_hall_id, "date": _r35_date2, "startTime": "12:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    check("R35 D-73 hall double-book same slot -> 409", s == 409, _r35_hdup)
    s, _r35_hadj = call("POST", "/bookings", customer, {
        "resourceId": _r35_hall_id, "date": _r35_date2, "startTime": "13:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    # R36 (DECISION 2): 13:00 is the SAME day period as the 12:00 fixture
    # (hall booking unit = day/night period, R35-HALLS D-03) -> 409.
    check("R35 D-73 adjacent hall hour is the same day period -> 409", s == 409, _r35_hadj)
    s, _r35_hnight = call("POST", "/bookings", customer, {
        "resourceId": _r35_hall_id, "date": _r35_date2, "startTime": "20:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    check("R35 D-73 night-period hall hour books (201)", s in (200, 201) and _r35_hnight.get("id"), _r35_hnight)
    # --- D-73: hall refund path — pay the night-period booking, cancel far
    #      ahead -> full refund. R36: hall refunds follow the hall's own
    #      deposit bands (R35 D-18), so far ahead (>7d) the rule is
    #      hall_full_7d (amount = full price), not the general 24h rule. ---
    if _r35_hnight.get("id"):
        s, _r35_hr = call("POST", f"/bookings/{_r35_hnight['id']}/receipt", customer,
                          {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": float(_r35_hnight.get("totalPrice"))})
        s, _r35_hcf = call("POST", f"/bookings/{_r35_hnight['id']}/confirm-payment", admin)
        check("R35 D-73 hall booking paid before the refund test",
              s in (200, 201) and _r35_hcf.get("paymentStatus") == "paid", _r35_hcf)
        s, _r35_hcx = call("POST", f"/bookings/{_r35_hnight['id']}/cancel", customer)
        _r35_href = (_r35_hcx or {}).get("refund") or {}
        check("R35 D-73 cancelling a paid hall booking far ahead refunds the full price",
              s in (200, 201) and float(_r35_href.get("amount") or 0) == float(_r35_hnight.get("totalPrice") or 0)
              and _r35_href.get("rule") == "hall_full_7d", _r35_hcx)
    # --- D-73 + D-18: the deposit-band split, with the staged-deposit
    #      state simulated (psql sets depositPaid=3000 on a paid hall
    #      booking — exactly what F-Halls' D-02 flow will store).
    #      5 days out: deposit 50% (1500) + balance full (total-3000).
    #      2 days out: deposit 0 (<3d) + balance full (>24h). ---
    for _r35_hdays, _r35_hexp in ((5, "half"), (2, "none")):
        _r35_hdate = (_cairo_today() + datetime.timedelta(days=_r35_hdays)).isoformat()
        s, _r35_hb = call("POST", "/bookings", customer, {
            "resourceId": _r35_hall_id, "date": _r35_hdate, "startTime": "12:00",
            "hoursCount": 1, "paymentMethod": "vodafone_cash",
        })
        _r35_hb_id = _r35_hb.get("id") if s in (200, 201) else None
        check(f"R35 D-73/D-18 hall booking {_r35_hdays}d out created for the deposit-band test",
              _r35_hb_id is not None, _r35_hb)
        if _r35_hb_id:
            _r35_htot = float(_r35_hb.get("totalPrice") or 0)
            s, _r35_hbr = call("POST", f"/bookings/{_r35_hb_id}/receipt", customer,
                               {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": _r35_htot})
            s, _r35_hbcf = call("POST", f"/bookings/{_r35_hb_id}/confirm-payment", admin)
            psql(f"UPDATE bookings SET \"depositPaid\" = 3000 WHERE id = '{_r35_hb_id}'")
            s, _r35_hbcx = call("POST", f"/bookings/{_r35_hb_id}/cancel", customer)
            _r35_hbref = (_r35_hbcx or {}).get("refund") or {}
            _r35_hbwant = round(_r35_htot - 1500, 2) if _r35_hexp == "half" else round(_r35_htot - 3000, 2)
            check(f"R35 D-73/D-18 hall cancel {_r35_hdays}d out with depositPaid=3000 refunds {_r35_hbwant} (deposit {'50%' if _r35_hexp == 'half' else '0'} + balance full)",
                  s in (200, 201) and abs(float(_r35_hbref.get("amount") or 0) - _r35_hbwant) < 0.01, _r35_hbcx)

# --- S9-D12 (إصلاح فلوس): a receipt-submitted booking is NOT paid
#      until the vendor confirms the receipt — cancelling it refunds 0
#      (not_paid); confirming the receipt after cancel creates the
#      refund then. (Supersedes the R36 Decision-6 full-refund pin.) ---
s, _r35_dbk = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date2, "startTime": "10:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r35_dbk_id = _r35_dbk.get("id") if s in (200, 201) else None
_r35_dbk_tot = float(_r35_dbk.get("totalPrice") or 0) if _r35_dbk_id else 0
if _r35_dbk_id:
    s, _r35_dmp = call("POST", f"/bookings/{_r35_dbk_id}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
    check("R35 S9-D12 declaration leaves receipt_submitted (not paid)",
          s in (200, 201) and _r35_dmp.get("paymentStatus") == "receipt_submitted", _r35_dmp)
    s, _r35_dcx = call("POST", f"/bookings/{_r35_dbk_id}/cancel", customer)
    _r35_dref = (_r35_dcx or {}).get("refund") or {}
    # إصلاح فلوس: إيصال معلّق غير مؤكد لا يُسترد (مزيّف محتمل) —
    # الاسترداد ينشأ لما التاجر يؤكد الإيصال بعد الإلغاء.
    check("R35 S9-D12 cancelling a receipt-submitted (unconfirmed) booking refunds 0 under rule not_paid",
          s in (200, 201) and float(_r35_dref.get("amount") or 0) == 0 and _r35_dref.get("rule") == "not_paid", _r35_dcx)

# --- S9-D9 + S12-D07: windows sections complete (halls/lessons/rx) and sum == bookings ---
s, _r35_bc = call("GET", "/admin/reports/bookings-counts", admin)
_r35_win = (_r35_bc or {}).get("windows") or {}
_r35_all = _r35_win.get("all") or {}
_r35_secs = _r35_all.get("sections") or {}
_r35_bsum = sum(float(_r35_secs.get(k) or 0) for k in ("fields", "tables", "svc", "med", "halls", "lessons"))
check("R35 S9-D9/D07 windows.all sections include halls+lessons+rx and booking sections sum == bookings total",
      s == 200 and "halls" in _r35_secs and "lessons" in _r35_secs and "rx" in _r35_secs
      and _r35_bsum == float(_r35_all.get("bookings") or 0), {"sections": _r35_secs, "bookings": _r35_all.get("bookings")})

# --- S1-D3: size exchange (same product, different size, same price) ---
_fash = next((v for v in vendors if "الأميرة" in v["nameAr"]), None)
if _fash:
    s, _r35_fprods = call("GET", f"/vendors/{_fash['id']}/products")
    _r35_sized = [p for p in (_r35_fprods if isinstance(_r35_fprods, list) else []) if p.get("sizes") and len(p.get("sizes")) >= 2]
    check("R35 S1-D3 fashion vendor has a sized product (abaya sizes)", len(_r35_sized) >= 1, _r35_sized)
    if _r35_sized:
        # R36 (D-48): register an explicit wallet as the fashion vendor's
        # real owner (01000000001) before the vodafone_cash order below.
        s, _r36_fashpd = call("PATCH", f"/vendors/{_fash['id']}/payment-details", vendor, {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
        assert s == 200, f"R36 fashion wallet -> {s} {_r36_fashpd}"
        _r35_sz_prod = _r35_sized[0]
        _r35_sz0, _r35_sz1 = _r35_sz_prod["sizes"][0], _r35_sz_prod["sizes"][1]
        s, _r35_xo = call("POST", "/orders", customer, {"vendorId": _fash["id"], "items": [{"productId": _r35_sz_prod["id"], "quantity": 1, "size": _r35_sz0}], "deliveryType": "pickup", "paymentMethod": "vodafone_cash", "useWalletCredit": False})
        _r35_xo_id = _r35_xo.get("id") if s in (200, 201) else None
        check("R35 S1-D3 order created carrying the chosen size",
              _r35_xo_id is not None and (_r35_xo.get("items") or [{}])[0].get("size") == _r35_sz0, _r35_xo)
        if _r35_xo_id:
            _r35_item_id = (_r35_xo.get("items") or [{}])[0].get("id")
            s, _r35_xbad = call("POST", f"/orders/{_r35_xo_id}/exchange", customer, {"itemId": _r35_item_id, "size": "XXL-غير-موجود"})
            check("R35 S1-D3 exchange to an unavailable size -> 400", s == 400, _r35_xbad)
            s, _r35_x = call("POST", f"/orders/{_r35_xo_id}/exchange", customer, {"itemId": _r35_item_id, "size": _r35_sz1})
            _r35_xitem = next((it for it in ((_r35_x or {}).get("items") or []) if it.get("id") == _r35_item_id), {})
            check("R35 S1-D3 size exchange swaps the item size, total unchanged",
                  s in (200, 201) and _r35_xitem.get("size") == _r35_sz1
                  and float(_r35_x.get("total") or 0) == float(_r35_xo.get("total") or 0), _r35_x)
else:
    check("R35 S1-D3 fashion vendor found", False, "no vendor named الأميرة")

# --- Doctors D4: partial-overlap double-booking via API -> 409 ---
# (instapay, like every other doctor booking in the suite: the clinic
# offers orange + instapay, not Vodafone Cash.)
s, _r35_docs = call("GET", "/resources?type=doctor")
_r35_doc = _r35_docs[0] if s == 200 and _r35_docs else {}
_r35_doc_id = _r35_doc.get("id")
if _r35_doc_id:
    s, _r35_d1 = call("POST", "/bookings", customer, {
        "resourceId": _r35_doc_id, "date": _r35_date, "startTime": "12:00",
        "hoursCount": 1, "paymentMethod": "instapay", "patientName": "محمد أحمد علي حسن",
    })
    check("R35 Doctors D4 doctor booking 12:00 created", s in (200, 201) and _r35_d1.get("id"), _r35_d1)
    s, _r35_d2 = call("POST", "/bookings", customer, {
        "resourceId": _r35_doc_id, "date": _r35_date, "startTime": "12:30",
        "hoursCount": 1, "paymentMethod": "instapay", "patientName": "محمد أحمد علي حسن",
    })
    check("R35 Doctors D4 overlapping 12:30 doctor booking -> 409", s == 409, _r35_d2)
    s, _r35_d3 = call("POST", "/bookings", customer, {
        "resourceId": _r35_doc_id, "date": _r35_date, "startTime": "13:00",
        "hoursCount": 1, "paymentMethod": "instapay", "patientName": "محمد أحمد علي حسن",
    })
    check("R35 Doctors D4 adjacent 13:00 doctor booking -> 201", s in (200, 201) and _r35_d3.get("id"), _r35_d3)
else:
    check("R35 Doctors D4 doctor resource found", False, "no doctor resource")

# --- Sections item 24 / D-43: lesson bookings conflict-check; non-lesson services do not ---
_r35_lesson_date = (_cairo_today() + datetime.timedelta(days=_OFF + 131)).isoformat()
_edu = next((v for v in vendors if "التفوق" in v["nameAr"]), None)
if _edu:
    s, _r35_eprods = call("GET", f"/vendors/{_edu['id']}/products")
    _r35_eprod = (_r35_eprods or [{}])[0] if isinstance(_r35_eprods, list) and _r35_eprods else {}
    if _r35_eprod.get("id"):
        # R36 (D-48): register an explicit wallet as the education vendor's
        # real owner (01000000010) before the vodafone_cash lesson booking.
        _r36_edu_owner = login("01000000010", SEED_PW)
        s, _r36_edupd = call("PATCH", f"/vendors/{_edu['id']}/payment-details", _r36_edu_owner, {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
        assert s == 200, f"R36 edu wallet -> {s} {_r36_edupd}"
        s, _r35_l1 = call("POST", "/bookings/service", customer, {
            "vendorId": _edu["id"], "productId": _r35_eprod["id"], "date": _r35_lesson_date,
            "timeSlot": "16:30", "paymentMethod": "vodafone_cash",
        })
        check("R35 D-43 lesson booking 16:30 created", s in (200, 201) and _r35_l1.get("id"), _r35_l1)
        s, _r35_l2 = call("POST", "/bookings/service", customer, {
            "vendorId": _edu["id"], "productId": _r35_eprod["id"], "date": _r35_lesson_date,
            "timeSlot": "16:30", "paymentMethod": "vodafone_cash",
        })
        check("R35 D-43 same lesson time twice -> 409 (teacher double-booking blocked)", s == 409, _r35_l2)
    else:
        check("R35 D-43 edu vendor has a product", False, _r35_eprods)
else:
    check("R35 D-43 edu vendor found", False, "no vendor named التفوق")
# scoping pin: a non-lesson service vendor takes the same slot twice — no conflict check by design
if _svc_prod and _hsv1:
    s, _r35_s1 = call("POST", "/bookings/service", r8_token, {
        "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _r35_lesson_date,
        "timeSlot": "16:30", "paymentMethod": "vodafone_cash",
    })
    s, _r35_s2 = call("POST", "/bookings/service", r8_token, {
        "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _r35_lesson_date,
        "timeSlot": "16:30", "paymentMethod": "vodafone_cash",
    })
    check("R35 D-43 non-lesson service: same slot twice both succeed (no conflict by design)",
          s in (200, 201) and _r35_s1.get("id") and _r35_s2.get("id"), {"first": _r35_s1, "second": _r35_s2})

# --- Fields D4: server-side disabled slots (closed hour cannot be booked, shows in availability) ---
_r35_ds_hour = "10:00"
s, _r35_dsp = call("PATCH", f"/resources/{field_res['id']}", _field_owner, {"disabledSlots": [_r35_ds_hour]})
check("R35 Fields D4 PATCH disabledSlots saves on the field resource",
      s == 200 and _r35_ds_hour in (_r35_dsp.get("disabledSlots") or []), _r35_dsp)
if s == 200:
    s, _r35_dsb = call("POST", "/bookings", customer, {
        "resourceId": field_res["id"], "date": _r35_date, "startTime": _r35_ds_hour,
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    check("R35 Fields D4 booking a disabled hour -> 400", s == 400, _r35_dsb)
    s, _r35_dsa = call("GET", f"/resources/{field_res['id']}/availability?date={_r35_date}")
    check("R35 Fields D4 availability lists the disabled hour",
          s == 200 and _r35_ds_hour in ((_r35_dsa or {}).get("disabledStartTimes") or []), _r35_dsa)
    s, _r35_dsr = call("PATCH", f"/resources/{field_res['id']}", _field_owner, {"disabledSlots": []})
    check("R35 Fields D4 disabledSlots restored to empty", s == 200 and (_r35_dsr.get("disabledSlots") or []) == [], _r35_dsr)

# --- D-77: POST /bookings/:id/complete (table 'attended' / service 'done') ---
# Service booking: create -> receipt -> vendor confirm -> complete.
s, _r35_c1 = call("POST", "/bookings/service", r8_token, {
    "vendorId": _hsv1["id"], "productId": _svc_prod["id"], "date": _r35_date,
    "timeSlot": "morning", "paymentMethod": "vodafone_cash",
})
_r35_c1_id = _r35_c1.get("id") if s in (200, 201) else None
check("R35 D-77 service booking created for the complete flow", _r35_c1_id is not None, _r35_c1)
if _r35_c1_id:
    s, _r35_c1mp = call("POST", f"/bookings/{_r35_c1_id}/mark-paid", r8_token, {"receiptNumber": _r15_receipt()})
    s, _r35_c1cf = call("POST", f"/bookings/{_r35_c1_id}/confirm-payment", admin)
    check("R35 D-77 service booking confirmed before completion",
          s in (200, 201) and _r35_c1cf.get("status") == "confirmed", _r35_c1cf)
    s, _r35_c1cu = call("POST", f"/bookings/{_r35_c1_id}/complete", customer)
    check("R35 D-77 customer cannot complete a booking -> 403", s == 403, _r35_c1cu)
    s, _r35_c1ok = call("POST", f"/bookings/{_r35_c1_id}/complete", admin)
    check("R35 D-77 admin completes the confirmed service booking -> completed",
          s in (200, 201) and _r35_c1ok.get("status") == "completed", _r35_c1ok)
    s, _r35_c1ag = call("POST", f"/bookings/{_r35_c1_id}/complete", admin)
    check("R35 D-77 completing an already-completed booking is idempotent (200, stays completed)",
          s in (200, 201) and _r35_c1ag.get("status") == "completed", _r35_c1ag)
    s, _r35_c1g = call("GET", f"/bookings/{_r35_c1_id}", admin)
    check("R35 D-77 completed service booking reads back completed",
          s == 200 and _r35_c1g.get("status") == "completed", _r35_c1g)
# Field booking: vendor-owner path + awaiting -> 400 pin.
s, _r35_c2 = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date2, "startTime": "11:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r35_c2_id = _r35_c2.get("id") if s in (200, 201) else None
if _r35_c2_id:
    s, _r35_c2mp = call("POST", f"/bookings/{_r35_c2_id}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
    s, _r35_c2cf = call("POST", f"/bookings/{_r35_c2_id}/confirm-payment", _field_owner)
    check("R35 D-77 field booking confirmed by its vendor owner",
          s in (200, 201) and _r35_c2cf.get("status") == "confirmed", _r35_c2cf)
    s, _r35_c2ok = call("POST", f"/bookings/{_r35_c2_id}/complete", _field_owner)
    check("R35 D-77 vendor owner completes his own confirmed field booking -> completed",
          s in (200, 201) and _r35_c2ok.get("status") == "completed", _r35_c2ok)
s, _r35_c3 = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date2, "startTime": "12:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r35_c3_id = _r35_c3.get("id") if s in (200, 201) else None
if _r35_c3_id:
    s, _r35_c3bad = call("POST", f"/bookings/{_r35_c3_id}/complete", admin)
    check("R35 D-77 completing an unpaid awaiting booking -> 400", s == 400, _r35_c3bad)
# Table booking: the 'attended' path (deposit 50, hours 10:00-23:00).
s, _r35_tabs = call("GET", "/resources?type=table")
_r35_tab = _r35_tabs[0] if s == 200 and _r35_tabs else {}
_r35_tab_id = _r35_tab.get("id")
if _r35_tab_id:
    s, _r35_t1 = call("POST", "/bookings", customer, {
        "resourceId": _r35_tab_id, "date": _r35_date, "startTime": "19:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    _r35_t1_id = _r35_t1.get("id") if s in (200, 201) else None
    check("R35 D-77 table booking created (deposit = totalPrice)",
          _r35_t1_id is not None and float(_r35_t1.get("totalPrice") or 0) == 50, _r35_t1)
    if _r35_t1_id:
        _r35_trn = _r15_receipt()
        s, _r35_trc = call("POST", f"/bookings/{_r35_t1_id}/receipt", customer,
                           {"method": "vodafone_cash", "receiptNumber": _r35_trn, "amount": 50})
        s, _r35_tcf = call("POST", f"/bookings/{_r35_t1_id}/confirm-payment", admin)
        check("R35 D-77 table booking confirmed (deposit receipt)",
              s in (200, 201) and _r35_tcf.get("status") == "confirmed", _r35_tcf)
        s, _r35_tok = call("POST", f"/bookings/{_r35_t1_id}/complete", admin)
        check("R35 D-77 table 'attended' completes the confirmed table booking -> completed",
              s in (200, 201) and _r35_tok.get("status") == "completed", _r35_tok)
else:
    check("R35 D-77 table resource found", False, "no table resource")

# --- D-19/D-S8: 24h unpaid-booking expiry (rule + owner trigger) ---
# A: stale unpaid hold expires and frees its slot.
s, _r35_e1 = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date2, "startTime": "14:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r35_e1_id = _r35_e1.get("id") if s in (200, 201) else None
check("R35 D-S8 stale-expiry fixture booking created (awaiting)", _r35_e1_id is not None, _r35_e1)
if _r35_e1_id:
    psql(f"UPDATE bookings SET \"createdAt\" = now() - interval '25 hours' WHERE id = '{_r35_e1_id}'")
    s, _r35_ex1 = call("POST", "/bookings/expire-stale", admin)
    check("R35 D-S8 expire-stale run claims the 25h-old unpaid booking",
          s in (200, 201) and _r35_e1_id in ((_r35_ex1 or {}).get("bookingIds") or []), _r35_ex1)
    s, _r35_e1g = call("GET", f"/bookings/{_r35_e1_id}", admin)
    check("R35 D-S8 expired booking reads back cancelled",
          s == 200 and _r35_e1g.get("status") == "cancelled", _r35_e1g)
    s, _r35_e1b = call("POST", "/bookings", customer, {
        "resourceId": field_res["id"], "date": _r35_date2, "startTime": "14:00",
        "hoursCount": 1, "paymentMethod": "vodafone_cash",
    })
    check("R35 D-S8 the freed slot books again (201, no 409 from the expired hold)",
          s in (200, 201) and _r35_e1b.get("id"), _r35_e1b)
# B: a FRESH awaiting booking (the D-77 12:00 fixture) survives the same run.
if _r35_c3_id:
    s, _r35_e3g = call("GET", f"/bookings/{_r35_c3_id}", admin)
    check("R35 D-S8 fresh awaiting booking is NOT expired by the run",
          s == 200 and _r35_e3g.get("status") == "awaiting_payment_confirmation", _r35_e3g)
# C: a receipt-submitted booking (money in flight) is NOT expired even when stale.
s, _r35_e4 = call("POST", "/bookings", customer, {
    "resourceId": field_res["id"], "date": _r35_date2, "startTime": "15:00",
    "hoursCount": 1, "paymentMethod": "vodafone_cash",
})
_r35_e4_id = _r35_e4.get("id") if s in (200, 201) else None
if _r35_e4_id:
    s, _r35_e4mp = call("POST", f"/bookings/{_r35_e4_id}/mark-paid", customer, {"receiptNumber": _r15_receipt()})
    check("R35 D-S8 receipt-submitted fixture is receipt_submitted (not paid)",
          s in (200, 201) and _r35_e4mp.get("paymentStatus") == "receipt_submitted", _r35_e4mp)
    psql(f"UPDATE bookings SET \"createdAt\" = now() - interval '25 hours' WHERE id = '{_r35_e4_id}'")
    s, _r35_ex2 = call("POST", "/bookings/expire-stale", admin)
    check("R35 D-S8 second run does NOT claim the receipt-submitted booking",
          s in (200, 201) and _r35_e4_id not in ((_r35_ex2 or {}).get("bookingIds") or []), _r35_ex2)
    s, _r35_e4g = call("GET", f"/bookings/{_r35_e4_id}", admin)
    check("R35 D-S8 stale receipt-submitted booking stays awaiting (vendor may still confirm)",
          s == 200 and _r35_e4g.get("status") == "awaiting_payment_confirmation", _r35_e4g)
# D: non-owner cannot trigger the expiry.
s, _r35_ex3 = call("POST", "/bookings/expire-stale", customer)
check("R35 D-S8 customer cannot trigger the expiry -> 403", s == 403, _r35_ex3)

# ---- R63: per-vendor payment methods (DESIGN.md D1-D12) ----
# Mirrors jest Round 63 (a), (c), (e) at minimum: a disabled method
# 400s at order time, the owner can edit another vendor's methods
# (audited, values never in the row), a stranger vendor 403s, and
# cash can be switched off (COD 400) and back on (COD 201).
_r63_tok, _r63_uid, _r63_mail = w2_mk_email_user("r63", "تاجر R63")
_r63_vid, _r63_pid = w2_mk_vendor(_r63_tok, "نشاط R63")
def _r63_order(method, group=None):
    body = {"vendorId": _r63_vid, "items": [{"productId": _r63_pid, "quantity": 1}],
            "deliveryType": "delivery", "paymentMethod": method, "place": "ديرب نجم",
            "useWalletCredit": False}
    if group:
        body["deliveryGroupId"] = group
    return call("POST", "/orders", customer, body)
def _r63_methods(token=None):
    s, r = call("GET", f"/vendors/{_r63_vid}/payment-methods", token or customer)
    return s, (r.get("paymentMethods") or []) if s == 200 else []
# (a) w2 vendor starts legacy: cash + vodafone offered.
s, _r63_m0 = _r63_methods()
check("R63 (a) legacy vendor offers cash + vodafone",
      s == 200 and "cash_on_delivery" in _r63_m0 and "vodafone_cash" in _r63_m0, _r63_m0)
# Disable vodafone (number kept in the payload): list drops it, order 400s.
s, _r63_dis = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_tok,
                   {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                    "enabledPaymentMethods": ["cash_on_delivery"]})
check("R63 (a) vendor disables vodafone -> 200", s == 200, _r63_dis)
s, _r63_m1 = _r63_methods()
check("R63 (a) disabled vodafone leaves the offered list",
      s == 200 and "vodafone_cash" not in _r63_m1 and "cash_on_delivery" in _r63_m1, _r63_m1)
s, _r63_bad = _r63_order("vodafone_cash")
check("R63 (a) order with disabled vodafone_cash -> 400", s == 400, _r63_bad)
s, _r63_cod = _r63_order("cash_on_delivery")
check("R63 (a) cash order still succeeds while vodafone is disabled",
      s in (200, 201) and _r63_cod.get("id"), _r63_cod)
# Re-enable without re-typing the number: offered again, order succeeds.
s, _r63_re = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_tok,
                  {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                   "enabledPaymentMethods": ["cash_on_delivery", "vodafone_cash"]})
check("R63 (a/h) vendor re-enables vodafone -> 200", s == 200, _r63_re)
s, _r63_m2 = _r63_methods()
check("R63 (a/h) re-enabled vodafone is offered again without re-typing",
      s == 200 and "vodafone_cash" in _r63_m2, _r63_m2)
s, _r63_ok = _r63_order("vodafone_cash")
check("R63 (a) order with re-enabled vodafone_cash -> 201",
      s in (200, 201) and _r63_ok.get("id"), _r63_ok)
# (c) owner edits another vendor's methods: 200 + audit row, values absent.
s, _r63_own = call("PATCH", f"/vendors/{_r63_vid}/payment-details", admin,
                   {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                    "enabledPaymentMethods": ["cash_on_delivery", "vodafone_cash"]})
check("R63 (c) owner edits another vendor's methods -> 200", s == 200, _r63_own)
s, _r63_log = call("GET", "/admin/audit-log", admin)
_r63_row = next((r for r in (_r63_log or []) if r.get("action") == "vendor.payment_methods_updated"
                 and r.get("resourceId") == _r63_vid), None) if s == 200 else None
check("R63 (c) audit row exists, names only — no wallet number in it",
      bool(_r63_row) and "vodafone_cash" in ((_r63_row or {}).get("details") or {}).get("enabled", [])
      and "01001234567" not in str(_r63_row)
      and ((_r63_row or {}).get("details") or {}).get("editedBy") == "owner", _r63_row)
# A stranger vendor's owner 403s on the same endpoint.
_r63_str_tok, _r63_str_uid, _r63_str_mail = w2_mk_email_user("r63str", "تاجر غريب R63")
_r63_str_vid, _r63_str_pid = w2_mk_vendor(_r63_str_tok, "نشاط غريب R63")
s, _r63_forbid = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_str_tok,
                      {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                       "enabledPaymentMethods": ["cash_on_delivery"]})
check("R63 (c) stranger vendor editing another vendor's methods -> 403", s == 403, _r63_forbid)
# (e) cash disabled -> COD 400; cash enabled -> COD 201.
s, _r63_nocash = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_tok,
                      {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                       "enabledPaymentMethods": ["vodafone_cash"]})
check("R63 (e) vendor disables cash -> 200", s == 200, _r63_nocash)
s, _r63_cod400 = _r63_order("cash_on_delivery")
check("R63 (e) COD order with cash disabled -> 400", s == 400, _r63_cod400)
s, _r63_cashback = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_tok,
                        {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                         "enabledPaymentMethods": ["vodafone_cash", "cash_on_delivery"]})
check("R63 (e) vendor re-enables cash -> 200", s == 200, _r63_cashback)
s, _r63_cod201 = _r63_order("cash_on_delivery")
check("R63 (e) COD order with cash enabled -> 201",
      s in (200, 201) and _r63_cod201.get("id"), _r63_cod201)
# (b) save-validation: unknown code + empty list both 400.
s, _r63_unk = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_tok,
                   {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                    "enabledPaymentMethods": ["fawry"]})
check("R63 (b) enabling fawry -> 400", s == 400, _r63_unk)
s, _r63_empty = call("PATCH", f"/vendors/{_r63_vid}/payment-details", _r63_tok,
                     {"paymentDetails": {"wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}},
                      "enabledPaymentMethods": []})
check("R63 (b) empty enabled list -> 400", s == 400, _r63_empty)

# ===== R64-followup W2 — issue 3 (admin sees ALL products in GET
# /products) + issue 4 (bookingsCounts ordersCancelled) =====
# Runs BEFORE the R64 section: the R64 reset tests WIPE this DB, so
# nothing here may depend on seed data surviving, and nothing after
# the R64 section may depend on what this section creates.
_w2f_tok, _w2f_uid, _w2f_mail = w2_mk_email_user("r64fw2", "تاجر R64f-W2")
_w2f_vid, _w2f_pid = w2_mk_vendor(_w2f_tok, "نشاط R64f-W2")
# Issue 4 first (vendor still approved, so an order can be created
# and cancelled on it); the vendor is rejected afterwards for issue 3.
s, _w2f_bc0 = call("GET", "/admin/reports/bookings-counts", admin)
check("R64f-W2 (4) bookingsCounts returns ordersCancelled (number)",
      s == 200 and isinstance(_w2f_bc0.get("ordersCancelled"), int), _w2f_bc0.get("ordersCancelled"))
s, _w2f_all0 = call("GET", "/orders", admin)
check("R64f-W2 (4) ordersTotal + ordersCancelled == every order row",
      s == 200 and _w2f_bc0.get("ordersTotal") + _w2f_bc0.get("ordersCancelled") == len(_w2f_all0),
      {"ordersTotal": _w2f_bc0.get("ordersTotal"), "ordersCancelled": _w2f_bc0.get("ordersCancelled"), "orders": len(_w2f_all0)})
check("R64f-W2 (4) ordersTotal unchanged (X1: == details totals.orders == windows.all.orders)",
      _w2f_bc0.get("ordersTotal") == (_w2f_bc0.get("totals") or {}).get("orders")
      and _w2f_bc0.get("ordersTotal") == ((_w2f_bc0.get("windows") or {}).get("all") or {}).get("orders"),
      {"ordersTotal": _w2f_bc0.get("ordersTotal"), "totals": _w2f_bc0.get("totals")})
s, _w2f_ord = call("POST", "/orders", customer, {
    "vendorId": _w2f_vid, "items": [{"productId": _w2f_pid, "quantity": 1}],
    "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم"})
check("R64f-W2 (4) COD order created on the test vendor", s in (200, 201) and bool(_w2f_ord.get("id")), _w2f_ord)
s, _w2f_bc1 = call("GET", "/admin/reports/bookings-counts", admin)
check("R64f-W2 (4) new order -> ordersTotal +1, ordersCancelled unchanged",
      _w2f_bc1.get("ordersTotal") == _w2f_bc0.get("ordersTotal") + 1
      and _w2f_bc1.get("ordersCancelled") == _w2f_bc0.get("ordersCancelled"),
      {"before": _w2f_bc0.get("ordersTotal"), "after": _w2f_bc1.get("ordersTotal")})
s, _w2f_cx = call("POST", f"/orders/{_w2f_ord['id']}/cancel", customer, {"reason": "إلغاء اختبار W2"})
check("R64f-W2 (4) order cancelled", s in (200, 201), _w2f_cx)
s, _w2f_bc2 = call("GET", "/admin/reports/bookings-counts", admin)
check("R64f-W2 (4) cancelled order -> ordersTotal back, ordersCancelled +1",
      _w2f_bc2.get("ordersTotal") == _w2f_bc0.get("ordersTotal")
      and _w2f_bc2.get("ordersCancelled") == _w2f_bc0.get("ordersCancelled") + 1,
      {"ordersTotal": _w2f_bc2.get("ordersTotal"), "ordersCancelled": _w2f_bc2.get("ordersCancelled")})
s, _w2f_all2 = call("GET", "/orders", admin)
check("R64f-W2 (4) sum after cancel == every order row",
      s == 200 and _w2f_bc2.get("ordersTotal") + _w2f_bc2.get("ordersCancelled") == len(_w2f_all2),
      {"ordersTotal": _w2f_bc2.get("ordersTotal"), "ordersCancelled": _w2f_bc2.get("ordersCancelled"), "orders": len(_w2f_all2)})
# Issue 3: reject the vendor (product row stays) and check who sees it.
s, _w2f_rej = call("PATCH", f"/vendors/{_w2f_vid}/status", admin, {"status": "rejected"})
check("R64f-W2 (3) owner rejects the vendor -> 200", s == 200, _w2f_rej)
s, _w2f_pub = call("GET", "/products")
check("R64f-W2 (3) public GET /products hides the rejected vendor's product",
      s == 200 and not any(p.get("id") == _w2f_pid for p in _w2f_pub), len(_w2f_pub))
s, _w2f_str = call("GET", "/products", customer)
check("R64f-W2 (3) stranger GET /products hides the rejected vendor's product",
      s == 200 and not any(p.get("id") == _w2f_pid for p in _w2f_str), len(_w2f_str))
s, _w2f_own = call("GET", f"/products?vendorId={_w2f_vid}", _w2f_tok)
check("R64f-W2 (3) vendor owner still sees his own product via ?vendorId=",
      s == 200 and any(p.get("id") == _w2f_pid for p in _w2f_own), _w2f_own)
s, _w2f_adm = call("GET", "/products", admin)
check("R64f-W2 (3) owner GET /products sees the rejected vendor's product",
      s == 200 and any(p.get("id") == _w2f_pid for p in _w2f_adm), len(_w2f_adm))
s, _w2f_admf = call("GET", f"/products?vendorId={_w2f_vid}", admin)
check("R64f-W2 (3) owner GET /products?vendorId= sees the rejected vendor's product",
      s == 200 and any(p.get("id") == _w2f_pid for p in _w2f_admf), _w2f_admf)
s, _w2f_byid = call("GET", f"/products/{_w2f_pid}", admin)
check("R64f-W2 (3) owner GET /products/:id -> 200", s == 200 and _w2f_byid.get("id") == _w2f_pid, _w2f_byid)
s, _w2f_byid_pub = call("GET", f"/products/{_w2f_pid}")
check("R64f-W2 (3) public GET /products/:id -> 404", s == 404, _w2f_byid_pub)

# ===== R64 — owner deletes (D0–D5) + reset modes (D25–D33) =====
# Runs LAST: the reset tests WIPE this DB (demo re-seeds, factory
# empties it). Nothing after this section may depend on seed data.
import urllib.parse as _r64_up
def _r64_audit(action):
    s, log = call("GET", "/admin/audit-log", admin)
    assert s == 200, (s, log)
    return [r for r in log if r.get("action") == action]

# --- (a) review delete: delivered order -> review -> owner deletes it ---
# Self-contained address: the suite-global `addr` (line 173) is last
# used ~line 2020 and may be gone by this late section — create a
# fresh one for this section's orders instead of depending on it.
s, _r64_addr = call("POST", "/addresses", customer, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 12", "phone": "01000000003", "isDefault": True})
assert s in (200, 201) and _r64_addr.get("id"), f"R64 address -> {s} {_r64_addr}"
def _r64_mk_order():
    s, o = call("POST", "/orders", customer, {
        "vendorId": rest["id"], "items": [{"productId": p1["id"], "quantity": 1}],
        "addressId": _r64_addr["id"], "deliveryType": "delivery",
        "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
    assert s in (200, 201), f"_r64_mk_order -> {s} {o}"
    return o
_r64_o = _r64_mk_order()
s, _r64_paid = pay_order(_r64_o, vendor, customer)
check("R64 (a) paid order for review fixture", s in (200, 201) and _r64_paid.get("paymentStatus") == "paid", _r64_paid)
s, _r64_del = call("PATCH", f"/orders/{_r64_o['id']}/status", admin, {"status": "delivered", "force": True})
check("R64 (a) owner marks order delivered", s in (200, 201), _r64_del)
s, _r64_rev = call("POST", "/reviews", customer, {"vendorId": rest["id"], "stars": 5, "comment": "ممتاز"})
check("R64 (a) review created", s in (200, 201) and (_r64_rev.get("review") or {}).get("id"), _r64_rev)
_r64_rev_id = (_r64_rev.get("review") or {}).get("id")
s, _r64_rev403 = call("DELETE", f"/reviews/{_r64_rev_id}", customer)
check("R64 (a) customer cannot delete a review -> 403", s == 403, _r64_rev403)
s, _r64_revdel = call("DELETE", f"/reviews/{_r64_rev_id}", admin)
check("R64 (a) owner deletes review -> {deleted:true}", s == 200 and _r64_revdel.get("deleted") is True, _r64_revdel)
s, _r64_rev404 = call("DELETE", f"/reviews/{_r64_rev_id}", admin)
check("R64 (a) repeat review delete -> 404", s == 404, _r64_rev404)
check("R64 (a) audit row review.deleted", any(r.get("resourceId") == _r64_rev_id for r in _r64_audit("review.deleted")))

# --- (a2) audit-followup-4 W2 (RP-101): owner deletes a user report ---
# The endpoint (DELETE /admin/user-reports/:id, R64 D1 #10) already
# existed; the panel just never offered a button for it. The dismiss
# decision stays in the audit log (report.dismiss) — only the row goes.
s, _r64_rep = call("POST", "/reports", customer, {"kind": "content", "targetId": rest["id"], "reason": "محتوى مخالف — اختبار RP-101"})
check("R64 (a2) user report created", s in (200, 201) and _r64_rep.get("id"), _r64_rep)
_r64_rep_id = _r64_rep.get("id")
if _r64_rep_id:
    s, _r64_rep403 = call("DELETE", f"/admin/user-reports/{_r64_rep_id}", customer)
    check("R64 (a2) customer cannot delete a user report -> 403", s == 403, _r64_rep403)
    s, _r64_repdel = call("DELETE", f"/admin/user-reports/{_r64_rep_id}", admin)
    check("R64 (a2) owner deletes user report -> {deleted:true}", s == 200 and _r64_repdel.get("deleted") is True, _r64_repdel)
    s, _r64_rep404 = call("DELETE", f"/admin/user-reports/{_r64_rep_id}", admin)
    check("R64 (a2) repeat user-report delete -> 404", s == 404, _r64_rep404)
    s, _r64_replist = call("GET", "/reports", admin)
    check("R64 (a2) deleted report no longer listed", s == 200 and not any(r.get("id") == _r64_rep_id for r in (_r64_replist or [])), _r64_replist)
    check("R64 (a2) audit row user_report.deleted", any(r.get("resourceId") == _r64_rep_id for r in _r64_audit("user_report.deleted")))

# --- (b) protected identities -> 403 ---
s, _r64_admin_id = call("POST", "/auth/login", body={"phone": "01000000000", "password": OWNER_PW})
_r64_admin_id = _r64_admin_id.get("id")
s, _r64_self = call("DELETE", f"/admin/users/{_r64_admin_id}", admin, {"confirmText": "احذف", "previewHash": "0" * 64})
check("R64 (b) owner cannot delete himself -> 403", s == 403, _r64_self)
s, _r64_users = call("GET", "/admin/users", admin)
_r64_ulist = (_r64_users.get("users") if isinstance(_r64_users, dict) else _r64_users) or []
_r64_courier_row = next((u for u in _r64_ulist if u.get("phone") == "01000000004"), None)
check("R64 (b) courier 01000000004 listed", _r64_courier_row is not None)
if _r64_courier_row:
    s, _r64_cdel = call("DELETE", f"/admin/users/{_r64_courier_row['id']}", admin, {"confirmText": "احذف", "previewHash": "0" * 64})
    check("R64 (b) owner cannot delete courier 01000000004 -> 403", s == 403, _r64_cdel)
# R64-followup W1: 01000000007 never existed as a live account — a
# fresh account on that phone is ORDINARY and the owner CAN delete it.
s, _r64_seven = call("POST", "/auth/register", body={"fullName": "عميل عادي اختبار سبعة", "phone": "01000000007", "password": "TestPass2026!"})
_r64_seven_id = None
if s == 201 and _r64_seven.get("code"):
    s, _r64_seven_v = call("POST", "/auth/verify-phone", body={"phone": "01000000007", "code": _r64_seven["code"]})
    _r64_seven_id = _r64_seven.get("id")
else:
    s, _r64_u7 = call("GET", "/admin/users", admin)
    _r64_ul7 = (_r64_u7.get("users") if isinstance(_r64_u7, dict) else _r64_u7) or []
    _r64_seven_row = next((u for u in _r64_ul7 if u.get("phone") == "01000000007"), None)
    _r64_seven_id = _r64_seven_row["id"] if _r64_seven_row else None
check("R64 (b) 01000000007 account found for the delete check", _r64_seven_id is not None)
if _r64_seven_id:
    s, _r64_seven_del = delete_user_previewed(_r64_seven_id, admin)
    check("R64 (b) owner CAN delete a 01000000007 account -> 200 (not protected)", s == 200 and _r64_seven_del.get("deleted") is True, _r64_seven_del)

# --- (b2) R64-followup W1: protected courier via the delivery-team path; vendor owned by a named protected identity ---
s, _r64_couriers = call("GET", "/couriers", admin)
_r64_clist = _r64_couriers if isinstance(_r64_couriers, list) else (_r64_couriers.get("couriers") or [])
_r64_ahmed_c = next((c for c in _r64_clist if c.get("phone") == "01000000004"), None)
check("R64 (b2) delivery-team list shows Ahmed's courier 01000000004", _r64_ahmed_c is not None, _r64_clist)
if _r64_ahmed_c:
    s, _r64_cdel2 = call("DELETE", f"/couriers/{_r64_ahmed_c['id']}", admin)
    check("R64 (b2) protected courier delete via delivery-team path -> 403", s == 403, _r64_cdel2)
    s, _r64_cstill = call("GET", "/couriers", admin)
    _r64_clist2 = _r64_cstill if isinstance(_r64_cstill, list) else (_r64_cstill.get("couriers") or [])
    check("R64 (b2) protected courier row survives the refused delete",
          any(c.get("id") == _r64_ahmed_c["id"] for c in _r64_clist2))
s, _r64_b2_cats = call("GET", "/categories", admin)
_r64_b2_rest = next((c for c in (_r64_b2_cats or []) if c.get("slug") == "restaurants"), None)
check("R64 (b2) restaurants category found", _r64_b2_rest is not None)
if _r64_b2_rest and _r64_courier_row:
    s, _r64_pv = call("POST", "/vendors/owner", admin, {"nameAr": f"نشاط محمي R64f {int(time.time())}", "categoryId": _r64_b2_rest["id"], "city": "ديرب نجم", "area": "وسط البلد", "ownerId": _r64_courier_row["id"], "lat": 30.751545, "lng": 31.457491})
    check("R64 (b2) vendor owned by 01000000004 created", s in (200, 201) and _r64_pv.get("id"), _r64_pv)
    if _r64_pv.get("id"):
        s, _r64_pv403 = call("DELETE", f"/vendors/{_r64_pv['id']}", admin)
        check("R64 (b2) vendor owned by named protected identity -> 403", s == 403, _r64_pv403)
        s, _r64_pvstill = call("GET", f"/vendors/{_r64_pv['id']}", admin)
        check("R64 (b2) protected vendor still readable after refused delete", s == 200, _r64_pvstill)
    s, _r64_sv = call("POST", "/vendors/owner", admin, {"nameAr": f"نشاط اختبار مالك R64f {int(time.time())}", "categoryId": _r64_b2_rest["id"], "city": "ديرب نجم", "area": "وسط البلد", "ownerId": _r64_admin_id, "lat": 30.751545, "lng": 31.457491})
    check("R64 (b2) admin-owned scratch vendor created", s in (200, 201) and _r64_sv.get("id"), _r64_sv)
    if _r64_sv.get("id"):
        s, _r64_sv200 = call("DELETE", f"/vendors/{_r64_sv['id']}", admin)
        check("R64 (b2) admin-owned scratch vendor still deletable -> 200 (R11)", s == 200 and _r64_sv200.get("deleted") is True, _r64_sv200)

# --- (c) delivery in-flight -> 409, pending -> 200 ---
_r64_o1 = _r64_mk_order(); s, _r64_p1 = pay_order(_r64_o1, vendor, customer)
_r64_o2 = _r64_mk_order(); s, _r64_p2 = pay_order(_r64_o2, vendor, customer)
s, _r64_dels = call("GET", f"/deliveries?vendorId={rest['id']}", admin)
_r64_drows = (_r64_dels.get("deliveries") if isinstance(_r64_dels, dict) else _r64_dels) or []
_r64_d1 = next((d for d in _r64_drows if d.get("orderId") == _r64_o1["id"]), None)
_r64_d2 = next((d for d in _r64_drows if d.get("orderId") == _r64_o2["id"]), None)
check("R64 (c) two delivery jobs exist", _r64_d1 is not None and _r64_d2 is not None, _r64_dels)
if _r64_d1 and _r64_d2:
    s, _r64_acc = call("POST", f"/deliveries/{_r64_d1['id']}/accept", courier)
    check("R64 (c) courier accepts delivery 1", s in (200, 201), _r64_acc)
    s, _r64_d409 = call("DELETE", f"/deliveries/{_r64_d1['id']}", admin)
    check("R64 (c) in-flight delivery delete -> 409", s == 409, _r64_d409)
    s, _r64_d403 = call("DELETE", f"/deliveries/{_r64_d1['id']}", customer)
    check("R64 (c) customer delivery delete -> 403", s == 403, _r64_d403)
    s, _r64_d200 = call("DELETE", f"/deliveries/{_r64_d2['id']}", admin)
    check("R64 (c) pending delivery delete -> 200", s == 200 and _r64_d200.get("deleted") is True, _r64_d200)

# --- (d) receipt on a live order -> 409, after cancel -> 200; refund unsettled -> 409, approved -> 200 ---
_r64_o3 = _r64_mk_order()
s, _r64_sub = call("POST", f"/orders/{_r64_o3['id']}/receipt", customer, {
    "method": "vodafone_cash", "receiptNumber": f"RCPT-R64-{int(time.time())}", "amount": float(_r64_o3.get("total"))})
check("R64 (d) receipt submitted", s in (200, 201), _r64_sub)
s, _r64_pend = call("GET", "/payments/pending-receipts", vendor)
_r64_prows = (_r64_pend if isinstance(_r64_pend, list) else _r64_pend.get("receipts", [])) or []
_r64_rcpt = next((r for r in _r64_prows if r.get("orderId") == _r64_o3["id"]), None)
check("R64 (d) pending receipt listed", _r64_rcpt is not None, _r64_pend)
if _r64_rcpt:
    s, _r64_r409 = call("DELETE", f"/receipts/{_r64_rcpt['id']}", admin)
    check("R64 (d) receipt on live order -> 409", s == 409, _r64_r409)
    s, _r64_cx = call("POST", f"/orders/{_r64_o3['id']}/cancel", customer, {"reason": "إلغاء"})
    check("R64 (d) order cancelled", s in (200, 201), _r64_cx)
    s, _r64_r200 = call("DELETE", f"/receipts/{_r64_rcpt['id']}", admin)
    check("R64 (d) receipt on cancelled order -> 200", s == 200 and _r64_r200.get("deleted") is True, _r64_r200)
_r64_o4 = _r64_mk_order(); s, _r64_p4 = pay_order(_r64_o4, vendor, customer)
s, _r64_c4 = call("POST", f"/orders/{_r64_o4['id']}/cancel", customer, {"reason": "غيرت رأيي"})
check("R64 (d) paid order cancelled", s in (200, 201), _r64_c4)
_r64_refund_id = ((_r64_c4.get("refund") or {}).get("refundRequestId"))
check("R64 (d) cancel created a pending refund request", bool(_r64_refund_id), _r64_c4)
if _r64_refund_id:
    s, _r64_f409 = call("DELETE", f"/refunds/{_r64_refund_id}", admin)
    check("R64 (d) unsettled refund delete -> 409", s == 409, _r64_f409)
    s, _r64_appr = call("POST", f"/refunds/{_r64_refund_id}/approve", admin)
    check("R64 (d) refund approved", s in (200, 201), _r64_appr)
    s, _r64_f200 = call("DELETE", f"/refunds/{_r64_refund_id}", admin)
    check("R64 (d) approved refund delete -> 409 (finance #18)", s == 409, _r64_f200)

# --- (e) service-request / subscription / settlement / courier-company deletes ---
_r64_sr_date = (_cairo_today() + datetime.timedelta(days=2)).isoformat()
s, _r64_sr = call("POST", "/service-requests", customer, {
    "type": "سباكة", "area": "وسط البلد", "date": _r64_sr_date, "timeHour": 10, "description": "اختبار R64"})
check("R64 (e) service request created", s in (200, 201) and _r64_sr.get("id"), _r64_sr)
if _r64_sr.get("id"):
    s, _r64_sr403 = call("DELETE", f"/service-requests/{_r64_sr['id']}", customer)
    check("R64 (e) customer service-request delete -> 403", s == 403, _r64_sr403)
    s, _r64_sr200 = call("DELETE", f"/service-requests/{_r64_sr['id']}", admin)
    check("R64 (e) owner service-request delete -> 200", s == 200 and _r64_sr200.get("deleted") is True, _r64_sr200)
    check("R64 (e) audit row service_request.deleted",
          any(r.get("resourceId") == _r64_sr["id"] for r in _r64_audit("service_request.deleted")))
s, _r64_plans = call("GET", "/subscriptions/plans", admin)
_r64_plan = (_r64_plans[0] if isinstance(_r64_plans, list) else (_r64_plans.get("plans") or [None])[0])
s, _r64_sub = call("POST", f"/subscriptions/vendor/{rest['id']}", admin, {"planId": _r64_plan["id"]})
check("R64 (e) subscription created", s in (200, 201) and (_r64_sub.get("id") or (_r64_sub.get("subscription") or {}).get("id")), _r64_sub)
_r64_sub_id = _r64_sub.get("id") or (_r64_sub.get("subscription") or {}).get("id")
if _r64_sub_id:
    s, _r64_sdel = call("DELETE", f"/subscriptions/{_r64_sub_id}", admin)
    check("R64 (e) owner subscription delete -> 200", s == 200 and _r64_sdel.get("deleted") is True, _r64_sdel)
s, _r64_st1 = call("POST", "/settlements", admin, {"vendorId": rest["id"], "period": "2026-12"})  # RC-F1: server recomputes net from source rows
check("R64 (e) review settlement created", s in (200, 201) and _r64_st1.get("id"), _r64_st1)
if _r64_st1.get("id"):
    s, _r64_stdel = call("DELETE", f"/settlements/{_r64_st1['id']}", admin)
    check("R64 (e) review settlement delete -> 200", s == 200 and _r64_stdel.get("deleted") is True, _r64_stdel)
s, _r64_st2 = call("POST", "/settlements", admin, {"vendorId": rest["id"], "period": "2026-11"})
if _r64_st2.get("id"):
    s, _r64_paid2 = call("POST", f"/settlements/{_r64_st2['id']}/mark-paid", admin)
    check("R64 (e) settlement marked paid", s in (200, 201), _r64_paid2)
    s, _r64_st409 = call("DELETE", f"/settlements/{_r64_st2['id']}", admin)
    check("R64 (e) paid settlement delete -> 409 (payout history is never deleted)", s == 409, _r64_st409)
_r64_company = f"شركة اختبار R64 {int(time.time())}"
s, _r64_creg = call("POST", "/couriers/register", customer, {"company": _r64_company, "gpsAcknowledged": True, "vehicleType": "motorcycle"})
check("R64 (e) courier registered with a company", s in (200, 201), _r64_creg)
s, _r64_cdel = call("DELETE", f"/admin/courier-companies/{_r64_up.quote(_r64_company)}", admin)
check("R64 (e) owner courier-company delete -> 200", s == 200 and _r64_cdel.get("deleted") is True, _r64_cdel)
s, _r64_c404 = call("DELETE", f"/admin/courier-companies/{_r64_up.quote(_r64_company)}", admin)
check("R64 (e) repeat courier-company delete -> 404", s == 404, _r64_c404)

# --- (f) D5 audits: product / category / news / department ---
s, _r64_cats = call("GET", "/categories")
_r64_rest_cat = next(c for c in _r64_cats if c.get("slug") == "restaurants")
s, _r64_prod = call("POST", f"/vendors/{rest['id']}/products", vendor, {"description": "وصف منتج اختبار", 
    "nameAr": "منتج للحذف R64", "categoryId": _r64_rest_cat["id"], "price": 10, "stock": 5})
check("R64 (f) product created", s in (200, 201) and _r64_prod.get("id"), _r64_prod)
if _r64_prod.get("id"):
    s, _r64_pdel = call("DELETE", f"/products/{_r64_prod['id']}", vendor)
    check("R64 (f) vendor product delete -> 200", s == 200, _r64_pdel)
    _r64_prows = _r64_audit("product.deleted")
    check("R64 (f) audit row product.deleted with editedBy vendor",
          any(r.get("resourceId") == _r64_prod["id"] and (r.get("details") or {}).get("editedBy") == "vendor" for r in _r64_prows))
s, _r64_cat = call("POST", "/categories", admin, {"nameAr": "قسم اختبار R64", "slug": f"r64-test-{int(time.time())}"})
check("R64 (f) category created", s in (200, 201) and _r64_cat.get("id"), _r64_cat)
if _r64_cat.get("id"):
    s, _r64_cdel2 = call("DELETE", f"/categories/{_r64_cat['id']}", admin)
    check("R64 (f) category delete -> 200", s == 200, _r64_cdel2)
    check("R64 (f) audit row category.deleted",
          any(r.get("resourceId") == _r64_cat["id"] for r in _r64_audit("category.deleted")))
s, _r64_news = call("POST", "/news", admin, {"title": "خبر اختبار R64", "body": "نص الخبر", "source": "اختبار"})
check("R64 (f) news created", s in (200, 201) and _r64_news.get("id"), _r64_news)
if _r64_news.get("id"):
    s, _r64_ndel = call("DELETE", f"/news/{_r64_news['id']}", admin)
    check("R64 (f) news delete -> 200", s == 200, _r64_ndel)
    check("R64 (f) audit row news.deleted",
          any(r.get("resourceId") == _r64_news["id"] for r in _r64_audit("news.deleted")))
s, _r64_dept = call("POST", "/admin/departments", admin, {"nameAr": "قسم إداري اختبار R64"})
check("R64 (f) department created", s in (200, 201) and _r64_dept.get("id"), _r64_dept)
if _r64_dept.get("id"):
    s, _r64_ddel = call("DELETE", f"/admin/departments/{_r64_dept['id']}", admin)
    check("R64 (f) department delete -> 200", s == 200, _r64_ddel)
    check("R64 (f) audit row department.deleted",
          any(r.get("resourceId") == _r64_dept["id"] for r in _r64_audit("department.deleted")))

# --- (g) reset modes ---
def _r64_preview(mode, keep_ids=None):
    q = f"/admin/reset-preview?mode={mode}"
    if keep_ids is not None:
        q += "&keepIds=" + urllib.parse.quote(",".join(keep_ids))
    s, b = call("GET", q, admin)
    assert s == 200, (s, b)
    return b
def _r64_reset(body):
    # S4: the demo/factory reset wipes + reseeds the whole DB; on the
    # slow throwaway disk that takes well over the 10 s default.
    # Legacy destructive-confirm contract: inject confirmText +
    # previewHash (fresh preview for a valid mode) so every probe
    # reaches the validation it targets — wrong password still 401s,
    # missing password/requestId still 400. A bogus mode cannot
    # preview; the correct phrase + dummy hash let mode validation
    # refuse it. Replay (same requestId) requires the phrase but not
    # a matching hash, so the fresh hash injected here is fine.
    body = dict(body)
    body.setdefault("confirmText", "احذف")
    if "previewHash" not in body:
        if body.get("mode") in ("demo", "factory"):
            body["previewHash"] = _r64_preview(body["mode"], body.get("keepIds"))["previewHash"]
        else:
            body["previewHash"] = "0" * 64
    return call("POST", "/admin/reset", admin, body, timeout=120)
_r64_req_n = [0]
def _r64_reqid(tag):
    _r64_req_n[0] += 1
    return f"r64-py-{tag}-{int(time.time())}-{_r64_req_n[0]}"
_r64_demo = _r64_preview("demo")
_r64_factory = _r64_preview("factory")
check("R64 (g) preview: factory deletes at least as much as demo",
      _r64_factory["deleted"]["vendors"] >= _r64_demo["deleted"]["vendors"]
      and _r64_factory["deleted"]["users"] > _r64_demo["deleted"]["users"], _r64_factory["deleted"])
check("R64 (g) preview: demo candidates checked by default, factory unchecked",
      all(c.get("checkedByDefault") for c in _r64_demo["spareCandidates"])
      and all(not c.get("checkedByDefault") for c in _r64_factory["spareCandidates"])
      and len(_r64_demo["spareCandidates"]) > 0, _r64_demo["spareCandidates"])
check("R64 (g) preview: standing accounts kept in demo, deleted in factory",
      _r64_demo["standingAccounts"]["rule"] == "kept" and _r64_factory["standingAccounts"]["rule"] == "deleted")
s, _r64_nopw = _r64_reset({"mode": "demo", "requestId": _r64_reqid("nopw")})
check("R64 (g) reset without password -> 400", s == 400, _r64_nopw)
s, _r64_badmode = _r64_reset({"mode": "bogus", "password": OWNER_PW, "requestId": _r64_reqid("badmode")})
check("R64 (g) reset with bad mode -> 400", s == 400, _r64_badmode)
s, _r64_nokey = _r64_reset({"mode": "demo", "password": OWNER_PW})
check("R64 (g) reset without requestId -> 400", s == 400, _r64_nokey)
_r64_before = _r64_preview("demo")
s, _r64_wrong = _r64_reset({"mode": "demo", "password": "definitely-wrong-password", "requestId": _r64_reqid("wrongpw")})
check("R64 (g) wrong password -> 401, zero change", s == 401 and _r64_preview("demo")["deleted"] == _r64_before["deleted"], _r64_wrong)
check("R64 (g) audit row admin.reset_password_failed without the password value",
      any(r.get("action") == "admin.reset_password_failed" and "definitely-wrong-password" not in json.dumps(r)
          for r in _r64_audit("admin.reset_password_failed")))
s, _r64_nonowner = call("POST", "/admin/reset", vendor, {"mode": "demo", "password": OWNER_PW, "requestId": _r64_reqid("nonowner")})
check("R64 (g) non-owner reset -> 403", s == 403, _r64_nonowner)
# Demo happy path: build a named vendor (عربيات) first, then reset demo.
_r64_tok, _r64_uid = _s2_user("u1d")
s, _r64_v = call("POST", "/vendors", _r64_tok, {
    "nameAr": "عربيات", "categoryId": _r64_rest_cat["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("R64 (g) عربيات vendor created", s in (200, 201) and _r64_v.get("id"), _r64_v)
if _r64_v.get("id"):
    s, _r64_ap = call("POST", f"/vendors/{_r64_v['id']}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
    check("R64 (g) عربيات approved", s in (200, 201), _r64_ap)
s, _r64_demo_reset = _r64_reset({"mode": "demo", "password": OWNER_PW, "requestId": _r64_reqid("demo")})
check("R64 (g) demo reset -> 201 with seeded data", s == 201 and _r64_demo_reset.get("reset") is True
      and (_r64_demo_reset.get("seeded") or {}).get("vendors", 0) > 0
      and (_r64_demo_reset.get("seeded") or {}).get("orders", 0) > 0
      and (_r64_demo_reset.get("seeded") or {}).get("errors") == []
      and _r64_demo_reset.get("seedError") is None, _r64_demo_reset)
check("R64 (g) demo reset spared عربيات", "عربيات" in (_r64_demo_reset.get("spared") or {}).get("vendors", []), _r64_demo_reset.get("spared"))
check("R64 (g) password value absent from the demo reset response", OWNER_PW not in json.dumps(_r64_demo_reset))
if _r64_v.get("id"):
    s, _r64_still = call("GET", f"/vendors/{_r64_v['id']}", admin)
    check("R64 (g) عربيات still readable after demo reset", s == 200, _r64_still)
# Factory with keepIds: the checked vendor survives.
_r64_fpre = _r64_preview("factory")
_r64_cand = next((c for c in _r64_fpre.get("spareCandidates", []) if c.get("kind") == "vendor"), None)
check("R64 (g) factory preview lists the عربيات candidate", _r64_cand is not None, _r64_fpre.get("spareCandidates"))
if _r64_cand:
    s, _r64_fkeep = _r64_reset({"mode": "factory", "password": OWNER_PW,
                                "keepIds": [_r64_cand["id"]], "requestId": _r64_reqid("factory-keep")})
    check("R64 (g) factory+keepIds -> 201, no seed", s == 201 and _r64_fkeep.get("reset") is True and _r64_fkeep.get("seeded") is None, _r64_fkeep)
    check("R64 (g) factory+keepIds spared عربيات", "عربيات" in (_r64_fkeep.get("spared") or {}).get("vendors", []), _r64_fkeep.get("spared"))
    s, _r64_kstill = call("GET", f"/vendors/{_r64_cand['id'].split(':', 1)[1]}", admin)
    check("R64 (g) عربيات still readable after factory+keepIds", s == 200, _r64_kstill)
# Factory full: empty, admin signs in, courier gone.
s, _r64_ffull = _r64_reset({"mode": "factory", "password": OWNER_PW, "requestId": _r64_reqid("factory-full")})
check("R64 (g) factory full -> 201", s == 201 and _r64_ffull.get("reset") is True, _r64_ffull)
check("R64 (g) factory full spared only admin", _r64_ffull.get("spared", {}).get("users") == ["أحمد — مالك المنصة"]
      and _r64_ffull.get("spared", {}).get("vendors") == [], _r64_ffull.get("spared"))
_r64_post = _r64_preview("factory")
check("R64 (g) factory full leaves zero orders/bookings/users/products/notifications",
      _r64_post["deleted"]["orders"] == 0 and _r64_post["deleted"]["bookings"] == 0
      and _r64_post["deleted"]["users"] == 0 and _r64_post["deleted"]["products"] == 0
      and _r64_post["deleted"]["notifications"] == 0, _r64_post["deleted"])
s, _r64_owner_ok = call("POST", "/auth/login", body={"phone": "01000000000", "password": OWNER_PW})
check("R64 (g) owner still signs in after factory reset", s in (200, 201) and _r64_owner_ok.get("token"), _r64_owner_ok)
s, _r64_courier_gone = call("POST", "/auth/login", body={"phone": "01000000004", "password": SEED_PW})
check("R64 (g) courier 01000000004 login fails after factory reset", s == 401, _r64_courier_gone)
# Reset twice: same requestId replays; a fresh key succeeds with zero counts.
_r64_dup_key = _r64_reqid("dup")
s, _r64_first = _r64_reset({"mode": "demo", "password": OWNER_PW, "requestId": _r64_dup_key})
check("R64 (g) demo reset after factory -> 201", s == 201 and _r64_first.get("reset") is True, _r64_first)
s, _r64_replay = _r64_reset({"mode": "demo", "password": OWNER_PW, "requestId": _r64_dup_key})
check("R64 (g) same requestId replays the stored result",
      s == 201 and _r64_replay.get("idempotentReplay") is True and _r64_replay.get("deleted") == _r64_first.get("deleted"), _r64_replay)
check("R64 (g) password value absent from every admin.reset audit row",
      all(OWNER_PW not in json.dumps(r) for r in _r64_audit("admin.reset")))

# ===== R65 — per-vendor revenue-model choice (Ahmed 2026-12-06) =====
# Subscription AND commission both exist; the OWNER chooses per vendor:
# subscription only, commission only, or both. Runs AFTER the R64
# factory/demo resets above, so it re-fetches categories and re-logs-in
# (the resets re-seed with fresh ids; pre-reset tokens are dead).
# Uses fresh email users (like the S2 section) so it is safe in any
# order and re-runnable against the same DB.
s, _r65_cats = call("GET", "/categories")
check("R65 categories re-fetched after R64 resets (guest: 18 active, hidden news absent)", s == 200 and len(_r65_cats) == 18 and not any(c.get("slug") == "news" for c in _r65_cats), len(_r65_cats) if isinstance(_r65_cats, list) else _r65_cats)
_r65_rest = next((c for c in _r65_cats if c.get("slug") == "restaurants"), None)
_r65_docs = next((c for c in _r65_cats if c.get("slug") == "doctors"), None)
assert _r65_rest and _r65_docs, "restaurants/doctors categories missing"
s, _r65_admin_b = call("POST", "/auth/login", body={"phone": "01000000000", "password": OWNER_PW})
assert s in (200, 201) and _r65_admin_b.get("token"), (s, _r65_admin_b)
_r65_admin = _r65_admin_b["token"]
_R65_TAG_WORDS = {"a": "ألف", "b": "باء", "c": "جيم", "d": "دال", "e": "هاء", "f": "واو"}
def _r65_user(tag):
    mail = f"r65{tag}{int(time.time())}@example.com"
    s, reg = call("POST", "/auth/register-email", body={"fullName": f"بائع اختبار عام نموذج {_R65_TAG_WORDS[tag]}", "email": mail, "password": "TestPass2026!", "phone": _r61_phone()})
    assert s in (200, 201) and reg.get("sent") is True, (s, reg)
    s, ver = call("POST", "/auth/verify-email", body={"email": mail, "code": get_code(mail)})
    assert s in (200, 201) and ver.get("token"), (s, ver)
    s, me = call("GET", "/auth/me", ver["token"])
    assert s == 200 and me.get("id"), (s, me)
    return ver["token"], me["id"]
# The R64 demo reset wipes the seed phone customers (01000000003 does
# NOT come back — the demo seed creates its own demo customers), so the
# R65 ordering customer is a fresh registered user, not the seed one.
_r65_customer, _r65_customer_id = _r65_user("f")
def _r65_vendor(tok, cat, name, approve_body):
    s, v = call("POST", "/vendors", tok, {"nameAr": name, "categoryId": cat["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
    assert s in (200, 201) and v.get("status") == "pending", (s, v)
    return v
def _r65_product(tok, vid, price):
    s, p = call("POST", f"/vendors/{vid}/products", tok, {"description": "وصف منتج اختبار", "nameAr": f"منتج اختبار R65 {int(time.time())}", "categoryId": _r65_rest["id"], "price": price, "stock": 100000})  # stock MUST be set: no stock defaults to 0 and every order 400s with "Not enough stock"
    assert s in (200, 201) and p.get("id"), (s, p)
    return p
def _r65_paydetails(tok, vid):
    s, b = call("PATCH", f"/vendors/{vid}/payment-details", tok, {"paymentDetails": {"instapay": "r65@instapay", "instapayName": "اسم اختبار", "wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "اسم اختبار"}}})
    assert s == 200, (s, b)
def _r65_order(vid, pid, vendor_tok):
    s, o = call("POST", "/orders", _r65_customer, {"vendorId": vid, "items": [{"productId": pid, "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "instapay", "place": "ديرب نجم"})
    assert s in (200, 201) and o.get("id") and o.get("status") != "cancelled", (s, o)
    # audit-decisions-6: commission accrues only on collected payments,
    # so pay the order (receipt + vendor confirm) before asserting commission.
    s, _pb = pay_order(o, vendor_tok, _r65_customer)
    assert s in (200, 201), (s, _pb)
    return o
# commission-only approve: NO subscription row, model reported everywhere.
_r65_tok_a, _r65_uid_a = _r65_user("a")
_r65_va = _r65_vendor(_r65_tok_a, _r65_rest, "مطعم عمولة فقط R65", None)
s, _r65_ra = call("POST", f"/vendors/{_r65_va['id']}/approve", _r65_admin, {"ownerId": _r65_uid_a, "revenueModel": "commission", "commissionPercent": 10, "categoryId": _r65_rest["id"]})
check("R65 commission-only approve: model commission, no subscription row", s in (200, 201) and (_r65_ra.get("vendor") or {}).get("revenueModel") == "commission" and _r65_ra.get("subscription") is None and float((_r65_ra.get("vendor") or {}).get("commissionPercent")) == 10, _r65_ra.get("vendor"))
s, _r65_sub_a = call("GET", f"/subscriptions/vendor/{_r65_va['id']}", _r65_admin)
check("R65 commission-only vendor view: subscription null, standing none", s == 200 and _r65_sub_a.get("subscription") is None and _r65_sub_a.get("standing") == "none" and _r65_sub_a.get("revenueModel") == "commission", _r65_sub_a)
# commission-only + subscription terms is a contradiction -> 400, still pending.
_r65_tok_b, _r65_uid_b = _r65_user("b")
_r65_vb = _r65_vendor(_r65_tok_b, _r65_rest, "مطعم عمولة متناقض R65", None)
s, _r65_rb = call("POST", f"/vendors/{_r65_vb['id']}/approve", _r65_admin, {"ownerId": _r65_uid_b, "revenueModel": "commission", "commissionPercent": 10, "amountMonthly": 500, "categoryId": _r65_rest["id"]})
check("R65 commission-only + amountMonthly approve -> 400", s == 400, _r65_rb)
s, _r65_vb2 = call("GET", f"/vendors/{_r65_vb['id']}", _r65_admin)
check("R65 contradictory approve leaves vendor pending", s == 200 and _r65_vb2.get("status") == "pending", _r65_vb2.get("status"))
# booking sections: the model is open for every vendor (Ahmed 2026-12-09).
_r65_tok_c, _r65_uid_c = _r65_user("c")
_r65_vc = _r65_vendor(_r65_tok_c, _r65_docs, "عيادة عمولة R65", None)
s, _r65_rc = call("POST", f"/vendors/{_r65_vc['id']}/approve", _r65_admin, {"ownerId": _r65_uid_c, "revenueModel": "commission", "commissionPercent": 10, "categoryId": _r65_docs["id"]})
check("R65 booking section approve as commission -> 200, model commission, no subscription row", s in (200, 201) and (_r65_rc.get("vendor") or {}).get("revenueModel") == "commission" and _r65_rc.get("subscription") is None and float((_r65_rc.get("vendor") or {}).get("commissionPercent")) == 10, _r65_rc.get("vendor"))
s, _r65_rc3 = call("PATCH", f"/vendors/{_r65_vc['id']}/terms", _r65_admin, {"revenueModel": "both", "amountMonthly": 400})
check("R65 setVendorTerms flips a booking vendor to both -> 200", s == 200 and (_r65_rc3.get("vendor") or {}).get("revenueModel") == "both", _r65_rc3.get("vendor"))
# a booking vendor approved with no model typed defaults to subscription.
_r65_tok_f, _r65_uid_f = _r65_user("f")
_r65_vc2 = _r65_vendor(_r65_tok_f, _r65_docs, "عيادة اشتراك R65", None)
s, _r65_rc2 = call("POST", f"/vendors/{_r65_vc2['id']}/approve", _r65_admin, {"ownerId": _r65_uid_f, "categoryId": _r65_docs["id"]})
check("R65 booking vendor approves fine as subscription", s in (200, 201) and (_r65_rc2.get("vendor") or {}).get("revenueModel") == "subscription", _r65_rc2.get("vendor"))
# commission accrues on orders; absent from subscribers/dues.
call("POST", f"/subscriptions/vendor/{_r65_va['id']}/agree-terms", _r65_tok_a, {})
_r65_paydetails(_r65_tok_a, _r65_va["id"])
_r65_pa = _r65_product(_r65_tok_a, _r65_va["id"], 100)
_r65_oa = _r65_order(_r65_va["id"], _r65_pa["id"], _r65_tok_a)
_r65_exp_a = round(float(_r65_oa["total"]) * 10) / 100
s, _r65_ca = call("GET", f"/subscriptions/vendor/{_r65_va['id']}/commission", _r65_admin)
check("R65 commission endpoint: accrued/owed = 10% of the order, orders row matches", s == 200 and abs(float(_r65_ca.get("accrued")) - _r65_exp_a) < 0.01 and abs(float(_r65_ca.get("owed")) - _r65_exp_a) < 0.01 and float(_r65_ca.get("paid")) == 0 and any(o.get("orderId") == _r65_oa["id"] and o.get("orderNumber") == _r65_oa["orderNumber"] and abs(float(o.get("commission")) - _r65_exp_a) < 0.01 for o in (_r65_ca.get("orders") or [])), _r65_ca)
s, _r65_ca_own = call("GET", f"/subscriptions/vendor/{_r65_va['id']}/commission", _r65_tok_a)
check("R65 vendor reads his own commission detail", s == 200 and abs(float(_r65_ca_own.get("owed")) - _r65_exp_a) < 0.01, _r65_ca_own)
s, _r65_ca_str = call("GET", f"/subscriptions/vendor/{_r65_va['id']}/commission", _r65_customer)
check("R65 stranger cannot read another vendor's commission -> 403", s == 403, _r65_ca_str)
s, _r65_subs = call("GET", "/subscriptions/admin/subscribers", _r65_admin)
check("R65 commission-only vendor absent from subscribers", s == 200 and not any(r.get("vendorId") == _r65_va["id"] for r in (_r65_subs.get("subscribers") or [])), len(_r65_subs.get("subscribers") or []))
s, _r65_dues = call("GET", "/subscriptions/admin/dues", _r65_admin)
check("R65 commission-only vendor absent from dues overdue", s == 200 and not any(r.get("vendorId") == _r65_va["id"] for r in (_r65_dues.get("overdue") or [])), len(_r65_dues.get("overdue") or []))
# commission receipt flow: over-owed 400, second pending 409, confirm, cap.
s, _r65_over = call("POST", f"/subscriptions/vendor/{_r65_va['id']}/submit-commission-receipt", _r65_tok_a, {"method": "cash", "amount": _r65_exp_a + 1})
check("R65 commission receipt over owed -> 400", s == 400, _r65_over)
s, _r65_rec = call("POST", f"/subscriptions/vendor/{_r65_va['id']}/submit-commission-receipt", _r65_tok_a, {"method": "cash", "amount": _r65_exp_a})
check("R65 commission receipt submitted pending, kind commission", s in (200, 201) and _r65_rec.get("kind") == "commission" and _r65_rec.get("status") == "pending", _r65_rec)
s, _r65_rec2 = call("POST", f"/subscriptions/vendor/{_r65_va['id']}/submit-commission-receipt", _r65_tok_a, {"method": "cash", "amount": 1})
check("R65 second pending commission receipt -> 409", s == 409, _r65_rec2)
s, _r65_conf = call("POST", f"/subscriptions/receipts/{_r65_rec['id']}/confirm", _r65_admin, {"reason": "تحقق من إيصال المستحقات"})
check("R65 commission receipt confirm -> confirmed", s in (200, 201) and _r65_conf.get("status") == "confirmed", _r65_conf)
s, _r65_ca2 = call("GET", f"/subscriptions/vendor/{_r65_va['id']}/commission", _r65_admin)
check("R65 after confirm: owed 0, paid = amount", s == 200 and float(_r65_ca2.get("owed")) == 0 and abs(float(_r65_ca2.get("paid")) - _r65_exp_a) < 0.01, _r65_ca2)
s, _r65_reconf = call("POST", f"/subscriptions/receipts/{_r65_rec['id']}/confirm", _r65_admin, {"reason": "تحقق من إيصال المستحقات"})
check("R65 re-confirm -> 409", s == 409, _r65_reconf)
s, _r65_overpaid = call("POST", f"/subscriptions/vendor/{_r65_va['id']}/commission-cash-paid", _r65_admin, {"amount": 1, "method": "cash"})
check("R65 cash-paid over owed (0) -> 400", s == 400, _r65_overpaid)
# reject moves no money.
_r65_pb = _r65_product(_r65_tok_a, _r65_va["id"], 50)
_r65_ob = _r65_order(_r65_va["id"], _r65_pb["id"], _r65_tok_a)
s, _r65_cb = call("GET", f"/subscriptions/vendor/{_r65_va['id']}/commission", _r65_admin)
_r65_owed_b = float(_r65_cb.get("owed"))
_r65_paid_b = float(_r65_cb.get("paid"))  # cumulative: the confirm test already paid _r65_exp_a; reject must leave it unchanged
check("R65 second order accrues fresh commission", s == 200 and _r65_owed_b > 0, _r65_cb)
s, _r65_recb = call("POST", f"/subscriptions/vendor/{_r65_va['id']}/submit-commission-receipt", _r65_tok_a, {"method": "instapay", "receiptNumber": f"R65-{int(time.time())}", "amount": _r65_owed_b})
assert s in (200, 201), (s, _r65_recb)
s, _r65_rejb = call("POST", f"/subscriptions/receipts/{_r65_recb['id']}/reject", _r65_admin, {"reason": "رقم غير واضح"})
check("R65 commission receipt reject -> rejected", s in (200, 201) and _r65_rejb.get("status") == "rejected", _r65_rejb)
s, _r65_cb2 = call("GET", f"/subscriptions/vendor/{_r65_va['id']}/commission", _r65_admin)
check("R65 after reject: owed unchanged, paid unchanged", s == 200 and abs(float(_r65_cb2.get("owed")) - _r65_owed_b) < 0.01 and abs(float(_r65_cb2.get("paid")) - _r65_paid_b) < 0.01, _r65_cb2)
# subscription-only: commission never accrues, dues do.
_r65_tok_d, _r65_uid_d = _r65_user("d")
_r65_vd = _r65_vendor(_r65_tok_d, _r65_rest, "مطعم اشتراك فقط R65", None)
s, _r65_rd = call("POST", f"/vendors/{_r65_vd['id']}/approve", _r65_admin, {"ownerId": _r65_uid_d, "amountMonthly": 500, "commissionPercent": 10, "categoryId": _r65_rest["id"]})
check("R65 subscription-only approve reports model subscription", s in (200, 201) and (_r65_rd.get("vendor") or {}).get("revenueModel") == "subscription", _r65_rd.get("vendor"))
# بوابة «ادفع الاشتراك الأول»: تفعيل حقيقي (موافق + إيصال + تأكيد)
# ثم ترجيع الدفعة شهرًا تقويميًا — تاجر قائم عليه الشهر الحالي 500.
# التجربة بلا رسوم فكانت هتصفّر المستحق والعمولة معًا.
call("POST", f"/subscriptions/vendor/{_r65_vd['id']}/agree-terms", _r65_tok_d, {})
s, _r65_rec = call("POST", f"/subscriptions/vendor/{_r65_vd['id']}/submit-receipt", _r65_tok_d, {"method": "cash", "amount": 500})
s, _b = call("POST", f"/subscriptions/receipts/{_r65_rec.get('id')}/confirm", _r65_admin, {"reason": "تحقق من إيصال المستحقات"})
check("R65 subscription-only vendor activates by paying first subscription", s in (200, 201) and _b.get("status") == "confirmed", _b)
psql(f"UPDATE subscription_payments SET \"paidAt\"=(date_trunc('month', CURRENT_DATE) - interval '1 month' + interval '1 day'), \"periodStart\"=(date_trunc('month', CURRENT_DATE) - interval '1 month')::date, \"periodEnd\"=date_trunc('month', CURRENT_DATE)::date WHERE \"vendorId\"='{_r65_vd['id']}' AND kind='subscription'; UPDATE subscriptions SET \"paidAt\"=(date_trunc('month', CURRENT_DATE) - interval '1 month' + interval '1 day'), \"endsAt\"=date_trunc('month', CURRENT_DATE)::date WHERE \"vendorId\"='{_r65_vd['id']}';")
_r65_paydetails(_r65_tok_d, _r65_vd["id"])
_r65_pd = _r65_product(_r65_tok_d, _r65_vd["id"], 200)
_r65_od = _r65_order(_r65_vd["id"], _r65_pd["id"], _r65_tok_d)
s, _r65_cd = call("GET", f"/subscriptions/vendor/{_r65_vd['id']}/commission", _r65_admin)
check("R65 subscription-only: commission 0 despite orders (effective % 0)", s == 200 and float(_r65_cd.get("commissionPercent")) == 0 and float(_r65_cd.get("accrued")) == 0 and float(_r65_cd.get("owed")) == 0, _r65_cd)
s, _r65_subs2 = call("GET", "/subscriptions/admin/subscribers", _r65_admin)
_r65_row_d = next((r for r in (_r65_subs2.get("subscribers") or []) if r.get("vendorId") == _r65_vd["id"]), None)
check("R65 subscription-only row: dues 500, commissionOwed 0, model on row", _r65_row_d is not None and _r65_row_d.get("revenueModel") == "subscription" and float(_r65_row_d.get("commissionOwed")) == 0 and float(_r65_row_d.get("owedAmount")) == 500, _r65_row_d)
s, _r65_badrec = call("POST", f"/subscriptions/vendor/{_r65_vd['id']}/submit-commission-receipt", _r65_tok_d, {"method": "cash", "amount": 1})
check("R65 commission receipt for subscription-only vendor -> 400", s == 400, _r65_badrec)
# both: dues AND commission accrue; all four cash-paid methods work.
_r65_tok_e, _r65_uid_e = _r65_user("e")
_r65_ve = _r65_vendor(_r65_tok_e, _r65_rest, "مطعم الاثنين R65", None)
s, _r65_re = call("POST", f"/vendors/{_r65_ve['id']}/approve", _r65_admin, {"ownerId": _r65_uid_e, "revenueModel": "both", "amountMonthly": 500, "commissionPercent": 10, "categoryId": _r65_rest["id"]})
check("R65 both approve: model both + subscription row exists", s in (200, 201) and (_r65_re.get("vendor") or {}).get("revenueModel") == "both" and _r65_re.get("subscription") is not None, _r65_re.get("vendor"))
# بوابة «ادفع الاشتراك الأول»: تفعيل حقيقي (موافق + إيصال + تأكيد)
# ثم ترجيع الدفعة شهرًا تقويميًا — تاجر قائم عليه الشهر الحالي 500.
# التجربة بلا رسوم فكانت هتصفّر المستحق والعمولة معًا.
call("POST", f"/subscriptions/vendor/{_r65_ve['id']}/agree-terms", _r65_tok_e, {})
s, _r65_rec = call("POST", f"/subscriptions/vendor/{_r65_ve['id']}/submit-receipt", _r65_tok_e, {"method": "cash", "amount": 500})
s, _b = call("POST", f"/subscriptions/receipts/{_r65_rec.get('id')}/confirm", _r65_admin, {"reason": "تحقق من إيصال المستحقات"})
check("R65 both vendor activates by paying first subscription", s in (200, 201) and _b.get("status") == "confirmed", _b)
psql(f"UPDATE subscription_payments SET \"paidAt\"=(date_trunc('month', CURRENT_DATE) - interval '1 month' + interval '1 day'), \"periodStart\"=(date_trunc('month', CURRENT_DATE) - interval '1 month')::date, \"periodEnd\"=date_trunc('month', CURRENT_DATE)::date WHERE \"vendorId\"='{_r65_ve['id']}' AND kind='subscription'; UPDATE subscriptions SET \"paidAt\"=(date_trunc('month', CURRENT_DATE) - interval '1 month' + interval '1 day'), \"endsAt\"=date_trunc('month', CURRENT_DATE)::date WHERE \"vendorId\"='{_r65_ve['id']}';")
_r65_paydetails(_r65_tok_e, _r65_ve["id"])
_r65_pe = _r65_product(_r65_tok_e, _r65_ve["id"], 100)
_r65_oe = _r65_order(_r65_ve["id"], _r65_pe["id"], _r65_tok_e)
_r65_exp_e = round(float(_r65_oe["total"]) * 10) / 100
s, _r65_ce = call("GET", f"/subscriptions/vendor/{_r65_ve['id']}/commission", _r65_admin)
check("R65 both: commission accrues", s == 200 and abs(float(_r65_ce.get("accrued")) - _r65_exp_e) < 0.01, _r65_ce)
s, _r65_subs3 = call("GET", "/subscriptions/admin/subscribers", _r65_admin)
_r65_row_e = next((r for r in (_r65_subs3.get("subscribers") or []) if r.get("vendorId") == _r65_ve["id"]), None)
check("R65 both row: dues 500 AND commissionOwed > 0", _r65_row_e is not None and float(_r65_row_e.get("owedAmount")) == 500 and abs(float(_r65_row_e.get("commissionOwed")) - _r65_exp_e) < 0.01, _r65_row_e)
for _r65_meth in ("cash", "wallet", "instapay", "bank_transfer"):
    s, _r65_mp = call("POST", f"/subscriptions/vendor/{_r65_ve['id']}/commission-cash-paid", _r65_admin, {"amount": 1, "method": _r65_meth})
    check(f"R65 commission-cash-paid works via {_r65_meth}", s in (200, 201) and float(_r65_mp.get("amount")) == 1 and _r65_mp.get("method") == _r65_meth, _r65_mp)
s, _r65_ce2 = call("GET", f"/subscriptions/vendor/{_r65_ve['id']}/commission", _r65_admin)
check("R65 four method payments reduce owed by 4", s == 200 and abs(float(_r65_ce2.get("owed")) - (_r65_exp_e - 4)) < 0.01, _r65_ce2)
s, _r65_dues2 = call("GET", "/subscriptions/admin/dues", _r65_admin)
check("R65 dues byModel: both + subscription buckets populated", s == 200 and (_r65_dues2.get("byModel") or {}).get("both", {}).get("vendorCount", 0) >= 1 and (_r65_dues2.get("byModel") or {}).get("subscription", {}).get("vendorCount", 0) >= 1, _r65_dues2.get("byModel"))
# terms switch flips the gate both ways (on the subscription-only vendor).
s, _r65_sw1 = call("PATCH", f"/vendors/{_r65_vd['id']}/terms", _r65_admin, {"revenueModel": "commission"})
check("R65 terms switch to commission", s == 200 and (_r65_sw1.get("vendor") or {}).get("revenueModel") == "commission", _r65_sw1.get("vendor"))
# Financial-reports audit (2026-12-10): the order SNAPSHOT governs
# accrual (no retroactivity, same as finance/report) — orders from the
# subscription-only era accrue 0 after the switch; commission starts
# with new orders under their own snapshot.
_r65_exp_d = 0
s, _r65_cd2 = call("GET", f"/subscriptions/vendor/{_r65_vd['id']}/commission", _r65_admin)
check("R65 after switch to commission: no retroactive accrual on subscription-era orders (snapshot)", s == 200 and abs(float(_r65_cd2.get("accrued")) - _r65_exp_d) < 0.01, _r65_cd2)
s, _r65_subs4 = call("GET", "/subscriptions/admin/subscribers", _r65_admin)
check("R65 after switch to commission: vendor leaves subscribers", s == 200 and not any(r.get("vendorId") == _r65_vd["id"] for r in (_r65_subs4.get("subscribers") or [])), len(_r65_subs4.get("subscribers") or []))
s, _r65_sw2 = call("PATCH", f"/vendors/{_r65_vd['id']}/terms", _r65_admin, {"revenueModel": "both"})
check("R65 terms switch to both", s == 200 and (_r65_sw2.get("vendor") or {}).get("revenueModel") == "both", _r65_sw2.get("vendor"))
s, _r65_subs5 = call("GET", "/subscriptions/admin/subscribers", _r65_admin)
_r65_row_d2 = next((r for r in (_r65_subs5.get("subscribers") or []) if r.get("vendorId") == _r65_vd["id"]), None)
check("R65 after switch to both: dues 500 + commission still 0 on old orders (snapshot)", _r65_row_d2 is not None and float(_r65_row_d2.get("owedAmount")) == 500 and abs(float(_r65_row_d2.get("commissionOwed")) - _r65_exp_d) < 0.01, _r65_row_d2)
s, _r65_sw3 = call("PATCH", f"/vendors/{_r65_vd['id']}/terms", _r65_admin, {"revenueModel": "subscription"})
check("R65 terms switch back to subscription", s == 200 and (_r65_sw3.get("vendor") or {}).get("revenueModel") == "subscription", _r65_sw3.get("vendor"))
s, _r65_cd3 = call("GET", f"/subscriptions/vendor/{_r65_vd['id']}/commission", _r65_admin)
check("R65 after switch back: commission 0 again", s == 200 and float(_r65_cd3.get("accrued")) == 0, _r65_cd3)
# revenue report: per-vendor model, gated commissions, byModel sums agree.
s, _r65_rep = call("GET", "/admin/reports/revenue", _r65_admin)
_r65_rows = _r65_rep.get("byVendor") or []
_r65_bym = _r65_rep.get("byModel") or {}
_r65_ra_row = next((r for r in _r65_rows if r.get("vendorId") == _r65_va["id"]), None)
_r65_rd_row = next((r for r in _r65_rows if r.get("vendorId") == _r65_vd["id"]), None)
_r65_re_row = next((r for r in _r65_rows if r.get("vendorId") == _r65_ve["id"]), None)
check("R65 revenue rows carry revenueModel", s == 200 and _r65_ra_row and _r65_ra_row.get("revenueModel") == "commission" and _r65_rd_row and _r65_rd_row.get("revenueModel") == "subscription" and _r65_re_row and _r65_re_row.get("revenueModel") == "both", (_r65_ra_row, _r65_rd_row, _r65_re_row))
check("R65 revenue commissions gated: commission/both > 0, subscription 0", _r65_ra_row and float(_r65_ra_row.get("commissions")) > 0 and _r65_re_row and float(_r65_re_row.get("commissions")) > 0 and _r65_rd_row and float(_r65_rd_row.get("commissions")) == 0, (_r65_ra_row, _r65_rd_row, _r65_re_row))
_r65_cnt = sum((_r65_bym.get(m) or {}).get("vendorCount", 0) for m in ("subscription", "commission", "both"))
_r65_csum = sum(float((_r65_bym.get(m) or {}).get("commissions", 0)) for m in ("subscription", "commission", "both"))
check("R65 revenue byModel: counts == rows, commissions == totals, subscription bucket 0", _r65_cnt == len(_r65_rows) and abs(_r65_csum - float((_r65_rep.get("totals") or {}).get("commissions", 0))) < 0.01 and float((_r65_bym.get("subscription") or {}).get("commissions", 0)) == 0, _r65_bym)
# audit: terms_set rows carry the model.
s, _r65_audit = call("GET", "/admin/audit-log", _r65_admin)
_r65_trows = [a for a in (_r65_audit or []) if a.get("action") == "vendor.terms_set" and a.get("resourceId") in (_r65_va["id"], _r65_ve["id"])]
check("R65 terms audit rows carry revenueModel", s == 200 and any((a.get("details") or {}).get("revenueModel") == "commission" for a in _r65_trows) and any((a.get("details") or {}).get("revenueModel") == "both" for a in _r65_trows), len(_r65_trows))

# ================= ROLE-AUDIT FIX ROUND — ADMIN DATA (F19-F23) =================
# F21: news category isActive <-> news_visible config are ONE key, synced
# server-side in both directions (CatalogService.updateCategory +
# AdminService.setConfig).
s, _ad_cats = call("GET", "/categories", admin)
_ad_news = next((c for c in (_ad_cats or []) if c.get("slug") == "news"), None)
check("F21 news category exists in GET /categories", _ad_news is not None, _ad_news)
if _ad_news:
    _ad_news_id = _ad_news["id"]
    _ad_news_orig = bool(_ad_news.get("isActive"))
    def _ad_cfg_news():
        s2, _cfg = call("GET", "/admin/config", admin)
        _nv = next((c for c in (_cfg or []) if c.get("key") == "news_visible"), None)
        return (_nv or {}).get("value", {}) if _nv else {}
    try:
        s, _p1 = call("PATCH", f"/categories/{_ad_news_id}", admin, {"isActive": False})
        check("F21 PATCH news category isActive=false -> 200", s == 200, _p1)
        check("F21 category toggle syncs news_visible=false", _ad_cfg_news().get("visible") is False, _ad_cfg_news())
        s, _p2 = call("PATCH", f"/categories/{_ad_news_id}", admin, {"isActive": True})
        check("F21 PATCH news category isActive=true -> 200", s == 200, _p2)
        check("F21 category toggle syncs news_visible=true", _ad_cfg_news().get("visible") is True, _ad_cfg_news())
        s, _p3 = call("POST", "/admin/config", admin, {"key": "news_visible", "value": {"visible": False}})
        check("F21 POST news_visible=false -> 200", s in (200, 201), _p3)
        s, _c3 = call("GET", "/categories", admin)
        _n3 = next((c for c in (_c3 or []) if c.get("slug") == "news"), None)
        check("F21 config write syncs news category isActive=false", _n3 is not None and _n3.get("isActive") is False, _n3)
    finally:
        # Restore the original state whichever way the checks went.
        call("PATCH", f"/categories/{_ad_news_id}", admin, {"isActive": _ad_news_orig})
        call("POST", "/admin/config", admin, {"key": "news_visible", "value": {"visible": _ad_news_orig}})

# F20: owner payment details round-trip (both write paths share the
# AppConfig key) + blanks are dropped, never stored. Values are
# obviously-fake test values; the section restores blanks (seeded empty
# by design — Ahmed fills his real details from the owner panel).
try:
    s, _opd1 = call("PATCH", "/subscriptions/owner-payment-details", admin, {"bankAccount": "EG-TEST-ACC-1", "bankName": "Test Bank", "instapay": "test@instapay", "wallets": {"vodafone": "01000000001", "etisalat": "", "orange": ""}})
    check("F20 PATCH owner-payment-details -> 200 + configured", s == 200 and bool((_opd1 or {}).get("configured")), _opd1)
    s, _opd2 = call("GET", "/subscriptions/owner-payment-details", admin)
    check("F20 GET returns saved owner details", s == 200 and _opd2.get("bankAccount") == "EG-TEST-ACC-1" and _opd2.get("bankName") == "Test Bank" and _opd2.get("instapay") == "test@instapay" and (_opd2.get("wallets") or {}).get("vodafone") == "01000000001" and "etisalat" not in (_opd2.get("wallets") or {}), _opd2)
    s, _opd3 = call("GET", "/admin/config", admin)
    _opd_cfg = next((c for c in (_opd3 or []) if c.get("key") == "owner_payment_details"), None)
    check("F20 Settings form source (GET /admin/config) shows saved details", _opd_cfg is not None and ((_opd_cfg.get("value") or {}).get("bankAccount") == "EG-TEST-ACC-1"), _opd_cfg)
    s, _opd4 = call("POST", "/admin/config", admin, {"key": "owner_payment_details", "value": {"bankAccount": "EG-TEST-ACC-2", "bankName": "Test Bank", "wallets": {"vodafone": "01000000002"}, "instapay": "test2@instapay"}})
    check("F20 POST /admin/config owner_payment_details -> 200", s in (200, 201), _opd4)
    s, _opd5 = call("GET", "/subscriptions/owner-payment-details", admin)
    check("F20 subs-tab read sees Settings-saved details", s == 200 and _opd5.get("bankAccount") == "EG-TEST-ACC-2" and (_opd5.get("wallets") or {}).get("vodafone") == "01000000002", _opd5)
finally:
    call("PATCH", "/subscriptions/owner-payment-details", admin, {"bankAccount": "", "bankName": "", "instapay": "", "wallets": {"vodafone": "", "etisalat": "", "orange": ""}})
    s, _opd9 = call("GET", "/subscriptions/owner-payment-details", admin)
    check("F20 owner details restored to blank", s == 200 and not bool((_opd9 or {}).get("configured")), _opd9)

# F19: the admin banner list contains everything the public list shows
# (the audit saw home=2, admin=0).
s, _bn_pub = call("GET", "/banners")
s, _bn_adm = call("GET", "/banners/admin", admin)
_bn_pub_ids = {b.get("id") for b in (_bn_pub or [])}
_bn_adm_ids = {b.get("id") for b in (_bn_adm or [])}
check("F19 GET /banners/admin contains every public banner", s == 200 and _bn_pub_ids <= _bn_adm_ids, (len(_bn_pub_ids), len(_bn_adm_ids)))

# ================= FIX ROUND 2 — FORMS (D7 coupons + D8 owner job form) =================
# D7: the offers tab had no server coupon system at all (creation form
# rendered only in the local demo mode; DIARB10/OLD20 were client-side
# only). Coupons are now a real table + owner CRUD + server-computed
# discount at order creation. D8: the owner Jobs tab had search/edit/
# delete only — POST /jobs already existed, the form did not.
# Runs AFTER the R64 factory/demo resets, so NOTHING seeded survives:
# the resets re-seed with fresh ids, pre-reset tokens are dead, and the
# seeded «الشيف» vendor itself is gone. Build the fixtures from scratch
# (R65 pattern — fresh users, own vendor + product, own customer).
_r2_suffix = str(int(time.time()) % 100000)
s, _r2_cats = call("GET", "/categories")
_r2_rest_cat = next((c for c in (_r2_cats or []) if c.get("slug") == "restaurants"), None)
assert _r2_rest_cat, "restaurants category missing after R64 resets"
_r2_vtok, _r2_vuid, _r2_vmail = _mk_email_user("r2vend", "صاحب نشاط اختبار الكوبونات")
s, _r2_rest = call("POST", "/vendors", _r2_vtok, {"nameAr": f"مطعم اختبار الكوبونات R2 {_r2_suffix}", "categoryId": _r2_rest_cat["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
check("D7 own test vendor created (pending)", s in (200, 201) and _r2_rest.get("status") == "pending", _r2_rest)
s, _r2_appr = call("POST", f"/vendors/{_r2_rest['id']}/approve", admin, {"ownerId": _r2_vuid, "revenueModel": "commission", "commissionPercent": 10, "categoryId": _r2_rest_cat["id"]})
check("D7 own test vendor approved", s in (200, 201) and (_r2_appr.get("vendor") or {}).get("status") == "approved", _r2_appr)
call("POST", f"/subscriptions/vendor/{_r2_rest['id']}/agree-terms", _r2_vtok, {})
s, _r2_payd = call("PATCH", f"/vendors/{_r2_rest['id']}/payment-details", _r2_vtok, {"paymentDetails": {"instapay": "r2@instapay", "instapayName": "صاحب نشاط اختبار الكوبونات", "wallets": {"vodafone": "01001234567"}, "walletNames": {"vodafone": "صاحب نشاط اختبار الكوبونات"}}})
# S4b: every payment number needs its account-holder name on save —
# a number without a name is refused (400), so the names above are
# required for vodafone_cash to be offered at checkout at all.
check("D7 vendor payment details set (vodafone cash)", s == 200, _r2_payd)
s, _r2_p1 = call("POST", f"/vendors/{_r2_rest['id']}/products", _r2_vtok, {"description": "وصف منتج اختبار", "nameAr": "وجبة فراخ مشوية R2", "categoryId": _r2_rest_cat["id"], "price": 120, "stock": 100})
check("D7 own test product (120 EGP) created", s in (200, 201) and _r2_p1.get("id"), _r2_p1)
_r2_cust, _r2_cust_id, _r2_cust_mail = _mk_email_user("r2forms", "عميل اختبار الكوبونات")
s, _r2_me = call("GET", "/auth/me", _r2_cust)
_r2_phone = (_r2_me or {}).get("phone") or "01000000003"
s, _r2_addr = call("POST", "/addresses", _r2_cust, {"label": "البيت", "city": "ديرب نجم", "area": "ديرب نجم", "street": "شارع الجمهورية 12", "phone": _r2_phone, "isDefault": True})
check("D7 fresh post-reset customer + address ready", s in (200, 201) and _r2_addr.get("id"), _r2_addr)
_r2_pct = f"R2PY{_r2_suffix}"
_r2_fix = f"R2FX{_r2_suffix}"

# D7: DIARB10 is seeded server-side (boot heal) and visible publicly.
s, _r2_pub0 = call("GET", "/coupons")
_r2_diarb = next((c for c in (_r2_pub0 or []) if c.get("code") == "DIARB10"), None)
check("D7 DIARB10 seeded server-side, visible in GET /coupons", s == 200 and _r2_diarb is not None and _r2_diarb.get("type") == "pct" and float(_r2_diarb.get("value")) == 10 and _r2_diarb.get("active") is True, _r2_diarb)

# D7: owner creates a pct coupon (lowercase code is stored uppercased).
s, _r2_c1 = call("POST", "/coupons", admin, {"code": _r2_pct.lower(), "type": "pct", "value": 10, "description": "R2 python test coupon"})
check("D7 owner creates pct coupon -> 201, code uppercased", s in (200, 201) and _r2_c1.get("code") == _r2_pct and _r2_c1.get("active") is True, _r2_c1)
_r2_pct_id = _r2_c1.get("id")
s, _r2_pub1 = call("GET", "/coupons")
check("D7 new coupon visible in public list", s == 200 and any(c.get("code") == _r2_pct for c in (_r2_pub1 or [])), len(_r2_pub1 or []))
s, _r2_adm1 = call("GET", "/coupons/admin", admin)
check("D7 new coupon visible in admin list", s == 200 and any(c.get("code") == _r2_pct for c in (_r2_adm1 or [])), len(_r2_adm1 or []))
s, _r2_dup = call("POST", "/coupons", admin, {"code": _r2_pct.lower(), "type": "pct", "value": 5})
check("D7 duplicate code (any case) -> 409", s == 409, _r2_dup)
s, _r2_nope = call("POST", "/coupons", _r2_cust, {"code": "R2PYNOPE", "type": "pct", "value": 5})
check("D7 customer may not create coupons -> 403", s == 403, _r2_nope)

# D7: validate previews the right discount (10% of 240 = 24).
s, _r2_val = call("GET", f"/coupons/validate?code={_r2_pct}&subtotal=240", _r2_cust)
check("D7 validate previews discount 24 on subtotal 240", s == 200 and float(_r2_val.get("discount")) == 24 and _r2_val.get("valid") is True, _r2_val)

def _r2_order(coupon=None):
    body = {"vendorId": _r2_rest["id"], "items": [{"productId": _r2_p1["id"], "quantity": 2}],
            "addressId": _r2_addr["id"], "deliveryType": "delivery",
            "paymentMethod": "vodafone_cash", "place": "ديرب نجم",
            "useWalletCredit": False}
    if coupon:
        body["couponCode"] = coupon
    return call("POST", "/orders", _r2_cust, body)

# D7: the coupon applies at checkout, computed SERVER-side
# (subtotal 240 - discount 24 = total 216; the 15 EGP fee stays cash).
s, _r2_o1 = call("POST", "/orders", _r2_cust, {"vendorId": _r2_rest["id"], "items": [{"productId": _r2_p1["id"], "quantity": 2}], "addressId": _r2_addr["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False, "couponCode": _r2_pct})
check("D7 coupon applies at checkout: total 240-24=216", s in (200, 201) and float(_r2_o1.get("subtotal")) == 240 and float(_r2_o1.get("discount")) == 24 and _r2_o1.get("couponCode") == _r2_pct and float(_r2_o1.get("total")) == 216 and float(_r2_o1.get("amountDueOnline")) == 216 and float(_r2_o1.get("cashOnDeliveryFee")) == 15, _r2_o1)
# The receipt gate uses the DISCOUNTED total: 216 pays, 240 does not.
# Guard on the order id so a failed order fails the check instead of
# crashing the whole suite with a KeyError before the summary.
if _r2_o1.get("id"):
    s, _r2_rc1 = call("POST", f"/orders/{_r2_o1['id']}/receipt", _r2_cust, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 216})
    check("D7 receipt for the discounted amount (216) accepted", s in (200, 201), _r2_rc1)
else:
    check("D7 receipt for the discounted amount (216) accepted", False, _r2_o1)
s, _r2_o2 = call("POST", "/orders", _r2_cust, {"vendorId": _r2_rest["id"], "items": [{"productId": _r2_p1["id"], "quantity": 2}], "addressId": _r2_addr["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False, "couponCode": _r2_pct})
if _r2_o2.get("id"):
    s, _r2_rc2 = call("POST", f"/orders/{_r2_o2['id']}/receipt", _r2_cust, {"method": "vodafone_cash", "receiptNumber": _r15_receipt(), "amount": 240})
    check("D7 receipt for the pre-discount amount (240) rejected", s == 400, _r2_rc2)
else:
    check("D7 receipt for the pre-discount amount (240) rejected", False, _r2_o2)

# D7: unknown code at checkout -> 400.
s, _r2_unk = _r2_order("NOPE99")
check("D7 unknown coupon code at checkout -> 400", s == 400, _r2_unk)

# D7: a disabled coupon is rejected at validate AND at checkout.
s, _r2_off = call("PATCH", f"/coupons/{_r2_pct_id}", admin, {"active": False})
check("D7 owner disables coupon -> 200", s == 200 and _r2_off.get("active") is False, _r2_off)
s, _r2_val2 = call("GET", f"/coupons/validate?code={_r2_pct}&subtotal=240", _r2_cust)
check("D7 disabled coupon rejected at validate -> 400", s == 400, _r2_val2)
s, _r2_o3 = _r2_order(_r2_pct)
check("D7 disabled coupon rejected at checkout -> 400", s == 400, _r2_o3)
s, _r2_on = call("PATCH", f"/coupons/{_r2_pct_id}", admin, {"active": True})
check("D7 owner re-enables coupon -> 200", s == 200 and _r2_on.get("active") is True, _r2_on)

# D7: fixed coupon (50 off 240 = 50, total 190), then delete it.
s, _r2_c2 = call("POST", "/coupons", admin, {"code": _r2_fix, "type": "fixed", "value": 50, "description": "R2 python fixed test"})
check("D7 owner creates fixed coupon -> 201", s in (200, 201) and _r2_c2.get("code") == _r2_fix, _r2_c2)
_r2_fix_id = _r2_c2.get("id")
s, _r2_o4 = call("POST", "/orders", _r2_cust, {"vendorId": _r2_rest["id"], "items": [{"productId": _r2_p1["id"], "quantity": 2}], "addressId": _r2_addr["id"], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False, "couponCode": _r2_fix})
check("D7 fixed coupon at checkout: discount 50, total 190", s in (200, 201) and float(_r2_o4.get("discount")) == 50 and float(_r2_o4.get("total")) == 190, _r2_o4)
s, _r2_del = call("DELETE", f"/coupons/{_r2_fix_id}", admin)
check("D7 owner deletes coupon -> 200", s == 200, _r2_del)
s, _r2_adm2 = call("GET", "/coupons/admin", admin)
check("D7 deleted coupon gone from admin list", s == 200 and not any(c.get("code") == _r2_fix for c in (_r2_adm2 or [])), len(_r2_adm2 or []))
call("DELETE", f"/coupons/{_r2_pct_id}", admin)

# D8: owner creates a job (POST /jobs) -> visible in GET /jobs at once.
_r2_job_title = f"R2 owner job {_r2_suffix}"
s, _r2_job = call("POST", "/jobs", admin, {"vendorId": _r2_rest["id"], "title": _r2_job_title, "specialization": "مبيعات", "salaryText": "5000 جنيه", "location": "ديرب نجم", "type": "دوام كامل", "description": "R2 python test job"})
check("D8 owner creates a job -> 201", s in (200, 201) and _r2_job.get("title") == _r2_job_title and _r2_job.get("vendorId") == _r2_rest["id"], _r2_job)
_r2_job_id = _r2_job.get("id")
s, _r2_jobs = call("GET", f"/jobs?q={_r2_job_title}")
check("D8 new job appears in GET /jobs at once", s == 200 and any(j.get("id") == _r2_job_id for j in (_r2_jobs or [])), len(_r2_jobs or []))
s, _r2_job_nope = call("POST", "/jobs", _r2_cust, {"vendorId": _r2_rest["id"], "title": "R2 customer job"})
check("D8 customer may not create jobs -> 403", s == 403, _r2_job_nope)
s, _r2_job_del = call("DELETE", f"/jobs/{_r2_job_id}", admin)
check("D8 owner deletes the test job -> 200", s == 200, _r2_job_del)
# F26 follow-up (fix round 2) — owner-panel «تشخيص البريد» section.
# Live endpoint: owner 200 with the four safe fields and no secret;
# customer 403. Static frontend pins: the section exists in the owner
# Settings tab, calls GET /admin/mail-status, has a refresh button and
# a failure retry, shows a loading state, and its renderer reads only
# transport/configured/reachable/stage (no token/password/secret value
# is ever rendered — the endpoint itself returns no last-error field,
# so the UI derives its diagnosis line from stage+reachable).
s, _md = call("GET", "/admin/mail-status", admin)
check("F26-followup GET /admin/mail-status as owner -> 200 + safe shape, no secrets",
      s == 200 and _md.get("transport") in ("gmail-api", "smtp", "none")
      and isinstance(_md.get("configured"), bool) and isinstance(_md.get("reachable"), bool)
      and _md.get("stage") in ("token-refresh", "smtp-connect", "not-configured")
      and not re.search(r"GMAIL|REFRESH|SECRET|PASSWORD|token", json.dumps(_md), re.I), _md)
# The seed `customer` token is dead after the R64 factory/demo
# resets (that account no longer exists), so it answers 401 here
# instead of the 403 this check is about. Use D7's fresh post-reset
# customer token so the check tests the permission, not the login.
expect403("F26-followup customer cannot read /admin/mail-status", "GET", "/admin/mail-status", _r2_cust)
_md_fe = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "index.html"), encoding="utf-8").read()
def _md_fn_span(name):
    _i = _md_fe.find("function " + name)
    _j = _md_fe.find("\nfunction ", _i + 1) if _i >= 0 else -1
    return _md_fe[_i:_j] if _i >= 0 else ""
check("F26-followup frontend: «تشخيص البريد» section in owner Settings (id mail-diag)",
      'id="mail-diag"' in _md_fe and "تشخيص البريد" in _md_fe and "h += mailDiagHTML();" in _md_fe, "")
check("F26-followup frontend: section calls GET /admin/mail-status + refresh + retry + loading state",
      "apiGet('/admin/mail-status'" in _md_fe and "إعادة الفحص" in _md_fe
      and "إعادة المحاولة" in _md_fe and "بنفحص نقل البريد…" in _md_fe
      and "ماقدرناش نفحص نقل البريد" in _md_fe, "")
# (2026-12-09: the loading/error strings above are Egyptian by design —
# the jest rtl-i18n spec bans the old Fusha forms «جارٍ» / «تعذّر» in
# code regions, so this pin follows the Egyptian wording.)
_md_span = _md_fn_span("mailDiagHTML")
check("F26-followup frontend: renderer reads only the four safe fields, never a secret",
      "d.transport" in _md_span and "d.configured" in _md_span and "d.reachable" in _md_span
      and "d.stage" in _md_span
      and not re.search(r"d\.(refreshToken|token|password|secret|clientSecret|accessToken)", _md_span)
      and not re.search(r"GMAIL_[A-Z_]+|REFRESH_TOKEN", _md_span), "")
check("F26-followup frontend: section gated (Settings tab __owner__, loader guards on admin.config delegation)",
      "settings:'__owner__'" in _md_fe and "hasCode('admin.config')" in _md_fn_span("w4LoadMailDiag"), "")
# ===== S4 + S4b — receipt anti-fraud + two-sided payment protection =====
# (Same rules as backend/test/receipt-antifraud.e2e-spec.ts, mirrored here
# so the python FULL suite proves them too. Runs last, before the tally.)
_s4_seq = [0]
def _s4_receipt():
    _s4_seq[0] += 1
    return f"S4PY-{int(time.time())}-{_s4_seq[0]}"

def _s4_fresh_customer():
    ph = _r61_phone()
    s, b = call("POST", "/auth/register", body={"phone": ph, "password": "TestPass2026!", "fullName": "عميل اختبار بايثون عام"})
    assert s == 201, f"S4 register -> {s} {b}"
    s, v = call("POST", "/auth/verify-phone", body={"phone": ph, "code": b["code"]})
    assert s in (200, 201), f"S4 verify -> {s} {v}"
    return v["token"], ph

def _s4_mk_order(tok, method="vodafone_cash"):
    s, o = call("POST", "/orders", tok, {
        "vendorId": _s4_rest["id"], "items": [{"productId": _s4_p1["id"], "quantity": 1}],
        "deliveryType": "delivery", "paymentMethod": method, "place": "ديرب نجم",
        "useWalletCredit": False,
    })
    assert s in (200, 201), f"S4 mk_order {method} -> {s} {o}"
    return o

def _s4_submit(tok, order, payload):
    return call("POST", f"/orders/{order['id']}/receipt", tok, payload)

def _s4_pending_row(tok, order_id):
    s, rows = call("GET", "/payments/pending-receipts", tok)
    assert s == 200, f"S4 pending-receipts -> {s} {rows}"
    return next((r for r in rows if r.get("orderId") == order_id), None)

def _s4_amount(order):
    return float(order.get("amountDueOnline") if order.get("amountDueOnline") is not None else order.get("total"))

# S4 fixtures are self-contained: the R64 demo/factory resets just
# before this section wipe the seed `customer`/`vendor`/`rest`/`p1`,
# so the section builds its own vendor + product + customer here.
_s4_cust, _s4_cust_phone = _s4_fresh_customer()
_s4_vtok, _s4_vphone = _s4_fresh_customer()
s, _s4_cats = call("GET", "/categories")
assert s == 200 and _s4_cats, f"S4 categories -> {s} {_s4_cats}"
_s4_cat = next((c for c in _s4_cats if c.get("slug") == "restaurants"), _s4_cats[0])
s, _s4_rest = call("POST", "/vendors", _s4_vtok, {"nameAr": "مطعم اختبار إس أربعة", "categoryId": _s4_cat["id"], "city": "ديرب نجم", "area": "وسط البلد", "lat": 30.751545, "lng": 31.457491})
assert s in (200, 201) and _s4_rest.get("id"), f"S4 vendor -> {s} {_s4_rest}"
s, _s4_ap = call("POST", f"/vendors/{_s4_rest['id']}/approve", admin, {"amountMonthly": 500, "commissionPercent": 10})
assert s in (200, 201), f"S4 vendor approve -> {s} {_s4_ap}"
# بوابة «ادفع الاشتراك الأول» (أحمد 2026-12-09): التاجر التجريبي ده
# معتمَد باشتراك 500 بلا دفع أول — سماح المالك بيفتح له النشر.
s, _b = call("POST", f"/subscriptions/vendor/{_s4_rest['id']}/grant-trial", admin, {"days": 365})
assert s in (200, 201), f"S4 first-listing allowance -> {s} {_b}"
s, _s4_pd = call("PATCH", f"/vendors/{_s4_rest['id']}/payment-details", _s4_vtok, {
    "paymentDetails": {
        "wallets": {"vodafone": "01001234567", "etisalat": "01111234567"},
        "walletNames": {"vodafone": "محمد أحمد علي حسن", "etisalat": "محمد أحمد علي حسن"},
        "instapay": "chef@instapay", "instapayName": "محمد أحمد علي حسن",
        "bankAccount": "EG001234567890123456789", "bankAccountName": "سارة خالد محمود إبراهيم",
        "bankName": "البنك الأهلي المصري",
    },
    "enabledPaymentMethods": ["vodafone_cash", "etisalat_cash", "instapay", "bank_transfer", "cash_on_delivery"],
})
assert s in (200, 201), f"S4 payment details -> {s} {_s4_pd}"
s, _s4_p1 = call("POST", f"/vendors/{_s4_rest['id']}/products", _s4_vtok, {"description": "وصف منتج اختبار", "nameAr": "سكر اختبار إس أربعة", "categoryId": _s4_cat["id"], "price": 35, "stock": 100})
assert s in (200, 201) and _s4_p1.get("id"), f"S4 product -> {s} {_s4_p1}"

_s4_cust2, _s4_cust2_phone = _s4_fresh_customer()
# S4.1: duplicate reference, same customer -> 409
_o = _s4_mk_order(_s4_cust)
_rn = _s4_receipt()
s, _b = _s4_submit(_s4_cust, _o, {"method": "vodafone_cash", "receiptNumber": _rn, "amount": _s4_amount(_o)})
check("S4.1 first receipt submits", s in (200, 201), _b)
_o2 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o2, {"method": "vodafone_cash", "receiptNumber": _rn, "amount": _s4_amount(_o2)})
check("S4.1 duplicate reference, same customer -> 409", s == 409 and _b.get("error") == "DUPLICATE_RECEIPT_NUMBER", _b)
s, _b = call("POST", f"/orders/{_o['id']}/confirm-receipt", _s4_vtok)
check("S4.1 cleanup: first order confirmed", s in (200, 201), _b)
# S4.1: duplicate reference, different customer -> 409
_o3 = _s4_mk_order(_s4_cust2)
s, _b = _s4_submit(_s4_cust2, _o3, {"method": "vodafone_cash", "receiptNumber": _rn, "amount": _s4_amount(_o3)})
check("S4.1 duplicate reference, different customer -> 409", s == 409 and _b.get("error") == "DUPLICATE_RECEIPT_NUMBER", _b)
# S4.1 normalised variants collide ("987 654 321" vs "987-654-321")
_base = f"987{str(int(time.time()))[-6:]}"
_o4 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o4, {"method": "vodafone_cash", "receiptNumber": f"{_base[:3]} {_base[3:6]} {_base[6:]}", "amount": _s4_amount(_o4)})
check("S4.1 spaced reference submits", s in (200, 201), _b)
_o5 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o5, {"method": "vodafone_cash", "receiptNumber": f"{_base[:3]}-{_base[3:6]}-{_base[6:]}", "amount": _s4_amount(_o5)})
check("S4.1 dashed variant of same reference -> 409", s == 409 and _b.get("error") == "DUPLICATE_RECEIPT_NUMBER", _b)
s, _b = call("POST", f"/orders/{_o4['id']}/confirm-receipt", _s4_vtok)
check("S4.1 cleanup: spaced order confirmed", s in (200, 201), _b)
# S4.1b: same number under a different method -> allowed + soft warning flag
_rn2 = _s4_receipt()
_o6 = _s4_mk_order(_s4_cust, "instapay")
s, _b = _s4_submit(_s4_cust, _o6, {"method": "instapay", "receiptNumber": _rn2, "amount": _s4_amount(_o6)})
check("S4.1b instapay receipt submits", s in (200, 201), _b)
_o7 = _s4_mk_order(_s4_cust2, "vodafone_cash")
s, _b = _s4_submit(_s4_cust2, _o7, {"method": "vodafone_cash", "receiptNumber": _rn2, "amount": _s4_amount(_o7)})
check("S4.1b same number, different method -> allowed (no rejection)", s in (200, 201), _b)
_row = _s4_pending_row(_s4_vtok, _o7["id"])
check("S4.1b cross-method warning flag on vendor pending row", bool(_row) and _row.get("crossMethodDuplicate") is True, _row)
_row_o = _s4_pending_row(admin, _o7["id"])
check("S4.1b cross-method warning flag on owner pending row", bool(_row_o) and _row_o.get("crossMethodDuplicate") is True, _row_o)
s, _b = call("POST", f"/orders/{_o6['id']}/confirm-receipt", _s4_vtok)
s, _b = call("POST", f"/orders/{_o7['id']}/confirm-receipt", _s4_vtok)
check("S4.1b cleanup: both confirmed", s in (200, 201), _b)
# S4.2: rejected-then-resubmit by the same customer allowed; another customer never
_rn3 = _s4_receipt()
_o8 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o8, {"method": "vodafone_cash", "receiptNumber": _rn3, "amount": _s4_amount(_o8)})
assert s in (200, 201), f"S4.2 submit -> {s} {_b}"
s, _b = call("POST", f"/orders/{_o8['id']}/reject-receipt", _s4_vtok, {"reason": "صورة مش واضحة", "reasonCode": "unclear"})
check("S4.2 vendor rejects with reasonCode", s in (200, 201) and _b.get("receiptStatus") == "rejected", _b)
s, _b = _s4_submit(_s4_cust, _o8, {"method": "vodafone_cash", "receiptNumber": _rn3, "amount": _s4_amount(_o8)})
check("S4.2 same customer resubmits after rejection -> allowed", s in (200, 201), _b)
_o9 = _s4_mk_order(_s4_cust2)
s, _b = _s4_submit(_s4_cust2, _o9, {"method": "vodafone_cash", "receiptNumber": _rn3, "amount": _s4_amount(_o9)})
check("S4.2 different customer may never reuse the freed number -> 409", s == 409, _b)
s, _b = call("POST", f"/orders/{_o8['id']}/confirm-receipt", _s4_vtok)
check("S4.2 cleanup: resubmitted order confirmed", s in (200, 201), _b)
# S4.3: same receipt photo hash re-upload -> 409; different photo allowed.
# (Local image server in a thread; the test server must run with
# ALLOW_LOOPBACK_RECEIPT_PHOTOS=1 or the hash check fails open.)
import http.server as _s4_http
_s4_salt = f"{int(time.time())}-{random.randint(0, 10**9)}"
class _S4Img(_s4_http.BaseHTTPRequestHandler):
    def do_GET(self):
        tag = self.path.strip("/").replace(".png", "")
        body = b"\x89PNG\r\n\x1a\n" + f"s4-py-{_s4_salt}-{tag}".encode()
        self.send_response(200); self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
_s4_srv = _s4_http.HTTPServer(("127.0.0.1", 0), _S4Img)
_s4_img_base = f"http://127.0.0.1:{_s4_srv.server_address[1]}"
import threading as _s4_th
_s4_th.Thread(target=_s4_srv.serve_forever, daemon=True).start()
_o10 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o10, {"method": "vodafone_cash", "receiptNumber": _s4_receipt(), "amount": _s4_amount(_o10), "receiptPhotoUrl": _receipt_ref(_s4_cust, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg")})
check("S4.3 receipt with photo submits", s in (200, 201), _b)
_o11 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o11, {"method": "vodafone_cash", "receiptNumber": _s4_receipt(), "amount": _s4_amount(_o11), "receiptPhotoUrl": _receipt_ref(_s4_cust, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg")})
check("S4.3 same photo hash re-upload -> 409 DUPLICATE_RECEIPT_PHOTO", s == 409 and _b.get("error") == "DUPLICATE_RECEIPT_PHOTO", _b)
s, _b = _s4_submit(_s4_cust, _o11, {"method": "vodafone_cash", "receiptNumber": _s4_receipt(), "amount": _s4_amount(_o11), "receiptPhotoUrl": _receipt_ref(_s4_cust, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg")})
check("S4.3 different photo -> allowed", s in (200, 201), _b)
s, _b = call("POST", f"/orders/{_o10['id']}/confirm-receipt", _s4_vtok)
s, _b = call("POST", f"/orders/{_o11['id']}/confirm-receipt", _s4_vtok)
check("S4.3 cleanup: both confirmed", s in (200, 201), _b)
_s4_srv.shutdown()
# S4b.1 + S4b.3 + S4b.4: wrong amount 400, disabled method 400, second confirmation after paid 400
_o12 = _s4_mk_order(_s4_cust, "instapay")
_tot = _s4_amount(_o12)
s, _b = _s4_submit(_s4_cust, _o12, {"method": "instapay", "receiptNumber": _s4_receipt(), "amount": _tot - 5})
check("S4b.1 wrong amount (less) -> 400 naming the correct amount", s == 400 and str(int(_tot)) in str(_b.get("message", "")), _b)
s, _b = _s4_submit(_s4_cust, _o12, {"method": "orange_cash", "receiptNumber": _s4_receipt(), "amount": _tot})
check("S4b.4 method the vendor has not enabled -> 400", s == 400, _b)
s, _b = _s4_submit(_s4_cust, _o12, {"method": "instapay", "receiptNumber": _s4_receipt(), "amount": _tot})
check("S4b correct receipt submits", s in (200, 201), _b)
s, _b = call("POST", f"/orders/{_o12['id']}/confirm-receipt", _s4_vtok)
check("S4b order confirmed/paid", s in (200, 201) and _b.get("paymentStatus") == "paid", _b)
s, _b = _s4_submit(_s4_cust, _o12, {"method": "instapay", "receiptNumber": _s4_receipt(), "amount": _tot})
check("S4b.3 second confirmation after paid -> 400", s == 400, _b)
# S4b.5: 1-hour deadline — manual sweep escalates a stale pending receipt
_o13 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o13, {"method": "vodafone_cash", "receiptNumber": _s4_receipt(), "amount": _s4_amount(_o13)})
assert s in (200, 201), f"S4b.5 submit -> {s} {_b}"
_row = _s4_pending_row(_s4_vtok, _o13["id"])
check("S4b.5 pending row carries 1h deadline, not yet escalated", bool(_row) and bool(_row.get("receiptDeadlineAt")) and _row.get("receiptEscalated") is False, _row)
s, _b = call("POST", "/payments/admin/escalate-stale-receipts", admin, {"olderThanHours": 0})
check("S4b.5 manual sweep escalates", s in (200, 201) and int(_b.get("escalated", 0)) >= 1, _b)
_row = _s4_pending_row(admin, _o13["id"])
check("S4b.5 row escalated after sweep", bool(_row) and _row.get("receiptEscalated") is True and bool(_row.get("escalationNotifiedAt")), _row)
s, _b = call("POST", f"/orders/{_o13['id']}/confirm-receipt", _s4_vtok)
check("S4b.5 cleanup: escalated order confirmed", s in (200, 201), _b)
# S4b.6: dispute — customer opens one, owner upholds it, payment confirmed
_o14 = _s4_mk_order(_s4_cust)
_rn4 = _s4_receipt()
s, _b = _s4_submit(_s4_cust, _o14, {"method": "vodafone_cash", "receiptNumber": _rn4, "amount": _s4_amount(_o14)})
assert s in (200, 201), f"S4b.6 submit -> {s} {_b}"
s, _b = call("POST", f"/orders/{_o14['id']}/reject-receipt", _s4_vtok, {"reason": "مش مقتنع", "reasonCode": "unclear"})
assert s in (200, 201), f"S4b.6 reject -> {s} {_b}"
s, _b = call("POST", f"/orders/{_o14['id']}/receipt/dispute", _s4_cust, {"reason": "دفعت فعلًا والإيصال صحيح"})
check("S4b.6 dispute opens a ticket", s in (200, 201) and bool(_b.get("ticketNumber")), _b)
_tid = _b.get("ticketId")
s, _tk = call("GET", "/tickets", admin)
_tk1 = next((t for t in _tk if t.get("id") == _tid), None) if isinstance(_tk, list) else None
check("S4b.6 ticket carries the receipt evidence", bool(_tk1) and _rn4 in str(_tk1.get("description", "")), _tk1)
s, _b = call("POST", f"/payments/admin/disputes/{_tid}/resolve", admin, {"upheld": True, "note": "الإيصال صحيح"})
check("S4b.6 owner upholds the dispute", s in (200, 201), _b)
s, _b = call("GET", f"/orders/{_o14['id']}", admin)
check("S4b.6 payment confirmed after upheld dispute", s == 200 and _b.get("paymentStatus") == "paid", _b)
# S4b.8: payee matching — registered name vs OCR name (warning only, never rejection)
s, _b = call("PATCH", f"/vendors/{_s4_rest['id']}/payment-details", _s4_vtok, {
    "paymentDetails": {
        "wallets": {"vodafone": "01001234567", "etisalat": "01111234567"},
        "walletNames": {"vodafone": "محمد أحمد علي حسن", "etisalat": "محمد أحمد علي حسن"},
        "instapay": "chef@instapay", "instapayName": "محمد أحمد علي حسن",
        "bankAccount": "EG001234567890123456789", "bankAccountName": "سارة خالد محمود إبراهيم",
        "bankName": "البنك الأهلي المصري",
    },
    "enabledPaymentMethods": ["vodafone_cash", "etisalat_cash", "instapay", "bank_transfer", "cash_on_delivery"],
})
check("S4b.8 register account-holder names on vendor payment details", s in (200, 201), _b)
s, _b = call("GET", f"/vendors/{_s4_rest['id']}/payment-methods", _s4_cust)
check("S4b.8 live customer: wallet name hidden, bank holder shown (فكرة 3)", s == 200 and "محمد أحمد علي حسن" not in json.dumps(_b, ensure_ascii=False) and "سارة خالد محمود إبراهيم" in json.dumps(_b, ensure_ascii=False), _b)
_o15 = _s4_mk_order(_s4_cust)
# N1/N3 (fix-s4-n1) + فكرة 3 (أحمد 2026-12-10): WITH a live order
# canSeeVendorFull is true; wallet/InstaPay names must still not leak
# on any of the three reads, while numbers + bank name + BANK holder
# name stay visible, and the subscription money stays hidden too.
s, _b = call("GET", f"/vendors/{_s4_rest['id']}/payment-methods", _s4_cust)
check("N1 live order: payment-methods hides wallet name, shows bank holder", s == 200 and "محمد أحمد علي حسن" not in json.dumps(_b, ensure_ascii=False) and "سارة خالد محمود إبراهيم" in json.dumps(_b, ensure_ascii=False) and "01001234567" in json.dumps(_b, ensure_ascii=False), _b)
s, _b = call("GET", f"/vendors/{_s4_rest['id']}", _s4_cust)
check("N1 live order: single vendor read hides wallet name, shows bank holder", s == 200 and "محمد أحمد علي حسن" not in json.dumps(_b, ensure_ascii=False) and "سارة خالد محمود إبراهيم" in json.dumps(_b, ensure_ascii=False) and "01001234567" in json.dumps(_b, ensure_ascii=False), _b)
check("N5 live order: single vendor read hides subscription money", s == 200 and "commissionPercent" not in _b and "subscriptionAmount" not in _b and "subscriptionOwedAmount" not in _b, _b)
s, _b = call("GET", "/vendors", _s4_cust)
_row = next((v for v in _b if v.get("id") == _s4_rest["id"]), None)
check("N1 live order: vendor list hides wallet name, shows bank holder", s == 200 and bool(_row) and "محمد أحمد علي حسن" not in json.dumps(_row, ensure_ascii=False) and "سارة خالد محمود إبراهيم" in json.dumps(_row, ensure_ascii=False) and "commissionPercent" not in _row and "subscriptionAmount" not in _row, _row)
# The vendor himself and the owner still see the names + money.
s, _b = call("GET", f"/vendors/{_s4_rest['id']}", admin)
check("N1 owner still sees the name + money", s == 200 and "محمد أحمد علي حسن" in json.dumps(_b, ensure_ascii=False) and "commissionPercent" in _b, _b)
s, _b = call("GET", f"/vendors/{_s4_rest['id']}", _s4_vtok)
check("N1 vendor himself still sees the name + money", s == 200 and "محمد أحمد علي حسن" in json.dumps(_b, ensure_ascii=False) and "commissionPercent" in _b, _b)
_rn15 = _s4_receipt()
s, _b = _s4_submit(_s4_cust, _o15, {"method": "vodafone_cash", "receiptNumber": _rn15, "amount": _s4_amount(_o15), "ocrText": "To: M A A H", "ocrPayeeName": "M A A H", "ocrPayeeNumber": "01001234567"})
check("S4b.8 initials match (M A A H = محمد أحمد علي حسن) submits", s in (200, 201), _b)
_row = _s4_pending_row(_s4_vtok, _o15["id"])
check("S4b.8 initials match -> no payee warning", bool(_row) and _row.get("payeeMismatch") is False, _row)
_o16 = _s4_mk_order(_s4_cust)
s, _b = _s4_submit(_s4_cust, _o16, {"method": "vodafone_cash", "receiptNumber": _s4_receipt(), "amount": _s4_amount(_o16), "ocrText": "To: خالد سعيد", "ocrPayeeName": "خالد سعيد", "ocrPayeeNumber": "01001234567"})
check("S4b.8 different recipient name still submits (warning only, never rejection)", s in (200, 201), _b)
_row = _s4_pending_row(_s4_vtok, _o16["id"])
check("S4b.8 different name -> strong payee warning on the row", bool(_row) and _row.get("payeeMismatch") is True, _row)
s, _b = call("POST", f"/orders/{_o15['id']}/confirm-receipt", _s4_vtok)
s, _b = call("POST", f"/orders/{_o16['id']}/confirm-receipt", _s4_vtok)
check("S4b.8 cleanup: both confirmed", s in (200, 201), _b)
# G4 (fix-s4-n1): the refund is pinned to the original method/reference.
s, _b = call("POST", "/refunds", _s4_cust, {"orderId": _o15["id"], "reason": "أريد استرداد المبلغ"})
check("G4 refund request carries the pinned destination", s in (200, 201) and _b.get("refundDestination") == {"method": "vodafone_cash", "reference": _rn15}, _b)
_rf15 = _b.get("id")
s, _b = call("GET", f"/refunds/{_rf15}", _s4_vtok)
check("G4 vendor sees the pinned destination", s == 200 and _b.get("refundDestination") == {"method": "vodafone_cash", "reference": _rn15}, _b)
s, _b = call("POST", f"/refunds/{_rf15}/approve", admin)
check("G4 approval keeps the pin", s in (200, 201) and _b.get("refundDestination") == {"method": "vodafone_cash", "reference": _rn15}, _b)
# S4b.9: 3 fake-reject strikes lock online payment (cash only); owner unlock restores it
_s4_cust3, _s4_cust3_phone = _s4_fresh_customer()
_s4_cust3_id = None
s, _me = call("GET", "/auth/me", _s4_cust3)
if s == 200: _s4_cust3_id = _me.get("id")
for _i in range(3):
    _ox = _s4_mk_order(_s4_cust3)
    s, _b = _s4_submit(_s4_cust3, _ox, {"method": "vodafone_cash", "receiptNumber": _s4_receipt(), "amount": _s4_amount(_ox)})
    assert s in (200, 201), f"S4b.9 submit {_i} -> {s} {_b}"
    s, _b = call("POST", f"/orders/{_ox['id']}/reject-receipt", _s4_vtok, {"reason": "إيصال مزيف", "reasonCode": "fake"})
    assert s in (200, 201), f"S4b.9 reject {_i} -> {s} {_b}"
s, _me = call("GET", "/auth/me", _s4_cust3)
check("S4b.9 3 fake strikes -> online payment locked", s == 200 and _me.get("onlinePayLocked") is True and int(_me.get("receiptFraudStrikes", 0)) >= 3, _me)
s, _b = call("POST", "/orders", _s4_cust3, {"vendorId": _s4_rest["id"], "items": [{"productId": _s4_p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "vodafone_cash", "place": "ديرب نجم", "useWalletCredit": False})
check("S4b.9 locked customer cannot order online (403, cash-only message)", s == 403 and "كاش" in str(_b.get("message", "")), _b)
s, _b = call("POST", "/orders", _s4_cust3, {"vendorId": _s4_rest["id"], "items": [{"productId": _s4_p1["id"], "quantity": 1}], "deliveryType": "delivery", "paymentMethod": "cash_on_delivery", "place": "ديرب نجم", "useWalletCredit": False})
check("S4b.9 locked customer can still order cash on delivery", s in (200, 201), _b)
s, _b = call("POST", f"/admin/users/{_s4_cust3_id}/unlock-online-pay", admin)
check("S4b.9 owner unlocks the account", s in (200, 201) and _b.get("onlinePayLocked") is False, _b)
s, _me = call("GET", "/auth/me", _s4_cust3)
check("S4b.9 online payment restored after unlock", s == 200 and _me.get("onlinePayLocked") is False, _me)
# S4: pending rows carry amount, reference, method, customer name + phone, photo, order number, time
_o17 = _s4_mk_order(_s4_cust)
_rn5 = _s4_receipt()
s, _b = _s4_submit(_s4_cust, _o17, {"method": "vodafone_cash", "receiptNumber": _rn5, "amount": _s4_amount(_o17), "receiptPhotoUrl": _receipt_ref(_s4_cust, "cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg")})
check("S4 rows test receipt submits", s in (200, 201), _b)
for _tok, _who in ((_s4_vtok, "vendor"), (admin, "owner")):
    _row = _s4_pending_row(_tok, _o17["id"])
    check(f"S4 pending row ({_who}) carries amount, reference, method, customer name+phone, photo, order number, time",
          bool(_row) and float(_row.get("amount", 0)) == _s4_amount(_o17) and _row.get("receiptNumber") == _rn5
          and _row.get("method") == "vodafone_cash" and bool(_row.get("customerName"))
          and _row.get("customerPhone") == _s4_cust_phone and "/uploads/private/receipt/" in str(_row.get("receiptPhotoUrl")) and "cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg" in str(_row.get("receiptPhotoUrl"))
          and _row.get("orderNumber") == _o17.get("orderNumber") and bool(_row.get("submittedAt")) and bool(_row.get("vendorName")), _row)
s, _b = call("POST", f"/orders/{_o17['id']}/confirm-receipt", _s4_vtok)
check("S4 cleanup: rows test order confirmed", s in (200, 201), _b)

failed = [r for r in results if not r[1]]
print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
sys.exit(1 if failed else 0)
