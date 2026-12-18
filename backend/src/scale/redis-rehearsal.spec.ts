// Redis rehearsal checks: OFF-by-default, fail-closed env audit,
// two-instance agreement, health probe against fakes (no real
// Redis — none is required or assumed), and the shell mirror in
// tools/redis-rehearsal.mjs exercised against a fake RESP server
// on loopback so the two implementations cannot drift silently.
import * as net from 'net';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  auditRedisRehearsalEnv,
  auditTwoInstanceRehearsal,
  checkRedisRehearsalHealth,
  parseRedisTarget,
  RehearsalHealthClient,
} from './redis-rehearsal';
import { RespValue } from './redis-resp';

const ON = {
  SCALE_REDIS_ENABLED: 'true',
  REDIS_URL: 'redis://127.0.0.1:16379/0',
  SCALE_SSE_REDIS: 'true',
  SCALE_RATE_LIMIT_REDIS: 'true',
  SCALE_QUEUE_ENABLED: 'true',
};

describe('redis rehearsal env audit (fail closed)', () => {
  it('empty env = shipped default: everything off, ok, no problems', () => {
    const r = auditRedisRehearsalEnv({});
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.effective).toEqual({
      redisEnabled: false,
      cacheEnabled: false,
      rateLimitRedis: false,
      sseRedis: false,
      queueEnabled: false,
      queueShared: false,
    });
    expect(r.target).toBeNull();
  });

  it('example config file ships OFF', () => {
    const text = fs.readFileSync(
      path.join(__dirname, '..', '..', '.env.redis-rehearsal.example'),
      'utf8',
    );
    for (const flag of [
      'SCALE_REDIS_ENABLED',
      'SCALE_CACHE_ENABLED',
      'SCALE_RATE_LIMIT_REDIS',
      'SCALE_SSE_REDIS',
      'SCALE_QUEUE_ENABLED',
    ]) {
      expect(text).toMatch(new RegExp(`^${flag}=false$`, 'm'));
    }
    expect(text).not.toMatch(/^REDIS_URL=/m);
  });

  it('orphan sub-flags are problems (prod refuses boot; local only warns)', () => {
    for (const sub of [
      'SCALE_CACHE_ENABLED',
      'SCALE_RATE_LIMIT_REDIS',
      'SCALE_SSE_REDIS',
    ]) {
      const r = auditRedisRehearsalEnv({ [sub]: 'true' });
      expect(r.ok).toBe(false);
      expect(r.problems.join(' ')).toMatch(new RegExp(sub));
      expect(r.effective.redisEnabled).toBe(false);
    }
  });

  it('master on without valid REDIS_URL fails; queue-on-redis-off fails', () => {
    expect(auditRedisRehearsalEnv({ SCALE_REDIS_ENABLED: 'true' }).ok).toBe(
      false,
    );
    expect(
      auditRedisRehearsalEnv({
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'http://127.0.0.1:6379',
      }).ok,
    ).toBe(false);
    const q = auditRedisRehearsalEnv({ SCALE_QUEUE_ENABLED: 'true' });
    expect(q.ok).toBe(false);
    expect(q.problems.join(' ')).toMatch(/in-process queue/);
  });

  it('remote target fails local rehearsal; plaintext remote always fails', () => {
    const remote = auditRedisRehearsalEnv({
      SCALE_REDIS_ENABLED: 'true',
      REDIS_URL: 'rediss://redis.example.com:6379/0',
    });
    expect(remote.ok).toBe(false);
    expect(remote.problems.join(' ')).toMatch(/not loopback/);
    const staging = auditRedisRehearsalEnv(
      {
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'rediss://redis.example.com:6379/0',
      },
      { allowRemote: true },
    );
    expect(staging.ok).toBe(true);
    const plaintext = auditRedisRehearsalEnv(
      {
        SCALE_REDIS_ENABLED: 'true',
        REDIS_URL: 'redis://redis.example.com:6379/0',
      },
      { allowRemote: true },
    );
    expect(plaintext.ok).toBe(false);
    expect(plaintext.problems.join(' ')).toMatch(/plaintext/);
  });

  it('loopback rehearsal env passes; credentials never surface', () => {
    const r = auditRedisRehearsalEnv({
      ...ON,
      REDIS_URL: 'redis://user:s3cret-value@127.0.0.1:16379/2',
    });
    expect(r.ok).toBe(true);
    expect(r.effective).toMatchObject({
      redisEnabled: true,
      sseRedis: true,
      rateLimitRedis: true,
      queueShared: true,
    });
    expect(JSON.stringify(r)).not.toContain('s3cret-value');
    expect(r.target?.redacted).toBe('redis://127.0.0.1:16379/2');
    expect(parseRedisTarget('redis://127.0.0.1:notaport')).toBeNull();
    expect(parseRedisTarget('')).toBeNull();
  });
});

describe('two-instance rehearsal agreement', () => {
  const a = { ...ON, PORT: '3101', INSTANCE_ID: 'rehearsal-a' };
  const b = { ...ON, PORT: '3102', INSTANCE_ID: 'rehearsal-b' };

  it('matching pair on own ports/ids passes', () => {
    const r = auditTwoInstanceRehearsal(a, b);
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
  });

  it('same port, same id, different target, mismatched flags all fail', () => {
    expect(auditTwoInstanceRehearsal(a, { ...b, PORT: '3101' }).ok).toBe(false);
    expect(
      auditTwoInstanceRehearsal(a, { ...b, INSTANCE_ID: 'rehearsal-a' }).ok,
    ).toBe(false);
    expect(
      auditTwoInstanceRehearsal(a, {
        ...b,
        REDIS_URL: 'redis://127.0.0.1:16380/0',
      }).problems.join(' '),
    ).toMatch(/different Redis targets/);
    expect(
      auditTwoInstanceRehearsal(a, {
        ...b,
        SCALE_SSE_REDIS: 'false',
      }).problems.join(' '),
    ).toMatch(/SCALE_SSE_REDIS differs/);
    expect(auditTwoInstanceRehearsal({}, {}).ok).toBe(false);
  });
});

describe('redis rehearsal health probe (fake client)', () => {
  const fake = (
    impl: Partial<RehearsalHealthClient>,
  ): RehearsalHealthClient => ({
    ping: () => Promise.resolve(true),
    command: (...args: Array<string | number>): Promise<RespValue> =>
      Promise.resolve(args[0] === 'GET' ? lastSet : 'OK'),
    close: () => undefined,
    ...impl,
  });
  let lastSet = '';
  const recording = (): RehearsalHealthClient =>
    fake({
      command: (...args: Array<string | number>): Promise<RespValue> => {
        if (args[0] === 'SET') {
          lastSet = String(args[2]);
          return Promise.resolve('OK');
        }
        if (args[0] === 'GET') return Promise.resolve(lastSet);
        return Promise.resolve(1);
      },
    });

  it('off by default: status off, ok, client never built', async () => {
    let built = false;
    const r = await checkRedisRehearsalHealth({}, () => {
      built = true;
      return recording();
    });
    expect(r).toMatchObject({ ok: true, status: 'off' });
    expect(built).toBe(false);
  });

  it('enabled + healthy fake: PING + roundtrip ok, target redacted', async () => {
    const r = await checkRedisRehearsalHealth(
      { ...ON, REDIS_URL: 'redis://user:s3cret-value@127.0.0.1:16379/0' },
      () => recording(),
    );
    expect(r).toMatchObject({
      ok: true,
      status: 'ok',
      target: 'redis://127.0.0.1:16379/0',
    });
    expect(JSON.stringify(r)).not.toContain('s3cret-value');
  });

  it('enabled + dead/misbehaving fake: down, fail closed, no throw', async () => {
    const dead = await checkRedisRehearsalHealth(ON, () =>
      fake({
        ping: () => {
          return Promise.reject(
            new Error('connect redis://user:s3cret-value@127.0.0.1 refused'),
          );
        },
      }),
    );
    expect(dead).toMatchObject({ ok: false, status: 'down' });
    expect(JSON.stringify(dead)).not.toContain('s3cret-value');
    const wrong = await checkRedisRehearsalHealth(ON, () =>
      fake({
        command: (...args: Array<string | number>): Promise<RespValue> =>
          Promise.resolve(args[0] === 'GET' ? 'someone-elses-value' : 'OK'),
      }),
    );
    expect(wrong).toMatchObject({ ok: false, status: 'down' });
  });
});

describe('tools/redis-rehearsal.mjs mirror', () => {
  const script = path.join(
    __dirname,
    '..',
    '..',
    '..',
    'tools',
    'redis-rehearsal.mjs',
  );
  const run = (
    args: string[],
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [script, ...args],
        { env: { PATH: process.env.PATH, ...env } },
        (err, stdout, stderr) =>
          resolve({
            code: err
              ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1)
              : 0,
            out: `${stdout}${stderr}`,
          }),
      );
    });

  it('no args = OFF status, exit 0; orphan env fails closed', async () => {
    const bare = await run([]);
    expect(bare.code).toBe(0);
    expect(bare.out).toMatch(/OFF by default/);
    const orphan = await run(['--check-env'], { SCALE_SSE_REDIS: 'true' });
    expect(orphan.code).toBe(1);
    expect(orphan.out).toMatch(/orphan sub-flag/);
    const example = await run(['--print-example']);
    expect(example.out).toMatch(/^SCALE_REDIS_ENABLED=false$/m);
  });

  it('--ping against a fake RESP server (no real Redis) roundtrips', async () => {
    const store = new Map<string, string>();
    const server = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (;;) {
          // Parse one RESP array command; rehearsal commands are tiny.
          const lines = buf.split('\r\n');
          if (!lines[0]?.startsWith('*')) return;
          const n = Number(lines[0].slice(1));
          if (lines.length < 1 + n * 2) return;
          const args: string[] = [];
          for (let i = 0; i < n; i++) args.push(lines[2 + i * 2]);
          buf = lines.slice(1 + n * 2).join('\r\n');
          const [cmd, k, v] = args;
          if (cmd === 'PING') sock.write('+PONG\r\n');
          else if (cmd === 'SET') {
            store.set(k, v);
            sock.write('+OK\r\n');
          } else if (cmd === 'GET') {
            const val = store.get(k) ?? '';
            sock.write(`$${Buffer.byteLength(val)}\r\n${val}\r\n`);
          } else if (cmd === 'DEL') {
            store.delete(k);
            sock.write(':1\r\n');
          } else sock.write('-ERR unknown\r\n');
        }
      });
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const port = (server.address() as net.AddressInfo).port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-redis-rehearsal-'));
    const envFile = path.join(dir, 'env-a');
    fs.writeFileSync(
      envFile,
      [
        'PORT=3101',
        'INSTANCE_ID=rehearsal-a',
        'SCALE_REDIS_ENABLED=true',
        'SCALE_SSE_REDIS=true',
        `REDIS_URL=redis://127.0.0.1:${port}/0`,
        '',
      ].join('\n'),
    );
    try {
      const ping = await run(['--ping', envFile]);
      expect(ping.code).toBe(0);
      expect(ping.out).toMatch(/roundtrip ok/);
      expect(store.size).toBe(0); // probe key cleaned up
      const pair = await run(['--check-pair', envFile, envFile]);
      expect(pair.code).toBe(1); // same PORT/INSTANCE_ID
      expect(pair.out).toMatch(/distinct/);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--ping refuses remote and off states without connecting', async () => {
    const remote = await run(['--ping'], {
      SCALE_REDIS_ENABLED: 'true',
      REDIS_URL: 'rediss://redis.example.com:6379/0',
    });
    expect(remote.code).toBe(1);
    const off = await run(['--ping'], {});
    expect(off.code).toBe(1);
    expect(off.out).toMatch(/Redis off/);
  });
});
