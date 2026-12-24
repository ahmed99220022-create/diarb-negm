// Chromium UX harness (headless, CDP) — guest/customer/merchant/
// merchant-employee/courier/platform-employee/owner flows against a
// LOCAL backend + seeded throwaway DB. Deterministic vendor step:
// clicks the vendor's biz-card article specifically and poll-waits
// for the add-to-cart button (fixed sleeps + smallest-element click
// flaked on 9fc06db: landed on the vendor page, button not yet
// rendered / wrong element). Exits nonzero on any FAIL.
// Env: UX_OUT (screenshots+results.json), UX_ENV_FILE (KEY=VALUE
// with SEED_DEFAULT_PASSWORD/OWNER_PASSWORD; process env wins),
// FRONTEND_URL (default http://127.0.0.1:18043/), CHROME_BIN,
// CDP_PORT (default 19241). External requests are blocked.
// Parity restore (2026-12-14): this file was added in 681016a from
// the older 14-step browser-roles harness (2026-12-13 15:30 UTC),
// silently dropping the stronger 15-step phase1a2 harness
// (2026-12-13 16:10 UTC, diarb-negm-phase1a2-chromium-evidence):
// the merchant-employee mobile scoped-dashboard-after-reload step
// and the customer حسابي wfin/render crash-count assertions are
// restored below verbatim in substance; determinism fixes kept.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const OUT = process.env.UX_OUT || '/tmp/chromium-ux';
fs.mkdirSync(OUT, { recursive: true });
const FRONTEND = process.env.FRONTEND_URL || 'http://127.0.0.1:18043/';
const envFile = process.env.UX_ENV_FILE || '/tmp/finalreg-ux.env';
const env = {
  ...(fs.existsSync(envFile)
    ? Object.fromEntries(
        fs
          .readFileSync(envFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const i = l.indexOf('=');
            return [l.slice(0, i), l.slice(i + 1)];
          }),
      )
    : {}),
  ...process.env,
};
const CDP = process.env.CDP_PORT || '19241';
// Coverage-infra P2-8: validate CDP port (it is interpolated into
// pid/profile paths) and the frontend target (loopback only, no
// userinfo trickery) before spawning anything.
if (!/^\d+$/.test(CDP) || +CDP < 1024 || +CDP > 65535) {
  console.error(`CDP_PORT must be 1024..65535, got ${CDP}`);
  process.exit(2);
}
{
  let fu;
  try {
    fu = new URL(FRONTEND);
  } catch {
    console.error(`FRONTEND_URL invalid: ${FRONTEND}`);
    process.exit(2);
  }
  if (
    !['127.0.0.1', 'localhost', '::1'].includes(fu.hostname) ||
    fu.username ||
    fu.password
  ) {
    console.error(
      `FRONTEND_URL must be loopback without credentials, got host ${fu.hostname}`,
    );
    process.exit(2);
  }
}
const chrome = spawn(
  process.env.CHROME_BIN ||
    '/home/hatch/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  [
    '--headless=new',
    // Sandbox stays OFF only because headless Chrome in this VM
    // cannot create user namespaces; UX_CHROME_SANDBOX=1 enables it
    // where supported. CDP is loopback-bound by Chrome and origins
    // are pinned to this harness (never '*').
    ...(process.env.UX_CHROME_SANDBOX === '1' ? [] : ['--no-sandbox']),
    '--disable-gpu',
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + CDP,
    '--remote-allow-origins=http://127.0.0.1:' + CDP,
    '--user-data-dir=/tmp/chromium-ux-profile-' + CDP,
    '--no-first-run',
    '--disable-dev-shm-usage',
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
fs.writeFileSync('/tmp/chromium-ux-chrome-' + CDP + '.pid', String(chrome.pid));
// Always reap OUR Chrome (specific pid only) — an exception must
// not leave a CDP port open with seed credentials in the profile.
const killChrome = () => {
  try {
    chrome.kill('SIGTERM');
  } catch {
    /* already gone */
  }
};
process.on('exit', killChrome);
process.on('SIGINT', () => {
  killChrome();
  process.exit(130);
});
process.on('SIGTERM', () => {
  killChrome();
  process.exit(143);
});
process.on('uncaughtException', (e) => {
  console.error(e);
  killChrome();
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  console.error(e);
  killChrome();
  process.exit(1);
});
let chromeLog = '';
chrome.stderr.on('data', (d) => (chromeLog += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitJson(url) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r.json();
    } catch {
      /* ignore */
    }
    await sleep(200);
  }
  throw new Error('CDP not ready ' + chromeLog.slice(-500));
}
const targets = await waitJson('http://127.0.0.1:' + CDP + '/json/list');
const ws = new WebSocket(
  targets.find((t) => t.type === 'page').webSocketDebuggerUrl,
);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let id = 0;
const pending = new Map();
const events = [];
const consoleErrors = [];
const network = [];
const blocked = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.rej(new Error(JSON.stringify(m.error)));
    else p.res(m.result);
    return;
  }
  events.push(m);
  if (
    m.method === 'Runtime.consoleAPICalled' &&
    ['error', 'warning'].includes(m.params.type)
  ) {
    consoleErrors.push({
      type: m.params.type,
      text: (m.params.args || [])
        .map((a) => a.value || a.description || '')
        .join(' ')
        .slice(0, 500),
    });
  }
  if (m.method === 'Runtime.exceptionThrown')
    consoleErrors.push({
      type: 'exception',
      text: (
        m.params.exceptionDetails?.exception?.description ||
        m.params.exceptionDetails?.text ||
        ''
      ).slice(0, 500),
    });
  if (m.method === 'Network.responseReceived')
    network.push({
      url: m.params.response.url,
      status: m.params.response.status,
    });
  if (m.method === 'Fetch.requestPaused') {
    const url = m.params.request.url;
    // Parse, never regex (coverage-infra P2-8): the old regex
    // accepted http://localhost:80@evil.com (userinfo) as local.
    let local = url.startsWith('data:') || url.startsWith('blob:');
    if (!local) {
      try {
        const ru = new URL(url);
        local =
          (ru.protocol === 'http:' || ru.protocol === 'https:') &&
          ['127.0.0.1', 'localhost', '::1'].includes(ru.hostname) &&
          !ru.username &&
          !ru.password;
      } catch {
        local = false;
      }
    }
    if (!local) {
      blocked.push(url.slice(0, 200));
      send('Fetch.failRequest', {
        requestId: m.params.requestId,
        errorReason: 'BlockedByClient',
      }).catch(() => {});
    } else
      send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(
        () => {},
      );
  }
};
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
}
await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');
await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
async function ev(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails)
    throw new Error(
      r.exceptionDetails.exception?.description || r.exceptionDetails.text,
    );
  return r.result.value;
}
async function text() {
  return ev(`document.body?document.body.innerText:''`);
}
async function waitText(t, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const s = await text().catch(() => '');
    if (s.includes(t)) return s;
    await sleep(300);
  }
  throw new Error(
    'timeout waiting text: ' + t + '\n---\n' + (await text()).slice(0, 2000),
  );
}
async function waitAny(ts, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const s = await text().catch(() => '');
    const f = ts.find((t) => s.includes(t));
    if (f) return f;
    await sleep(300);
  }
  throw new Error(
    'timeout waiting any ' +
      ts.join('|') +
      '\n---\n' +
      (await text()).slice(0, 2000),
  );
}
async function clickText(t, exact = false) {
  const ok = await ev(
    `(()=>{const els=[...document.querySelectorAll('button,a,[role=button],input[type=button],input[type=submit]')].filter(e=>e.offsetParent!==null||e.getClientRects().length);const norm=s=>(s||'').trim().replace(/\\s+/g,' ');const target=${JSON.stringify(t)};let e=els.find(e=>norm(e.innerText||e.value)===target)||(${exact ? 'null' : `els.find(e=>norm(e.innerText||e.value).includes(target))`});if(!e)return false;e.scrollIntoView({block:'center'});e.click();return true})()`,
  );
  if (!ok)
    throw new Error(
      'click not found: ' + t + '\n' + (await text()).slice(0, 2000),
    );
  await sleep(700);
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
  });
  fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(r.data, 'base64'));
  return fs.statSync(`${OUT}/${name}.png`).size;
}
async function viewport(w, h, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', {
    width: w,
    height: h,
    deviceScaleFactor: 1,
    mobile,
  });
}
async function gotoFresh() {
  await send('Page.navigate', { url: FRONTEND });
  await sleep(2500);
  await ev(`localStorage.clear();sessionStorage.clear();true`);
  await send('Page.reload', { ignoreCache: true });
  await sleep(3000);
}
async function enter() {
  await waitAny(['ابدأ', 'الأقسام', 'تسجيل الدخول'], 30000);
  // The splash ابدأ button is disabled («جاري الاتصال بالمنصة…»)
  // until bootFromApi finishes; clicking it early is a no-op and
  // the splash then covers every later step (proven 2026-12-21
  // screens-ux: guest search failed behind the splash under
  // load). Poll until the splash hides or ابدأ enables, click,
  // then poll for the hide.
  const start = Date.now();
  while (Date.now() - start < 30000) {
    const state = await ev(
      `(()=>{const sp=document.getElementById('splash');if(!sp||sp.classList.contains('hide'))return 'hidden';const b=[...sp.querySelectorAll('button')].find(e=>e.getClientRects().length&&(e.innerText||'').trim()==='ابدأ');if(b&&!b.disabled){b.click();return 'clicked';}return 'waiting';})()`,
    ).catch(() => 'waiting');
    if (state === 'hidden') break;
    await sleep(500);
  }
  await sleep(1500);
}
async function login(phone, pw) {
  // Proper UI logout first if a session is active (realistic role switching,
  // and it exercises logout). Never clear storage mid-session: that left a
  // stale restored "حسابي" screen as guest in run 1.
  let s = await text().catch(() => '');
  if (s.includes('تسجيل الخروج')) {
    try {
      await clickText('تسجيل الخروج');
    } catch {
      /* ignore */
    }
    await sleep(1500);
    // confirmation modal if present
    s = await text();
    if (s.includes('تأكيد') && s.includes('خروج')) {
      try {
        await clickText('تأكيد');
      } catch {
        /* ignore */
      }
    }
    await sleep(2000);
  }
  await send('Page.navigate', { url: FRONTEND });
  await sleep(3500);
  await enter();
  s = await text();
  if (s.includes('تسجيل الخروج'))
    throw new Error('still logged in before login attempt');
  if (!s.includes('الرقم السري')) await clickText('تسجيل الدخول');
  await waitText('الرقم السري');
  await ev(
    `(()=>{const u=document.querySelector('#lg-email');const p=document.querySelector('#lg-pass');const set=(e,v)=>{e.focus();document.execCommand('selectAll',false,null);document.execCommand('insertText',false,v);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))};set(u,${JSON.stringify(phone)});set(p,${JSON.stringify(pw)});return [u.value.length,p.value.length]})()`,
  );
  await clickText('دخول', true);
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const t = await text();
    if (t.includes('تسجيل الخروج')) break;
    await sleep(400);
  }
  const ok = (await text()).includes('تسجيل الخروج');
  if (!ok)
    throw new Error(
      'login did not establish session UI; screen: ' +
        (await text()).slice(0, 800),
    );
  await sleep(2500);
}
async function metrics(label) {
  return ev(
    `(()=>{const de=document.documentElement;const btns=[...document.querySelectorAll('button,a,input,select,textarea')].filter(e=>e.getClientRects().length);const small=btns.filter(e=>{const r=e.getBoundingClientRect();return r.height>0&&r.height<40}).length;const unlabeled=[...document.querySelectorAll('input,select,textarea')].filter(e=>e.getClientRects().length&&!e.getAttribute('aria-label')&&!e.placeholder&&!(e.id&&document.querySelector('label[for="'+e.id+'"]'))).length;return {label:${JSON.stringify(label)},title:document.title,dir:de.dir||getComputedStyle(de).direction,lang:de.lang,scrollW:de.scrollWidth,clientW:de.clientWidth,hOverflow:de.scrollWidth>de.clientWidth+2,visibleControls:btns.length,controlsUnder40px:small,unlabeledInputs:unlabeled,bodyChars:(document.body.innerText||'').length}})()`,
  );
}
const results = [];
const failures = [];
async function step(role, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({
      role,
      name,
      status: 'PASS',
      ms: Date.now() - t0,
      detail: detail || '',
    });
    console.log('PASS', role, name);
  } catch (e) {
    results.push({
      role,
      name,
      status: 'FAIL',
      ms: Date.now() - t0,
      detail: String(e.message || e).slice(0, 1200),
    });
    failures.push(role + ':' + name);
    console.log('FAIL', role, name, String(e.message || e).slice(0, 300));
  }
}
const seedPw = env.SEED_DEFAULT_PASSWORD,
  ownerPw = env.OWNER_PASSWORD;

// GUEST desktop
await viewport(1280, 800, false);
await step('guest', 'desktop home + sections', async () => {
  await gotoFresh();
  await enter();
  await waitText('الأقسام');
  const m = await metrics('guest-desktop');
  const bytes = await shot('guest-desktop');
  return { ...m, bytes, hasLogin: (await text()).includes('تسجيل الدخول') };
});
await step(
  'guest',
  'search merchant + open + add cart + checkout gate',
  async () => {
    const inp = await ev(
      `(()=>{const e=[...document.querySelectorAll('input')].find(e=>e.getClientRects().length&&(e.placeholder||'').includes('ابحث'));if(!e)return false;e.focus();e.value='مطعم الشيف';e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`,
    );
    if (!inp) throw new Error('search input not found');
    await clickText('بحث', true);
    await waitText('مطعم الشيف');
    // Click the vendor CARD (article.biz-card -> goBiz), never the
    // smallest element containing the name (product/resource rows
    // also contain it and land elsewhere).
    const cardOk = await ev(
      `(()=>{const cards=[...document.querySelectorAll('article.biz-card')].filter(e=>e.getClientRects().length&&(e.innerText||'').includes('مطعم الشيف'));if(!cards.length)return false;cards[0].scrollIntoView({block:'center'});cards[0].click();return true})()`,
    );
    if (!cardOk)
      throw new Error(
        'vendor biz-card not found: ' + (await text()).slice(0, 500),
      );
    // Poll-wait for a rendered add-to-cart button (products load
    // async); a fixed sleep flaked here on 9fc06db.
    const t0 = Date.now();
    let addOk = false;
    while (Date.now() - t0 < 25000 && !addOk) {
      addOk = await ev(
        `(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.getClientRects().length&&(e.innerText||'').includes('أضف للسلة'));if(!b)return false;b.scrollIntoView({block:'center'});b.click();return true})()`,
      );
      if (!addOk) await sleep(500);
    }
    if (!addOk)
      throw new Error(
        'add-to-cart button never rendered: ' + (await text()).slice(0, 800),
      );
    await shot('guest-vendor-desktop');
    await sleep(1200);
    await clickText('سلة الطلبات');
    await sleep(1500);
    const s2 = await text();
    await shot('guest-cart-desktop');
    return { cartGate: /تسجيل|دخول/.test(s2), excerpt: s2.slice(0, 400) };
  },
);
await viewport(390, 844, true);
await step('guest', 'mobile home', async () => {
  await send('Page.navigate', { url: FRONTEND });
  await sleep(3000);
  await enter();
  try {
    await clickText('الرئيسية');
  } catch {
    /* ignore */
  }
  await sleep(1500);
  await waitText('الأقسام');
  const m = await metrics('guest-mobile');
  return { ...m, bytes: await shot('guest-mobile') };
});

// CUSTOMER
await viewport(390, 844, true);
await step('customer', 'login UI + account/orders tabs', async () => {
  await login('01000000003', seedPw);
  const s = await text();
  await shot('customer-mobile');
  if (!s.includes('حسابي') && !s.includes('طلباتي'))
    throw new Error('customer session not evident ' + s.slice(0, 500));
  try {
    await clickText('حسابي');
  } catch {
    /* ignore */
  }
  await sleep(1500);
  await shot('customer-account-mobile');
  return {
    excerpt: (await text()).slice(0, 500),
    metrics: await metrics('customer-mobile'),
  };
});
await viewport(1280, 800, false);
await step(
  'customer',
  'حسابي restore/reload no wfinActivationLabel crash',
  async () => {
    // ensure we are on حسابي before reload so boot restores that screen (prior defect 2)
    try {
      await clickText('حسابي');
    } catch {
      /* ignore */
    }
    await sleep(1500);
    const before = consoleErrors.length;
    await send('Page.reload');
    await sleep(4000);
    await enter();
    await sleep(1500);
    // second reload for restore-path repeatability
    await send('Page.reload');
    await sleep(4000);
    await enter();
    await sleep(1500);
    const s = await text();
    const newErrs = consoleErrors.slice(before);
    const wfinAll = consoleErrors.filter((e) =>
      /wfinActivationLabel|\[render\] crash/.test(e.text),
    );
    const wfinNew = newErrs.filter((e) =>
      /wfinActivationLabel|\[render\] crash/.test(e.text),
    );
    const renderAll = consoleErrors.filter((e) =>
      /\[render\] crash/.test(e.text),
    );
    await shot('customer-desktop');
    await shot('customer-account-desktop');
    if (wfinAll.length)
      throw new Error(
        'wfin/render crash in console x' +
          wfinAll.length +
          ': ' +
          wfinAll[0].text.slice(0, 400),
      );
    if (!(s.includes('حسابي') || s.includes('تسجيل الخروج')))
      throw new Error(
        'customer session/account not restored after reload: ' +
          s.slice(0, 500),
      );
    return {
      persisted: true,
      accountVisible: s.includes('حسابي'),
      wfinCrashCount: wfinAll.length,
      renderCrashCount: renderAll.length,
      wfinCrashNew: wfinNew.length,
      consoleErrorsBefore: before,
      consoleErrorsAfter: consoleErrors.length,
      excerpt: s.slice(0, 500),
    };
  },
);

// MERCHANT
await step('merchant', 'login UI + dashboard tabs', async () => {
  await login('01000000001', seedPw);
  await waitAny(['إدارة نشاطي', 'المنتجات', 'الطلبات'], 20000);
  await shot('merchant-desktop');
  return {
    excerpt: (await text()).slice(0, 600),
    metrics: await metrics('merchant-desktop'),
  };
});
await viewport(390, 844, true);
await step('merchant', 'mobile dashboard', async () => {
  await send('Page.reload');
  await sleep(3500);
  await enter();
  return {
    bytes: await shot('merchant-mobile'),
    metrics: await metrics('merchant-mobile'),
    excerpt: (await text()).slice(0, 400),
  };
});

// MERCHANT EMPLOYEE (company/team employee scope)
await viewport(1280, 800, false);
await step(
  'merchant-employee',
  'login UI + scoped dashboard shows scoped activity (not لا يوجد نشاط)',
  async () => {
    await login('01000000002', seedPw);
    await waitAny(['إدارة نشاطي', 'الطلبات', 'لا يوجد نشاط'], 20000);
    await sleep(2000);
    const s = await text();
    await shot('merchant-employee-desktop');
    const scopedName = 'مطعم الشيف';
    if (s.includes('لا يوجد نشاط'))
      throw new Error(
        'DEFECT PRESENT: scoped employee sees لا يوجد نشاط تجاري: ' +
          s.slice(0, 700),
      );
    if (!s.includes('إدارة نشاطي'))
      throw new Error('employee dashboard not shown ' + s.slice(0, 700));
    if (!s.includes(scopedName))
      throw new Error(
        'scoped activity name ' +
          scopedName +
          ' not shown in dashboard: ' +
          s.slice(0, 700),
      );
    return {
      excerpt: s.slice(0, 900),
      scopedActivityShown: s.includes(scopedName),
      noActivityBanner: s.includes('لا يوجد نشاط'),
      hasOrders: s.includes('الطلبات'),
      hasPaymentConfirm: s.includes('تحويلات بانتظار تأكيدي'),
      metrics: await metrics('merchant-employee'),
    };
  },
);
await viewport(390, 844, true);
await step(
  'merchant-employee',
  'mobile scoped dashboard after reload',
  async () => {
    await send('Page.reload');
    await sleep(4000);
    await enter();
    await sleep(1500);
    try {
      await clickText('إدارة نشاطي');
    } catch {
      /* ignore */
    }
    await sleep(2000);
    const s = await text();
    await shot('merchant-employee-mobile');
    if (!s.includes('مطعم الشيف'))
      throw new Error(
        'scoped activity not shown on mobile dashboard: ' + s.slice(0, 700),
      );
    if (s.includes('لا يوجد نشاط'))
      throw new Error(
        'DEFECT PRESENT (mobile/reload): لا يوجد نشاط: ' + s.slice(0, 700),
      );
    return {
      bytes: await shot('merchant-employee-mobile'),
      scopedActivityShown: s.includes('مطعم الشيف'),
      dashboardShown: s.includes('إدارة نشاطي'),
      metrics: await metrics('merchant-employee-mobile'),
      excerpt: s.slice(0, 500),
    };
  },
);
await viewport(1280, 800, false);

// COURIER
await step('courier', 'login UI + delivery panel', async () => {
  await login('01000000004', seedPw);
  try {
    await clickText('فتح مهام التوصيل');
  } catch {
    try {
      await clickText('مهام التوصيل');
    } catch {
      /* ignore */
    }
  }
  await waitAny(['مهام التوصيل', 'سجل التوصيلات', 'أرباحي'], 20000);
  await shot('courier-desktop');
  return {
    excerpt: (await text()).slice(0, 600),
    metrics: await metrics('courier'),
  };
});
await viewport(390, 844, true);
await step('courier', 'mobile panel', async () => {
  await send('Page.reload');
  await sleep(3500);
  await enter();
  return {
    bytes: await shot('courier-mobile'),
    metrics: await metrics('courier-mobile'),
  };
});

// PLATFORM EMPLOYEE
await viewport(1280, 800, false);
await step('platform-employee', 'login UI + scoped admin', async () => {
  await login('01000000200', seedPw);
  await waitAny(['لوحة تحكم المنصة', 'موظف', 'لا توجد أقسام'], 20000);
  const s = await text();
  await shot('platform-employee-desktop');
  return {
    excerpt: s.slice(0, 700),
    metrics: await metrics('platform-employee'),
  };
});

// OWNER
await step('owner', 'login UI + admin panel', async () => {
  await login('admin', ownerPw);
  await waitAny(['لوحة تحكم المنصة', 'لوحة المعلومات', 'مركز العمليات'], 25000);
  await shot('owner-desktop');
  return {
    excerpt: (await text()).slice(0, 700),
    metrics: await metrics('owner-desktop'),
  };
});
await viewport(390, 844, true);
await step('owner', 'mobile admin', async () => {
  await send('Page.reload');
  await sleep(4000);
  await enter();
  return {
    bytes: await shot('owner-mobile'),
    metrics: await metrics('owner-mobile'),
    excerpt: (await text()).slice(0, 400),
  };
});

// keyboard focus sanity (guest)
await viewport(1280, 800, false);
await step('guest', 'keyboard Tab focus visible element', async () => {
  try {
    await clickText('تسجيل الخروج');
  } catch {
    /* ignore */
  }
  await sleep(2000);
  await send('Page.navigate', { url: FRONTEND });
  await sleep(3000);
  await enter();
  for (let i = 0; i < 8; i++) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
    });
    await sleep(150);
  }
  return ev(
    `(()=>{const e=document.activeElement;return {tag:e.tagName,text:(e.innerText||e.placeholder||e.getAttribute('aria-label')||'').slice(0,80),outline:getComputedStyle(e).outlineStyle+' '+getComputedStyle(e).outlineWidth}})()`,
  );
});
const summary = {
  candidate:
    process.env.UX_CANDIDATE ||
    'local candidate (frontend copy, API_BASE patched to local backend only)',
  backend:
    process.env.UX_BACKEND ||
    'real local Nest backend dist + throwaway PG, seeded synthetic',
  frontend: FRONTEND,
  results,
  consoleErrors: consoleErrors.slice(0, 50),
  consoleErrorCount: consoleErrors.length,
  networkHosts: [
    ...new Set(
      network.map((n) => {
        try {
          return new URL(n.url).host;
        } catch {
          return n.url;
        }
      }),
    ),
  ],
  networkStatuses: Object.fromEntries(
    [...new Set(network.map((n) => n.status))].map((s) => [
      s,
      network.filter((n) => n.status === s).length,
    ]),
  ),
  blockedExternalCount: blocked.length,
  blockedExternalSample: [
    ...new Set(
      blocked.map((u) => {
        try {
          return new URL(u).host;
        } catch {
          return u;
        }
      }),
    ),
  ],
  failures,
  wfinCrashCount: consoleErrors.filter((e) =>
    /wfinActivationLabel|\[render\] crash/.test(e.text),
  ).length,
  renderCrashCount: consoleErrors.filter((e) => /\[render\] crash/.test(e.text))
    .length,
};
fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(summary, null, 2));
console.log(
  JSON.stringify(
    {
      pass: results.filter((r) => r.status === 'PASS').length,
      fail: failures,
      consoleErrorCount: consoleErrors.length,
      blockedExternalCount: blocked.length,
      networkHosts: summary.networkHosts,
    },
    null,
    2,
  ),
);
ws.close();
chrome.kill('SIGTERM');
process.exit(failures.length ? 1 : 0);
