import type {
  WhatsAppNotificationType,
  WhatsAppTemplateKey,
  WhatsAppTemplateVariable,
} from './whatsapp-templates';

export interface Identifiable {
  id: string;
}

export type UserRole = 'super-admin' | 'admin';
export type SubscriptionStatus = 'ACTIVE' | 'SUSPENDED';
export type SubscriptionSuspensionSource = 'AUTOMATIC' | 'MANUAL';
export type BillingPeriodStatus = 'PENDING' | 'PAID' | 'OVERDUE';
export type BusinessPlanKey = 'basico' | 'pro' | 'negocio' | 'a-medida';
export type OrganizationPlanStatus = 'prueba' | 'activo' | 'vencido' | 'suspendido';
export type OrganizationPlanPaymentMethod = 'transferencia' | 'usdt' | 'efectivo';

export interface OrganizationTwilioConfig {
  accountSid?: string;
  authToken?: string;
  phoneNumber?: string;
  enabled?: boolean;
}

export interface OrganizationWhatsAppRules {
  reminderDaysBefore: number[];
  dueDateWarningEnabled: boolean;
  suspensionNoticeEnabled: boolean;
}

export type OrganizationWhatsAppTemplates = Partial<Record<WhatsAppTemplateKey, string>>;

export type OrganizationWhatsAppTemplateKey = WhatsAppTemplateKey;

export type WhatsAppTemplateRequestStatus = 'pending' | 'approved' | 'rejected' | 'blocked';

/** Versión preparada para registrar manualmente en Meta antes de activarla en Twilio. */
export interface OrganizationWhatsAppTemplateRequest {
  /** Los registros antiguos ya tenían un SID antes de confirmarse la aprobación. */
  contentSid?: string;
  name: string;
  body: string;
  /** Contrato de esta versión, en el orden posicional que consumirá Twilio. */
  variables?: WhatsAppTemplateVariable[];
  mode?: WhatsAppMode;
  status: WhatsAppTemplateRequestStatus;
  rejectionReason?: string;
  preparedAt?: string;
  reviewedAt?: string;
  /** Compatibilidad con solicitudes creadas por versiones anteriores. */
  submittedAt?: string;
}

/** Quién envía los avisos: la cuenta de la plataforma o la cuenta de Twilio de la organización. */
export type WhatsAppMode = 'platform' | 'own';

/** Contrato persistido junto al SID activo, para no inferirlo desde el nombre del aviso. */
export interface OrganizationWhatsAppTemplateContract {
  contentSid: string;
  name: string;
  body: string;
  variables: WhatsAppTemplateVariable[];
  mode: WhatsAppMode;
}

export interface OrganizationWhatsAppConfig {
  rules: OrganizationWhatsAppRules;
  templates: OrganizationWhatsAppTemplates;
  /** Orden de variables asociado a cada SID activo; permite conservar plantillas migradas. */
  templateModes?: Partial<Record<OrganizationWhatsAppTemplateKey, WhatsAppMode>>;
  templateContracts?: Partial<Record<OrganizationWhatsAppTemplateKey, OrganizationWhatsAppTemplateContract>>;
  templateRequests?: Partial<Record<OrganizationWhatsAppTemplateKey, OrganizationWhatsAppTemplateRequest>>;
  /** Último mensaje de prueba enviado desde la configuración (ISO 8601). */
  lastTestAt?: string;
}

export interface Organization {
  id: string;
  name: string;
  slug?: string;
  active: boolean;
  plan?: BusinessPlanKey;
  clientLimit?: number;
  planStatus?: OrganizationPlanStatus;
  billingDay?: number;
  trialEndsAt?: Date | null;
  planExpiresAt?: Date | null;
  clientCount?: number;
  planUpdatedAt?: Date;
  planUpdatedBy?: string;
  twilio?: OrganizationTwilioConfig;
  whatsappNotifications?: OrganizationWhatsAppConfig;
  /** Sin valor: `own` si ya tenía su cuenta de Twilio; si no, `platform`. */
  whatsappMode?: WhatsAppMode;
  /** Mensajes enviados con la cuenta de la plataforma en `month` (YYYY-MM, UTC). */
  whatsappUsage?: { month: string; count: number };
  createdAt: Date;
  createdBy?: string;
}

export interface OrganizationPlanPayment {
  id: string;
  organizationId: string;
  paidAt: Date;
  amount: number;
  method: OrganizationPlanPaymentMethod;
  plan: BusinessPlanKey;
  months?: number;
  newPlanExpiresAt: Date;
  notes?: string;
  createdBy: string;
  createdAt: Date;
}

export type OrganizationPlanPaymentReportStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface OrganizationPlanPaymentReport {
  id: string;
  organizationId: string;
  plan: BusinessPlanKey;
  amount: number;
  method: OrganizationPlanPaymentMethod;
  paidAt: Date;
  months: number;
  clientLimit?: number;
  reference?: string;
  notes?: string;
  /** Pago hecho al darse de alta: su mes corre desde el alta, no desde el fin de la prueba. */
  signupPayment?: boolean;
  status: OrganizationPlanPaymentReportStatus;
  createdAt: Date;
  createdByUserId: string;
  reviewedAt?: Date;
  reviewedByUserId?: string;
  reviewNotes?: string;
  appliedPaymentId?: string;
}

export type PlanQuoteRequestStatus = 'NEW' | 'CONTACTED' | 'CLOSED';

export interface PlanQuoteRequest {
  id: string;
  name: string;
  email: string;
  phone?: string;
  organizationName?: string;
  estimatedClients: number;
  message?: string;
  status: PlanQuoteRequestStatus;
  reviewNotes?: string;
  createdAt: Date;
  updatedAt: Date;
  handledBy?: string;
  handledAt?: Date;
}

export interface PlanPageVisit {
  id: string;
  visitedAt: Date;
  expiresAt: Date;
  referrerHost?: string;
  campaignSource?: string;
  campaignMedium?: string;
  campaignName?: string;
  deviceType: 'mobile' | 'tablet' | 'desktop';
  browserFamily: 'Chrome' | 'Edge' | 'Firefox' | 'Safari' | 'Other';
}

export interface User {
  id: string;
  name: string;
  email: string;
  password: string;
  role: UserRole;
  organizationId: string | null;
  phone?: string;
  lastLoginAt?: Date;
  mustChangePassword?: boolean;
  createdAt: Date;
}

export interface AdminInvite {
  id: string;
  tokenHash: string;
  userId: string;
  organizationId: string;
  email: string;
  expiresAt: Date;
  usedAt?: Date;
  createdAt: Date;
  createdBy: string;
}

export interface RefreshTokenSession {
  id: string;
  userId: string;
  tokenHash: string;
  rememberMe?: boolean;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date;
  revokedAt?: Date;
  replacedBy?: string;
}

export interface Client {
  id: string;
  organizationId: string;
  firstName: string;
  lastName: string;
  /** Nombre completo normalizado (sin acentos, minúsculas): orden alfabético de la lista. */
  sortName?: string;
  phone: string;
  dni?: string;
  email?: string;
  address?: string;
  notes?: string;
  createdAt: Date;
  createdByUserId?: string;
  createdByRole?: UserRole;
}

export interface Plan {
  id: string;
  organizationId: string;
  name: string;
  price: number;
  description: string;
  active: boolean;
  createdAt: Date;
  createdByUserId?: string;
  createdByRole?: UserRole;
}

export interface Subscription {
  id: string;
  organizationId: string;
  clientId: string;
  /** Nombre del cliente denormalizado para ordenar y mostrar sin join. */
  clientName?: string;
  /** Clave normalizada (minúsculas, sin acentos) para orden alfabético. */
  clientSortName?: string;
  planId: string;
  kitNumber: string;
  accountNumber?: string;
  nickname?: string;
  billingDay: number;
  status: SubscriptionStatus;
  /**
   * Origen de la suspensión: AUTOMATIC por deuda (se levanta al saldarla) o MANUAL
   * (solo la levanta un admin). Sin valor en documentos anteriores: se trata como AUTOMATIC.
   */
  suspensionSource?: SubscriptionSuspensionSource;
  maxOverduePeriods: number;
  activationDate?: Date;
  createdAt: Date;
  createdByUserId?: string;
  createdByRole?: UserRole;
  radarRank?: number;
  pendingPeriods?: number;
  overduePeriods?: number;
  overdueAmount?: number;
  hasDebt?: boolean;
  nearestPendingDate?: Date | null;
  closestOverdueDate?: Date | null;
  currentPeriodId?: string | null;
  currentPeriodStatus?: BillingPeriodStatus | null;
  currentPeriodStartDate?: Date | null;
  currentPeriodEndDate?: Date | null;
  currentPeriodAmount?: number | null;
  totalPeriods?: number;
  radarUpdatedAt?: Date;
  lastNotification?: SubscriptionNotificationState;
}

export interface SubscriptionNotificationState {
  type: WhatsAppNotificationType;
  status: MessageStatus;
  attemptedAt: string;
  updatedAt?: string;
  messageSid?: string;
  errorMessage?: string;
}

export interface BillingPeriod {
  id: string;
  organizationId: string;
  subscriptionId: string;
  clientId?: string;
  planId?: string;
  periodLabel: string;
  startDate: Date;
  endDate: Date;
  amount: number;
  status: BillingPeriodStatus;
  paidAt?: Date;
  paymentMethod?: string;
  notes?: string;
  /** Referencia que dio el cliente al reportar el pago. A diferencia de `notes`, es pública. */
  paymentReference?: string;
  createdAt: Date;
}

export type PaymentReportStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface PaymentReport {
  id: string;
  organizationId: string;
  clientId: string;
  subscriptionId: string;
  billingPeriodId: string;
  amount: number;
  paymentMethod: string;
  paidAt: Date;
  notes?: string;
  status: PaymentReportStatus;
  createdAt: Date;
  reviewedAt?: Date;
  reviewedByUserId?: string;
  reviewNotes?: string;
}

export interface OrganizationStats {
  organizationId: string;
  clients: { total: number };
  plans: { total: number; active: number };
  subscriptions: { total: number; active: number; suspended: number };
  billingPeriods: { total: number; paid: number; pending: number; overdue: number };
  financial: {
    monthlyIncome: number;
    totalIncome: number;
    totalPending: number;
    totalOverdue: number;
    totalDebt: number;
  };
  updatedAt: Date;
}

export interface SchedulerConfig {  id: string;
  enabled: boolean;
  cronSchedule: string;
  lastRun?: Date;
  updatedAt: Date;
}

export interface SchedulerLog {
  id: string;
  organizationId: string;
  triggeredBy: 'scheduled' | 'manual';
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  status: 'success' | 'error' | 'skipped';
  overdue: number;
  generated: number;
  suspended: number;
  notifications: number;
  notificationErrors: number;
  notificationFailures?: SchedulerNotificationFailure[];
  error?: string;
}

export interface SchedulerNotificationFailure {
  type: WhatsAppNotificationType;
  clientName: string;
  phone: string;
  errorCode?: number;
  errorMessage: string;
}

export type MessageDirection = 'INBOUND' | 'OUTBOUND';
export type MessageStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface WhatsAppMessage {
  id: string;
  organizationId?: string;
  clientId?: string;
  subscriptionId?: string;
  notificationType?: WhatsAppNotificationType;
  phone: string;
  direction: MessageDirection;
  messageSid: string;
  body: string;
  templateName?: string;
  status: MessageStatus;
  errorMessage?: string;
  profileName?: string;
  createdAt: Date;
}

export interface WhatsAppConversation {
  phone: string;
  clientId?: string;
  profileName?: string;
  lastMessage: WhatsAppMessage;
  messageCount: number;
  /** true cuando el último mensaje entrante no ha sido leído por un admin. */
  hasUnread: boolean;
}

export interface WhatsAppConversationRecord extends WhatsAppConversation {
  id: string;
  organizationId: string;
  /** Última vez que un admin marcó la conversación como leída. */
  lastReadAt?: Date;
  /** Última vez que el bot envió automáticamente el menú a este teléfono. */
  lastBotMenuSentAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface PushSubscription {
  id: string;
  organizationId: string;
  adminId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string;
  createdAt: Date;
  updatedAt: Date;
}

export type DomainEventType =
  | 'subscription.created'
  | 'subscription.updated'
  | 'subscription.deleted'
  | 'subscription.suspended'
  | 'billing_period.overdue'
  | 'billing_period.paid'
  | 'billing_period.corrected'
  | 'billing_period.generated'
  | 'payment_report.created'
  | 'payment_report.approved'
  | 'payment_report.rejected';

export interface DomainEvent {
  id: string;
  type: DomainEventType;
  organizationId: string;
  actorUserId?: string;
  entity: string;
  entityId: string;
  payload?: Record<string, unknown>;
  createdAt: Date;
}

export class BusinessError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>
  ) {
    super(message);
    Object.setPrototypeOf(this, BusinessError.prototype);
  }
}
