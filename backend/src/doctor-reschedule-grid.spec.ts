// Doctor-dyn 2026-12-23: a doctor reschedule must stay on the
// doctor's slot grid (workingFrom + k*slotMinutes), like creation
// (P2-1) and the waitlist. Dynamic service call, synthetic fakes.
import 'reflect-metadata';
import { CommerceService } from './commerce/commerce.module';

const DOC = '11111111-1111-4111-8111-111111111111';
const VENDOR = '33333333-3333-4333-8333-333333333333';
const DAY = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);

function makeSvc(workingHours: unknown) {
  const vendor: Record<string, unknown> = {
    id: VENDOR,
    ownerId: 'owner-1',
    nameAr: 'عيادة تجريبية',
    status: 'approved',
    categoryId: 'cat-1',
    workingHours: null,
    workingDays: [],
  };
  const doc: Record<string, unknown> = {
    id: DOC,
    vendorId: VENDOR,
    type: 'doctor',
    nameAr: 'دكتور تجريبي',
    isActive: true,
    pricePerUnit: 100,
    workingHours,
    workingDays: [],
    daysOff: [],
    disabledSlots: [],
    absenceWindows: [],
    emergencyExtraSlots: [],
  };
  type Svc = {
    prepareReschedule: (
      b: Record<string, unknown>,
      vendorId: string,
      date: string,
      start: string,
    ) => Promise<unknown>;
  };
  const svc = Object.create(CommerceService.prototype) as Svc;
  Object.assign(svc, {
    vendors: { findOne: () => Promise.resolve(vendor) },
    resources: { findOne: () => Promise.resolve(doc) },
    categories: {
      findOne: () =>
        Promise.resolve({ id: 'cat-1', isActive: true, slug: 'clinics' }),
    },
  });
  return svc;
}
const booking = (startTime: string, endTime: string, durationMinutes: number) =>
  ({
    id: '44444444-4444-4444-8444-000000000001',
    bookingNumber: 'SYN-1',
    userId: 'patient-1',
    vendorId: VENDOR,
    resourceId: DOC,
    resourceType: 'doctor',
    date: DAY,
    startTime,
    endTime,
    durationMinutes,
    hoursCount: 1,
    status: 'confirmed',
  }) as Record<string, unknown>;

describe('doctor reschedule slot grid', () => {
  it('off-grid 10:07 on slot60 from 09:00 refused, 11:00 accepted', async () => {
    const svc = makeSvc({ from: '09:00', to: '17:00', slotMinutes: 60 });
    const b = booking('09:00', '10:00', 60);
    await expect(
      svc.prepareReschedule(b, VENDOR, DAY, '10:07'),
    ).rejects.toThrow('شبكة 60 دقيقة');
    await expect(
      svc.prepareReschedule(b, VENDOR, DAY, '11:00'),
    ).resolves.toBeTruthy();
  });
  it('slot30 from 09:15: 10:15 accepted, 10:00 refused', async () => {
    const svc = makeSvc({ from: '09:15', to: '17:15', slotMinutes: 30 });
    const b = booking('09:15', '09:45', 30);
    await expect(
      svc.prepareReschedule(b, VENDOR, DAY, '10:15'),
    ).resolves.toBeTruthy();
    await expect(
      svc.prepareReschedule(b, VENDOR, DAY, '10:00'),
    ).rejects.toThrow('شبكة 30 دقيقة');
  });
});
