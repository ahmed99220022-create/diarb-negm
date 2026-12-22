#!/usr/bin/env python3
# Disposable synthetic adversarial probe: auth/sessions/OTP (Actions only).
import base64, concurrent.futures, json, os, time, urllib.request, urllib.error

BASE = os.environ.get("E2E_BASE", "http://127.0.0.1:3000")
STAMP = str(int(time.time()))[-8:]
PW = "SynthPass2026!x"
PW2 = "SynthPass2027!y"
NAME = "اختبار عدائي اصطناعي مؤقت"
passed = failed = 0
fails = []

def req(method, path, token=None, payload=None, headers=None):
    h = {"Content-Type": "application/json"}
    if token: h["Authorization"] = f"Bearer {token}"
    if headers: h.update(headers)
    data = json.dumps(payload).encode() if payload is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            body = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(body) if body else {}), dict(resp.headers)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try: parsed = json.loads(body) if body else {}
        except Exception: parsed = {"raw": body[:200]}
        return e.code, parsed, dict(e.headers)

def check(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1; print(f"PASS {name}", flush=True)
    else:
        failed += 1; fails.append(name); print(f"FAIL {name} :: {detail}", flush=True)

def no_secrets(obj):
    s = json.dumps(obj).lower()
    return not any(k in s for k in ["passwordhash", "codehash", "tokenhash", "$2a$", "$2b$"])

def reg_email(tag, phone_suffix):
    email = f"authadv-{tag}-{STAMP}@example.test"
    phone = "010" + phone_suffix
    st, b, _ = req("POST", "/auth/register-email", payload={
        "fullName": NAME, "email": email, "password": PW, "phone": phone})
    return email, phone, st, b

def last_code(email):
    st, b, _ = req("GET", f"/auth/_test/last-code?email={email}")
    return b.get("code")

def verify(email, code, mobile=False):
    h = {"x-dn-client": "mobile"} if mobile else None
    return req("POST", "/auth/verify-email", payload={"email": email, "code": code}, headers=h)

MOB = {"x-dn-client": "mobile"}

# ---------- A: email registration + OTP ----------
emailA, phoneA, st, b = reg_email("a", "1" + STAMP[-7:])
check("register-email A 2xx", st in (200, 201) and bool(b.get("id")), f"{st} {b}")
idA = b.get("id")
check("register response leaks no hash", no_secrets(b), str(b)[:200])
codeA = last_code(emailA)
check("test code issued", bool(codeA), "")
wrong = "000000" if codeA != "000000" else "111111"
st, b, _ = verify(emailA, wrong)
check("wrong OTP rejected 400/401", st in (400, 401), f"{st}")
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW})
check("unverified login blocked", st in (400, 401, 403), f"{st}")
st, b, hdrs = verify(emailA, codeA, mobile=True)
check("verify-email A token+refresh(mobile body)", st in (200, 201) and bool(b.get("token")) and bool(b.get("refreshToken")), f"{st} keys={list(b)}")
tokA, refA = b.get("token"), b.get("refreshToken")
check("verify response leaks no hash", no_secrets(b), "")
st, b, _ = verify(emailA, codeA, mobile=True)
check("OTP reuse rejected", st in (400, 401), f"{st}")
st, meA, _ = req("GET", "/auth/me", tokA)
check("me A id/email/phone", st == 200 and meA.get("id") == idA and meA.get("email") == emailA and meA.get("phone") == phoneA, f"{st} {meA}")
check("me leaks no hash", no_secrets(meA), "")

# duplicate email (case) + duplicate phone (soft holder -> claim, no steal)
st, b, _ = req("POST", "/auth/register-email", payload={
    "fullName": NAME, "email": emailA.upper(), "password": PW, "phone": "011" + STAMP[-7:] + "2"})
check("dup email any-case 400", st == 400, f"{st} {b}")
emailB, phoneB, stB, bB = reg_email("b", "1" + STAMP[-7:])  # same phone as A
check("dup phone soft-holder: B registers (claim path) or 400", stB in (200, 201, 400), f"{stB} {bB}")
if stB in (200, 201):
    codeB = last_code(emailB)
    st, b, _ = verify(emailB, codeB, mobile=True)
    tokB = b.get("token")
    st, meB, _ = req("GET", "/auth/me", tokB)
    check("B did not steal A phone", meB.get("phone") != phoneA, f"B phone={meB.get('phone')}")
    st, meA2, _ = req("GET", "/auth/me", tokA)
    check("A keeps phone after B claim attempt", meA2.get("phone") == phoneA, f"{meA2.get('phone')}")
else:
    tokB = None

# ---------- login / refresh rotation + grace cap ----------
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": "WrongPass2026!"})
check("wrong password 401", st == 401, f"{st}")
st, b, _ = req("POST", "/auth/login-email", payload={"email": f"ghost-{STAMP}@example.test", "password": PW})
check("unknown email login 401 (no enum 404)", st == 401, f"{st}")
st, b, hdrs = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW}, headers=MOB)
check("login-email mobile refresh in body", st in (200, 201) and bool(b.get("refreshToken")), f"{st}")
tokA2, refA2 = b.get("token"), b.get("refreshToken")
st, b, hdrs = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW})
check("login web: refresh NOT in body, HttpOnly cookie set",
      st in (200, 201) and not b.get("refreshToken") and "httponly" in str(hdrs.get("Set-Cookie", "")).lower(),
      f"{st} cookie={hdrs.get('Set-Cookie','')[:60]}")
tokAweb = b.get("token")
st, b, _ = req("POST", "/auth/refresh", payload={"refreshToken": refA2}, headers=MOB)
check("refresh rotates", st in (200, 201) and bool(b.get("refreshToken")) and b.get("refreshToken") != refA2, f"{st}")
refA3 = b.get("refreshToken")
grace_ok = 0
for i in range(6):
    st, b, _ = req("POST", "/auth/refresh", payload={"refreshToken": refA2}, headers=MOB)
    if st in (200, 201): grace_ok += 1
    else: break
check("rotated-token grace capped (<=3 then 401)", grace_ok <= 3 and st == 401, f"grace_ok={grace_ok} last={st}")
st, b, _ = req("POST", "/auth/refresh", payload={"refreshToken": "bogus.token.value"}, headers=MOB)
check("bogus refresh 401", st == 401, f"{st}")
st, b, _ = req("POST", "/auth/refresh", payload={}, headers=MOB)
check("empty refresh 401", st == 401, f"{st}")

# ---------- sessions list / IDOR / revoke ----------
st, sess, _ = req("GET", "/auth/sessions", tokA2)
rows = sess if isinstance(sess, list) else sess.get("sessions", [])
check("sessions list non-empty", st == 200 and len(rows) >= 2, f"{st} n={len(rows)}")
sess_ids = [r.get("id") for r in rows if isinstance(r, dict)]
if tokB and sess_ids:
    st, b, _ = req("DELETE", f"/auth/sessions/{sess_ids[0]}", tokB)
    check("IDOR revoke other's session rejected", st in (400, 403, 404), f"{st}")
    st, b, _ = req("GET", "/auth/me", tokA2)
    check("A session survives B IDOR attempt", st == 200, f"{st}")
st, b, _ = req("GET", "/auth/sessions")
check("guest sessions 401", st == 401, f"{st}")
# revoke-all needs step-up
st, b, _ = req("POST", "/auth/sessions/revoke-all", tokA2, {"exceptCurrent": True})
check("revoke-all without step-up rejected", st in (400, 401, 403), f"{st} {b}")
st, b, _ = req("POST", "/auth/step-up", tokA2, {"password": "WrongPass2026!"})
check("step-up wrong password rejected", st in (400, 401, 403), f"{st}")
st, b, _ = req("POST", "/auth/step-up", tokA2, {"password": PW})
check("step-up correct password ok", st in (200, 201), f"{st} {b}")
st, b, _ = req("POST", "/auth/sessions/revoke-all", tokA2, {"exceptCurrent": True})
check("revoke-all exceptCurrent ok", st in (200, 201), f"{st} {b}")
st, b, _ = req("GET", "/auth/me", tokAweb)
check("other session access token dead after revoke-all", st == 401, f"{st}")
st, b, _ = req("GET", "/auth/me", tokA2)
check("current session survives revoke-all exceptCurrent", st == 200, f"{st}")

# ---------- role / mass-assign / IDOR admin ----------
st, b, _ = req("PATCH", "/auth/me", tokA2, {"role": "admin", "status": "active"})
st2, meA3, _ = req("GET", "/auth/me", tokA2)
check("PATCH me role mass-assign ignored", meA3.get("role") == "customer", f"role={meA3.get('role')}")
st, b, _ = req("GET", "/admin/users", tokA2)
check("customer GET /admin/users 403", st == 403, f"{st}")
st, b, _ = req("DELETE", f"/admin/users/{idA}", tokA2, {"confirmText": "احذف"})
check("customer DELETE /admin/users/:id 403", st == 403, f"{st}")
st, b, _ = req("POST", "/auth/impersonate", tokA2, {"employeeId": idA})
check("customer impersonate rejected", st in (400, 401, 403), f"{st}")
# tampered / alg-none JWT
def b64(x): return base64.urlsafe_b64encode(x).rstrip(b"=").decode()
none_tok = b64(b'{"alg":"none","typ":"JWT"}') + "." + b64(json.dumps({"sub": idA, "role": "admin"}).encode()) + "."
st, b, _ = req("GET", "/auth/me", none_tok)
check("alg=none JWT 401", st == 401, f"{st}")
tampered = (tokA2[:-3] + "abc") if tokA2 else "x"
st, b, _ = req("GET", "/auth/me", tampered)
check("tampered JWT 401", st == 401, f"{st}")

# ---------- no self-delete ----------
for method, path in [("DELETE", "/auth/me"), ("DELETE", "/auth/account"),
                     ("POST", "/admin/delete-me"), ("POST", "/auth/delete-account")]:
    st, b, _ = req(method, path, tokA2, {"password": PW} if method == "POST" else None)
    check(f"no self-delete {method} {path} 404", st == 404, f"{st}")
st, b, _ = req("GET", "/auth/me", tokA2)
check("account intact after delete attempts", st == 200, f"{st}")

# ---------- change password ----------
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW}, headers=MOB)
tokOther, refOther = b.get("token"), b.get("refreshToken")
st, b, _ = req("POST", "/auth/change-password", tokA2,
               {"currentPassword": "WrongPass2026!", "newPassword": PW2})
check("change-password wrong current rejected", st in (400, 401, 403), f"{st}")
st, b, _ = req("POST", "/auth/change-password", tokA2,
               {"currentPassword": PW, "newPassword": PW2}, headers=MOB)
check("change-password ok", st in (200, 201), f"{st} {b}")
tokA3 = b.get("token") or tokA2
st, b, _ = req("GET", "/auth/me", tokOther)
check("other session dead after password change", st == 401, f"{st}")
st, b, _ = req("POST", "/auth/refresh", payload={"refreshToken": refOther}, headers=MOB)
check("other refresh dead after password change", st == 401, f"{st}")
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW})
check("old password login 401", st == 401, f"{st}")
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW2}, headers=MOB)
check("new password login ok", st in (200, 201) and bool(b.get("token")), f"{st}")
tokA4, refA4 = b.get("token"), b.get("refreshToken")
# security notification for password change
st, notif, _ = req("GET", "/notifications?limit=100", tokA4)
nrows = notif if isinstance(notif, list) else notif.get("items", notif.get("notifications", []))
sec = [n for n in nrows if isinstance(n, dict) and n.get("type") == "account"]
check("security (account) notification exists after pw change", st == 200 and len(sec) >= 1,
      f"{st} types={[n.get('type') for n in nrows if isinstance(n, dict)][:10]}")

# ---------- logout ----------
st, b, _ = req("POST", "/auth/logout", tokA4, {})
check("logout ok", st in (200, 201), f"{st}")
st, b, _ = req("GET", "/auth/me", tokA4)
check("access token dead after logout", st == 401, f"{st}")
st, b, _ = req("POST", "/auth/refresh", payload={"refreshToken": refA4}, headers=MOB)
check("refresh dead after logout", st == 401, f"{st}")

# ---------- phone registration flow + proven-phone uniqueness ----------
phoneD = "015" + STAMP[-7:] + "7"
st, b, _ = req("POST", "/auth/register", payload={"phone": phoneD, "password": PW, "fullName": NAME})
check("register phone 2xx + dev code", st in (200, 201) and bool(b.get("code")), f"{st} {b}")
codeD = b.get("code")
st, b, _ = req("POST", "/auth/register", payload={"phone": phoneD, "password": PW, "fullName": NAME})
check("re-register unverified phone: no 500", st in (200, 201, 400, 429), f"{st}")
if b.get("code"): codeD = b.get("code")
wrongD = "000000" if codeD != "000000" else "111111"
st, b, _ = req("POST", "/auth/verify-phone", payload={"phone": phoneD, "code": wrongD}, headers=MOB)
check("verify-phone wrong OTP rejected", st in (400, 401), f"{st}")
st, b, _ = req("POST", "/auth/verify-phone", payload={"phone": phoneD, "code": codeD}, headers=MOB)
check("verify-phone ok token", st in (200, 201) and bool(b.get("token")), f"{st} {b}")
tokD = b.get("token")
st, b, _ = req("POST", "/auth/register", payload={"phone": phoneD, "password": PW, "fullName": NAME})
check("re-register VERIFIED phone 400", st == 400, f"{st}")
emailE = f"authadv-e-{STAMP}@example.test"
st, b, _ = req("POST", "/auth/register-email", payload={
    "fullName": NAME, "email": emailE, "password": PW, "phone": phoneD})
check("register-email with proven phone: 400 or claim w/o steal", st in (200, 201, 400), f"{st}")
if st in (200, 201):
    cE = last_code(emailE)
    st, b, _ = verify(emailE, cE, mobile=True)
    st, meE, _ = req("GET", "/auth/me", b.get("token"))
    check("E did not steal proven phone D", meE.get("phone") != phoneD, f"{meE.get('phone')}")
st, meD, _ = req("GET", "/auth/me", tokD)
check("D keeps proven phone", meD.get("phone") == phoneD, f"{meD.get('phone')}")
st, b, _ = req("POST", "/auth/login", payload={"phone": "+20" + phoneD[1:], "password": PW}, headers=MOB)
check("phone login +20 canonical ok", st in (200, 201) and bool(b.get("token")), f"{st}")

# ---------- resend / forgot enumeration + rate ----------
emailF, phoneF, st, b = reg_email("f", "2" + STAMP[-7:])
st1, b1, _ = req("POST", "/auth/resend-code", payload={"email": emailF})
st2, b2, _ = req("POST", "/auth/resend-code", payload={"email": emailF})
check("resend-code cooldown/budget (2nd 429 or generic)", st2 in (200, 201, 429), f"{st1}->{st2}")
check("resend-code never returns code", not b1.get("code") and not b2.get("code"), f"{b1} {b2}")
stG, bG, _ = req("POST", "/auth/forgot-password", payload={"email": f"ghost2-{STAMP}@example.test"})
stH, bH, _ = req("POST", "/auth/forgot-password", payload={"email": emailA})
check("forgot-password enumeration-safe same status", stG == stH and stG in (200, 201), f"{stG} vs {stH}")
check("forgot-password returns no code", not bG.get("code") and not bH.get("code"), "")
codeReset = last_code(emailA)
if codeReset:
    wrongR = "000000" if codeReset != "000000" else "111111"
    st, b, _ = req("POST", "/auth/reset-password", payload={"email": emailA, "code": wrongR, "newPassword": PW})
    check("reset wrong code rejected", st in (400, 401), f"{st}")
    st, b, _ = req("POST", "/auth/reset-password", payload={"email": emailA, "code": codeReset, "newPassword": PW})
    check("reset correct code ok", st in (200, 201), f"{st} {b}")
    st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW2})
    check("pre-reset password dead", st == 401, f"{st}")
    st, b, _ = req("POST", "/auth/login-email", payload={"email": emailA, "password": PW}, headers=MOB)
    check("post-reset password login ok", st in (200, 201), f"{st}")
else:
    check("reset code delivered to test outbox", False, "no code")

# ---------- OTP brute-force budget (fresh user G) ----------
emailG, phoneG, st, b = reg_email("g", "3" + STAMP[-7:])
codeG = last_code(emailG)
wrongG = "000000" if codeG != "000000" else "111111"
for i in range(6):
    st, b, _ = verify(emailG, wrongG)
st, b, _ = verify(emailG, codeG, mobile=True)
check("OTP dead after 5 wrong guesses (correct code rejected)", st in (400, 401, 429), f"{st}")

# ---------- login lockout (fresh user H) ----------
emailH, phoneH, st, b = reg_email("h", "4" + STAMP[-7:])
st, b, _ = verify(emailH, last_code(emailH), mobile=True)
check("H verify ok", st in (200, 201), f"{st}")
codes = []
for i in range(7):
    st, b, _ = req("POST", "/auth/login-email", payload={"email": emailH, "password": "WrongPass2026!"})
    codes.append(st)
check("login lockout: 429 within 7 wrong attempts", 429 in codes, f"{codes}")
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailH, "password": PW})
check("correct pw during per-IP lockout 429 (bounded window)", st in (200, 201, 429), f"{st}")

# ---------- races ----------
emailR = f"authadv-race-{STAMP}@example.test"
def race_reg(i):
    return req("POST", "/auth/register-email", payload={
        "fullName": NAME, "email": emailR, "password": PW,
        "phone": "010" + str(500000 + i) + STAMP[-2:]})[0]
with concurrent.futures.ThreadPoolExecutor(8) as ex:
    res = list(ex.map(race_reg, range(8)))
check("race dup register-email: exactly one 2xx, no 500",
      sum(1 for s in res if s in (200, 201)) == 1 and 500 not in res, f"{res}")
codeR = last_code(emailR)
def race_verify(i):
    return verify(emailR, codeR, mobile=True)[0]
with concurrent.futures.ThreadPoolExecutor(6) as ex:
    res = list(ex.map(race_verify, range(6)))
check("race verify same OTP: exactly one success, no 500",
      sum(1 for s in res if s in (200, 201)) == 1 and 500 not in res, f"{res}")
st, b, _ = req("POST", "/auth/login-email", payload={"email": emailR, "password": PW}, headers=MOB)
refR = b.get("refreshToken")
def race_refresh(i):
    return req("POST", "/auth/refresh", payload={"refreshToken": refR}, headers=MOB)[0]
with concurrent.futures.ThreadPoolExecutor(8) as ex:
    res = list(ex.map(race_refresh, range(8)))
check("race refresh same token: bounded successes (<=4), no 500",
      sum(1 for s in res if s in (200, 201)) <= 4 and 500 not in res, f"{res}")

print(f"RESULT pass={passed} fail={failed} fails={fails}")
raise SystemExit(1 if failed else 0)
