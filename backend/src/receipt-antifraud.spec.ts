// S4 + S4b — unit tests for the pure receipt anti-fraud helpers.
// No DB, no network (except the fetch guard tests, which stub fetch).
import {
  normalizeReceiptRef,
  extractReceiptReference,
  extractReceiptPayee,
  normalizePersonName,
  initialsOf,
  namesMatch,
  escalationDeadline,
  isReceiptEscalated,
  sha256Hex,
  fetchReceiptPhotoBytes,
  RECEIPT_ESCALATION_HOURS,
  isValidReceiptRef,
  isPrivateOrReservedIp,
} from './receipt-antifraud';

describe('normalizeReceiptRef', () => {
  it('trims and strips spaces/dashes/dots, uppercases', () => {
    expect(normalizeReceiptRef(' 123-456 ')).toBe('123456');
    expect(normalizeReceiptRef('123 456 789')).toBe('123456789');
    expect(normalizeReceiptRef('txn-abc.123')).toBe('TXNABC123');
    expect(normalizeReceiptRef('١٢٣٤٥٦')).toBe('123456');
  });
  it('folds every Unicode digit script + format chars (finance-deep H2)', () => {
    // Extended Arabic-Indic (Persian/Urdu), fullwidth, Devanagari,
    // mathematical bold (NFKC), zero-width split, #-separated: the
    // same reference re-typed in another script is ONE reference.
    expect(normalizeReceiptRef('۱۲۳۴۵۶۷۸۹')).toBe('123456789');
    expect(normalizeReceiptRef('１２３４５６７８９')).toBe('123456789');
    expect(normalizeReceiptRef('१२३४५६')).toBe('123456');
    expect(normalizeReceiptRef('𝟏𝟐𝟑𝟒𝟓𝟔')).toBe('123456');
    expect(normalizeReceiptRef('123​456')).toBe('123456');
    expect(normalizeReceiptRef('#123/456:789')).toBe('123456789');
    expect(normalizeReceiptRef('txn-۱۲۳')).toBe('TXN123');
  });
  it('returns null for empty input', () => {
    expect(normalizeReceiptRef('')).toBeNull();
    expect(normalizeReceiptRef('   ')).toBeNull();
    expect(normalizeReceiptRef(null)).toBeNull();
    expect(normalizeReceiptRef(undefined)).toBeNull();
  });
  it('returns null for a reference that strips to nothing (F32-MIG-1)', () => {
    // A number made only of stripped characters must normalise to NULL,
    // not '' — the S4 SQL backfill uses NULLIF(..., '') for exactly this,
    // so the two must agree or two such rows collide on (method, '').
    expect(normalizeReceiptRef(' - . ')).toBeNull();
    expect(normalizeReceiptRef('_.--')).toBeNull();
    expect(normalizeReceiptRef('–—')).toBeNull();
  });
  it('the fraud variants collide: spaced, dashed, plain', () => {
    const a = normalizeReceiptRef('123 456 789');
    const b = normalizeReceiptRef('123-456-789');
    const c = normalizeReceiptRef('123456789');
    expect(a).toBe(b);
    expect(b).toBe(c);
  });
});

describe('extractReceiptReference', () => {
  it('finds the number after an Arabic label', () => {
    expect(
      extractReceiptReference('رقم العملية: 1234567890\nالمبلغ: 150 جنيه'),
    ).toBe('1234567890');
    expect(
      extractReceiptReference('تم التحويل بنجاح\nرقم التحويل 987654321'),
    ).toBe('987654321');
    expect(extractReceiptReference('رقم المرجع: TXN-2026-1188')).toBe(
      'TXN20261188',
    );
  });
  it('finds the number after an English label', () => {
    expect(extractReceiptReference('Transaction ID: 555666777')).toBe(
      '555666777',
    );
    expect(extractReceiptReference('Reference No. 1122334455')).toBe(
      '1122334455',
    );
  });
  it('falls back to the longest digit run, skipping mobiles', () => {
    expect(
      extractReceiptReference('إلى 01012345678\nالمبلغ 150\n12345678901'),
    ).toBe('12345678901');
    expect(extractReceiptReference('01012345678 فقط')).toBeNull();
  });
  it('returns null when there is no number', () => {
    expect(extractReceiptReference('تم التحويل بنجاح شكرًا')).toBeNull();
    expect(extractReceiptReference('')).toBeNull();
  });
});

describe('extractReceiptPayee', () => {
  it('finds an Arabic recipient name + wallet number', () => {
    const p = extractReceiptPayee(
      'تم التحويل إلى محمد أحمد\nرقم المستلم: 01012345678',
    );
    expect(p?.name).toContain('محمد');
    expect(p?.number).toBe('01012345678');
  });
  it('finds an InstaPay handle', () => {
    const p = extractReceiptPayee('To: ahmed.nagah@instapay\nAmount 150');
    expect(p?.number).toBe('ahmed.nagah@instapay');
  });
  it('returns null when nothing payee-like is present', () => {
    expect(extractReceiptPayee('تم التحويل بنجاح')).toBeNull();
  });
});

describe('normalizePersonName / initialsOf / namesMatch', () => {
  it('normalises alef/teh/yeh + tashkeel + case', () => {
    expect(normalizePersonName('أحمَد')).toBe('احمد');
    expect(normalizePersonName('فاطمة')).toBe('فاطمه');
    expect(normalizePersonName('  Ahmed  Mohamed ')).toBe('ahmed mohamed');
  });
  it('initials: Arabic name → Latin initials (Ahmed’s live example)', () => {
    expect(initialsOf('محمد أحمد علي حسن')).toBe('MAAH');
    expect(initialsOf('M A A H')).toBe('MAAH');
    expect(initialsOf('M.A.A.H')).toBe('MAAH');
    expect(initialsOf('MAAH')).toBe('MAAH');
  });
  it('namesMatch: registered Arabic vs OCR English initials = MATCH', () => {
    expect(namesMatch('محمد أحمد علي حسن', 'M A A H')).toBe(true);
    expect(namesMatch('محمد أحمد علي حسن', 'MAAH')).toBe(true);
    expect(namesMatch('محمد أحمد علي حسن', 'M A')).toBe(true); // partial: first 2 of 4
  });
  it('namesMatch: unrelated initials = NO match', () => {
    expect(namesMatch('محمد أحمد علي حسن', 'K S')).toBe(false);
    expect(namesMatch('أحمد محمد', 'خالد علي')).toBe(false);
  });
  it('namesMatch: partial first/last name + common-name transliteration', () => {
    expect(namesMatch('محمد أحمد علي حسن', 'Mohamed')).toBe(true);
    expect(namesMatch('أحمد محمد', 'AHMED MOHAMED')).toBe(true);
    expect(namesMatch('أحمد محمد', 'A. Mohamed')).toBe(true);
    expect(namesMatch('منى عبد الله', 'Mona Abdallah')).toBe(true);
  });
});

describe('escalation math', () => {
  it('deadline is submittedAt + RECEIPT_ESCALATION_HOURS', () => {
    expect(RECEIPT_ESCALATION_HOURS).toBe(1);
    const submitted = new Date('2026-12-07T20:00:00Z');
    expect(escalationDeadline(submitted).toISOString()).toBe(
      '2026-12-07T21:00:00.000Z',
    );
  });
  it('escalated only after the deadline', () => {
    const submitted = new Date('2026-12-07T20:00:00Z');
    expect(
      isReceiptEscalated(submitted, new Date('2026-12-07T20:59:59Z')),
    ).toBe(false);
    expect(
      isReceiptEscalated(submitted, new Date('2026-12-07T21:00:00Z')),
    ).toBe(true);
    expect(
      isReceiptEscalated(submitted, new Date('2026-12-07T23:00:00Z')),
    ).toBe(true);
  });
});

describe('sha256Hex', () => {
  it('hashes deterministically; different bytes differ', () => {
    const a = sha256Hex(Buffer.from('receipt-bytes-1'));
    expect(a).toBe(sha256Hex(Buffer.from('receipt-bytes-1')));
    expect(a).toHaveLength(64);
    expect(a).not.toBe(sha256Hex(Buffer.from('receipt-bytes-2')));
  });
});

describe('fetchReceiptPhotoBytes (SSRF guards)', () => {
  const okFetch = () =>
    Promise.resolve({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: () =>
        Promise.resolve(new TextEncoder().encode('fake-image-bytes').buffer),
    } as unknown as Response);
  it('refuses non-http(s) URLs', async () => {
    await expect(
      fetchReceiptPhotoBytes('ftp://example.com/x.jpg', okFetch),
    ).resolves.toBeNull();
    await expect(
      fetchReceiptPhotoBytes('file:///etc/passwd', okFetch),
    ).resolves.toBeNull();
  });
  it('refuses loopback/private IPs outside tests', async () => {
    const prev = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_LOOPBACK_RECEIPT_PHOTOS;
    process.env.NODE_ENV = 'production';
    delete process.env.ALLOW_LOOPBACK_RECEIPT_PHOTOS;
    await expect(
      fetchReceiptPhotoBytes('http://127.0.0.1:9999/x.jpg', okFetch),
    ).resolves.toBeNull();
    await expect(
      fetchReceiptPhotoBytes('http://10.0.0.5/x.jpg', okFetch),
    ).resolves.toBeNull();
    await expect(
      fetchReceiptPhotoBytes('http://192.168.1.1/x.jpg', okFetch),
    ).resolves.toBeNull();
    process.env.NODE_ENV = prev;
    if (prevAllow !== undefined)
      process.env.ALLOW_LOOPBACK_RECEIPT_PHOTOS = prevAllow;
  });
  it('returns null when the fetch fails', async () => {
    const failing = () => {
      return Promise.reject(new Error('boom'));
    };
    await expect(
      fetchReceiptPhotoBytes('https://example.com/x.jpg', failing as never),
    ).resolves.toBeNull();
  });
});

describe('finance audit: receipt reference validity + SSRF ranges', () => {
  it('rejects punctuation-only and short references (dedup bypass)', () => {
    for (const bad of [
      '---',
      '- . -',
      '12345',
      'AB12',
      '',
      null,
      undefined,
      '!!!!!!',
      '١٢٣٤٥',
    ]) {
      expect(isValidReceiptRef(bad as never)).toBe(false);
    }
  });
  it('accepts real-shaped references', () => {
    for (const ok of [
      '123456789',
      'TXN-2026-1188',
      '١٢٣٤٥٦٧٨٩',
      '123/456789',
    ]) {
      expect(isValidReceiptRef(ok)).toBe(true);
    }
  });
  it('blocks CGNAT, 0/8, mapped IPv6 and reserved ranges', () => {
    for (const ip of [
      '100.64.0.1',
      '0.0.0.0',
      '0.1.2.3',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.5',
      '198.18.0.1',
      '240.0.0.1',
      '::',
      'ff02::1',
    ]) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    }
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('::ffff:8.8.8.8')).toBe(false);
  });
  it('streaming cap: an endless/oversized body is cut, not buffered whole', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulls = 0;
    const body = {
      getReader: () => ({
        read: () => {
          pulls++;
          return Promise.resolve({ done: false, value: chunk });
        },
        cancel: () => Promise.resolve(undefined),
      }),
    };
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        headers: { get: () => null },
        body,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      } as unknown as Response);
    await expect(
      fetchReceiptPhotoBytes('https://8.8.8.8/x.jpg', fetchFn as never),
    ).resolves.toBeNull();
    expect(pulls).toBeLessThanOrEqual(7); // stopped at the 5MB cap
  });
  it('rejects non-image content types', async () => {
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        headers: {
          get: (h: string) => (h === 'content-type' ? 'text/html' : null),
        },
        arrayBuffer: () =>
          Promise.resolve(new TextEncoder().encode('<html>').buffer),
      } as unknown as Response);
    await expect(
      fetchReceiptPhotoBytes('https://8.8.8.8/x.jpg', fetchFn as never),
    ).resolves.toBeNull();
  });
});
