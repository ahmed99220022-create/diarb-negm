// Broadcast V1/V4/V12 (2026-12-23) — synthetic regression only.
// V1 duplicate recipient inside one page must get one bell + one push.
// V4 same explicit idempotency key with different content must 409,
//    never silently suppress (or partially send the new content).
// V12 missing ds.query must fail closed (log + 503), never legacy-send.
import { AdminService } from './admin/admin.module';

type Row = Record<string, unknown>;

function svc(opts: {
  recipients: string[];
  existing?: Row[];
  noQuery?: boolean;
}) {
  const saved: Row[] = [];
  const pushes: string[] = [];
  const repo = {
    create: (x: Row) => x,
    save: (rows: Row[]) => {
      saved.push(...rows);
      return Promise.resolve(rows);
    },
  };
  const service = Object.create(AdminService.prototype) as Record<
    string,
    unknown
  >;
  let page = 0;
  service.users = {
    find: () =>
      Promise.resolve(
        page++ === 0 ? opts.recipients.map((id) => ({ id })) : [],
      ),
  };
  const ds: Record<string, unknown> = { getRepository: () => repo };
  if (!opts.noQuery) {
    ds.query = (sql: string) => {
      if (sql.includes('audit_log'))
        return Promise.resolve([{ h: '0', d: '0' }]);
      if (sql.includes('broadcastKey'))
        return Promise.resolve(opts.existing ?? []);
      return Promise.resolve([]);
    };
  }
  service.ds = ds;
  service.audit = {
    create: (x: unknown) => x,
    save: (x: unknown) => Promise.resolve(x),
  };
  service.push = {
    sendToUser: (id: string) => {
      pushes.push(id);
      return Promise.resolve();
    },
  };
  return { service: service as unknown as AdminService, saved, pushes };
}

const dto = {
  titleAr: 'إعلان مهم',
  bodyAr: 'نص الإعلان',
  audience: 'customers' as const,
  idempotencyKey: 'compose-1',
};
const owner = { id: 'owner' } as never;

describe('broadcast V1 duplicate recipient in page', () => {
  it('u1,u1,u2 -> one bell + one push each, sent=2', async () => {
    const { service, saved, pushes } = svc({
      recipients: ['u1', 'u1', 'u2'],
    });
    const r = await service.broadcast(dto, owner);
    expect(r.sent).toBe(2);
    expect(saved.map((x) => x.userId)).toEqual(['u1', 'u2']);
    expect(pushes).toEqual(['u1', 'u2']);
  });
});

describe('broadcast V4 explicit key + different content', () => {
  it('fingerprint mismatch -> 409, nothing saved/pushed', async () => {
    const { service, saved, pushes } = svc({
      recipients: ['u1', 'u2'],
      existing: [
        {
          userId: 'u1',
          titleAr: 'قديم',
          bodyAr: 'نص قديم',
          fingerprint: 'deadbeefdeadbeefdeadbeefdeadbeef',
          audience: 'customers',
        },
      ],
    });
    await expect(service.broadcast(dto, owner)).rejects.toMatchObject({
      status: 409,
    });
    expect(saved).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it('legacy row (no fingerprint) with different body -> 409', async () => {
    const { service, saved, pushes } = svc({
      recipients: ['u1', 'u2'],
      existing: [
        {
          userId: 'u1',
          titleAr: dto.titleAr,
          bodyAr: 'نص مختلف تمامًا',
          fingerprint: null,
          audience: 'customers',
        },
      ],
    });
    await expect(service.broadcast(dto, owner)).rejects.toMatchObject({
      status: 409,
    });
    expect(saved).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it('same content resume still sends only to the missing recipient', async () => {
    // First send captures the stored fingerprint; resume replays it.
    const first = svc({ recipients: ['u1'] });
    await first.service.broadcast(dto, owner);
    const fp = (first.saved[0].data as Row).broadcastFingerprint;
    expect(typeof fp).toBe('string');
    const { service, saved, pushes } = svc({
      recipients: ['u1', 'u2'],
      existing: [
        {
          userId: 'u1',
          titleAr: first.saved[0].titleAr,
          bodyAr: first.saved[0].bodyAr,
          fingerprint: fp,
          audience: 'customers',
        },
      ],
    });
    const r = await service.broadcast(dto, owner);
    expect(r.sent).toBe(1);
    expect(saved.map((x) => x.userId)).toEqual(['u2']);
    expect(pushes).toEqual(['u2']);
  });

  it('legacy row with identical title/body/audience resumes fine', async () => {
    const first = svc({ recipients: ['u1'] });
    await first.service.broadcast(dto, owner);
    const { service, saved } = svc({
      recipients: ['u1', 'u2'],
      existing: [
        {
          userId: 'u1',
          titleAr: first.saved[0].titleAr,
          bodyAr: first.saved[0].bodyAr,
          fingerprint: null,
          audience: 'customers',
        },
      ],
    });
    const r = await service.broadcast(dto, owner);
    expect(r.sent).toBe(1);
    expect(saved.map((x) => x.userId)).toEqual(['u2']);
  });
});

describe('broadcast V12 missing ds.query fails closed', () => {
  it('explicit key: 503 + log, nothing saved/pushed', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { service, saved, pushes } = svc({
        recipients: ['u1', 'u2'],
        noQuery: true,
      });
      await expect(service.broadcast(dto, owner)).rejects.toMatchObject({
        status: 503,
      });
      expect(saved).toEqual([]);
      expect(pushes).toEqual([]);
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  it('no key: also fail-closed, no legacy send', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { service, saved, pushes } = svc({
        recipients: ['u1'],
        noQuery: true,
      });
      const { idempotencyKey: _k, ...noKey } = dto;
      void _k; // omitted on purpose: broadcast without idempotency key
      await expect(service.broadcast(noKey, owner)).rejects.toMatchObject({
        status: 503,
      });
      expect(saved).toEqual([]);
      expect(pushes).toEqual([]);
    } finally {
      err.mockRestore();
    }
  });
});
