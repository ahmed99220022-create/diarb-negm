// Adversarial privacy audit 2026-12-15 (local synthetic only).
// Probes the choke points: log redaction, audit-details redaction,
// push masking, CSV/XLSX formula neutralisation, guest ad shape.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  redactLogString,
  redactAuditDetails,
  redactForLog,
} from './observability';
import { maskPrivateForPush } from './push/push.module';
import { csvCell } from './finance/budget-export';
import { xlsxSafeText } from './xlsx';

const PHONE = '01012345678';

describe('privacy adversarial: log redaction shapes', () => {
  it('Arabic-Indic / Eastern digits phone', () => {
    expect(redactLogString('اتصل ٠١٠١٢٣٤٥٦٧٨ دلوقتي')).not.toContain(
      '٠١٠١٢٣٤٥٦٧٨',
    );
    expect(redactLogString('call ۰۱۰۱۲۳۴۵۶۷۸ now')).not.toContain(
      '۰۱۰۱۲۳۴۵۶۷۸',
    );
  });
  it('dotted / parenthesised / +20 dotted phone', () => {
    expect(redactLogString('0101.234.5678')).not.toContain('0101.234.5678');
    expect(redactLogString('(0101) 234 5678')).not.toContain('234 5678');
    expect(redactLogString('+20.101.234.5678')).not.toContain('101.234.5678');
  });
  it('bare national-id / bank-account digit runs (11-14)', () => {
    expect(redactLogString('الرقم القومي 29901011234567')).not.toContain(
      '29901011234567',
    );
    expect(redactLogString('account 12345678901 end')).not.toContain(
      '12345678901',
    );
  });
  it('JSON-quoted sensitive keys (stringified object in a log line)', () => {
    const line = JSON.stringify({
      password: 'hunter2secret',
      address: 'شارع الجمهورية 12',
      instapay: 'ahmed.synthetic',
      wallet: '12345678',
      nationalId: '29901011234567',
      deliveryCode: '482913',
      phone: PHONE,
      email: 'a@b.example',
    });
    const out = redactLogString(line, 2000);
    for (const leak of [
      'hunter2secret',
      'الجمهورية',
      'ahmed.synthetic',
      '12345678',
      '29901011234567',
      '482913',
      PHONE,
      'a@b.example',
    ]) {
      expect(out).not.toContain(leak);
    }
  });
  it('instapay handle + lowercase IBAN', () => {
    expect(redactLogString('حوّل على ahmed.synthetic@instapay')).not.toContain(
      'ahmed.synthetic',
    );
    expect(redactLogString('iban eg290001000123456789012345678')).not.toContain(
      'eg290001000123456789012345678',
    );
  });
  it('Arabic OTP labels, any digit system', () => {
    expect(redactLogString('كود التسليم 482913')).not.toContain('482913');
    expect(redactLogString('الكود هو ٤٨٢٩١٣')).not.toContain('٤٨٢٩١٣');
    expect(redactLogString('رمز 4829')).not.toContain('4829');
  });
  it('labelled coordinates', () => {
    const out = redactLogString('lat: 30.044420, lng: 31.235712');
    expect(out).not.toContain('30.044420');
    expect(out).not.toContain('31.235712');
  });
  it('keeps harmless diagnostics', () => {
    expect(
      redactLogString('order DN-12345 total 250.00 status paid'),
    ).toContain('DN-12345');
  });
});

describe('privacy adversarial: audit-details redaction', () => {
  it('masks delivery code / push endpoint / location / signature / receipt photo', () => {
    const out = redactAuditDetails({
      deliveryCode: '482913',
      endpoint: 'https://fcm.googleapis.com/fcm/send/CAPABILITY',
      p256dh: 'BKeyMaterialSynthetic',
      location: { lat: 30.04442, lng: 31.23571 },
      signature: 'sig-synthetic-value',
      receiptPhoto: 'https://example.invalid/private/receipt.jpg?sig=abc',
      amount: 250,
      method: 'instapay',
      orderNumber: 'DN-12345',
    }) as Record<string, unknown>;
    const s = JSON.stringify(out);
    for (const leak of [
      '482913',
      'CAPABILITY',
      'BKeyMaterialSynthetic',
      '30.04442',
      'sig-synthetic-value',
      'receipt.jpg',
    ]) {
      expect(s).not.toContain(leak);
    }
    expect(out.amount).toBe(250);
    expect(out.orderNumber).toBe('DN-12345');
  });
  it('redactForLog drops the same key families', () => {
    const out = redactForLog({
      deliveryCode: '482913',
      location: 'x',
      gps: 'y',
    }) as Record<string, unknown>;
    expect(out.deliveryCode).toBe('[redacted]');
  });
});

describe('privacy adversarial: push masking', () => {
  it('plain Arabic code labels', () => {
    expect(
      maskPrivateForPush('الكود 482913 — دخّله عند الاستلام'),
    ).not.toContain('482913');
    expect(maskPrivateForPush('رمز التأكيد: ٤٨٢٩')).not.toContain('٤٨٢٩');
    expect(maskPrivateForPush('كود: 482913')).not.toContain('482913');
  });
  it('labelled short wallet/account numbers', () => {
    expect(maskPrivateForPush('حوّل على المحفظة: 12345678')).not.toContain(
      '12345678',
    );
    expect(maskPrivateForPush('رقم الحساب 12345678')).not.toContain('12345678');
  });
  it('keeps order number, masks amount (coverage-mail P1-5)', () => {
    const out = maskPrivateForPush('طلب DN-12345 بقيمة 250 جنيه جاهز');
    expect(out).toContain('DN-12345');
    expect(out).not.toContain('250');
  });
});

describe('privacy adversarial: export formula neutralisation', () => {
  it('csv/xlsx cells with exotic leading whitespace', () => {
    for (const v of [
      '=2+2',
      '\n=2+2',
      '\uFEFF=2+2',
      '\u00A0=2+2',
      '\t+2+2',
      '@SUM(1)',
    ]) {
      expect(csvCell(v)).toContain("'");
      expect(xlsxSafeText(v)).toContain("'");
    }
    expect(csvCell('-147.00')).toBe('-147.00');
  });
  it('frontend failed-import CSV neutralises formula cells', () => {
    const html = readFileSync(
      join(__dirname, '../../frontend/index.html'),
      'utf8',
    );
    const fn = html.slice(html.indexOf('function prodImportDownloadFailed()'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('[=+\\-@|%]');
  });
});

describe('privacy adversarial: guest ad shape', () => {
  it('publicAd strips paid amount/status from the public shape', () => {
    const src = readFileSync(join(__dirname, 'ops/ops.module.ts'), 'utf8');
    const fn = src.slice(src.indexOf('function publicAd'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('paidAmount');
    expect(body).toContain('paymentStatus');
    expect(body).toContain('paidAt');
  });
});
