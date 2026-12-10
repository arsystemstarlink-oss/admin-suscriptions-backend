import { FirestoreRepository, QueryFilter, decodeCursor, encodeCursor } from './firestore-repository';
import { getFirestore, admin } from './firebase';
import { invalidateBadges } from './badge-cache';
import { buildClientSortName, createId, getClientNameUpdateFields, normalizeDni } from '../domain/business-rules';
import {
  recordAggregation,
  recordDocReads,
  recordQuery,
  recordWrite,
} from '../api/middleware/request-id';
import {
  BusinessError,
  BusinessPlanKey,
  AdminInvite,
  Client,
  Plan,
  Subscription,
  SubscriptionNotificationState,
  BillingPeriod,
  BillingPeriodStatus,
  User,
  SchedulerConfig,
  SchedulerLog,
  WhatsAppMessage,
  WhatsAppConversationRecord,
  MessageStatus,
  RefreshTokenSession,
  PushSubscription,
  Organization,
  OrganizationWhatsAppTemplateKey,
  OrganizationPlanPayment,
  OrganizationPlanPaymentReport,
  OrganizationTwilioConfig,
  WhatsAppMode,
  DomainEvent,
  PaymentReport,
  PlanQuoteRequest,
  PlanPageVisit,
} from '../domain/entities';
import {
  createInitialWhatsAppNotifications,
  PLATFORM_WHATSAPP_ID,
  resolveWhatsAppNotificationConfig,
} from './whatsapp-configuration';
import {
  isPlanExpired,
  resolveEffectiveClientLimit,
  validatePlanConfiguration,
} from '../domain/business-plan';

function toDate(value: any): Date | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Date) return value;
  if (typeof value?.toDate === 'function') return value.toDate();
  if (typeof value?._seconds === 'number') return new Date(value._seconds * 1000);
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? undefined : parsed;
}

function deserializeOrganization(id: string, data: FirebaseFirestore.DocumentData): Organization {
  return {
    ...data,
    id,
    createdAt: toDate(data.createdAt) ?? new Date(0),
    trialEndsAt: toDate(data.trialEndsAt) ?? null,
    planExpiresAt: toDate(data.planExpiresAt) ?? null,
    planUpdatedAt: toDate(data.planUpdatedAt),
  } as Organization;
}

function assertPlanUnchanged(current: Organization, expected: Organization): void {
  if (
    current.plan !== expected.plan ||
    current.clientLimit !== expected.clientLimit ||
    current.planStatus !== expected.planStatus ||
    current.trialEndsAt?.getTime() !== expected.trialEndsAt?.getTime() ||
    current.planExpiresAt?.getTime() !== expected.planExpiresAt?.getTime()
  ) {
    throw new BusinessError(
      'PLAN_CONCURRENT_UPDATE',
      'El plan cambió mientras se guardaban los datos. Recarga la organización e inténtalo de nuevo.'
    );
  }
}

const TWILIO_PHONE_CLAIMS_COLLECTION = 'twilioPhoneNumbers';

function twilioPhoneClaimRef(db: FirebaseFirestore.Firestore, phoneNumber: string) {
  return db.collection(TWILIO_PHONE_CLAIMS_COLLECTION).doc(phoneNumber);
}

/**
 * Valida dentro de una transacción que `nextPhone` no pertenezca a otra organización
 * y devuelve las escrituras del registro de reservas `twilioPhoneNumbers/{numero}`.
 * Debe invocarse antes de cualquier escritura de la transacción: el callback devuelto
 * solo escribe. El registro garantiza unicidad; la consulta cubre datos previos a la reserva.
 */
async function planTwilioPhoneClaimChange(
  db: FirebaseFirestore.Firestore,
  transaction: FirebaseFirestore.Transaction,
  organizationId: string,
  previousPhone: string | undefined,
  nextPhone: string | undefined,
): Promise<() => void> {
  if (previousPhone === nextPhone) {
    return () => undefined;
  }

  const nextRef = nextPhone ? twilioPhoneClaimRef(db, nextPhone) : undefined;
  const previousRef = previousPhone ? twilioPhoneClaimRef(db, previousPhone) : undefined;

  let nextClaim: FirebaseFirestore.DocumentSnapshot | undefined;
  let previousClaim: FirebaseFirestore.DocumentSnapshot | undefined;
  let nextOwners: FirebaseFirestore.QuerySnapshot | undefined;

  if (nextRef && nextPhone) {
    nextClaim = await transaction.get(nextRef);
    nextOwners = await transaction.get(
      db.collection('organizations').where('twilio.phoneNumber', '==', nextPhone),
    );
    recordDocReads(1 + nextOwners.size);
    const claimedByOther =
      nextClaim.exists && nextClaim.data()?.organizationId !== organizationId;
    const usedByOther = nextOwners.docs.some((doc) => doc.id !== organizationId);
    if (claimedByOther || usedByOther) {
      throw new BusinessError(
        'TWILIO_NUMBER_IN_USE',
        'Ese número de WhatsApp de Twilio ya está asignado a otra organización.'
      );
    }
  }
  if (previousRef) {
    previousClaim = await transaction.get(previousRef);
    recordDocReads();
  }

  return () => {
    if (nextRef) {
      recordWrite();
      transaction.set(nextRef, { organizationId, updatedAt: new Date() });
    }
    if (
      previousRef &&
      previousClaim?.exists &&
      previousClaim.data()?.organizationId === organizationId
    ) {
      recordWrite();
      transaction.delete(previousRef);
    }
  };
}

export class OrganizationFirestoreRepository extends FirestoreRepository<Organization> {
  constructor() {
    super('organizations');
  }

  async findBySlug(slug: string): Promise<Organization | undefined> {
    const results = await this.listByField('slug', slug);
    return results[0];
  }

  async findByTwilioPhoneNumber(phoneNumber: string): Promise<Organization | undefined> {
    const results = (await this.listByField('twilio.phoneNumber', phoneNumber)).filter(
      (org) => org.twilio?.phoneNumber === phoneNumber
    );
    if (results.length > 1) {
      throw new BusinessError(
        'TWILIO_NUMBER_AMBIGUOUS',
        'El número de WhatsApp de Twilio está asociado a más de una organización.'
      );
    }
    return results[0];
  }

  async createWithTwilioClaim(organization: Organization): Promise<void> {
    const docRef = this.db.collection(this.collectionName).doc(organization.id);
    await this.db.runTransaction(async (transaction) => {
      const applyClaims = await planTwilioPhoneClaimChange(
        this.db,
        transaction,
        organization.id,
        undefined,
        organization.twilio?.phoneNumber,
      );
      recordWrite();
      transaction.create(docRef, this.serialize(organization));
      applyClaims();
    });
  }

  async deleteWithTwilioClaim(id: string, phoneNumber: string | undefined): Promise<void> {
    const docRef = this.db.collection(this.collectionName).doc(id);
    const claimRef = phoneNumber ? twilioPhoneClaimRef(this.db, phoneNumber) : undefined;
    await this.db.runTransaction(async (transaction) => {
      const claim = claimRef ? await transaction.get(claimRef) : undefined;
      recordDocReads();
      recordWrite();
      transaction.delete(docRef);
      if (claimRef && claim?.exists && claim.data()?.organizationId === id) {
        recordWrite();
        transaction.delete(claimRef);
      }
    });
  }

  async updateOrganization(
    organization: Organization,
    expected?: Organization,
  ): Promise<Organization> {
    const docRef = this.db.collection(this.collectionName).doc(organization.id);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (!snapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'Organización no encontrada.');
      }
      const current = deserializeOrganization(snapshot.id, snapshot.data()!);
      const applyClaims = await planTwilioPhoneClaimChange(
        this.db,
        transaction,
        organization.id,
        current.twilio?.phoneNumber,
        organization.twilio?.phoneNumber,
      );
      if (expected) {
        assertPlanUnchanged(current, expected);
      }
      if (
        current.clientCount !== undefined &&
        organization.clientLimit !== undefined &&
        organization.clientLimit < current.clientCount
      ) {
        throw new BusinessError(
          'CLIENT_LIMIT_BELOW_USAGE',
          'El límite no puede ser menor que la cantidad actual de clientes.'
        );
      }

      const saved = { ...organization, clientCount: current.clientCount };
      const updates: Record<string, any> = { ...this.serialize(saved) };
      delete updates.twilio;
      if (saved.twilio) {
        const fields: (keyof OrganizationTwilioConfig)[] = [
          'accountSid',
          'authToken',
          'phoneNumber',
          'enabled',
        ];
        for (const field of fields) {
          const value = saved.twilio[field];
          updates[`twilio.${field}`] =
            value === undefined ? admin.firestore.FieldValue.delete() : value;
        }
      } else {
        updates.twilio = admin.firestore.FieldValue.delete();
      }
      transaction.update(docRef, updates);
      recordWrite();
      applyClaims();
      return saved;
    });
  }

  async updateWhatsAppConfiguration(
    organizationId: string,
    twilio: OrganizationTwilioConfig | undefined,
    whatsappNotifications: Organization['whatsappNotifications'],
    whatsappMode?: WhatsAppMode,
  ): Promise<Organization> {
    const docRef = this.db.collection(this.collectionName).doc(organizationId);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (!snapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'Organización no encontrada.');
      }
      const current = deserializeOrganization(snapshot.id, snapshot.data()!);
      const applyClaims = await planTwilioPhoneClaimChange(
        this.db,
        transaction,
        organizationId,
        current.twilio?.phoneNumber,
        twilio?.phoneNumber,
      );
      transaction.update(docRef, {
        twilio: twilio ? this.serialize(twilio) : admin.firestore.FieldValue.delete(),
        whatsappNotifications: whatsappNotifications
          ? this.serialize(whatsappNotifications)
          : admin.firestore.FieldValue.delete(),
        ...(whatsappMode ? { whatsappMode } : {}),
      });
      recordWrite();
      applyClaims();
      return { ...current, twilio, whatsappNotifications, ...(whatsappMode ? { whatsappMode } : {}) };
    });
  }

  /** Suma mensajes al cupo mensual de la plataforma; el contador empieza de nuevo al cambiar de mes. */
  async addWhatsAppUsage(organizationId: string, month: string, count: number): Promise<void> {
    const docRef = this.db.collection(this.collectionName).doc(organizationId);
    await this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (!snapshot.exists) return;
      const stored = snapshot.data()?.whatsappUsage;
      const previous = stored?.month === month && Number.isFinite(stored.count) ? stored.count : 0;
      transaction.update(docRef, { whatsappUsage: { month, count: previous + count } });
      recordWrite();
    });
  }

  /** Cambia solo las notificaciones dentro de una transacción, sin pisar otra escritura. */
  async mutateWhatsAppNotifications(
    organizationId: string,
    mutate: (current: Organization) => NonNullable<Organization['whatsappNotifications']>,
  ): Promise<Organization> {
    const docRef = this.db.collection(this.collectionName).doc(organizationId);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (!snapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'Organización no encontrada.');
      }
      const current = deserializeOrganization(snapshot.id, snapshot.data()!);
      const whatsappNotifications = mutate(current);
      transaction.update(docRef, { whatsappNotifications: this.serialize(whatsappNotifications) });
      recordWrite();
      return { ...current, whatsappNotifications };
    });
  }

  async refreshExpiredStatus(organization: Organization, now = new Date()): Promise<Organization> {
    if (!isPlanExpired(organization, now)) {
      return organization;
    }
    const docRef = this.db.collection(this.collectionName).doc(organization.id);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (!snapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'Organización no encontrada.');
      }
      const current = deserializeOrganization(snapshot.id, snapshot.data()!);
      if (!isPlanExpired(current, now)) {
        return current;
      }
      transaction.update(docRef, { planStatus: 'vencido' });
      recordWrite();
      return { ...current, planStatus: 'vencido' };
    });
  }

  async createWithAdmin(
    organization: Organization,
    user: User,
    invite?: AdminInvite,
    planReport?: OrganizationPlanPaymentReport,
  ): Promise<void> {
    const organizationRef = this.db.collection('organizations').doc(organization.id);
    const userRef = this.db.collection('users').doc(user.id);
    const inviteRef = invite ? this.db.collection('adminInvites').doc(invite.id) : undefined;
    const planReportRef = planReport
      ? this.db.collection('organizationPlanPaymentReports').doc(planReport.id)
      : undefined;
    const slugQuery = this.db.collection('organizations').where('slug', '==', organization.slug);
    const emailQuery = this.db.collection('users').where('email', '==', user.email);

    await this.db.runTransaction(async (transaction) => {
      const [slugMatches, emailMatches] = await Promise.all([
        transaction.get(slugQuery),
        transaction.get(emailQuery),
      ]);
      recordQuery();
      recordDocReads(slugMatches.size + emailMatches.size);
      if (!slugMatches.empty) {
        throw new BusinessError('SLUG_TAKEN', 'Ya existe una organización con ese slug.');
      }
      if (!emailMatches.empty) {
        throw new BusinessError('EMAIL_TAKEN', 'Ya existe un usuario con ese email.');
      }
      const applyClaims = await planTwilioPhoneClaimChange(
        this.db,
        transaction,
        organization.id,
        undefined,
        organization.twilio?.phoneNumber,
      );
      recordWrite(2 + (inviteRef ? 1 : 0) + (planReportRef ? 1 : 0));
      transaction.create(organizationRef, this.serialize(organization));
      transaction.create(userRef, this.serialize(user));
      if (inviteRef && invite) {
        transaction.create(inviteRef, this.serialize(invite));
      }
      if (planReportRef && planReport) {
        transaction.create(planReportRef, this.serialize(planReport));
      }
      applyClaims();
    });
  }

  /**
   * `expected` es la organización con la que se calculó el vencimiento: si cambió, se rechaza
   * en lugar de aplicar un cálculo desactualizado. `approvedReport` se guarda en la misma
   * transacción y solo si sigue pendiente, para que un reporte no se aplique dos veces.
   */
  async registerPlanPayment(
    payment: OrganizationPlanPayment,
    plan: BusinessPlanKey,
    clientLimit: number,
    planExpiresAt: Date,
    billingDay: number,
    options: { expected: Organization; approvedReport?: OrganizationPlanPaymentReport },
  ): Promise<Organization> {
    const organizationRef = this.db.collection(this.collectionName).doc(payment.organizationId);
    const paymentRef = this.db.collection('organizationPlanPayments').doc(payment.id);
    const { expected, approvedReport } = options;
    const reportRef = approvedReport
      ? this.db.collection('organizationPlanPaymentReports').doc(approvedReport.id)
      : undefined;

    return this.db.runTransaction(async (transaction) => {
      const organizationSnapshot = await transaction.get(organizationRef);
      recordDocReads();
      if (!organizationSnapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'Organización no encontrada.');
      }
      if (reportRef) {
        const reportSnapshot = await transaction.get(reportRef);
        recordDocReads();
        if (reportSnapshot.data()?.status !== 'PENDING') {
          throw new BusinessError(
            'PLAN_PAYMENT_REPORT_ALREADY_REVIEWED',
            'Este reporte ya fue revisado.'
          );
        }
      }
      const organization = deserializeOrganization(
        organizationSnapshot.id,
        organizationSnapshot.data()!
      );
      assertPlanUnchanged(organization, expected);
      if (planExpiresAt.getTime() <= Date.now()) {
        throw new BusinessError(
          'INVALID_PLAN_DATE',
          'El nuevo vencimiento debe ser una fecha futura para activar el plan.'
        );
      }
      if (clientLimit < (organization.clientCount ?? 0)) {
        throw new BusinessError(
          'CLIENT_LIMIT_BELOW_USAGE',
          'El límite nuevo no puede ser menor que la cantidad actual de clientes.'
        );
      }
      const updated: Organization = {
        ...organization,
        plan,
        clientLimit,
        planStatus: 'activo',
        billingDay,
        trialEndsAt: null,
        planExpiresAt,
        planUpdatedAt: payment.createdAt,
        planUpdatedBy: payment.createdBy,
      };
      recordWrite(2);
      transaction.create(paymentRef, this.serialize(payment));
      transaction.update(organizationRef, this.serialize(updated));
      if (reportRef && approvedReport) {
        recordWrite();
        transaction.set(reportRef, this.serialize(approvedReport));
      }
      return updated;
    });
  }
}

const DNI_TAKEN_MESSAGE = 'Ya existe un cliente registrado con esa cédula de identidad en esta organización.';

export class ClientFirestoreRepository extends FirestoreRepository<Client> {
  constructor() {
    super('clients');
  }

  async ensureSortNames(organizationId: string): Promise<void> {
    const clients = await this.listByOrganization(organizationId);
    await Promise.all(
      clients
        .filter((client) => client.sortName !== buildClientSortName(client.firstName, client.lastName))
        .map((client) =>
          this.db.collection(this.collectionName).doc(client.id).update({
            sortName: buildClientSortName(client.firstName, client.lastName),
          }),
        ),
    );
  }

  async createWithinPlanLimit(client: Client): Promise<void> {
    const organizationRef = this.db.collection('organizations').doc(client.organizationId);
    const clientRef = this.db.collection(this.collectionName).doc(client.id);

    const result: { code: string; message: string; details?: Record<string, unknown> } | undefined =
      await this.db.runTransaction(async (transaction) => {
      const [organizationSnapshot, clientSnapshot, sameDni] = await Promise.all([
        transaction.get(organizationRef),
        transaction.get(clientRef),
        client.dni ? transaction.get(this.sameDniQuery(client.organizationId, client.dni)) : undefined,
      ]);
      recordDocReads(2 + (sameDni?.size ?? 0));
      if (sameDni && !sameDni.empty) {
        return { code: 'DNI_TAKEN', message: DNI_TAKEN_MESSAGE };
      }
      if (!organizationSnapshot.exists) {
        return { code: 'ORGANIZATION_NOT_FOUND', message: 'Organización no encontrada.' };
      }
      if (clientSnapshot.exists) {
        return { code: 'INVALID_DATA', message: 'El cliente ya existe.' };
      }

      const organization = deserializeOrganization(
        organizationSnapshot.id,
        organizationSnapshot.data()!
      );
      if (isPlanExpired(organization)) {
        recordWrite();
        transaction.update(organizationRef, { planStatus: 'vencido' });
        return {
          code: 'PLAN_READ_ONLY',
          message: 'El plan venció. La organización está en modo de solo lectura.',
        };
      }
      // El tope efectivo se deriva del plan: un valor almacenado desactualizado no
      // debe bloquear altas cuando el plan vigente concede más espacio.
      const clientLimit = resolveEffectiveClientLimit(
        organization.plan,
        organization.clientLimit
      );
      if (
        !organization.plan ||
        !organization.planStatus ||
        clientLimit === null ||
        !Number.isInteger(clientLimit) ||
        !Number.isInteger(organization.clientCount) ||
        organization.clientCount! < 0
      ) {
        return {
          code: 'PLAN_NOT_CONFIGURED',
          message: 'El plan o el contador de clientes de la organización no está configurado.',
        };
      }
      try {
        validatePlanConfiguration({
          plan: organization.plan,
          clientLimit,
          planStatus: organization.planStatus,
          trialEndsAt: organization.trialEndsAt,
          planExpiresAt: organization.planExpiresAt,
        });
      } catch (error) {
        if (error instanceof BusinessError) {
          return { code: error.code, message: error.message };
        }
        throw error;
      }
      if (organization.planStatus === 'vencido' || organization.planStatus === 'suspendido') {
        return {
          code: 'PLAN_READ_ONLY',
          message: 'La organización está en modo de solo lectura.',
        };
      }
      if (organization.clientCount! >= clientLimit) {
        return {
          code: 'CLIENT_LIMIT_REACHED',
          message: 'La organización alcanzó el límite de clientes de su plan.',
          details: {
            clientCount: organization.clientCount,
            clientLimit,
          },
        };
      }

      recordWrite(2);
      transaction.create(clientRef, this.serialize(client));
      transaction.update(organizationRef, { clientCount: organization.clientCount! + 1 });
      return undefined;
    });

    if (result) {
      throw new BusinessError(result.code, result.message, result.details);
    }
  }

  private sameDniQuery(organizationId: string, dni: string) {
    return this.db
      .collection(this.collectionName)
      .where('organizationId', '==', organizationId)
      .where('dni', '==', dni);
  }

  /** La cédula se comprueba dentro de la transacción: dos altas simultáneas no pueden compartirla. */
  async updateWithUniqueDni(client: Client): Promise<void> {
    const clientRef = this.db.collection(this.collectionName).doc(client.id);
    await this.db.runTransaction(async (transaction) => {
      if (client.dni) {
        const sameDni = await transaction.get(this.sameDniQuery(client.organizationId, client.dni));
        recordDocReads(sameDni.size);
        if (sameDni.docs.some((doc) => doc.id !== client.id)) {
          throw new BusinessError('DNI_TAKEN', DNI_TAKEN_MESSAGE);
        }
      }
      recordWrite();
      transaction.update(clientRef, this.serializeForUpdate(client));
    });
  }

  async deleteAndDecrementClientCount(id: string, organizationId: string): Promise<boolean> {
    const clientRef = this.db.collection(this.collectionName).doc(id);
    const organizationRef = this.db.collection('organizations').doc(organizationId);
    const subscriptionsQuery = this.db
      .collection('subscriptions')
      .where('organizationId', '==', organizationId)
      .where('clientId', '==', id);

    return this.db.runTransaction(async (transaction) => {
      const [clientSnapshot, organizationSnapshot, subscriptions] = await Promise.all([
        transaction.get(clientRef),
        transaction.get(organizationRef),
        transaction.get(subscriptionsQuery),
      ]);
      recordDocReads(2 + subscriptions.size);
      if (!clientSnapshot.exists || clientSnapshot.data()?.organizationId !== organizationId) {
        return false;
      }
      // Una suscripción suspendida conserva deuda: eliminar al cliente la dejaría sin dueño.
      const activeCount = subscriptions.docs.filter((doc) => doc.data().status === 'ACTIVE').length;
      if (activeCount > 0) {
        throw new BusinessError(
          'CLIENT_HAS_ACTIVE_SUBSCRIPTIONS',
          `No se puede eliminar el cliente. Tiene ${activeCount} suscripción(es) activa(s). Suspéndalas o elimínelas primero.`
        );
      }
      if (!subscriptions.empty) {
        throw new BusinessError(
          'CLIENT_HAS_SUBSCRIPTIONS',
          `No se puede eliminar el cliente. Tiene ${subscriptions.size} suscripción(es) suspendida(s). Elimínelas primero.`
        );
      }

      if (!organizationSnapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'Organización no encontrada.');
      }
      const clientCount = organizationSnapshot.data()?.clientCount;
      if (!Number.isInteger(clientCount) || clientCount < 0) {
        throw new BusinessError(
          'PLAN_NOT_CONFIGURED',
          'El contador de clientes no está inicializado. Ejecuta la migración de planes.'
        );
      }

      recordWrite();
      transaction.delete(clientRef);
      recordWrite();
      transaction.update(organizationRef, { clientCount: Math.max(0, clientCount - 1) });
      return true;
    });
  }

  async findByDni(dni: string, organizationId?: string): Promise<Client | undefined> {
    if (!organizationId) {
      const results = await this.listByField('dni', dni);
      return results[0];
    }
    const results = await this.listByFields([
      ['organizationId', organizationId],
      ['dni', dni],
    ]);
    return results[0];
  }

  async listByOrganizationAndDni(organizationId: string, dni: string): Promise<Client[]> {
    return this.listByFields([
      ['organizationId', organizationId],
      ['dni', dni],
    ]);
  }

  async searchBounded(organizationId: string, term: string, limit: number): Promise<Client[]> {
    if (!organizationId) {
      throw new BusinessError('INVALID_QUERY', 'searchBounded requiere organizationId.');
    }
    const trimmed = term.trim();
    if (!trimmed) {
      return [];
    }

    const results = new Map<string, Client>();
    const push = (items: Client[]) => items.forEach((item) => results.set(item.id, item));

    const dni = normalizeDni(trimmed);
    const exactQueries: Array<Promise<Client[]>> = [
      this.listByFields(
        [
          ['organizationId', organizationId],
          ['phone', trimmed],
        ],
        limit
      ).catch(() => [] as Client[]),
    ];
    if (dni) {
      exactQueries.push(
        this.listByFields(
          [
            ['organizationId', organizationId],
            ['dni', dni],
          ],
          limit
        ).catch(() => [] as Client[])
      );
    }
    for (const items of await Promise.all(exactQueries)) {
      push(items);
    }

    if (results.size < limit) {
      const upper = `${trimmed}\uf8ff`;
      const prefix = async (field: 'firstName' | 'lastName'): Promise<Client[]> => {
        const snapshot = await this.db
          .collection(this.collectionName)
          .where('organizationId', '==', organizationId)
          .where(field, '>=', trimmed)
          .where(field, '<=', upper)
          .orderBy(field)
          .limit(limit)
          .get();
        recordQuery();
        recordDocReads(snapshot.size);
        return snapshot.docs.map((doc) => this.deserialize({ id: doc.id, ...doc.data() }));
      };
      const prefixResults = await Promise.all([prefix('firstName'), prefix('lastName')]);
      for (const items of prefixResults) {
        if (results.size >= limit) break;
        push(items);
      }
    }

    return [...results.values()].slice(0, limit);
  }
}

export class PlanFirestoreRepository extends FirestoreRepository<Plan> {
  constructor() {
    super('plans');
  }
}

export class SubscriptionFirestoreRepository extends FirestoreRepository<Subscription> {
  constructor() {
    super('subscriptions');
  }

  async updateLastNotification(
    id: string,
    organizationId: string,
    lastNotification: SubscriptionNotificationState,
    expectedMessageSid?: string
  ): Promise<boolean> {
    const ref = this.db.collection(this.collectionName).doc(id);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      recordDocReads();
      const current = snapshot.data();
      if (!current || current.organizationId !== organizationId) {
        return false;
      }
      if (expectedMessageSid && current.lastNotification?.messageSid !== expectedMessageSid) {
        return false;
      }
      if (current.lastNotification?.messageSid === lastNotification.messageSid) {
        const statusRank: Record<MessageStatus, number> = {
          SENT: 0,
          DELIVERED: 1,
          READ: 2,
          FAILED: 2,
        };
        const currentStatus: unknown = current.lastNotification.status;
        if (
          (currentStatus === 'SENT' ||
            currentStatus === 'DELIVERED' ||
            currentStatus === 'READ' ||
            currentStatus === 'FAILED') &&
          statusRank[currentStatus] > statusRank[lastNotification.status]
        ) {
          return false;
        }
      }

      recordWrite();
      transaction.update(ref, { lastNotification: this.serialize(lastNotification) });
      return true;
    });
  }

  async listByClientId(clientId: string, organizationId?: string): Promise<Subscription[]> {
    if (!organizationId) {
      return this.listByField('clientId', clientId);
    }
    return this.listByFields([
      ['organizationId', organizationId],
      ['clientId', clientId],
    ]);
  }

  async listByPlanId(planId: string, organizationId?: string): Promise<Subscription[]> {
    if (!organizationId) {
      return this.listByField('planId', planId);
    }
    return this.listByFields([
      ['organizationId', organizationId],
      ['planId', planId],
    ]);
  }

  async listByClientIds(clientIds: string[], organizationId?: string): Promise<Subscription[]> {
    const unique = [...new Set(clientIds.filter(Boolean))];
    if (unique.length === 0) {
      return [];
    }

    const MAX_IN_FILTER = 30;
    const results: Subscription[] = [];
    for (let i = 0; i < unique.length; i += MAX_IN_FILTER) {
      const chunk = unique.slice(i, i + MAX_IN_FILTER);
      const filters: QueryFilter[] = [['clientId', 'in', chunk]];
      if (organizationId) {
        filters.unshift(['organizationId', '==', organizationId]);
      }
      const snapshot = await this.buildQuery(filters).get();
      recordQuery();
      recordDocReads(snapshot.size);
      snapshot.docs.forEach((doc) =>
        results.push(this.deserialize({ id: doc.id, ...doc.data() }))
      );
    }
    return results;
  }

  async searchByKitNumberBounded(
    organizationId: string,
    term: string,
    limit: number
  ): Promise<Subscription[]> {
    const trimmed = term.trim().toUpperCase();
    if (!trimmed) {
      return [];
    }
    const snapshot = await this.db
      .collection(this.collectionName)
      .where('organizationId', '==', organizationId)
      .where('kitNumber', '>=', trimmed)
      .where('kitNumber', '<=', `${trimmed}\uf8ff`)
      .orderBy('kitNumber')
      .limit(limit)
      .get();
    recordQuery();
    recordDocReads(snapshot.size);
    return snapshot.docs.map((doc) => this.deserialize({ id: doc.id, ...doc.data() }));
  }

  async updateClientNameByClientId(
    clientId: string,
    organizationId: string | undefined,
    clientName: string,
    clientSortName: string
  ): Promise<number> {
    const subscriptions = await this.listByClientId(clientId, organizationId);
    const updates = subscriptions
      .map((subscription) => ({
        id: subscription.id,
        fields: getClientNameUpdateFields(subscription, { clientName, clientSortName }),
      }))
      .filter(
        (entry): entry is { id: string; fields: { clientName?: string; clientSortName?: string } } =>
          entry.fields !== undefined
      );
    if (updates.length === 0) return 0;

    const db = this.db;
    const BATCH_SIZE = 400;
    let updated = 0;
    for (let i = 0; i < updates.length; i += BATCH_SIZE) {
      const chunk = updates.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      for (const entry of chunk) {
        batch.update(db.collection(this.collectionName).doc(entry.id), entry.fields);
      }
      try {
        await batch.commit();
      } catch (error) {
        console.error('[Subscriptions] Error propagando nombre denormalizado del cliente.', {
          clientId,
          organizationId,
          updatedBeforeFailure: updated,
          failedBatchSize: chunk.length,
          remainingAfterFailedBatch: updates.length - i,
        }, error);
        throw error;
      }
      recordWrite(chunk.length);
      updated += chunk.length;
    }
    return updated;
  }

  /**
   * Consulta accionable del daily job: suscripciones ACTIVE cuyo período
   * actual ya terminó (PAID u OVERDUE) y corresponde generar el siguiente
   * ciclo. Se apoya en el radar denormalizado (currentPeriodStatus /
   * currentPeriodEndDate) para no escanear todo el historial.
   */
  async listGenerationCandidates(
    organizationId: string,
    referenceDate: Date,
    limit = 500
  ): Promise<Subscription[]> {
    const statuses: BillingPeriodStatus[] = ['PAID', 'OVERDUE'];
    const results = await Promise.all(
      statuses.map((currentPeriodStatus) =>
        this.listWhere(
          [
            ['organizationId', '==', organizationId],
            ['status', '==', 'ACTIVE'],
            ['currentPeriodStatus', '==', currentPeriodStatus],
            ['currentPeriodEndDate', '<=', referenceDate],
          ],
          { orderBy: 'currentPeriodEndDate', direction: 'asc', limit }
        )
      )
    );
    return results.flat();
  }

  async listByClientNamePage(params: {
    organizationId: string;
    status?: 'ACTIVE' | 'SUSPENDED';
    clientId?: string;
    hasDebt?: boolean;
    /** Solo las que tienen períodos pendientes: el radar asigna rank 1 cuando pendingPeriods > 0. */
    pendingOnly?: boolean;
    limit: number;
    offset?: number;
    cursor?: string;
    requireTotal?: boolean;
  }): Promise<SubscriptionPage> {
    const filters: QueryFilter[] = [['organizationId', '==', params.organizationId]];
    if (params.status) {
      filters.push(['status', '==', params.status]);
    }
    if (params.clientId) {
      filters.push(['clientId', '==', params.clientId]);
    }
    if (params.hasDebt !== undefined) {
      filters.push(['hasDebt', '==', params.hasDebt]);
    }
    if (params.pendingOnly) {
      filters.push(['radarRank', '==', 1]);
    }

    return this.fetchPage(filters, 'clientSortName', params);
  }

  /**
   * Suscripciones ACTIVE cuyo ciclo actual sigue PENDING y vence dentro de la
   * ventana, de la más próxima a la más lejana.
   */
  async listExpiringPage(params: {
    organizationId: string;
    window: { start: Date; end: Date };
    hasDebt?: boolean;
    limit: number;
    offset?: number;
    cursor?: string;
    requireTotal?: boolean;
  }): Promise<SubscriptionPage> {
    const filters: QueryFilter[] = [
      ['organizationId', '==', params.organizationId],
      ['status', '==', 'ACTIVE'],
      ['currentPeriodStatus', '==', 'PENDING'],
      ['currentPeriodEndDate', '>=', params.window.start],
      ['currentPeriodEndDate', '<=', params.window.end],
    ];
    if (params.hasDebt !== undefined) {
      filters.push(['hasDebt', '==', params.hasDebt]);
    }

    return this.fetchPage(filters, 'currentPeriodEndDate', params);
  }

  private async fetchPage(
    filters: QueryFilter[],
    orderByField: string,
    params: { limit: number; offset?: number; cursor?: string; requireTotal?: boolean }
  ): Promise<SubscriptionPage> {
    const orderByFields = [orderByField];
    let query = this.buildQuery(filters)
      .orderBy(orderByFields[0], 'asc')
      .orderBy(admin.firestore.FieldPath.documentId(), 'asc');

    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    if (decoded && decoded.values.length === orderByFields.length) {
      query = query.startAfter(...decoded.values, decoded.id) as any;
    } else if (params.offset) {
      query = query.offset(params.offset) as any;
    }

    const snapshot = await (query as FirebaseFirestore.Query).limit(params.limit + 1).get();
    recordQuery();
    recordDocReads(snapshot.size);

    const hasExtra = snapshot.docs.length > params.limit;
    const docs = hasExtra ? snapshot.docs.slice(0, params.limit) : snapshot.docs;
    const items = docs.map((doc) => this.deserialize({ id: doc.id, ...doc.data() }));

    let total: number | undefined;
    if (params.requireTotal) {
      const countSnapshot = await this.buildQuery(filters).count().get();
      recordAggregation();
      total = countSnapshot.data().count;
    }

    const lastDoc = docs[docs.length - 1];
    const nextCursor =
      hasExtra && lastDoc
        ? encodeCursor(orderByFields.map((field) => lastDoc.get(field)), lastDoc.id)
        : undefined;

    const hasMore =
      total !== undefined && !decoded
        ? (params.offset ?? 0) + items.length < total
        : hasExtra;

    return { items, total, hasMore, nextCursor };
  }
}

interface SubscriptionPage {
  items: Subscription[];
  total?: number;
  hasMore: boolean;
  nextCursor?: string;
}

export class BillingPeriodFirestoreRepository extends FirestoreRepository<BillingPeriod> {
  constructor() {
    super('billingPeriods');
  }

  async listBySubscriptionId(subscriptionId: string, organizationId?: string): Promise<BillingPeriod[]> {
    if (!organizationId) {
      return this.listByField('subscriptionId', subscriptionId);
    }
    return this.listByFields([
      ['organizationId', organizationId],
      ['subscriptionId', subscriptionId],
    ]);
  }

  /**
   * Consulta accionable del daily job: solo PENDING ya vencidos
   * (endDate <= now). Acotada con límite + orden por endDate para no
   * inspeccionar todo el historial PENDING futuro.
   */
  async listPendingOverdueCandidates(
    organizationId: string,
    referenceDate: Date,
    limit = 500
  ): Promise<BillingPeriod[]> {
    return this.listWhere(
      [
        ['organizationId', '==', organizationId],
        ['status', '==', 'PENDING'],
        ['endDate', '<=', referenceDate],
      ],
      { orderBy: 'endDate', direction: 'asc', limit }
    );
  }

  /**
   * Consulta períodos PAID o PENDING cuyo fin cae en la ventana de recordatorio
   * [startDate, endDate] (día UTC). Permite avisar antes de que venza el período
   * vigente incluso cuando todavía no existe el siguiente período pendiente.
   */
  async listReminderWindowCandidates(
    organizationId: string,
    startDate: Date,
    endDate: Date,
    limit = 500
  ): Promise<BillingPeriod[]> {
    return this.listWhere(
      [
        ['organizationId', '==', organizationId],
        ['status', 'in', ['PAID', 'PENDING']],
        ['endDate', '>=', startDate],
        ['endDate', '<=', endDate],
      ],
      { orderBy: 'endDate', direction: 'asc', limit }
    );
  }

  async deleteBySubscriptionId(subscriptionId: string, organizationId?: string): Promise<number> {
    if (!organizationId) {
      return this.deleteByField('subscriptionId', subscriptionId);
    }
    return this.deleteByFields([
      ['organizationId', organizationId],
      ['subscriptionId', subscriptionId],
    ]);
  }

  async listBySubscriptionIds(
    subscriptionIds: string[],
    organizationId?: string
  ): Promise<BillingPeriod[]> {
    const unique = [...new Set(subscriptionIds.filter(Boolean))];
    if (unique.length === 0) {
      return [];
    }

    const MAX_IN_FILTER = 30;
    const results: BillingPeriod[] = [];
    for (let i = 0; i < unique.length; i += MAX_IN_FILTER) {
      const chunk = unique.slice(i, i + MAX_IN_FILTER);
      const filters: QueryFilter[] = [['subscriptionId', 'in', chunk]];
      if (organizationId) {
        filters.unshift(['organizationId', '==', organizationId]);
      }
      const snapshot = await this.buildQuery(filters).get();
      recordQuery();
      recordDocReads(snapshot.size);
      snapshot.docs.forEach((doc) =>
        results.push(this.deserialize({ id: doc.id, ...doc.data() }))
      );
    }
    return results;
  }
}

export class UserFirestoreRepository extends FirestoreRepository<User> {
  constructor() {
    super('users');
  }

  async findByEmail(email: string): Promise<User | undefined> {
    const results = await this.listByField('email', email);
    return results[0];
  }

  async listByOrganization(organizationId: string): Promise<User[]> {
    return this.listByField('organizationId', organizationId);
  }

  private async assertEmailAvailable(
    transaction: FirebaseFirestore.Transaction,
    user: User
  ): Promise<void> {
    const sameEmail = await transaction.get(
      this.db.collection(this.collectionName).where('email', '==', user.email)
    );
    recordDocReads(sameEmail.size);
    if (sameEmail.docs.some((doc) => doc.id !== user.id)) {
      throw new BusinessError('EMAIL_TAKEN', 'Ya existe un usuario con ese email.');
    }
  }

  /** El email se comprueba dentro de la transacción: dos altas simultáneas no pueden compartirlo. */
  async createWithUniqueEmail(user: User): Promise<void> {
    const ref = this.db.collection(this.collectionName).doc(user.id);
    await this.db.runTransaction(async (transaction) => {
      await this.assertEmailAvailable(transaction, user);
      recordWrite();
      transaction.create(ref, this.serialize(user));
    });
  }

  async updateWithUniqueEmail(user: User): Promise<void> {
    const ref = this.db.collection(this.collectionName).doc(user.id);
    await this.db.runTransaction(async (transaction) => {
      await this.assertEmailAvailable(transaction, user);
      recordWrite();
      transaction.update(ref, this.serializeForUpdate(user));
    });
  }
}

export class AdminInviteFirestoreRepository extends FirestoreRepository<AdminInvite> {
  constructor() {
    super('adminInvites');
  }

  async findByTokenHash(tokenHash: string): Promise<AdminInvite | undefined> {
    const results = await this.listByField('tokenHash', tokenHash);
    return results[0];
  }

  /**
   * Marca la invitación como usada solo si sigue pendiente. Devuelve false si
   * otra solicitud la consumió primero, para que el aceptar sea de un solo uso.
   */
  async consume(inviteId: string, usedAt = new Date()): Promise<boolean> {
    const docRef = this.db.collection(this.collectionName).doc(inviteId);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (!snapshot.exists) return false;
      const data = snapshot.data() as { usedAt?: unknown } | undefined;
      if (data?.usedAt) return false;
      recordWrite();
      transaction.update(docRef, { usedAt });
      return true;
    });
  }

  async release(inviteId: string): Promise<void> {
    const docRef = this.db.collection(this.collectionName).doc(inviteId);
    recordWrite();
    await docRef.update({ usedAt: admin.firestore.FieldValue.delete() });
  }
}

export class RefreshTokenSessionFirestoreRepository extends FirestoreRepository<RefreshTokenSession> {
  constructor() {
    super('refreshTokenSessions');
  }

  async listByUserId(userId: string): Promise<RefreshTokenSession[]> {
    return this.listByField('userId', userId);
  }

  async revokeAllForUser(userId: string): Promise<number> {
    return this.revokeAllForUsers([userId]);
  }

  async revokeAllForUsers(userIds: string[]): Promise<number> {
    const unique = [...new Set(userIds.filter(Boolean))];
    if (unique.length === 0) {
      return 0;
    }

    const MAX_IN_FILTER = 30;
    const now = new Date();
    let revoked = 0;

    for (let i = 0; i < unique.length; i += MAX_IN_FILTER) {
      const chunk = unique.slice(i, i + MAX_IN_FILTER);
      const snapshot = await this.db
        .collection(this.collectionName)
        .where('userId', 'in', chunk)
        .get();
      recordQuery();
      recordDocReads(snapshot.size);

      const docs = snapshot.docs;
      const BATCH_SIZE = 400;
      for (let j = 0; j < docs.length; j += BATCH_SIZE) {
        const chunkDocs = docs.slice(j, j + BATCH_SIZE);
        const batch = this.db.batch();
        chunkDocs.forEach((doc) => {
          batch.update(doc.ref, { revokedAt: now });
        });
        await batch.commit();
        recordWrite(chunkDocs.length);
        revoked += chunkDocs.length;
      }
    }

    return revoked;
  }
}

export class SchedulerConfigFirestoreRepository extends FirestoreRepository<SchedulerConfig> {
  constructor() {
    super('schedulerConfig');
  }

  async getConfig(organizationId: string): Promise<SchedulerConfig> {
    const config = await this.getById(organizationId);
    if (!config) {
      const defaultConfig: SchedulerConfig = {
        id: organizationId,
        enabled: true,
        cronSchedule: '0 0 * * *',
        updatedAt: new Date(),
      };
      await this.create(defaultConfig);
      return defaultConfig;
    }
    return config;
  }

  async updateConfig(updates: Partial<Pick<SchedulerConfig, 'enabled' | 'cronSchedule' | 'lastRun'>>, organizationId: string): Promise<SchedulerConfig> {
    const config = await this.getConfig(organizationId);
    const updated: SchedulerConfig = {
      ...config,
      ...updates,
      updatedAt: new Date(),
    };
    await this.update(updated);
    return updated;
  }
}

export class SchedulerLogFirestoreRepository extends FirestoreRepository<SchedulerLog> {
  constructor() {
    super('schedulerLogs');
  }

  async listByOrganization(organizationId: string, limit = 50): Promise<SchedulerLog[]> {
    const snapshot = await this.db
      .collection(this.collectionName)
      .where('organizationId', '==', organizationId)
      .orderBy('startedAt', 'desc')
      .limit(limit)
      .get();
    recordQuery();
    recordDocReads(snapshot.size);
    return snapshot.docs.map((doc) => this.deserialize({ id: doc.id, ...doc.data() }));
  }

  async createLog(log: SchedulerLog): Promise<void> {
    await this.create(log);
  }
}

export class WhatsAppMessageFirestoreRepository extends FirestoreRepository<WhatsAppMessage> {
  constructor() {
    super('whatsappMessages');
  }

  async listByPhone(phone: string, organizationId?: string): Promise<WhatsAppMessage[]> {
    if (!organizationId) {
      return this.listByField('phone', phone);
    }
    return this.listByFields([
      ['organizationId', organizationId],
      ['phone', phone],
    ]);
  }

  async listByPhonePage(params: {
    organizationId: string;
    phone: string;
    limit: number;
    offset?: number;
    cursor?: string;
  }): Promise<{ items: WhatsAppMessage[]; hasMore: boolean; nextCursor?: string }> {
    const filters: QueryFilter[] = [
      ['organizationId', '==', params.organizationId],
      ['phone', '==', params.phone],
    ];
    let query = this.buildQuery(filters)
      .orderBy('createdAt', 'desc')
      .orderBy(admin.firestore.FieldPath.documentId(), 'desc');

    const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
    if (decoded && decoded.values.length > 0) {
      query = query.startAfter(...decoded.values, decoded.id);
    } else if (params.offset) {
      query = query.offset(params.offset);
    }

    const snapshot = await query.limit(params.limit + 1).get();
    recordQuery();
    recordDocReads(snapshot.size);

    const hasExtra = snapshot.docs.length > params.limit;
    const docs = hasExtra ? snapshot.docs.slice(0, params.limit) : snapshot.docs;
    const lastDoc = docs[docs.length - 1];
    return {
      items: docs.map((doc) => this.deserialize({ id: doc.id, ...doc.data() })),
      hasMore: hasExtra,
      nextCursor:
        hasExtra && lastDoc ? encodeCursor([lastDoc.get('createdAt')], lastDoc.id) : undefined,
    };
  }

  async deleteByPhone(phone: string, organizationId?: string): Promise<number> {
    if (!organizationId) {
      return this.deleteByField('phone', phone);
    }
    return this.deleteByFields([
      ['organizationId', organizationId],
      ['phone', phone],
    ]);
  }

  /** Guarda un mensaje entrante una sola vez: Twilio reintenta el webhook con el mismo SID. */
  async createInboundOnce(message: WhatsAppMessage): Promise<boolean> {
    const ref = this.db.collection(this.collectionName).doc(message.id);
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      recordDocReads();
      if (snapshot.exists) return false;
      recordWrite();
      transaction.create(ref, this.serialize(message));
      return true;
    });
  }

  async findByMessageSid(messageSid: string): Promise<WhatsAppMessage | undefined> {
    const results = await this.listByField('messageSid', messageSid);
    return results[0];
  }

  /**
   * Lectura por lotes para idempotencia del daily job: trae en una sola
   * consulta (por chunks de 30 telefonos, con `in`) los mensajes salientes
   * enviados desde `since`, para no consultar teléfono por teléfono.
   * Reutiliza el índice (organizationId, phone, createdAt).
   */
  async listOutboundSince(params: {
    organizationId: string;
    phones: string[];
    since: Date;
    limit?: number;
  }): Promise<WhatsAppMessage[]> {
    const phones = [...new Set(params.phones.filter(Boolean))];
    if (phones.length === 0) return [];
    const MAX_IN_FILTER = 30;
    const results: WhatsAppMessage[] = [];
    for (let i = 0; i < phones.length; i += MAX_IN_FILTER) {
      const chunk = phones.slice(i, i + MAX_IN_FILTER);
      const messages = await this.listWhere(
        [
          ['organizationId', '==', params.organizationId],
          ['phone', 'in', chunk],
          ['createdAt', '>=', params.since],
        ],
        { orderBy: 'createdAt', direction: 'desc', limit: params.limit ?? 500 }
      );
      results.push(...messages.filter((message) => message.direction === 'OUTBOUND'));
    }
    return results;
  }

  async listFailedSince(organizationId: string, since: Date, limit = 50): Promise<WhatsAppMessage[]> {
    return this.listWhere(
      [
        ['organizationId', '==', organizationId],
        ['status', '==', 'FAILED'],
        ['createdAt', '>=', since],
      ],
      { orderBy: 'createdAt', direction: 'desc', limit }
    );
  }

  async updateStatusByMessageSid(
    message: WhatsAppMessage,
    status: MessageStatus,
    errorMessage?: string
  ): Promise<void> {
    await this.update({
      ...message,
      status,
      ...(errorMessage ? { errorMessage } : {}),
    });
  }

  /** Pasa todos los mensajes de un teléfono de una bandeja a otra. */
  async moveByPhone(
    phone: string,
    fromOrganizationId: string,
    toOrganizationId: string,
    clientId?: string
  ): Promise<number> {
    const snapshot = await this.buildQuery([
      ['organizationId', '==', fromOrganizationId],
      ['phone', '==', phone],
    ]).get();
    recordQuery();
    recordDocReads(snapshot.size);

    const changes = { organizationId: toOrganizationId, ...(clientId ? { clientId } : {}) };
    const MAX_BATCH_WRITES = 400;
    for (let i = 0; i < snapshot.docs.length; i += MAX_BATCH_WRITES) {
      const chunk = snapshot.docs.slice(i, i + MAX_BATCH_WRITES);
      const batch = this.db.batch();
      chunk.forEach((doc) => batch.update(doc.ref, changes));
      recordWrite(chunk.length);
      await batch.commit();
    }
    return snapshot.size;
  }
}

export class WhatsAppConversationFirestoreRepository extends FirestoreRepository<WhatsAppConversationRecord> {
  private cacheTtlMs = Number(process.env.CONVERSATION_CACHE_TTL_MS || 60000);
  private maxConversations = Number(process.env.CONVERSATION_LIST_LIMIT || 500);
  private cache = new Map<string, { items: WhatsAppConversationRecord[]; loadedAt: number }>();

  constructor() {
    super('whatsappConversations');
  }

  static docId(organizationId: string, phone: string): string {
    return `${organizationId}__${phone}`;
  }

  private cacheKey(organizationId?: string): string {
    return organizationId ?? '__all__';
  }

  private toRecord(data: any, id: string): WhatsAppConversationRecord {
    const lastMessage = data?.lastMessage
      ? { ...data.lastMessage, createdAt: toDate(data.lastMessage.createdAt) }
      : undefined;
    return {
      id,
      organizationId: data?.organizationId,
      phone: data?.phone,
      clientId: data?.clientId,
      profileName: data?.profileName,
      lastMessage,
      messageCount: data?.messageCount ?? 0,
      hasUnread: data?.hasUnread === true,
      lastReadAt: toDate(data?.lastReadAt),
      lastBotMenuSentAt: toDate(data?.lastBotMenuSentAt),
      createdAt: toDate(data?.createdAt) ?? new Date(),
      updatedAt: toDate(data?.updatedAt) ?? new Date(),
    } as WhatsAppConversationRecord;
  }

  private sortByLastMessage(items: WhatsAppConversationRecord[]): void {
    items.sort((a, b) => {
      const at = a.lastMessage?.createdAt ? a.lastMessage.createdAt.getTime() : 0;
      const bt = b.lastMessage?.createdAt ? b.lastMessage.createdAt.getTime() : 0;
      return bt - at;
    });
  }

  private upsertInCaches(record: WhatsAppConversationRecord): void {
    for (const [key, entry] of this.cache) {
      if (key !== '__all__' && key !== this.cacheKey(record.organizationId)) {
        continue;
      }
      const index = entry.items.findIndex((c) => c.id === record.id);
      if (index >= 0) {
        entry.items[index] = record;
      } else {
        entry.items.push(record);
      }
      this.sortByLastMessage(entry.items);
    }
  }

  private removeFromCaches(organizationId: string, phone: string): void {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, phone);
    for (const entry of this.cache.values()) {
      const index = entry.items.findIndex((c) => c.id === id);
      if (index >= 0) {
        entry.items.splice(index, 1);
      }
    }
  }

  /** Las conversaciones de un teléfono en todas las organizaciones, la más reciente primero. */
  async listByPhone(phone: string): Promise<WhatsAppConversationRecord[]> {
    const snapshot = await this.buildQuery([['phone', '==', phone]]).get();
    recordQuery(snapshot.size);
    const items = snapshot.docs.map((doc) => this.toRecord(doc.data(), doc.id));
    this.sortByLastMessage(items);
    return items;
  }

  async listByOrganization(organizationId?: string): Promise<WhatsAppConversationRecord[]> {
    const key = this.cacheKey(organizationId);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.loadedAt < this.cacheTtlMs) {
      return cached.items;
    }

    const filters: QueryFilter[] = organizationId
      ? [['organizationId', '==', organizationId]]
      : [];
    const snapshot = await this.buildQuery(filters)
      .orderBy('updatedAt', 'desc')
      .limit(this.maxConversations)
      .get();
    recordQuery();
    recordDocReads(snapshot.size);
    const items = snapshot.docs.map((doc) => this.toRecord(doc.data(), doc.id));
    this.sortByLastMessage(items);
    this.cache.set(key, { items, loadedAt: Date.now() });
    return items;
  }

  private applyMessageToRecord(
    existing: WhatsAppConversationRecord | undefined,
    message: WhatsAppMessage,
    id: string,
    organizationId: string,
    now: Date
  ): WhatsAppConversationRecord {
    const incomingAt = toDate(message.createdAt)?.getTime() ?? now.getTime();

    if (!existing) {
      return {
        id,
        organizationId,
        phone: message.phone,
        clientId: message.clientId,
        profileName: message.profileName,
        lastMessage: message,
        messageCount: 1,
        hasUnread: message.direction === 'INBOUND',
        createdAt: now,
        updatedAt: now,
      };
    }

    const existingLastAt = existing.lastMessage?.createdAt?.getTime() ?? 0;
    const isNewer = incomingAt >= existingLastAt;
    const hasUnread =
      message.direction === 'INBOUND' ? true : existing.hasUnread === true;

    return {
      ...existing,
      clientId: message.clientId ?? existing.clientId,
      profileName: message.profileName ?? existing.profileName,
      lastMessage: isNewer ? message : existing.lastMessage,
      messageCount: existing.messageCount + 1,
      hasUnread,
      updatedAt: existing.updatedAt.getTime() >= now.getTime() ? existing.updatedAt : now,
    };
  }

  async upsertFromMessage(message: WhatsAppMessage, organizationId: string): Promise<void> {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, message.phone);
    const docRef = this.db.collection(this.collectionName).doc(id);
    const now = new Date();

    const record = await this.db.runTransaction(async (tx) => {
      recordDocReads();
      const doc = await tx.get(docRef);
      const updated = this.applyMessageToRecord(
        doc.exists ? this.toRecord(doc.data(), id) : undefined,
        message,
        id,
        organizationId,
        now
      );
      recordWrite();
      tx.set(docRef, this.serialize(updated));
      return updated;
    });

    this.upsertInCaches(record);
    if (record.hasUnread) {
      invalidateBadges(organizationId);
    }
  }

  async upsertManyFromMessages(messages: WhatsAppMessage[], organizationId: string): Promise<void> {
    if (messages.length === 0) return;

    // Cada mensaje en su transacción: un lote leído antes podría pisar uno entrante simultáneo.
    for (const message of messages) {
      await this.upsertFromMessage(message, organizationId);
    }
  }

  /**
   * Marca una conversación como leída (estado compartido de la organización).
   * No toca `updatedAt` para no reordenar el listado por una simple lectura.
   */
  async markRead(organizationId: string, phone: string, readAt: Date = new Date()): Promise<boolean> {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, phone);
    const docRef = this.db.collection(this.collectionName).doc(id);
    const updated = await this.db.runTransaction(async (transaction) => {
      recordDocReads();
      const doc = await transaction.get(docRef);
      if (!doc.exists) {
        return false;
      }

      const record = this.toRecord(doc.data(), id);
      if (record.hasUnread !== true && record.lastReadAt) {
        return true;
      }

      record.hasUnread = false;
      record.lastReadAt = readAt;

      recordWrite();
      transaction.set(docRef, this.serialize(record));
      return record;
    });

    if (typeof updated === 'boolean') {
      return updated;
    }
    this.upsertInCaches(updated);
    invalidateBadges(organizationId);
    return true;
  }

  async tryAcquireBotMenu(
    organizationId: string,
    phone: string,
    cooldownMs: number,
    now: Date = new Date()
  ): Promise<boolean> {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, phone);
    const docRef = this.db.collection(this.collectionName).doc(id);
    const acquired = await this.db.runTransaction(async (transaction) => {
      recordDocReads();
      const snapshot = await transaction.get(docRef);
      if (!snapshot.exists) {
        return false;
      }
      const record = this.toRecord(snapshot.data(), id);
      const lastSentAt = record.lastBotMenuSentAt?.getTime() ?? 0;
      if (lastSentAt > 0 && now.getTime() - lastSentAt < cooldownMs) {
        return false;
      }
      record.lastBotMenuSentAt = now;
      record.updatedAt = record.updatedAt.getTime() >= now.getTime()
        ? record.updatedAt
        : now;
      recordWrite();
      transaction.set(docRef, this.serialize(record));
      this.upsertInCaches(record);
      return true;
    });
    return acquired;
  }

  /**
   * Cuenta las conversaciones con mensajes entrantes sin leer de la
   * organización. Usa una agregación `count()`: no lee documentos completos.
   */
  async countUnread(organizationId: string): Promise<number> {
    const snapshot = await this.buildQuery([
      ['organizationId', '==', organizationId],
      ['hasUnread', '==', true],
    ])
      .count()
      .get();
    recordAggregation();
    return snapshot.data().count;
  }

  async updateLastMessageStatus(
    organizationId: string,
    phone: string,
    messageSid: string,
    status: MessageStatus,
    errorMessage?: string
  ): Promise<void> {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, phone);
    const docRef = this.db.collection(this.collectionName).doc(id);
    const updated = await this.db.runTransaction(async (transaction) => {
      recordDocReads();
      const doc = await transaction.get(docRef);
      if (!doc.exists) {
        return undefined;
      }

      const record = this.toRecord(doc.data(), id);
      if (record.lastMessage?.messageSid !== messageSid) {
        return undefined;
      }

      record.lastMessage = {
        ...record.lastMessage,
        status,
        ...(errorMessage ? { errorMessage } : {}),
      };
      record.updatedAt = new Date();

      recordWrite();
      transaction.set(docRef, this.serialize(record));
      return record;
    });

    if (updated) {
      this.upsertInCaches(updated);
    }
  }

  async deleteByPhone(organizationId: string, phone: string): Promise<void> {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, phone);
    recordWrite();
    await this.db.collection(this.collectionName).doc(id).delete();
    this.removeFromCaches(organizationId, phone);
    invalidateBadges(organizationId);
  }

  async exists(organizationId: string, phone: string): Promise<boolean> {
    const id = WhatsAppConversationFirestoreRepository.docId(organizationId, phone);
    const doc = await this.db.collection(this.collectionName).doc(id).get();
    recordDocReads();
    return doc.exists;
  }

  /**
   * Pasa la conversación de un teléfono de una bandeja a otra. Si el destino ya tenía una con
   * ese teléfono, las une: conserva el mensaje más reciente y suma los contadores.
   */
  async moveToOrganization(
    phone: string,
    fromOrganizationId: string,
    toOrganizationId: string,
    clientId?: string
  ): Promise<boolean> {
    const sourceId = WhatsAppConversationFirestoreRepository.docId(fromOrganizationId, phone);
    const targetId = WhatsAppConversationFirestoreRepository.docId(toOrganizationId, phone);
    const collection = this.db.collection(this.collectionName);
    const now = new Date();

    const moved = await this.db.runTransaction(async (transaction) => {
      const sourceDoc = await transaction.get(collection.doc(sourceId));
      const targetDoc = await transaction.get(collection.doc(targetId));
      recordDocReads(2);
      if (!sourceDoc.exists) return undefined;

      const source = this.toRecord(sourceDoc.data(), sourceId);
      const target = targetDoc.exists ? this.toRecord(targetDoc.data(), targetId) : undefined;
      const sourceLastAt = source.lastMessage?.createdAt?.getTime() ?? 0;
      const targetLastAt = target?.lastMessage?.createdAt?.getTime() ?? 0;
      const lastMessage = target && targetLastAt > sourceLastAt ? target.lastMessage : source.lastMessage;
      const resolvedClientId = clientId ?? target?.clientId;

      const record: WhatsAppConversationRecord = {
        ...source,
        ...target,
        id: targetId,
        organizationId: toOrganizationId,
        phone,
        clientId: resolvedClientId,
        profileName: source.profileName ?? target?.profileName,
        lastMessage: lastMessage && {
          ...lastMessage,
          organizationId: toOrganizationId,
          clientId: resolvedClientId ?? lastMessage.clientId,
        },
        messageCount: source.messageCount + (target?.messageCount ?? 0),
        hasUnread: source.hasUnread === true || target?.hasUnread === true,
        createdAt: target && target.createdAt < source.createdAt ? target.createdAt : source.createdAt,
        updatedAt: now,
      };

      recordWrite(2);
      transaction.set(collection.doc(targetId), this.serialize(record));
      transaction.delete(collection.doc(sourceId));
      return record;
    });

    if (!moved) return false;
    this.removeFromCaches(fromOrganizationId, phone);
    this.upsertInCaches(moved);
    invalidateBadges(fromOrganizationId);
    invalidateBadges(toOrganizationId);
    return true;
  }
}

export class PushSubscriptionFirestoreRepository extends FirestoreRepository<PushSubscription> {
  constructor() {
    super('pushSubscriptions');
  }

  async findByEndpoint(endpoint: string): Promise<PushSubscription | undefined> {
    const results = await this.listByField('endpoint', endpoint);
    return results[0];
  }

  async listByAdminId(adminId: string, organizationId?: string): Promise<PushSubscription[]> {
    const filters: Array<[string, any]> = [['adminId', adminId]];
    if (organizationId) filters.push(['organizationId', organizationId]);
    return this.listByFields(filters);
  }

  async listByAdminIds(adminIds: string[], organizationId?: string): Promise<PushSubscription[]> {
    const unique = [...new Set(adminIds.filter(Boolean))];
    if (unique.length === 0) {
      return [];
    }

    const MAX_IN_FILTER = 30;
    const results: PushSubscription[] = [];
    for (let i = 0; i < unique.length; i += MAX_IN_FILTER) {
      const chunk = unique.slice(i, i + MAX_IN_FILTER);
      const filters: QueryFilter[] = [['adminId', 'in', chunk]];
      if (organizationId) filters.push(['organizationId', '==', organizationId]);
      const snapshot = await this.buildQuery(filters).get();
      recordQuery();
      recordDocReads(snapshot.size);
      snapshot.docs.forEach((doc) =>
        results.push(this.deserialize({ id: doc.id, ...doc.data() }))
      );
    }
    return results;
  }

  async listByOrganization(organizationId: string): Promise<PushSubscription[]> {
    return this.listByField('organizationId', organizationId);
  }

  async upsertByEndpoint(
    endpoint: string,
    data: { organizationId: string; adminId: string; p256dh: string; auth: string; userAgent?: string }
  ): Promise<PushSubscription> {
    return this.db.runTransaction(async (transaction) => {
      const query = this.db.collection(this.collectionName)
        .where('endpoint', '==', endpoint)
        .limit(1);
      const snapshot = await transaction.get(query);
      const now = new Date();
      const existing = snapshot.empty
        ? undefined
        : this.deserialize({ id: snapshot.docs[0].id, ...snapshot.docs[0].data() });

      const subscription: PushSubscription = existing
        ? {
            ...existing,
            organizationId: data.organizationId,
            adminId: data.adminId,
            p256dh: data.p256dh,
            auth: data.auth,
            userAgent: data.userAgent,
            updatedAt: now,
          }
        : {
            id: createId(),
            organizationId: data.organizationId,
            adminId: data.adminId,
            endpoint,
            p256dh: data.p256dh,
            auth: data.auth,
            userAgent: data.userAgent,
            createdAt: now,
            updatedAt: now,
          };

      transaction.set(
        this.db.collection(this.collectionName).doc(subscription.id),
        this.serialize(subscription)
      );
      return subscription;
    });
  }
}

export class DomainEventFirestoreRepository extends FirestoreRepository<DomainEvent> {
  constructor() {
    super('domainEvents');
  }
}

export class PaymentReportFirestoreRepository extends FirestoreRepository<PaymentReport> {
  constructor() {
    super('paymentReports');
  }

}

export class OrganizationPlanPaymentReportFirestoreRepository extends FirestoreRepository<OrganizationPlanPaymentReport> {
  constructor() {
    super('organizationPlanPaymentReports');
  }

  /** Rechaza el reporte solo si sigue pendiente. */
  async reject(rejected: OrganizationPlanPaymentReport): Promise<void> {
    const docRef = this.db.collection(this.collectionName).doc(rejected.id);
    await this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(docRef);
      recordDocReads();
      if (snapshot.data()?.status !== 'PENDING') {
        throw new BusinessError(
          'PLAN_PAYMENT_REPORT_ALREADY_REVIEWED',
          'Este reporte ya fue revisado.'
        );
      }
      recordWrite();
      transaction.set(docRef, this.serialize(rejected));
    });
  }

  async findPendingByOrganization(organizationId: string): Promise<OrganizationPlanPaymentReport | undefined> {
    const results = await this.listByFields(
      [
        ['organizationId', organizationId],
        ['status', 'PENDING'],
      ],
      1
    );
    return results[0];
  }
}

export class OrganizationPlanPaymentFirestoreRepository extends FirestoreRepository<OrganizationPlanPayment> {
  constructor() {
    super('organizationPlanPayments');
  }
}

export class PlanQuoteRequestFirestoreRepository extends FirestoreRepository<PlanQuoteRequest> {
  constructor() {
    super('planQuoteRequests');
  }
}

export class PlanPageVisitFirestoreRepository extends FirestoreRepository<PlanPageVisit> {
  constructor() {
    super('planPageVisits');
  }

  async recordIfMissing(visit: PlanPageVisit): Promise<boolean> {
    const ref = this.db.collection(this.collectionName).doc(visit.id);
    recordWrite();
    try {
      await ref.create(this.serialize(visit));
      return true;
    } catch (error) {
      const code = (error as { code?: string | number }).code;
      if (code === 6 || code === 'already-exists' || code === 'ALREADY_EXISTS') {
        return false;
      }
      throw error;
    }
  }

  async listSince(start: Date, limit: number): Promise<PlanPageVisit[]> {
    return this.listWhere(
      [['visitedAt', '>=', start]],
      { orderBy: 'visitedAt', direction: 'desc', limit },
    );
  }
}

export class JobLockFirestoreRepository {
  private collectionName = 'jobLocks';

  private get db() {
    return getFirestore();
  }

  async acquire(organizationId: string, instanceId: string, ttlMs: number): Promise<boolean> {
    const lockRef = this.db.collection(this.collectionName).doc(organizationId);
    const now = Date.now();

    try {
      await this.db.runTransaction(async (tx) => {
        recordDocReads();
        const doc = await tx.get(lockRef);
        if (doc.exists) {
          const data = doc.data() as { expiresAt?: number } | undefined;
          if (data?.expiresAt && data.expiresAt > now) {
            throw new Error('JOB_LOCKED');
          }
        }
        recordWrite();
        tx.set(lockRef, { instanceId, lockedAt: now, expiresAt: now + ttlMs });
      });
      return true;
    } catch (error) {
      if ((error as Error).message !== 'JOB_LOCKED') {
        console.warn(`[JobLock] Error adquiriendo lock para ${organizationId}:`, error);
      }
      return false;
    }
  }

  async remove(organizationId: string): Promise<void> {
    recordWrite();
    await this.db.collection(this.collectionName).doc(organizationId).delete();
  }

  async release(organizationId: string, instanceId: string): Promise<void> {
    const lockRef = this.db.collection(this.collectionName).doc(organizationId);
    recordDocReads();
    const doc = await lockRef.get();
    if (doc.exists && doc.data()?.instanceId === instanceId) {
      recordWrite();
      await lockRef.delete();
    }
  }
}

/**
 * La cuenta de WhatsApp de la plataforma. Se guarda aparte de las organizaciones, pero se lee
 * con su misma forma para reutilizar la configuración, las plantillas y los envíos.
 */
export class PlatformWhatsAppFirestoreRepository extends FirestoreRepository<Organization> {
  private cached?: { account: Organization; loadedAt: number };

  private get cacheTtlMs(): number {
    return Number(process.env.PLATFORM_WHATSAPP_CACHE_TTL_MS ?? 60000);
  }

  constructor() {
    super('platform');
  }

  private get docRef() {
    return this.db.collection(this.collectionName).doc('whatsapp');
  }

  private toAccount(data: FirebaseFirestore.DocumentData | undefined): Organization {
    return {
      id: PLATFORM_WHATSAPP_ID,
      name: 'Plataforma',
      active: true,
      whatsappMode: 'platform',
      twilio: data?.twilio,
      whatsappNotifications: data?.whatsappNotifications ?? createInitialWhatsAppNotifications(),
      createdAt: new Date(0),
    };
  }

  private remember(account: Organization): Organization {
    this.cached = { account, loadedAt: Date.now() };
    return account;
  }

  /** Se consulta en cada envío, así que se guarda en memoria unos segundos. */
  async get(): Promise<Organization> {
    if (this.cached && Date.now() - this.cached.loadedAt < this.cacheTtlMs) {
      return this.cached.account;
    }
    const snapshot = await this.docRef.get();
    recordDocReads();
    return this.remember(this.toAccount(snapshot.data()));
  }

  async updateWhatsAppConfiguration(
    _id: string,
    twilio: OrganizationTwilioConfig | undefined,
    whatsappNotifications: Organization['whatsappNotifications'],
  ): Promise<Organization> {
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(this.docRef);
      recordDocReads();
      const current = this.toAccount(snapshot.data());
      const applyClaims = await planTwilioPhoneClaimChange(
        this.db,
        transaction,
        PLATFORM_WHATSAPP_ID,
        current.twilio?.phoneNumber,
        twilio?.phoneNumber,
      );
      transaction.set(this.docRef, this.serialize({
        ...(twilio ? { twilio } : {}),
        ...(whatsappNotifications ? { whatsappNotifications } : {}),
      }));
      recordWrite();
      applyClaims();
      return this.remember(this.toAccount({ twilio, whatsappNotifications }));
    });
  }

  async migrateOrganizationToPlatform(
    organizationId: string,
    expectedTwilio: OrganizationTwilioConfig,
    apply = true
  ): Promise<{ organization: Organization; platform: Organization; migratedTemplates: OrganizationWhatsAppTemplateKey[] }> {
    if (!organizationId || organizationId === PLATFORM_WHATSAPP_ID || organizationId === '__unassigned__') {
      throw new BusinessError('INVALID_DATA', 'Indica una organización válida para migrar.');
    }

    const result = await this.db.runTransaction(async (transaction) => {
      const organizationRef = this.db.collection('organizations').doc(organizationId);
      const [organizationSnapshot, platformSnapshot] = await Promise.all([
        transaction.get(organizationRef),
        transaction.get(this.docRef),
      ]);
      recordDocReads(2);
      if (!organizationSnapshot.exists) {
        throw new BusinessError('ORGANIZATION_NOT_FOUND', 'La organización no existe.');
      }

      const organization = deserializeOrganization(organizationId, organizationSnapshot.data()!);
      const twilio = organization.twilio;
      if (
        !twilio?.accountSid ||
        !twilio.authToken ||
        !twilio.phoneNumber ||
        twilio.enabled === false
      ) {
        throw new BusinessError(
          'WHATSAPP_NOT_CONFIGURED',
          'La organización debe tener una cuenta Twilio completa y habilitada para migrarla.'
        );
      }
      if (
        twilio.accountSid !== expectedTwilio.accountSid ||
        twilio.authToken !== expectedTwilio.authToken ||
        twilio.phoneNumber !== expectedTwilio.phoneNumber
      ) {
        throw new BusinessError(
          'WHATSAPP_PLATFORM_CONFLICT',
          'La configuración de Twilio cambió durante la migración. Recarga e inténtalo de nuevo.'
        );
      }

      const platform = this.toAccount(platformSnapshot.data());
      const platformTwilio = platform.twilio;
      if (
        platformTwilio &&
        (platformTwilio.accountSid !== twilio.accountSid ||
          platformTwilio.authToken !== twilio.authToken ||
          platformTwilio.phoneNumber !== twilio.phoneNumber ||
          platformTwilio.enabled === false)
      ) {
        throw new BusinessError(
          'WHATSAPP_PLATFORM_CONFLICT',
          'La cuenta de la plataforma ya tiene otra configuración Twilio; no se modificó ninguna cuenta.'
        );
      }

      const phone = twilio.phoneNumber;
      const claimRef = twilioPhoneClaimRef(this.db, phone);
      const [claimSnapshot, ownersSnapshot] = await Promise.all([
        transaction.get(claimRef),
        transaction.get(this.db.collection('organizations').where('twilio.phoneNumber', '==', phone)),
      ]);
      recordDocReads(1 + ownersSnapshot.size);
      const claimOwner = claimSnapshot.data()?.organizationId;
      const hasOtherOwner = ownersSnapshot.docs.some((doc) => doc.id !== organizationId);
      if (
        (claimOwner && claimOwner !== organizationId && claimOwner !== PLATFORM_WHATSAPP_ID) ||
        hasOtherOwner
      ) {
        throw new BusinessError(
          'TWILIO_NUMBER_IN_USE',
          'El número Twilio está asociado a otra organización; no se modificó ninguna cuenta.'
        );
      }

      const sourceConfig = resolveWhatsAppNotificationConfig(organization);
      const platformConfig = resolveWhatsAppNotificationConfig(platform);
      const templates = { ...platformConfig.templates };
      const templateRequests = { ...platformConfig.templateRequests };
      const templateModes = { ...platformConfig.templateModes };
      const migratedTemplates: OrganizationWhatsAppTemplateKey[] = [];

      for (const [rawKey, contentSid] of Object.entries(organization.whatsappNotifications?.templates ?? {})) {
        const key = rawKey as OrganizationWhatsAppTemplateKey;
        const alreadyConfigured = Boolean(templates[key]);
        if (alreadyConfigured && templates[key] !== contentSid) {
          throw new BusinessError(
            'WHATSAPP_PLATFORM_CONFLICT',
            `La plantilla "${key}" ya tiene otro SID en la cuenta de la plataforma.`
          );
        }
        templates[key] = contentSid;
        if (!alreadyConfigured) templateModes[key] = 'own';
        migratedTemplates.push(key);
      }
      for (const [rawKey, request] of Object.entries(organization.whatsappNotifications?.templateRequests ?? {})) {
        const key = rawKey as OrganizationWhatsAppTemplateKey;
        const existing = templateRequests[key];
        if (existing && existing.contentSid !== request?.contentSid) {
          throw new BusinessError(
            'WHATSAPP_PLATFORM_CONFLICT',
            `La solicitud de plantilla "${key}" ya tiene otro SID en la cuenta de la plataforma.`
          );
        }
        if (request) {
          templateRequests[key] = request;
          if (!existing) templateModes[key] = 'own';
        }
      }

      const migratedPlatform: Organization = {
        ...platform,
        twilio,
        whatsappNotifications: {
          ...platformConfig,
          templates,
          templateModes,
          templateRequests,
        },
      };
      const migratedOrganization: Organization = {
        ...organization,
        twilio: undefined,
        whatsappMode: 'platform',
        whatsappNotifications: { rules: sourceConfig.rules, templates: {} },
      };

      if (apply) {
        transaction.set(
          this.docRef,
          {
            twilio,
            whatsappNotifications: this.serialize(migratedPlatform.whatsappNotifications),
          },
          { merge: true }
        );
        transaction.update(organizationRef, {
          twilio: admin.firestore.FieldValue.delete(),
          whatsappMode: 'platform',
          whatsappNotifications: this.serialize(migratedOrganization.whatsappNotifications),
        });
        transaction.set(claimRef, { organizationId: PLATFORM_WHATSAPP_ID, updatedAt: new Date() });
        recordWrite(3);
      }

      return { organization: migratedOrganization, platform: migratedPlatform, migratedTemplates };
    });

    return { ...result, platform: apply ? this.remember(result.platform) : result.platform };
  }

  async mutateWhatsAppNotifications(
    _id: string,
    mutate: (current: Organization) => NonNullable<Organization['whatsappNotifications']>,
  ): Promise<Organization> {
    return this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(this.docRef);
      recordDocReads();
      const current = this.toAccount(snapshot.data());
      const whatsappNotifications = mutate(current);
      transaction.set(this.docRef, this.serialize({
        ...(current.twilio ? { twilio: current.twilio } : {}),
        whatsappNotifications,
      }));
      recordWrite();
      return this.remember({ ...current, whatsappNotifications });
    });
  }
}

export const platformWhatsAppRepository = new PlatformWhatsAppFirestoreRepository();
export const organizationRepository = new OrganizationFirestoreRepository();
export const clientRepository = new ClientFirestoreRepository();
export const planRepository = new PlanFirestoreRepository();
export const subscriptionRepository = new SubscriptionFirestoreRepository();
export const billingPeriodRepository = new BillingPeriodFirestoreRepository();
export const userRepository = new UserFirestoreRepository();
export const adminInviteRepository = new AdminInviteFirestoreRepository();
export const refreshTokenSessionRepository = new RefreshTokenSessionFirestoreRepository();
export const schedulerConfigRepository = new SchedulerConfigFirestoreRepository();
export const schedulerLogRepository = new SchedulerLogFirestoreRepository();
export const whatsappMessageRepository = new WhatsAppMessageFirestoreRepository();
export const whatsappConversationRepository = new WhatsAppConversationFirestoreRepository();
export const pushSubscriptionRepository = new PushSubscriptionFirestoreRepository();
export const domainEventRepository = new DomainEventFirestoreRepository();
export const paymentReportRepository = new PaymentReportFirestoreRepository();
export const organizationPlanPaymentReportRepository =
  new OrganizationPlanPaymentReportFirestoreRepository();
export const organizationPlanPaymentRepository = new OrganizationPlanPaymentFirestoreRepository();
export const planQuoteRequestRepository = new PlanQuoteRequestFirestoreRepository();
export const planPageVisitRepository = new PlanPageVisitFirestoreRepository();
export const jobLockRepository = new JobLockFirestoreRepository();
