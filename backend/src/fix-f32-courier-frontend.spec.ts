// Finish-32 COURIER-DEEP — static pins for the FRONTEND-only fixes
// in this slice. The courier panel lives in the single-file frontend,
// which the HTTP suites cannot exercise — so the guards are pinned
// here by source inspection, and the behaviour itself is verified by
// the fix-f32-courier e2e spec (API side) + the live re-check.
//
// F32-1 «مستحقات اليوم»: the wallet stat card's value sums TODAY's
// delivered tasks only, but its subtitle counted ALL delivered tasks
// ever (done.length) — after deliveries on earlier days it read e.g.
// «15 ج.م — من 4 توصيلة مكتملة». The live W3 panel now counts today's
// delivered tasks (doneToday) in both places. The LEGACY local-state
// panel (demo view only) is intentionally untouched.
// F32-2 «مهامي»: the filter tabs offered a «مرفوضة» tab, but the
// DeliveryStatus enum has no 'rejected' state — a rejected task goes
// back to the pool with courierId null, so the tab could only ever
// show 0. The dead tab is removed (all / active / done remain).
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function liveCourierPanel(): string {
  // The live W3 server-backed override: the `renderCourier =
  // function(){` assignment that starts at column 0 (line ~23992).
  // Two decoys exist: the LEGACY panel's comment (line ~5373, inside
  // a comment) and an indented re-assignment (line ~38163) — neither
  // starts at column 0, so the ^ anchor skips both.
  const m = HTML.match(/^renderCourier = function\(\)\{/m);
  expect(m).not.toBeNull();
  const start = m!.index!;
  const end = HTML.indexOf('function w3CourierTaskActions', start);
  expect(end).toBeGreaterThan(start);
  const panel = HTML.slice(start, end);
  expect(panel).toContain('مهام في المجمّع');
  return panel;
}

describe('F32 courier-deep — frontend pins (earnings card + my-tasks filter)', () => {
  it("F32-1: the live panel counts TODAY's delivered tasks in the «مستحقات اليوم» subtitle", () => {
    const panel = liveCourierPanel();
    expect(panel).toContain('var doneToday = done.filter');
    expect(panel).toContain('var earnedToday = dnDashSum(doneToday');
    expect(panel).toContain("'من '+doneToday.length+' توصيلة مكتملة'");
    expect(panel).not.toContain("'من '+done.length+' توصيلة مكتملة'");
    // The lifetime count keeps its own card («توصيلات مكتملة»).
    expect(panel).toContain(
      "statCard('check','توصيلات مكتملة', _mineErr ? null : done.length, 'في سجلك')",
    );
  });

  it('F32-1: the legacy demo panel is untouched (still sums all delivered, demo-only)', () => {
    const legacy = HTML.indexOf('LEGACY LOCAL-STATE courier panel');
    expect(legacy).toBeGreaterThan(-1);
    const block = HTML.slice(legacy, legacy + 2500);
    expect(block).toContain('var earnedToday = dnDashSum(done,');
    expect(block).not.toContain('doneToday');
  });

  it('F32-2: «مهامي» has no dead «مرفوضة» filter (no rejected delivery status exists)', () => {
    const start = HTML.indexOf('function wfinCourierTasksHTML()');
    expect(start).toBeGreaterThan(-1);
    const end = HTML.indexOf('function wfinCourierProfileHTML', start);
    const fn = HTML.slice(start, end);
    // No dead rejected FILTER/tab (a cancelled/rejected fee label
    // on the card itself is legitimate and stays).
    expect(fn).not.toContain("f === 'rejected'");
    expect(fn).not.toContain("WFIN_COURIER_FILTER=\\'rejected\\'");
    expect(fn).not.toContain('مرفوضة');
    // Tabs that remain: all / active / done (the variable is
    // WFIN_COURIER_FILTER — with an I; the onclick assigns it).
    expect(fn).toContain("WFIN_COURIER_FILTER=\\'done\\'");
    expect(fn).toContain("WFIN_COURIER_FILTER=\\'active\\'");
    expect(fn).toContain("WFIN_COURIER_FILTER=\\'all\\'");
  });
});
