import { DataSource, EntityManager } from 'typeorm';
import { VendorRecruiterHistory } from './entities';

/** Coverage P1-8: every recruiter assignment closes the open
 *  history row and opens a new one, so commission attribution
 *  follows who recruited the vendor AT THE TIME of each sale.
 *  Best-effort when the table is absent (pre-migration mocks):
 *  the vendor mirror column remains the fallback truth. */
export async function recordRecruiterChange(
  ds: DataSource | EntityManager,
  vendorId: string,
  employeeId: string | null,
  actorId: string | null,
  at: Date = new Date(),
): Promise<void> {
  try {
    const repo = ds.getRepository(VendorRecruiterHistory);
    const open = await repo.findOne({
      where: { vendorId, effectiveTo: null as never },
      order: { effectiveFrom: 'DESC' },
    });
    if (open && (open.employeeId ?? null) === employeeId) return;
    if (open) {
      open.effectiveTo = at;
      await repo.save(open);
    }
    await repo.save(
      repo.create({
        vendorId,
        employeeId,
        effectiveFrom: at,
        effectiveTo: null,
        createdById: actorId,
      }),
    );
  } catch {
    /* pre-migration / unit fakes: mirror column still written */
  }
}

/** Who recruited this vendor at instant `at`, from history rows
 *  (ascending). Falls back to the vendor's current recruiter when
 *  no history covers the instant (pre-migration sales). */
export function recruiterAt(
  history: Array<{
    employeeId?: string | null;
    effectiveFrom: Date | string;
    effectiveTo?: Date | string | null;
  }>,
  currentRecruiterId: string | null | undefined,
  at: Date | string,
): string | null {
  const t = new Date(at).getTime();
  for (const h of history) {
    const from = new Date(h.effectiveFrom).getTime();
    const to = h.effectiveTo ? new Date(h.effectiveTo).getTime() : Infinity;
    if (t >= from && t < to) return h.employeeId ?? null;
  }
  return currentRecruiterId ?? null;
}
