/**
 * Corrige solo los IDs indicados, sin inventar pagos. Por defecto es una simulación.
 * Uso: npm run repair:billing-periods -- <periodId> [periodId... ] [--apply]
 */
import dotenv from 'dotenv';
import { initializeFirebase, getFirestore } from '../src/infrastructure/firebase';
import { BillingPeriod, DomainEvent, PaymentReport, Subscription } from '../src/domain/entities';
import { buildBillingPeriodId, createId } from '../src/domain/business-rules';
import { getSkippedPeriodCutoff, planSkippedPeriodRepair } from '../src/domain/billing-period-repair';
import { pickRadarFields, applyRadarToSubscription } from '../src/infrastructure/subscription-radar';
import { stripUndefined } from '../src/infrastructure/serialization';
import { persistOrganizationStats } from '../src/infrastructure/stats-service';

dotenv.config();

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (value && typeof (value as { toDate?: unknown }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate();
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  throw new Error('Fecha de Firestore inválida.');
}

function toPeriod(id: string, data: FirebaseFirestore.DocumentData): BillingPeriod {
  return {
    ...data,
    id,
    startDate: toDate(data.startDate),
    endDate: toDate(data.endDate),
    createdAt: toDate(data.createdAt ?? data.startDate),
  } as BillingPeriod;
}

function toSubscription(id: string, data: FirebaseFirestore.DocumentData): Subscription {
  return {
    ...data,
    id,
    createdAt: toDate(data.createdAt ?? data.startDate ?? '1970-01-01'),
    activationDate: data.activationDate ? toDate(data.activationDate) : undefined,
  } as Subscription;
}

function date(value: Date): string {
  return value.toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const ids = args.filter((arg) => arg !== '--apply');
  if (ids.length === 0 || ids.some((id) => !id.startsWith('period_')) || new Set(ids).size !== ids.length) {
    throw new Error('Indica IDs únicos de períodos (period_...). Usa --apply solo para confirmar la corrección.');
  }

  initializeFirebase();
  const db = getFirestore();
  const organizationIds = new Set<string>();
  const now = new Date();
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    console.log(`Conectado al EMULADOR (${process.env.FIRESTORE_EMULATOR_HOST}).`);
  }
  console.log(apply ? 'APLICANDO corrección de períodos pagados.' : 'SIMULACIÓN (solo lectura). Usa --apply para confirmar.');

  await db.runTransaction(async (transaction) => {
    const writes: Array<() => void> = [];
    const plans: Array<{ id: string; original: BillingPeriod; corrected: BillingPeriod; missing: BillingPeriod; subscription: Subscription; already: boolean }> = [];
    const subscriptionIds = new Set<string>();
    for (const id of ids) {
      const periodRef = db.collection('billingPeriods').doc(id);
      const periodSnapshot = await transaction.get(periodRef);
      if (!periodSnapshot.exists) throw new Error(`El período ${id} no existe.`);
      const original = toPeriod(id, periodSnapshot.data()!);
      organizationIds.add(original.organizationId);
      if (subscriptionIds.has(original.subscriptionId)) throw new Error('Indica como máximo un período por suscripción por ejecución.');
      subscriptionIds.add(original.subscriptionId);
      const subscriptionRef = db.collection('subscriptions').doc(original.subscriptionId);
      const subscriptionSnapshot = await transaction.get(subscriptionRef);
      const subscriptionData = subscriptionSnapshot.data();
      if (!subscriptionData || subscriptionData.organizationId !== original.organizationId) {
        throw new Error(`La suscripción de ${id} no pertenece a la misma organización.`);
      }
      const subscription = toSubscription(subscriptionRef.id, subscriptionData);
      const periodsSnapshot = await transaction.get(db.collection('billingPeriods')
        .where('organizationId', '==', original.organizationId)
        .where('subscriptionId', '==', original.subscriptionId));
      const periods = periodsSnapshot.docs.map((doc) => toPeriod(doc.id, doc.data()));
      if (!periods.some((period) => period.id === id)) throw new Error(`El período ${id} no se encontró en su suscripción.`);

      const cutoff = getSkippedPeriodCutoff(original, subscription);
      const missingId = buildBillingPeriodId(subscription.id, cutoff);
      const missingRef = db.collection('billingPeriods').doc(missingId);
      const missingSnapshot = await transaction.get(missingRef);
      const reportsSnapshot = await transaction.get(db.collection('paymentReports')
        .where('organizationId', '==', original.organizationId)
        .where('billingPeriodId', 'in', [id, missingId]));
      const reports = reportsSnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() } as Pick<PaymentReport, 'id' | 'billingPeriodId' | 'status'>));
      if (missingSnapshot.exists && !periods.some((period) => period.id === missingId)) {
        throw new Error(`El ID ${missingId} existe fuera de la suscripción u organización indicada.`);
      }
      const plan = planSkippedPeriodRepair({ original, subscription, periods, reports, now });
      plans.push({ id, original, corrected: plan.paidPeriod, missing: plan.missingPeriod, subscription: plan.subscription, already: plan.alreadyCorrected });
      if (plan.alreadyCorrected) continue;

      const updatedPeriods = [...periods.filter((period) => period.id !== id), plan.paidPeriod, plan.missingPeriod];
      const radar = pickRadarFields(applyRadarToSubscription(plan.subscription, updatedPeriods));
      const event = (type: DomainEvent['type'], entityId: string, payload: Record<string, unknown>): void => {
        const eventId = createId();
        writes.push(() => transaction.set(db.collection('domainEvents').doc(eventId), {
          id: eventId, type, organizationId: original.organizationId,
          entity: type === 'subscription.suspended' ? 'subscription' : 'billingPeriod', entityId, payload, createdAt: now,
        }));
      };
      writes.push(() => transaction.update(periodRef, { endDate: plan.paidPeriod.endDate, periodLabel: plan.paidPeriod.periodLabel }));
      writes.push(() => transaction.create(missingRef, stripUndefined(plan.missingPeriod)));
      writes.push(() => transaction.update(subscriptionRef, stripUndefined({
        ...radar,
        status: plan.subscription.status,
        ...(plan.subscription.suspensionSource !== subscription.suspensionSource
          ? { suspensionSource: plan.subscription.suspensionSource } : {}),
      })));
      event('billing_period.corrected', id, {
        subscriptionId: subscription.id, previousEndDate: original.endDate, endDate: plan.paidPeriod.endDate,
        missingPeriodId: plan.missingPeriod.id,
      });
      event('billing_period.generated', plan.missingPeriod.id, { subscriptionId: subscription.id, repair: true, sourcePeriodId: id });
      if (plan.missingPeriod.status === 'OVERDUE') {
        event('billing_period.overdue', plan.missingPeriod.id, { subscriptionId: subscription.id, repair: true });
      }
      if (subscription.status !== plan.subscription.status && plan.subscription.status === 'SUSPENDED') {
        event('subscription.suspended', subscription.id, { repair: true });
      }
    }
    if (apply) writes.forEach((write) => write());
    for (const plan of plans) {
      console.log(`${plan.id}: ${date(plan.original.startDate)} → ${date(plan.original.endDate)}${plan.already ? ' (ya corregido)' : ''}`);
      console.log(`  Pagado: ${date(plan.corrected.startDate)} → ${date(plan.corrected.endDate)} (${plan.corrected.periodLabel}); monto ${plan.corrected.amount}`);
      console.log(`  Intermedio: ${date(plan.missing.startDate)} → ${date(plan.missing.endDate)} (${plan.missing.periodLabel}); ${plan.missing.status}; monto ${plan.missing.amount}`);
      console.log(`  Suscripción: ${plan.subscription.status}; máximo vencidos: ${plan.subscription.maxOverduePeriods}`);
    }
  });

  if (apply) {
    for (const organizationId of organizationIds) await persistOrganizationStats(organizationId);
    console.log('Corrección confirmada y estadísticas recalculadas.');
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('No se completó la corrección:', (error as Error).message);
    process.exit(1);
  });
