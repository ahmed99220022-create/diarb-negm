// Stage6 courier-delete resurrect (bab7dc91, team8 batch6b).
// Only the bab7dc91-added assertion is carried here: the full
// stage6 spec on that slice also asserts partial-offer /
// delete-user / courier-delete-guard fixes that are NOT on this
// integration head yet (8 asserts fail against stage8 union) —
// those belong to the unmerged stage6 slice, not this batch,
// and must land with their own fixes, not as a red spec.
// Race closure is NOT proven by this file — live PG race proof
// is separate; NOT RUN is never success.
import * as fs from 'fs';
import * as path from 'path';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const commerce = () => read('commerce/commerce.module.ts');
const seg = (s: string, marker: string, len = 14000) => {
  const i = s.indexOf(marker);
  expect(i).toBeGreaterThanOrEqual(0);
  return s.slice(i, i + len);
};

describe('stage6 delete-races courier resurrect', () => {
  it('apologize/reassign freeCourierIfIdle cannot resurrect a deleted courier (no save)', () => {
    const s = seg(commerce(), 'private async freeCourierIfIdle(', 1600);
    expect(s).toContain('UPDATE couriers');
    expect(s).toContain('NOT EXISTS');
    expect(s).toContain("status IN ('accepted', 'picked_up', 'on_way')");
    expect(s).not.toContain('.save(');
    expect(s).not.toContain('findOne');
  });
});
