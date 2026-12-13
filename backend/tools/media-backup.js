#!/usr/bin/env node
'use strict';
/**
 * Bucket (media) backup / restore / reconcile + DB-backup offsite
 * export. Launch-gate tooling — see docs/offsite-media-backup.md.
 *
 * DRY-RUN BY DEFAULT: every writing command only plans and reports
 * until --execute is passed. The S3 destination additionally needs
 * BACKUP_OFFSITE_ENABLED=true + the BACKUP_OFFSITE_* env vars
 * (disabled by default; secret values are never printed).
 *
 *   node tools/media-backup.js synthetic-test
 *   node tools/media-backup.js backup  --source supabase|dir:<path>
 *        --dest dir:<path>|s3 --prefix <p> [--buckets a,b]
 *        [--db-backup-file <file>] [--execute]
 *   node tools/media-backup.js restore --source dir:<path>|s3
 *        --target supabase|dir:<path> --prefix <p> [--force] [--execute]
 *   node tools/media-backup.js reconcile --source dir:<path>|s3
 *        --target supabase|dir:<path> --prefix <p>
 *   node tools/media-backup.js export-db --file <backup.json.gz>
 *        --dest dir:<path>|s3 --prefix <p> [--sha256 <hex>] [--execute]
 *
 * Exit codes: 0 ok · 1 missing/corrupt/conflict found · 2 usage/config.
 * Reports are JSON on stdout and NAME every missing/corrupt object.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  DEFAULT_BUCKETS, parseOffsiteConfig, parseSupabaseStorageConfig,
  S3OffsiteStore, LocalDirOffsiteStore,
  LocalDirBucketStore, SupabaseBucketStore,
  backupBuckets, exportBackupFile, restoreBuckets, reconcileBuckets,
  parseMediaManifest, manifestKey, sha256Hex,
} = require('./lib/offsite-media');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > -1) args[a.slice(2, eq)] = a.slice(eq + 1);
      else if (['execute', 'force'].includes(a.slice(2))) args[a.slice(2)] = true;
      else args[a.slice(2)] = argv[++i];
    } else args._.push(a);
  }
  return args;
}

function usageError(msg) {
  console.error(`error: ${msg}`);
  console.error('usage: media-backup.js synthetic-test | backup | restore | reconcile | export-db (see header / docs/offsite-media-backup.md)');
  process.exit(2);
}

function offsiteStore(spec) {
  if (!spec) usageError('missing --dest/--source (dir:<path> or s3)');
  if (spec === 's3') {
    const config = parseOffsiteConfig(process.env);
    if (!config.enabled) {
      usageError('S3 destination is disabled: set BACKUP_OFFSITE_ENABLED=true and the BACKUP_OFFSITE_* env vars (see docs/offsite-media-backup.md)');
    }
    return new S3OffsiteStore(config);
  }
  if (spec.startsWith('dir:')) return new LocalDirOffsiteStore(spec.slice(4));
  usageError(`unknown offsite spec: ${spec} (expected dir:<path> or s3)`);
  return null;
}

function bucketStore(spec) {
  if (!spec) usageError('missing bucket store spec (supabase or dir:<path>)');
  if (spec === 'supabase') {
    return new SupabaseBucketStore(parseSupabaseStorageConfig(process.env));
  }
  if (spec.startsWith('dir:')) return new LocalDirBucketStore(spec.slice(4));
  usageError(`unknown bucket spec: ${spec} (expected supabase or dir:<path>)`);
  return null;
}

function requirePrefix(args) {
  if (!args.prefix) usageError('missing --prefix <export-prefix> (e.g. diarb-negm/2026-12-13-nightly)');
  return args.prefix;
}

function print(obj) { console.log(JSON.stringify(obj, null, 2)); }

/** End-to-end proof on synthetic data in temp dirs: backup
 *  (dry-run writes nothing, then execute), damage the target
 *  (delete one object, corrupt another), reconcile NAMES both,
 *  restore dry-run changes nothing, restore --force repairs,
 *  final reconcile is clean. No network, no env, no real data. */
async function syntheticTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diarb-media-synthetic-'));
  const steps = [];
  const check = (name, cond, detail = '') => {
    steps.push({ step: name, ok: !!cond, ...(detail ? { detail } : {}) });
    if (!cond) throw new Error(`synthetic-test failed at ${name} ${detail}`);
  };
  try {
    const srcDir = path.join(root, 'source-buckets');
    const destDir = path.join(root, 'offsite');
    const targetDir = path.join(root, 'target-buckets');
    const seed = {
      'photos/product/u1/a.jpg': Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 5]),
      'photos/vendor/u2/logo.png': Buffer.from('fake-png-bytes-logo'),
      'photos-private/receipt/u1/r1.jpg': Buffer.from('receipt-bytes-0123456789'),
      'photos-private/document/u3/id.webp': Buffer.from('document-bytes-abcdef'),
    };
    for (const [rel, body] of Object.entries(seed)) {
      const file = path.join(srcDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
    const source = new LocalDirBucketStore(srcDir);
    const dest = new LocalDirOffsiteStore(destDir);
    const target = new LocalDirBucketStore(targetDir);
    const prefix = 'synthetic/run-1';

    const dry = await backupBuckets({ source, dest, prefix, dryRun: true });
    check('backup dry-run plans 4 objects + manifest', dry.planned_keys.length === 5);
    check('backup dry-run writes nothing', !fs.existsSync(destDir)
      || (await dest.listObjects(prefix)).length === 0);
    check('manifest carries per-object size+sha256',
      dry.manifest.objects.every((o) => o.size_bytes > 0 && /^[0-9a-f]{64}$/.test(o.sha256)));

    const done = await backupBuckets({ source, dest, prefix, dryRun: false });
    check('backup execute writes objects + manifest last',
      done.written_keys.length === 5
      && done.written_keys[done.written_keys.length - 1] === manifestKey(prefix));

    // Damage: restore into target, then delete one + corrupt one.
    const first = await restoreBuckets({ source: dest, target, prefix, dryRun: false });
    check('initial restore ok', first.ok && first.restored.length === 4);
    fs.rmSync(path.join(targetDir, 'photos', 'vendor', 'u2', 'logo.png'));
    const corruptFile = path.join(targetDir, 'photos-private', 'receipt', 'u1', 'r1.jpg');
    const bytes = fs.readFileSync(corruptFile);
    bytes[0] = bytes[0] ^ 0xff; // same size, different bytes
    fs.writeFileSync(corruptFile, bytes);

    const rec = await reconcileBuckets({ manifest: done.manifest, target });
    check('reconcile names the missing object',
      rec.missing.length === 1 && rec.missing[0] === 'photos/vendor/u2/logo.png');
    check('reconcile names the corrupt object',
      rec.corrupt.length === 1
      && rec.corrupt[0].object === 'photos-private/receipt/u1/r1.jpg'
      && rec.corrupt[0].reason === 'sha256-mismatch');
    check('reconcile verdict not ok', rec.ok === false);

    const dryRestore = await restoreBuckets({ source: dest, target, prefix, dryRun: true, force: true });
    check('restore dry-run plans repairs, writes nothing',
      dryRestore.planned.length === 2
      && !fs.existsSync(path.join(targetDir, 'photos', 'vendor', 'u2', 'logo.png')));

    const noForce = await restoreBuckets({ source: dest, target, prefix, dryRun: false, force: false });
    check('restore without --force refuses to overwrite corrupt object',
      noForce.conflicts.length === 1
      && noForce.conflicts[0].object === 'photos-private/receipt/u1/r1.jpg');

    const repaired = await restoreBuckets({ source: dest, target, prefix, dryRun: false, force: true });
    check('restore --force repairs and reconciles clean',
      repaired.ok && repaired.reconciliation && repaired.reconciliation.ok);

    // DB backup file export alongside media.
    const dbBody = Buffer.from('synthetic-db-backup-gzip-bytes');
    const exported = await exportBackupFile({
      dest, prefix, fileName: 'diarb-negm-backup-nightly-synthetic.json.gz',
      body: dbBody, expectedSha256: sha256Hex(dbBody), dryRun: false,
    });
    check('db backup export + sidecar written',
      exported.written_keys.length === 2
      && (await dest.getObject(exported.sidecar_key)) !== null);

    print({ synthetic_test: 'ok', steps, manifest_sha256: done.manifest_sha256 });
    return 0;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const dryRun = !args.execute;
  try {
    if (command === 'synthetic-test') {
      process.exitCode = await syntheticTest();
      return;
    }
    if (command === 'backup') {
      const prefix = requirePrefix(args);
      const buckets = args.buckets ? args.buckets.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_BUCKETS;
      if (args.source === 'supabase') {
        console.error('note: hashing every object downloads it once (Supabase egress) — dry-run included. Schedule, do not loop.');
      }
      const result = await backupBuckets({
        source: bucketStore(args.source), dest: offsiteStore(args.dest),
        prefix, buckets, dryRun,
      });
      let dbExport = null;
      if (args['db-backup-file']) {
        const body = fs.readFileSync(args['db-backup-file']);
        dbExport = await exportBackupFile({
          dest: offsiteStore(args.dest), prefix,
          fileName: path.basename(args['db-backup-file']),
          body, expectedSha256: args.sha256 || null, dryRun,
        });
      }
      const { manifest, ...summary } = result;
      print({ command, ...summary, db_export: dbExport });
      return;
    }
    if (command === 'restore') {
      const prefix = requirePrefix(args);
      const result = await restoreBuckets({
        source: offsiteStore(args.source), target: bucketStore(args.target),
        prefix, dryRun, force: !!args.force,
      });
      print({ command, ...result });
      process.exitCode = result.ok ? 0 : 1;
      return;
    }
    if (command === 'reconcile') {
      const prefix = requirePrefix(args);
      const source = offsiteStore(args.source);
      const manifestObj = await source.getObject(manifestKey(prefix));
      if (!manifestObj) usageError(`no media manifest at ${manifestKey(prefix)}`);
      const manifest = parseMediaManifest(manifestObj.body);
      const result = await reconcileBuckets({
        manifest, target: bucketStore(args.target),
      });
      print({ command, prefix, manifest_sha256: manifest.manifest_sha256, ...result });
      process.exitCode = result.ok ? 0 : 1;
      return;
    }
    if (command === 'export-db') {
      const prefix = requirePrefix(args);
      if (!args.file) usageError('missing --file <backup.json.gz>');
      const body = fs.readFileSync(args.file);
      const result = await exportBackupFile({
        dest: offsiteStore(args.dest), prefix,
        fileName: path.basename(args.file),
        body, expectedSha256: args.sha256 || null, dryRun,
      });
      print({ command, ...result });
      return;
    }
    usageError(`unknown command: ${command || '(none)'}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exitCode = 2;
  }
}

if (require.main === module) main();
