import { Router, Request, Response, NextFunction } from 'express';
import {
  whatsappService,
  resolveTwilioCredentials,
  normalizePhoneNumber,
} from '../../infrastructure/whatsapp-service';
import {
  whatsappMessageRepository,
  whatsappConversationRepository,
  clientRepository,
  subscriptionRepository,
  planRepository,
  billingPeriodRepository,
  organizationRepository,
  userRepository,
} from '../../infrastructure/repositories';
import { authService } from '../../domain/auth-service';
import { pushService } from '../../infrastructure/push-service';
import {
  isPlatformSender,
  assertPlatformQuotaAvailable,
  loadSendingOrganization,
  recordPlatformSend,
  moveUnassignedChat,
  resolvePlatformInbound,
  toSendingOrganization,
} from '../../infrastructure/whatsapp-platform';
import { UNASSIGNED_WHATSAPP_ID } from '../../infrastructure/whatsapp-configuration';
import { isSuperAdmin } from '../../domain/auth-context';
import { resolveTemplateForSend } from '../../infrastructure/whatsapp-setup';
import { BusinessError, WhatsAppMessage, Organization, MessageStatus } from '../../domain/entities';
import { createId, isPeriodPastDue } from '../../domain/business-rules';
import { authenticateAdmin } from '../middleware/auth';
import { requireWritablePlan } from '../middleware/organization-plan-access';
import { getAuth, requireOrganizationId } from '../middleware/tenant';
import { isFirestoreIndexError } from '../../infrastructure/firestore-error';

import { parsePagination } from '../validation';

const router = Router();

async function verifyDeletionPassword(userId: string, password: unknown): Promise<void> {
  if (typeof password !== 'string' || !password) {
    throw new BusinessError('INVALID_DATA', 'La contraseña actual es obligatoria.');
  }

  const user = await userRepository.getById(userId);
  if (!user) {
    throw new BusinessError('UNAUTHORIZED', 'Usuario no encontrado.');
  }

  if (!(await authService.comparePassword(password, user.password))) {
    throw new BusinessError('INVALID_CREDENTIALS', 'La contraseña actual es incorrecta.');
  }
}

router.post('/send', authenticateAdmin, requireWritablePlan, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = getAuth(req);
    const organizationId = requireOrganizationId(req);
    const { to: rawTo, body, templateKey, context } = req.body;
    let { templateName, variables } = req.body;

    if (!rawTo || typeof rawTo !== 'string') {
      throw new BusinessError('INVALID_DATA', 'Número de teléfono es obligatorio.');
    }

    // Mismo formato que los clientes y el webhook: si no, un chat se partiría en dos conversaciones.
    const normalizedTo = normalizePhoneNumber(rawTo);
    const to = normalizedTo.startsWith('+') ? normalizedTo : `+${normalizedTo}`;

    if (!body && !templateName && !templateKey) {
      throw new BusinessError('INVALID_DATA', 'Mensaje o template son obligatorios.');
    }

    const phoneRegex = /^\+[1-9]\d{1,14}$/;
    if (!phoneRegex.test(to)) {
      throw new BusinessError('INVALID_PHONE', 'Número de teléfono inválido.');
    }

    const storedOrganization = await organizationRepository.getById(organizationId);
    if (!storedOrganization) {
      throw new BusinessError('ORGANIZATION_NOT_FOUND', 'La organización no existe.');
    }

    if (!storedOrganization.active) {
      throw new BusinessError('ORGANIZATION_INACTIVE', 'La organización está desactivada.');
    }

    const organization = await toSendingOrganization(storedOrganization);
    const credentials = resolveTwilioCredentials(organization);
    if (!credentials) {
      throw new BusinessError(
        'WHATSAPP_NOT_CONFIGURED',
        isPlatformSender(organization)
          ? 'El WhatsApp de la plataforma todavía no está disponible.'
          : 'WhatsApp (Twilio) no está configurado para esta organización.'
      );
    }
    assertPlatformQuotaAvailable(organization);

    const matchedClients = await clientRepository.listByFields(
      [
        ['organizationId', organizationId],
        ['phone', to],
      ],
      1
    );
    const client = matchedClients[0];

    if (templateKey !== undefined) {
      ({ contentSid: templateName, variables } = resolveTemplateForSend(
        organization,
        templateKey,
        context,
        client?.dni
      ));
    }

    let messageSid: string;
    let messageBody = body || '';

    if (templateName) {
      messageSid = await whatsappService.sendTemplate(
        { to, templateName, variables },
        organization
      );
    } else {
      messageSid = await whatsappService.sendMessage({ to, body }, organization);
    }
    await recordPlatformSend(organization);

    const whatsappMsg: WhatsAppMessage = {
      id: createId(),
      organizationId,
      clientId: client?.id,
      phone: to,
      direction: 'OUTBOUND',
      messageSid,
      body: messageBody,
      templateName,
      status: 'SENT',
      createdAt: new Date(),
    };

    await whatsappMessageRepository.create(whatsappMsg);

    try {
      await whatsappConversationRepository.upsertFromMessage(whatsappMsg, organizationId);
    } catch (conversationError) {
      console.error('[WhatsApp] Error actualizando conversación:', conversationError);
    }

    res.status(201).json({
      success: true,
      messageSid,
      message: 'Mensaje enviado correctamente.',
    });
  } catch (err) {
    next(err);
  }
});

async function resolveOrganizationFromWebhook(parsedTo: string): Promise<Organization | undefined> {
  if (!parsedTo) return undefined;
  try {
    return await organizationRepository.findByTwilioPhoneNumber(normalizePhoneNumber(parsedTo));
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    console.error('[WhatsApp] Error resolviendo organización del webhook:', error);
    return undefined;
  }
}

function abbreviatePeriodLabel(periodLabel: string): string {
  return periodLabel
    .split(/\s*-\s*/)
    .map((month) => month.trim().slice(0, 3))
    .join(' - ');
}

function formatWhatsAppCurrency(amount: number): string {
  return `USD ${amount.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

async function sendAutomaticWhatsAppReply(
  organization: Organization,
  phone: string,
  body: string
): Promise<boolean> {
  try {
    const sendingOrganization = await toSendingOrganization(organization);
    const credentials = resolveTwilioCredentials(sendingOrganization);
    if (!credentials) {
      console.warn('[WhatsApp] Respuesta automática omitida: WhatsApp no está configurado.');
      return false;
    }

    assertPlatformQuotaAvailable(sendingOrganization);
    const messageSid = await whatsappService.sendMessage({ to: phone, body }, sendingOrganization);
    await recordPlatformSend(sendingOrganization);

    const whatsappMsg: WhatsAppMessage = {
      id: createId(),
      organizationId: organization.id,
      phone,
      direction: 'OUTBOUND',
      messageSid,
      body,
      status: 'SENT',
      createdAt: new Date(),
    };
    await whatsappMessageRepository.create(whatsappMsg);

    try {
      await whatsappConversationRepository.upsertFromMessage(whatsappMsg, organization.id);
    } catch (conversationError) {
      console.error('[WhatsApp] Error actualizando conversación automática:', conversationError);
    }
    return true;
  } catch (error) {
    console.error('[WhatsApp] Error enviando respuesta automática:', error);
    return false;
  }
}

const BOT_MENU_COOLDOWN_MS = 15 * 60 * 1000;

function buildBotMenuMessage(organizationName: string): string {
  return [
    `👋 ¡Hola! Soy el asistente automático de *${organizationName}*.`,
    '',
    '*Menú disponible*',
    '',
    '🔎 */consulta* · Estado de tu suscripción',
    '💳 */pagar* · Cómo y dónde pagar',
    '🛠️ */soporte* · Hablar con una persona',
    '',
    'Escribe el comando que necesites.',
  ].join('\n');
}

function buildBotPaymentMessage(): string {
  return [
    '💳 *Opciones de pago*',
    '',
    '*USDT:* Transfiere en USDT el monto pendiente de tu cuenta a la cuenta de Binance asociada a *adrianfermartinez6@gmail.com*.',
    '',
    '*Pago Móvil:* Escribe */soporte* para consultar los datos disponibles y confirmar el monto.',
    '',
    'Consulta tu saldo con */consulta* y envía el comprobante por este chat.',
  ].join('\n');
}

function buildBotSupportMessage(): string {
  return [
    '🛠️ *Soporte*',
    '',
    'Deja tu consulta en este chat y el equipo de soporte podrá atenderte.',
    'Para pagar por Pago Móvil, solicita aquí los datos vigentes. Si ya pagaste, envía el comprobante.',
  ].join('\n');
}

async function buildSubscriptionConsultation(
  organizationId: string,
  phone: string
): Promise<string> {
  const matchedClients = await clientRepository.listByFields(
    [
      ['organizationId', organizationId],
      ['phone', phone],
    ],
    1
  );
  const client = matchedClients[0];

  if (!client) {
    return 'No encontramos una suscripción asociada a este número de WhatsApp.';
  }

  const subscriptions = await subscriptionRepository.listByClientId(client.id, organizationId);
  if (subscriptions.length === 0) {
    return `Hola ${client.firstName}, no tenemos suscripciones registradas a tu nombre.`;
  }

  const plans = await planRepository.listByIds(subscriptions.map((subscription) => subscription.planId), organizationId);
  const plansById = new Map(plans.map((plan) => [plan.id, plan]));
  const periods = await billingPeriodRepository.listBySubscriptionIds(
    subscriptions.map((subscription) => subscription.id),
    organizationId
  );
  const periodsBySubscription = new Map<string, typeof periods>();
  periods.forEach((period) => {
    periodsBySubscription.set(period.subscriptionId, [
      ...(periodsBySubscription.get(period.subscriptionId) ?? []),
      period,
    ]);
  });

  const clientName = `${client.firstName} ${client.lastName}`.trim();
  const sortedSubscriptions = subscriptions.slice().sort((a, b) => a.billingDay - b.billingDay);
  const showIndividualNames =
    sortedSubscriptions.length > 1 && sortedSubscriptions.some((subscription) => subscription.nickname?.trim());
  const subscriptionSummaries = sortedSubscriptions.map((subscription, index) => {
    const plan = plansById.get(subscription.planId);
    const subscriptionPeriods = (periodsBySubscription.get(subscription.id) ?? [])
      .slice()
      .sort((a, b) => b.endDate.getTime() - a.endDate.getTime());
    const paidPeriods = subscriptionPeriods.filter((period) => period.status === 'PAID');
    const lastPayment =
      paidPeriods
        .filter((period) => period.paidAt)
        .sort((a, b) => b.paidAt!.getTime() - a.paidAt!.getTime())[0]
      ?? paidPeriods.sort((a, b) => b.endDate.getTime() - a.endDate.getTime())[0];
    const now = new Date();
    const unpaidPeriods = subscriptionPeriods
      .filter((period) => period.status === 'OVERDUE' || period.status === 'PENDING')
      .map((period) => ({
        ...period,
        status: period.status === 'OVERDUE' ||
          (period.status === 'PENDING' && isPeriodPastDue(period.endDate, now))
          ? 'OVERDUE' as const
          : 'PENDING' as const,
      }))
      .sort((a, b) => b.endDate.getTime() - a.endDate.getTime());
    const totalUnpaid = unpaidPeriods.reduce((sum, period) => sum + period.amount, 0);
    const overdueCount = unpaidPeriods.filter((period) => period.status === 'OVERDUE').length;
    const pendingCount = unpaidPeriods.filter((period) => period.status === 'PENDING').length;
    const accountNumber = subscription.accountNumber || subscription.kitNumber;
    const lines = [
      `*Número: ${String(index + 1).padStart(2, '0')}*`,
      ...(showIndividualNames
        ? [`*Nombre:* ${subscription.nickname?.trim() || clientName}`]
        : []),
      `*Cuenta:* (${accountNumber})`,
      `*Plan:* ${plan?.name ?? 'Sin plan'}`,
      `*Suscripción:* ${subscription.status === 'ACTIVE' ? 'Activa' : 'Suspendida'}`,
      `*Corte:* ${subscription.billingDay} DCM`,
    ];

    if (lastPayment) {
      const periodLabel = lastPayment.periodLabel
        ? ` · ${abbreviatePeriodLabel(lastPayment.periodLabel)}`
        : '';
      lines.push(`*Últ. pago:* ${formatWhatsAppCurrency(lastPayment.amount)}${periodLabel}`);
    } else {
      lines.push('*Últ. pago:* Sin registros');
    }

    if (unpaidPeriods.length > 0) {
      const details = [
        overdueCount > 0 ? `${overdueCount} vencido${overdueCount === 1 ? '' : 's'}` : null,
        pendingCount > 0 ? `${pendingCount} pendiente${pendingCount === 1 ? '' : 's'}` : null,
      ].filter(Boolean).join(', ');
      lines.push(`*Saldo pendiente:* *${formatWhatsAppCurrency(totalUnpaid)}* (${details})`);
    } else {
      lines.push('*Pend.:* Sin saldo pendiente');
    }

    return lines.join('\n');
  });

  return [
    '*Estado de Cuenta*',
    `Nombre: *${sortedSubscriptions.length === 1 ? sortedSubscriptions[0].nickname?.trim() || clientName : clientName}*`,
    '',
    subscriptionSummaries.join('\n\n'),
  ].join('\n');
}

router.post('/webhook', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = whatsappService.parseIncomingMessage(req.body);

    if (!parsed.from || !parsed.messageSid) {
      throw new BusinessError('INVALID_DATA', 'Payload de webhook incompleto.');
    }

    let organization = await resolveOrganizationFromWebhook(parsed.to);
    // Con qué cuenta se firma el webhook: la de la organización o la de la plataforma.
    let signingOrganization = organization;
    // Llegó al número de la plataforma y nadie lo reclama: va a la bandeja del super-admin.
    let unassigned = false;
    if (!organization) {
      const platformInbound = await resolvePlatformInbound(parsed.to, parsed.from).catch((error) => {
        console.error('[WhatsApp] Error resolviendo un mensaje al número de la plataforma:', error);
        return undefined;
      });
      if (platformInbound) {
        signingOrganization = platformInbound.platform;
        organization = platformInbound.organization;
        unassigned = !organization;
      }
    }

    if (organization && !organization.active) {
      throw new BusinessError('ORGANIZATION_INACTIVE', 'La organización está desactivada.');
    }

    const isProduction = process.env.NODE_ENV === 'production';
    const validationDisabled = process.env.TWILIO_WEBHOOK_VALIDATION === 'false';

    if (isProduction || !validationDisabled) {
      const credentials = resolveTwilioCredentials(signingOrganization ?? null);
      const webhookUrl = `${process.env.BASE_URL || 'http://localhost:3000'}${req.originalUrl}`;
      const isValid = whatsappService.validateWebhook(
        req.headers,
        req.body,
        webhookUrl,
        credentials?.authToken
      );

      if (!isValid) {
        throw new BusinessError('INVALID_WEBHOOK', 'Firma de Twilio inválida.');
      }
    }

    const organizationId = organization?.id;
    // Dónde se guarda el chat: en la organización o en la bandeja sin asignar.
    const inboxId = organizationId ?? (unassigned ? UNASSIGNED_WHATSAPP_ID : undefined);
    let client;

    if (organizationId) {
      const matchedClients = await clientRepository.listByFields(
        [
          ['organizationId', organizationId],
          ['phone', parsed.from],
        ],
        1
      );
      client = matchedClients[0];
    }

    const whatsappMsg: WhatsAppMessage = {
      id: `inbound_${parsed.messageSid}`,
      organizationId: inboxId,
      clientId: client?.id,
      phone: parsed.from,
      direction: 'INBOUND',
      messageSid: parsed.messageSid,
      body: parsed.body,
      status: 'DELIVERED',
      profileName: parsed.profileName,
      createdAt: new Date(),
    };

    if (!(await whatsappMessageRepository.createInboundOnce(whatsappMsg))) {
      res.status(200).json({ success: true, message: 'Mensaje ya registrado.' });
      return;
    }

    if (inboxId) {
      try {
        await whatsappConversationRepository.upsertFromMessage(whatsappMsg, inboxId);
      } catch (conversationError) {
        console.error('[WhatsApp] Error actualizando conversación entrante:', conversationError);
      }
    }

    if (organization) {
      const command = parsed.body.trim().toLowerCase();
      if (command === '/consulta') {
        const response = await buildSubscriptionConsultation(organization.id, parsed.from);
        await sendAutomaticWhatsAppReply(organization, parsed.from, response);
      } else if (command === '/pagar') {
        await sendAutomaticWhatsAppReply(organization, parsed.from, buildBotPaymentMessage());
      } else if (command === '/soporte') {
        await sendAutomaticWhatsAppReply(organization, parsed.from, buildBotSupportMessage());
      } else {
        const now = new Date();
        const acquired = await whatsappConversationRepository.tryAcquireBotMenu(
          organization.id,
          parsed.from,
          BOT_MENU_COOLDOWN_MS,
          now
        );
        if (acquired) {
          await sendAutomaticWhatsAppReply(
            organization,
            parsed.from,
            buildBotMenuMessage(organization.name)
          );
        }
      }
    }

    console.log(
      '[WhatsApp] Mensaje inbound recibido de',
      parsed.from,
      organizationId ? `(org ${organizationId})` : '(sin asignar)'
    );

    if (organizationId) {
      pushService.sendBroadcastToOrganization({
        organizationId,
        title: 'Nuevo mensaje de WhatsApp',
        body: client ? `${client.firstName} ${client.lastName}` : parsed.profileName || parsed.from,
        data: { url: '/chats', topic: 'chats' },
      }).catch((error) => {
        console.error('[Push] Error notificando mensaje entrante:', error);
      });
    } else {
      // Sin organización solo lo ve el super-admin: avisar a los admins lo filtraría entre negocios.
      pushService.sendToSuperAdmins({
        title: 'Mensaje de WhatsApp sin asignar',
        body: parsed.profileName || parsed.from,
        data: { url: '/chats?inbox=unassigned', topic: 'chats' },
      }).catch((error) => {
        console.error('[Push] Error notificando mensaje entrante:', error);
      });
    }

    res.status(200).json({
      success: true,
      message: 'Mensaje recibido correctamente.',
    });
  } catch (err) {
    next(err);
  }
});

router.get('/conversations', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const organizationId = requireOrganizationId(req);
    const records = await whatsappConversationRepository.listByOrganization(organizationId);
    const conversations = records.map(
      ({ phone, clientId, profileName, lastMessage, messageCount, hasUnread }) => ({
        phone,
        clientId,
        profileName,
        lastMessage,
        messageCount,
        hasUnread,
      })
    );

    res.json({
      conversations,
      total: conversations.length,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/conversations/:phone/read', authenticateAdmin, requireWritablePlan, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const organizationId = requireOrganizationId(req);
    const phone = normalizePhoneNumber(req.params.phone);
    const marked = await whatsappConversationRepository.markRead(organizationId, phone);
    res.json({ success: true, read: marked });
  } catch (err) {
    next(err);
  }
});

/** El super-admin entrega a una organización un chat de la bandeja sin asignar, con su historial. */
router.post('/conversations/:phone/assign', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!isSuperAdmin(getAuth(req))) {
      throw new BusinessError('FORBIDDEN', 'Solo el super-admin puede asignar chats.');
    }
    const organizationId = req.body?.organizationId;
    if (typeof organizationId !== 'string' || !organizationId) {
      throw new BusinessError('INVALID_DATA', 'Indica la organización que recibirá el chat.');
    }

    const organization = await organizationRepository.getById(organizationId);
    if (!organization) {
      throw new BusinessError('ORGANIZATION_NOT_FOUND', 'La organización no existe.');
    }
    if (!organization.active) {
      throw new BusinessError('ORGANIZATION_INACTIVE', 'La organización está desactivada.');
    }
    if (!isPlatformSender(organization)) {
      throw new BusinessError(
        'INVALID_DATA',
        'Esa organización usa su propio número: no puede atender chats del WhatsApp de la plataforma.'
      );
    }

    const phone = normalizePhoneNumber(req.params.phone);
    if (!(await whatsappConversationRepository.exists(UNASSIGNED_WHATSAPP_ID, phone))) {
      throw new BusinessError('NOT_FOUND', 'Ese chat ya no está en la bandeja sin asignar.');
    }

    const [client] = await clientRepository.listByFields(
      [
        ['organizationId', organizationId],
        ['phone', phone],
      ],
      1
    );
    await moveUnassignedChat(phone, organizationId, client?.id);

    pushService.sendBroadcastToOrganization({
      organizationId,
      title: 'Nuevo chat de WhatsApp',
      body: client ? `${client.firstName} ${client.lastName}` : phone,
      data: { url: '/chats', topic: 'chats' },
    }).catch((error) => {
      console.error('[Push] Error notificando chat asignado:', error);
    });

    res.json({ success: true, organizationId, clientId: client?.id });
  } catch (err) {
    next(err);
  }
});

router.get('/messages/:phone', authenticateAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phone } = req.params;
    const organizationId = requireOrganizationId(req);
    const { limit, offset } = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: 100,
      maxLimit: 500,
    });
    const cursor = req.query.cursor as string | undefined;

    const page = await whatsappMessageRepository.listByPhonePage({
      organizationId,
      phone: normalizePhoneNumber(phone),
      limit,
      offset,
      cursor,
    }).catch((err) => {
      if (isFirestoreIndexError(err)) console.error('[WhatsApp] Índice en construcción listByPhonePage:', (err as Error).message);
      throw err;
    });

    res.json({
      messages: page.items,
      pagination: { limit, offset, hasMore: page.hasMore, nextCursor: page.nextCursor },
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/messages/batch', authenticateAdmin, requireWritablePlan, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = getAuth(req);
    const organizationId = requireOrganizationId(req);
    const { phones, password } = req.body ?? {};

    if (!Array.isArray(phones) || phones.length === 0 || phones.length > 100) {
      throw new BusinessError('INVALID_DATA', 'Debes indicar entre 1 y 100 números de teléfono.');
    }

    const normalizedPhones = [...new Set(phones.map((phone: unknown) => {
      if (typeof phone !== 'string') {
        throw new BusinessError('INVALID_PHONE', 'Número de teléfono inválido.');
      }
      const normalizedPhone = normalizePhoneNumber(phone);
      if (!/^\+?[1-9]\d{7,14}$/.test(normalizedPhone)) {
        throw new BusinessError('INVALID_PHONE', 'Número de teléfono inválido.');
      }
      return normalizedPhone;
    }))];

    await verifyDeletionPassword(auth.userId, password);

    const chats = await Promise.all(
      normalizedPhones.map(async (phone) => ({
        phone,
        hasMessages:
          (await whatsappMessageRepository.listByPhonePage({
            organizationId,
            phone,
            limit: 1,
          })).items.length > 0,
      }))
    );

    if (chats.some(({ hasMessages }) => !hasMessages)) {
      throw new BusinessError('NOT_FOUND', 'Uno o más chats ya no están disponibles.');
    }

    let deleted = 0;
    for (const { phone } of chats) {
      deleted += await whatsappMessageRepository.deleteByPhone(phone, organizationId);
      await whatsappConversationRepository.deleteByPhone(organizationId, phone);
    }

    res.json({
      success: true,
      deleted,
      chatsDeleted: chats.length,
      message: 'Chats de WhatsApp eliminados correctamente.',
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/messages/:phone', authenticateAdmin, requireWritablePlan, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = getAuth(req);
    const { phone } = req.params;
    const organizationId = requireOrganizationId(req);
    await verifyDeletionPassword(auth.userId, req.body?.password);

    const normalizedPhone = normalizePhoneNumber(phone);
    const existing = await whatsappMessageRepository.listByPhone(normalizedPhone, organizationId);

    if (existing.length === 0) {
      throw new BusinessError('NOT_FOUND', 'No se encontró un chat de WhatsApp para ese número.');
    }

    const deleted = await whatsappMessageRepository.deleteByPhone(normalizedPhone, organizationId);
    await whatsappConversationRepository.deleteByPhone(organizationId, normalizedPhone);

    res.json({
      success: true,
      deleted,
      message: 'Chat de WhatsApp eliminado correctamente.',
    });
  } catch (err) {
    next(err);
  }
});

// Twilio no garantiza el orden de los callbacks: un estado atrasado no debe pisar uno más avanzado.
const MESSAGE_STATUS_RANK: Record<MessageStatus, number> = { SENT: 0, DELIVERED: 1, READ: 2, FAILED: 2 };

function mapTwilioStatus(rawStatus: string): MessageStatus | undefined {
  switch (String(rawStatus).toLowerCase()) {
    case 'queued':
    case 'sent':
      return 'SENT';
    case 'delivered':
      return 'DELIVERED';
    case 'read':
      return 'READ';
    case 'undelivered':
    case 'failed':
      return 'FAILED';
    default:
      return undefined;
  }
}

async function handleStatusCallback(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const source: any = req.method === 'GET' ? req.query : req.body;
    const rawStatus = String(source.MessageStatus || '');
    const messageSid = req.params.sid || String(source.MessageSid || '');

    if (!messageSid) {
      throw new BusinessError('INVALID_DATA', 'MessageSid es requerido.');
    }

    const message = await whatsappMessageRepository.findByMessageSid(messageSid);
    const organizationId = message?.organizationId;
    // El mensaje pudo salir por la cuenta de la plataforma: su firma usa ese token.
    const organization = organizationId ? await loadSendingOrganization(organizationId) : undefined;

    const isProduction = process.env.NODE_ENV === 'production';
    const validationDisabled = process.env.TWILIO_WEBHOOK_VALIDATION === 'false';

    if (isProduction || !validationDisabled) {
      const credentials = resolveTwilioCredentials(organization ?? null);
      const webhookUrl = `${process.env.BASE_URL || 'http://localhost:3000'}${req.originalUrl}`;
      const isValid = whatsappService.validateWebhook(
        req.headers,
        req.body,
        webhookUrl,
        credentials?.authToken
      );

      if (!isValid) {
        throw new BusinessError('INVALID_WEBHOOK', 'Firma de Twilio inválida.');
      }
    }

    if (!message) {
      throw new BusinessError('NOT_FOUND', 'Mensaje no encontrado.');
    }

    const status = mapTwilioStatus(rawStatus);
    if (!status) {
      throw new BusinessError('INVALID_DATA', `Estado de mensaje desconocido: ${rawStatus}`);
    }

    if (MESSAGE_STATUS_RANK[status] < MESSAGE_STATUS_RANK[message.status]) {
      res.status(200).json({ success: true });
      return;
    }

    const errorMessage =
      String(source.ErrorMessage || source.ErrorCode || '').trim().slice(0, 500) || undefined;

    await whatsappMessageRepository.updateStatusByMessageSid(message, status, errorMessage);

    if (message.subscriptionId && message.notificationType && message.organizationId) {
      await subscriptionRepository.updateLastNotification(
        message.subscriptionId,
        message.organizationId,
        {
          type: message.notificationType,
          status,
          attemptedAt: message.createdAt.toISOString(),
          updatedAt: new Date().toISOString(),
          messageSid,
          errorMessage,
        },
        messageSid
      );
    }

    if (message.organizationId) {
      try {
        await whatsappConversationRepository.updateLastMessageStatus(
          message.organizationId,
          message.phone,
          messageSid,
          status,
          errorMessage
        );
      } catch (conversationError) {
        console.error('[WhatsApp] Error actualizando estado de conversación:', conversationError);
      }
    }

    res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
}

router.get('/status/:sid', handleStatusCallback);
router.post('/status/:sid', handleStatusCallback);
router.get('/status', handleStatusCallback);
router.post('/status', handleStatusCallback);

export default router;
