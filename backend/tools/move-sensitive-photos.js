// One-time migration (security audit 2026-12-12): move existing
// prescription/receipt objects from the PUBLIC `photos` bucket to the
// PRIVATE `photos-private` bucket. New uploads already land in the
// private bucket; this closes the public URLs of objects uploaded
// before the fix. Stored DB URLs keep working: the backend proxy
// falls back to the private bucket for legacy `photos` URLs.
//
// Usage (env from Railway/Supabase dashboard, never committed):
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
//     node backend/tools/move-sensitive-photos.js          # dry run
//     node backend/tools/move-sensitive-photos.js --apply  # move
'use strict';

const APPLY = process.argv.includes('--apply');
const BASE = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!BASE || !KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
  process.exit(1);
}
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function listAll(bucket, prefix) {
  const out = [];
  const walk = async (p, depth) => {
    const res = await fetch(`${BASE}/storage/v1/object/list/${bucket}`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: p, limit: 1000 }),
    });
    if (!res.ok) throw new Error(`list ${bucket}/${p}: HTTP ${res.status}`);
    for (const row of await res.json()) {
      if (!row || !row.name) continue;
      const full = `${p}${row.name}`;
      if (row.id == null && depth < 2) await walk(`${full}/`, depth + 1);
      else if (row.id != null) out.push(full);
    }
  };
  await walk(prefix, 0);
  return out;
}

async function ensurePrivateBucket() {
  const get = await fetch(`${BASE}/storage/v1/bucket/photos-private`, {
    headers: H,
  });
  if (get.ok) return;
  const res = await fetch(`${BASE}/storage/v1/bucket`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'photos-private',
      name: 'photos-private',
      public: false,
    }),
  });
  if (!res.ok && res.status !== 409)
    throw new Error(`create bucket: HTTP ${res.status}`);
}

(async () => {
  const paths = [
    ...(await listAll('photos', 'rx/')),
    ...(await listAll('photos', 'receipt/')),
  ];
  console.log(
    `${paths.length} sensitive object(s) in public bucket${APPLY ? '' : ' (dry run — pass --apply to move)'}`,
  );
  if (!APPLY) {
    paths.forEach((p) => console.log(' ', p));
    return;
  }
  await ensurePrivateBucket();
  let moved = 0;
  for (const path of paths) {
    const dl = await fetch(`${BASE}/storage/v1/object/photos/${path}`, {
      headers: H,
    });
    if (!dl.ok) {
      console.error(`skip ${path}: download HTTP ${dl.status}`);
      continue;
    }
    const body = Buffer.from(await dl.arrayBuffer());
    const up = await fetch(`${BASE}/storage/v1/object/photos-private/${path}`, {
      method: 'POST',
      headers: {
        ...H,
        'Content-Type': dl.headers.get('content-type') || 'image/jpeg',
        'x-upsert': 'true',
      },
      body,
    });
    if (!up.ok) {
      console.error(`skip ${path}: upload HTTP ${up.status}`);
      continue;
    }
    const del = await fetch(`${BASE}/storage/v1/object/photos/${path}`, {
      method: 'DELETE',
      headers: H,
    });
    if (!del.ok) {
      console.error(
        `copied but public delete failed ${path}: HTTP ${del.status}`,
      );
      continue;
    }
    moved += 1;
    console.log('moved', path);
  }
  console.log(`done: ${moved}/${paths.length} moved`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
