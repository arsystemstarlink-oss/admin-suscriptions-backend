import { BillingPeriod, Subscription } from '../domain/entities';
import { buildBillingPeriodId } from '../domain/business-rules';
import { getSkippedPeriodCutoff, planSkippedPeriodRepair } from '../domain/billing-period-repair';

const date = (value: string) => new Date(`${value}T00:00:00Z`);
const now = date('2026-12-20');

function subscription(billingDay: number): Subscription {
  return {
    id: 'sub_1', organizationId: 'org_1', clientId: 'client_1', planId: 'plan_1',
    kitNumber: 'KIT', billingDay, status: 'ACTIVE', maxOverduePeriods: 2, createdAt: now,
  };
}

function period(start: string, end: string, billingDay: number): BillingPeriod {
  return {
    id: `period_sub_1_${start}`, subscriptionId: 'sub_1', organizationId: 'org_1',
    clientId: 'client_1', planId: 'plan_1', periodLabel: 'Anterior',
    startDate: date(start), endDate: date(end), amount: 50, status: 'PAID',
    paidAt: date(start), paymentMethod: 'TRANSFER', notes: 'Pago real', paymentReference: 'REF',
    createdAt: date(start),
  };
}

describe('corrección de períodos con meses saltados', () => {
  it.each([
    [18, '2026-11-21', '2026-12-18', '2027-01-18', 'Noviembre - Diciembre', 'Diciembre - Enero'],
    [26, '2026-10-30', '2026-11-26', '2026-12-26', 'Octubre - Noviembre', 'Noviembre - Diciembre'],
  ])('conserva el pago y crea el mes intermedio pendiente para corte %i', (billingDay, start, cutoff, end, firstLabel, missingLabel) => {
    const sub = subscription(billingDay);
    const original = period(start, end, billingDay);
    const plan = planSkippedPeriodRepair({ original, subscription: sub, periods: [original], reports: [], now });

    expect(plan.paidPeriod).toEqual({ ...original, endDate: date(cutoff), periodLabel: firstLabel });
    expect(plan.missingPeriod).toEqual({
      id: buildBillingPeriodId(sub.id, date(cutoff)), subscriptionId: sub.id, organizationId: sub.organizationId,
      clientId: sub.clientId, planId: sub.planId, startDate: date(cutoff), endDate: date(end),
      periodLabel: missingLabel, status: 'PENDING', amount: 50, createdAt: now,
    });
    expect(plan.subscription.status).toBe('ACTIVE');
    expect(plan.alreadyCorrected).toBe(false);
    expect(getSkippedPeriodCutoff(plan.paidPeriod, sub)).toEqual(date(cutoff));
    expect(planSkippedPeriodRepair({
      original: plan.paidPeriod, subscription: sub, periods: [plan.paidPeriod, plan.missingPeriod], reports: [], now,
    }).alreadyCorrected).toBe(true);
  });

  it('deja el intermedio pendiente en su día de corte y no suspende si está por debajo del límite', () => {
    const sub = subscription(26);
    const original = period('2026-10-30', '2026-12-26', 26);
    const plan = planSkippedPeriodRepair({
      original, subscription: sub, periods: [original], reports: [], now: date('2026-12-26'),
    });
    expect(plan.missingPeriod.status).toBe('PENDING');
    expect(plan.subscription.status).toBe('ACTIVE');
  });

  it('suspende por deuda al alcanzar el máximo y no modifica una suspensión manual', () => {
    const sub = subscription(26);
    const original = period('2026-10-30', '2026-12-26', 26);
    const prior = { ...period('2026-09-26', '2026-10-26', 26), id: 'prior', status: 'OVERDUE' as const };
    const plan = planSkippedPeriodRepair({
      original, subscription: sub, periods: [prior, original], reports: [], now: date('2026-12-27'),
    });
    expect(plan.subscription).toMatchObject({ status: 'SUSPENDED', suspensionSource: 'AUTOMATIC' });
    expect(plan.missingPeriod.status).toBe('OVERDUE');
    const manual = { ...sub, status: 'SUSPENDED' as const, suspensionSource: 'MANUAL' as const };
    expect(planSkippedPeriodRepair({ original, subscription: manual, periods: [prior, original], reports: [], now: date('2026-12-27') })
      .subscription).toMatchObject({ status: 'SUSPENDED', suspensionSource: 'MANUAL' });
  });

  it('rechaza un período ya existente, un solape o un reporte pendiente en el original', () => {
    const sub = subscription(26);
    const original = period('2026-10-30', '2026-12-26', 26);
    const conflict = {
      ...period('2026-11-26', '2026-12-26', 26), id: buildBillingPeriodId(sub.id, date('2026-11-26')),
    };
    expect(() => planSkippedPeriodRepair({ original, subscription: sub, periods: [original, conflict], reports: [], now }))
      .toThrow('mes intermedio');
    expect(() => planSkippedPeriodRepair({
      original, subscription: sub, periods: [original, { ...conflict, id: 'other' }], reports: [], now,
    })).toThrow('solapa');
    expect(() => planSkippedPeriodRepair({
      original, subscription: sub, periods: [original], reports: [{ id: 'report', billingPeriodId: original.id, status: 'PENDING' }], now,
    })).toThrow('reporte pendiente');
  });

  it('rechaza cortes no coincidentes y períodos que no saltan exactamente un mes', () => {
    const sub = subscription(26);
    const original = period('2026-10-30', '2026-12-25', 26);
    expect(() => planSkippedPeriodRepair({ original, subscription: sub, periods: [original], reports: [], now }))
      .toThrow('exactamente un mes');
  });
});
