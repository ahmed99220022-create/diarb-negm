// F32 delivery (restored 2026-12-10) — automatic rating prompt,
// frontend pins. The OTP + live-tracking parts of the original slice
// were reimplemented in main by later rounds (courier job card +
// customer confirm-code; live position via /deliveries/my-orders +
// Google Maps link per D-09) — only the rating prompt was missing.
// These pins keep the prompt wired to the server contract:
// GET /reviews/prompt?orderId=… then POST /reviews with
// {vendorId, promptOrderId} (orderId alone stays the courier review).
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

describe('F32 delivery rating prompt (frontend)', () => {
  it('delivered non-open orders show the rate-the-business button', () => {
    expect(HTML).toContain(
      "!o.isOpenRequest && o.status==='delivered' && o.serverId",
    );
    expect(HTML).toContain('openOrderReviewPrompt');
    expect(HTML).toContain('★ قيّم النشاط');
  });

  it('opening the prompt asks the server first (once per order)', () => {
    expect(HTML).toContain("apiGet('/reviews/prompt?orderId='");
    expect(HTML).toContain('alreadyReviewedForOrder');
  });

  it('submit sends vendorId + promptOrderId (never bare orderId)', () => {
    expect(HTML).toContain('promptOrderId: o.serverId');
    expect(HTML).toContain('submitOrderReviewPrompt');
  });

  it('the courier review path is untouched (orderId = open request)', () => {
    expect(HTML).toContain("apiPost('/reviews', {orderId: o.serverId");
  });
});
