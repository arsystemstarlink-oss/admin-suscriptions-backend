import { BillingPeriod, BillingPeriodStatus, PaymentReport, Subscription } from './entities';
import { buildBillingPeriodId, buildPeriodLabel, getClampedBillingDate, isPeriodPastDue } from './business-rules';
import { SubscriptionBusinessService } from './subscription-service';

const businessService = new SubscriptionBusinessService();

export interface SkippedPeriodRepair {
  original: BillingPeriod;
  paidPeriod: BillingPeriod;
  missingPeriod: BillingPeriod;
  subscription: Subscription;
  alreadyCorrected: boolean;
}

function monthDistance(start: Date, end: Date): number {
  return (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
}

export function getSkippedPeriodCutoff(period: BillingPeriod, subscription: Subscription): Date {
  const end = period.endDate;
  if (monthDistance(period.startDate, end) === 1) return end;
  return getClampedBillingDate(end.getUTCFullYear(), end.getUTCMonth() - 1, subscription.billingDay);
}

export function planSkippedPeriodRepair(params: {
  original: BillingPeriod;
  subscription: Subscription;
  periods: BillingPeriod[];
  reports: Pick<PaymentReport, 'id' | 'billingPeriodId' | 'status'>[];
  now: Date;
}): SkippedPeriodRepair {
  const { original, subscription, periods, reports, now } = params;
  if (original.subscriptionId !== subscription.id || original.organizationId !== subscription.organizationId) {
    throw new Error(`El período ${original.id} no pertenece a la suscripción u organización indicada.`);
  }
  if (original.status !== 'PAID') throw new Error(`El período ${original.id} no está pagado.`);
  if (!Number.isFinite(original.amount) || original.amount <= 0) {
    throw new Error(`El período ${original.id} no tiene un monto válido.`);
  }

  const cutoff = getSkippedPeriodCutoff(original, subscription);
  const cutoffId = buildBillingPeriodId(subscription.id, cutoff);
  const existing = periods.find((period) => period.id === cutoffId);
  const endMatchesCutoff = getClampedBillingDate(
    original.endDate.getUTCFullYear(), original.endDate.getUTCMonth(), subscription.billingDay
  ).getTime() === original.endDate.getTime();
  const endMonths = monthDistance(original.startDate, original.endDate);
  const alreadyCorrected = existing !== undefined && endMonths === 1 &&
    original.endDate.getTime() === cutoff.getTime();

  if (!alreadyCorrected && (endMonths !== 2 || !endMatchesCutoff || monthDistance(original.startDate, cutoff) > 1 ||
    cutoff.getTime() <= original.startDate.getTime())) {
    throw new Error(`El período ${original.id} no encaja con exactamente un mes intermedio al corte ${subscription.billingDay}.`);
  }
  if (reports.some((report) => report.billingPeriodId === original.id && report.status === 'PENDING')) {
    throw new Error(`El período pagado ${original.id} tiene un reporte pendiente; revisar antes de corregir.`);
  }
  if (reports.some((report) => report.billingPeriodId === cutoffId) && !alreadyCorrected) {
    throw new Error(`Existe un reporte vinculado al mes intermedio ${cutoffId}; revisar antes de corregir.`);
  }
  const overlap = periods.find((period) =>
    period.id !== original.id && period.id !== cutoffId &&
    period.startDate.getTime() < original.endDate.getTime() &&
    period.endDate.getTime() > original.startDate.getTime()
  );
  if (overlap) throw new Error(`El período ${overlap.id} se solapa con ${original.id}.`);

  const missingEnd = alreadyCorrected ? existing!.endDate : original.endDate;
  if (alreadyCorrected) {
    if (existing!.startDate.getTime() !== cutoff.getTime() ||
      existing!.endDate.getTime() <= cutoff.getTime() || monthDistance(cutoff, existing!.endDate) !== 1 ||
      existing!.amount !== original.amount || !['PENDING', 'OVERDUE'].includes(existing!.status)) {
      throw new Error(`El mes intermedio ${cutoffId} ya existe pero no coincide con la corrección.`);
    }
    return { original, paidPeriod: original, missingPeriod: existing!, subscription, alreadyCorrected: true };
  }

  if (existing) throw new Error(`El mes intermedio ${cutoffId} ya existe; revisar antes de corregir.`);
  const paidPeriod = { ...original, endDate: cutoff, periodLabel: buildPeriodLabel(original.startDate, cutoff) };
  const status: BillingPeriodStatus = isPeriodPastDue(missingEnd, now) ? 'OVERDUE' : 'PENDING';
  const missingPeriod: BillingPeriod = {
    id: cutoffId,
    organizationId: subscription.organizationId,
    subscriptionId: subscription.id,
    clientId: original.clientId ?? subscription.clientId,
    planId: original.planId ?? subscription.planId,
    startDate: cutoff,
    endDate: missingEnd,
    periodLabel: buildPeriodLabel(cutoff, missingEnd),
    amount: original.amount,
    status,
    createdAt: now,
  };
  const updatedPeriods = [...periods.filter((period) => period.id !== original.id), paidPeriod, missingPeriod];
  const updatedSubscription = businessService.evaluateSubscriptionStatus(subscription, updatedPeriods);
  return { original, paidPeriod, missingPeriod, subscription: updatedSubscription, alreadyCorrected: false };
}
