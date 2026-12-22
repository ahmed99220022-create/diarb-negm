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

const nodeCrypto = require('node:crypto');
async function listAll(bucket, prefix) {
  // Coverage-infra P1-7: paginate every prefix (limit+offset until a
  // short page) and walk folders to any depth — objects beyond the
  // first 1000 or below depth 2 must not be silently forgotten in
  // the public bucket.
  const out = [];
  const walk = async (p, depth) => {
    if (depth > 32)
      throw new Error(
        `list ${bucket}/${p}: folder depth > 32 — refusing to guess`,
      );
    for (let offset = 0; ; offset += 1000) {
      const res = await fetch(`${BASE}/storage/v1/object/list/${bucket}`, {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prefix: p,
          limit: 1000,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        }),
      });
      if (!res.ok) throw new Error(`list ${bucket}/${p}: HTTP ${res.status}`);
      const rows = await res.json();
      if (!Array.isArray(rows))
        throw new Error(`list ${bucket}/${p}: non-array response`);
      for (const row of rows) {
        if (!row || !row.name) continue;
        const full = `${p}${row.name}`;
        if (row.id == null) await walk(`${full}/`, depth + 1);
        else out.push(full);
      }
      if (rows.length < 1000) break;
    }
  };
  await walk(prefix, 0);
  return out;
}
async function fetchObject(bucket, path) {
  const res = await fetch(`${BASE}/storage/v1/object/${bucket}/${path}`, {
    headers: H,
  });
  if (!res.ok) return null;
  return {
    body: Buffer.from(await res.arrayBuffer()),
    contentType: res.headers.get('content-type'),
  };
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
  const failures = [];
  for (const path of paths) {
    const src = await fetchObject('photos', path);
    if (!src) {
      console.error(`skip ${path}: download failed`);
      failures.push(path);
      continue;
    }
    const srcHash = nodeCrypto
      .createHash('sha256')
      .update(src.body)
      .digest('hex');
    // Never silently overwrite an existing private object: if one is
    // already there it must be byte-identical, else stop on this
    // path and report (a different private copy may be the real one).
    const existing = await fetchObject('photos-private', path);
    if (existing) {
      const existingHash = nodeCrypto
        .createHash('sha256')
        .update(existing.body)
        .digest('hex');
      if (existingHash !== srcHash) {
        console.error(
          `skip ${path}: private copy exists with DIFFERENT bytes — manual review, public copy left in place`,
        );
        failures.push(path);
        continue;
      }
    } else {
      const up = await fetch(
        `${BASE}/storage/v1/object/photos-private/${path}`,
        {
          method: 'POST',
          headers: {
            ...H,
            'Content-Type': src.contentType || 'image/jpeg',
            'x-upsert': 'false',
          },
          body: src.body,
        },
      );
      if (!up.ok) {
        console.error(`skip ${path}: upload HTTP ${up.status}`);
        failures.push(path);
        continue;
      }
      // Verify the private copy byte-for-byte before deleting the
      // public one (size + sha256 re-download).
      const verify = await fetchObject('photos-private', path);
      if (
        !verify ||
        verify.body.length !== src.body.length ||
        nodeCrypto.createHash('sha256').update(verify.body).digest('hex') !==
          srcHash
      ) {
        console.error(
          `skip ${path}: private copy verification failed — public copy left in place`,
        );
        failures.push(path);
        continue;
      }
    }
    const del = await fetch(`${BASE}/storage/v1/object/photos/${path}`, {
      method: 'DELETE',
      headers: H,
    });
    if (!del.ok) {
      console.error(
        `copied but public delete failed ${path}: HTTP ${del.status}`,
      );
      failures.push(path);
      continue;
    }
    moved += 1;
    console.log('moved', path);
  }
  console.log(`done: ${moved}/${paths.length} moved`);
  // Honest exit (coverage-infra P1-7): anything not moved means
  // sensitive objects may still be public — automation must see it.
  if (moved !== paths.length) {
    console.error(
      `INCOMPLETE: ${failures.length} object(s) NOT moved and may still be public: ${failures.join(', ')}`,
    );
    process.exit(1);
  }
  // Final sweep: re-list the public prefixes; success means empty.
  const remaining = [
    ...(await listAll('photos', 'rx/')),
    ...(await listAll('photos', 'receipt/')),
  ];
  if (remaining.length) {
    console.error(
      `INCOMPLETE: ${remaining.length} sensitive object(s) still in public bucket after move: ${remaining.join(', ')}`,
    );
    process.exit(1);
  }
  console.log('verified: public rx/ and receipt/ prefixes are empty');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
