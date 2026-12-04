import {
  BusinessError,
  Organization,
  OrganizationWhatsAppConfig,
  OrganizationWhatsAppTemplateKey,
  OrganizationWhatsAppTemplateRequest,
  WhatsAppMode,
} from '../domain/entities';
import { normalizeDni } from '../domain/business-rules';
import {
  buildTemplateSamples,
  buildTemplateVariables,
  describeTemplateVariable,
  formatWhatsAppCurrency,
  formatWhatsAppDate,
  getTemplateButton,
  getTemplateText,
  isBodyTemplateVariable,
  isLegacyTemplate,
  isWhatsAppTemplateKey,
  remapTemplateBody,
  resolveTemplateButtonUrl,
  resolveTemplateCategory,
  sampleTemplateVariable,
  templateVariableScope,
  WHATSAPP_CURRENT_TEMPLATE_KEYS,
  WHATSAPP_NOTIFICATION_CATEGORIES,
  WHATSAPP_TEMPLATE_CATALOG,
  WHATSAPP_TEMPLATE_KEYS,
  WhatsAppTemplateContext,
  WhatsAppTemplateVariable,
} from '../domain/whatsapp-templates';
import {
  organizationRepository,
  platformWhatsAppRepository,
  schedulerLogRepository,
  whatsappMessageRepository,
} from './repositories';
import { isFirestoreIndexError } from './firestore-error';
import {
  accountTemplateMode,
  PLATFORM_WHATSAPP_ID,
  resolveWhatsAppNotificationConfig,
  resolveWhatsAppTemplateContract,
} from './whatsapp-configuration';
import {
  extractTwilioError,
  getWhatsAppWebhookUrls,
  resolveTwilioCredentials,
  TwilioCredentials,
  whatsappService,
} from './whatsapp-service';

const TWILIO_AUTH_ERROR_CODE = 20003;

const TWILIO_ERROR_DESCRIPTIONS: Record<number, string> = {
  [TWILIO_AUTH_ERROR_CODE]:
    'Twilio rechazó las credenciales. Revisa el Account SID y el Auth Token.',
  20404: 'Twilio no encontró la plantilla o el número en esta cuenta. Revisa que pertenezcan a ella.',
  21211: 'El número de teléfono del cliente no es válido.',
  21408: 'La cuenta de Twilio no tiene permiso para enviar a ese país.',
  21610: 'El cliente bloqueó los mensajes de este número.',
  21656: 'La plantilla no coincide con las variables que envía la app. Solicita una plantilla nueva.',
  63003: 'WhatsApp no pudo entregar el mensaje a ese número.',
  63007: 'El número configurado no está registrado en WhatsApp dentro de esta cuenta de Twilio.',
  63016: 'WhatsApp solo permite plantillas aprobadas fuera de la ventana de 24 horas.',
  63018: 'Se superó el límite de envíos de WhatsApp. Reintenta más tarde.',
  63024: 'El número del cliente no es un destinatario válido de WhatsApp.',
  63027: 'WhatsApp no pudo entregar la plantilla. Revisa que siga aprobada.',
  63032: 'WhatsApp bloqueó el envío por los límites de mensajes del destinatario.',
  63049: 'Meta decidió no entregar este mensaje al destinatario.',
  63112: 'Meta deshabilitó la cuenta de WhatsApp Business de esta organización.',
};

export function describeWhatsAppError(code: number | undefined, fallback: string): string {
  return (code !== undefined && TWILIO_ERROR_DESCRIPTIONS[code]) || fallback;
}

/** Dónde se guarda la configuración de una cuenta: la de la plataforma vive fuera de las organizaciones. */
function configStore(organization: Organization) {
  return organization.id === PLATFORM_WHATSAPP_ID ? platformWhatsAppRepository : organizationRepository;
}

function requireCredentials(organization: Organization): TwilioCredentials {
  const credentials = resolveTwilioCredentials(organization);
  if (!credentials) {
    throw new BusinessError(
      'WHATSAPP_NOT_CONFIGURED',
      'Conecta primero la cuenta de Twilio de esta organización.'
    );
  }
  return credentials;
}

export function validateTemplateBody(
  key: OrganizationWhatsAppTemplateKey,
  rawBody: unknown,
  mode: WhatsAppMode = 'own',
  variables: readonly WhatsAppTemplateVariable[] = getTemplateText(key, mode).variables
): string {
  const maxBodyLength = WHATSAPP_TEMPLATE_CATALOG[key].maxBodyLength;
  const fail = (message: string): BusinessError => new BusinessError('INVALID_WHATSAPP_TEMPLATE', message);

  if (typeof rawBody !== 'string' || !rawBody.trim()) {
    throw fail('Escribe el texto de la plantilla.');
  }
  const body = rawBody.trim();
  if (body.length > maxBodyLength) {
    throw fail(`El texto no puede superar ${maxBodyLength} caracteres.`);
  }

  // La variable del botón no se escribe en el cuerpo: Twilio la resuelve en la URL.
  const bodyVariables = variables.filter(isBodyTemplateVariable);
  const expected = bodyVariables.map((variable) => `{{${variables.indexOf(variable) + 1}}}`);
  const found = new Set(body.match(/\{\{[^{}]*\}\}/g) ?? []);
  const missing = expected.filter((variable) => !found.has(variable));
  if (missing.length > 0) {
    throw fail(`Incluye las variables requeridas: ${missing.join(', ')}.`);
  }
  const unknown = [...found].filter((variable) => !expected.includes(variable));
  if (unknown.length > 0) {
    throw fail(`Esta plantilla solo admite ${expected.join(', ')}. Quita ${unknown.join(', ')}.`);
  }
  // WhatsApp rechaza las plantillas que empiezan o terminan con una variable.
  if (body.startsWith('{{') || body.endsWith('}}')) {
    throw fail('El texto no puede empezar ni terminar con una variable.');
  }
  return body;
}

export function validateTemplateVariables(
  key: OrganizationWhatsAppTemplateKey,
  rawVariables: unknown,
  mode: WhatsAppMode = 'own'
): WhatsAppTemplateVariable[] {
  const fail = (message: string): BusinessError => new BusinessError('INVALID_WHATSAPP_TEMPLATE', message);
  if (!Array.isArray(rawVariables)) {
    throw fail('Selecciona el contrato de variables de la plantilla.');
  }
  const allowed = new Set<string>([
    ...getTemplateText(key, 'own').variables,
    ...getTemplateText(key, 'platform').variables,
  ]);
  if (rawVariables.some((variable) => typeof variable !== 'string' || !allowed.has(variable))) {
    throw fail('El contrato contiene un dato que la aplicación no puede proporcionar.');
  }
  const variables = rawVariables as WhatsAppTemplateVariable[];
  if (new Set(variables).size !== variables.length) {
    throw fail('No repitas un dato en el contrato de variables.');
  }

  const buttonVariable = getTemplateButton(key)?.variable;
  const variableScopes = variables.map(templateVariableScope);
  if (buttonVariable && variables[variables.length - 1] !== buttonVariable) {
    throw fail('El enlace del botón debe ser la última variable del contrato.');
  }
  if (!buttonVariable && variableScopes.includes('button')) {
    throw fail('Esta variante no admite variables de botón.');
  }
  if (variables.length === 0 && getTemplateText(key, mode).variables.length > 0) {
    throw fail('Incluye al menos un dato disponible en la plantilla.');
  }
  return [...variables];
}

/** Cada versión necesita nombre propio para mantener la activa mientras la nueva se revisa en Meta. */
function buildTemplateName(key: OrganizationWhatsAppTemplateKey, now: Date): string {
  return `${WHATSAPP_TEMPLATE_CATALOG[key].templateName}_${now.getTime().toString(36)}`;
}

function validateTemplateName(rawName: unknown, fallback: string): string {
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : fallback;
  if (name.length > 512 || !/^[a-z0-9_]+$/.test(name)) {
    throw new BusinessError(
      'INVALID_WHATSAPP_TEMPLATE',
      'El nombre debe contener solo letras minúsculas, números y guiones bajos (máximo 512 caracteres).'
    );
  }
  return name;
}

function rethrowAsCredentialsError(error: unknown): void {
  if (extractTwilioError(error)?.code === TWILIO_AUTH_ERROR_CODE) {
    throw new BusinessError(
      'INVALID_TWILIO_CREDENTIALS',
      TWILIO_ERROR_DESCRIPTIONS[TWILIO_AUTH_ERROR_CODE]
    );
  }
}

export async function prepareTemplateDraft(
  organization: Organization,
  key: OrganizationWhatsAppTemplateKey,
  rawName: unknown,
  rawBody: unknown,
  rawVariables?: unknown
): Promise<Organization> {
  const mode = accountTemplateMode(organization);
  const config = resolveWhatsAppNotificationConfig(organization);
  const activeContract = resolveWhatsAppTemplateContract(organization, key, config);
  const defaultText = getTemplateText(key, mode);
  const defaultVariables =
    activeContract.contentSid && activeContract.mode === mode
      ? activeContract.variables
      : defaultText.variables;
  const variables = validateTemplateVariables(
    key,
    rawVariables === undefined ? defaultVariables : rawVariables,
    mode
  );
  const defaultBody = remapTemplateBody(defaultText.defaultBody, defaultText.variables, variables);
  const body = validateTemplateBody(key, rawBody === undefined ? defaultBody : rawBody, mode, variables);
  const now = new Date();
  const name = validateTemplateName(rawName, buildTemplateName(key, now));
  if (config.templateRequests?.[key]?.status === 'pending') {
    throw new BusinessError(
      'WHATSAPP_TEMPLATE_PENDING',
      'Ya hay una versión pendiente de revisión en Meta para esta plantilla.'
    );
  }

  const request: OrganizationWhatsAppTemplateRequest = {
    name,
    body,
    variables,
    mode,
    status: 'pending',
    preparedAt: now.toISOString(),
  };
  return configStore(organization).mutateWhatsAppNotifications(organization.id, (current) => {
    const currentConfig = resolveWhatsAppNotificationConfig(current);
    if (currentConfig.templateRequests?.[key]?.status === 'pending') {
      throw new BusinessError(
        'WHATSAPP_TEMPLATE_PENDING',
        'Ya hay una versión pendiente de revisión en Meta para esta plantilla.'
      );
    }
    return {
      ...currentConfig,
      templateRequests: { ...currentConfig.templateRequests, [key]: request },
    };
  });
}

export interface PrepareMissingTemplateDraftsResult {
  organization: Organization;
  prepared: OrganizationWhatsAppTemplateKey[];
}

/**
 * Prepara los borradores que no tienen una versión activa ni otra pendiente.
 */
export async function prepareMissingTemplateDrafts(
  organization: Organization
): Promise<PrepareMissingTemplateDraftsResult> {
  const mode = accountTemplateMode(organization);
  const now = new Date();
  const prepared: OrganizationWhatsAppTemplateKey[] = [];
  const updated = await configStore(organization).mutateWhatsAppNotifications(organization.id, (current) => {
    const config = resolveWhatsAppNotificationConfig(current);
    const templateRequests = { ...config.templateRequests };

    for (const key of WHATSAPP_CURRENT_TEMPLATE_KEYS) {
      if (config.templates[key] || templateRequests[key]) continue;
      const text = getTemplateText(key, mode);
      templateRequests[key] = {
        name: buildTemplateName(key, now),
        body: text.defaultBody,
        variables: [...text.variables],
        mode,
        status: 'pending',
        preparedAt: now.toISOString(),
      };
      prepared.push(key);
    }

    return { ...config, templateRequests };
  });
  return { organization: updated, prepared };
}

export async function activateTemplateWithSid(
  organization: Organization,
  key: OrganizationWhatsAppTemplateKey,
  rawContentSid: unknown
): Promise<Organization> {
  const contentSid = typeof rawContentSid === 'string' ? rawContentSid.trim() : '';
  if (!/^HX[0-9a-fA-F]{32}$/.test(contentSid)) {
    throw new BusinessError(
      'INVALID_DATA',
      'El Content SID debe empezar por HX y tener 34 caracteres.'
    );
  }
  requireCredentials(organization);

  const config = resolveWhatsAppNotificationConfig(organization);
  const request = config.templateRequests?.[key];
  if (!request || request.status !== 'pending') {
    throw new BusinessError(
      'WHATSAPP_TEMPLATE_NOT_PENDING',
      'No hay una versión pendiente de revisión para esta plantilla.'
    );
  }

  const activeContract = resolveWhatsAppTemplateContract(organization, key, config);
  const mode = request.mode ?? activeContract.mode;
  const variables = validateTemplateVariables(
    key,
    request.variables ?? activeContract.variables,
    mode
  );
  validateTemplateBody(key, request.body, mode, variables);

  return configStore(organization).mutateWhatsAppNotifications(organization.id, (current) => {
    const currentConfig = resolveWhatsAppNotificationConfig(current);
    const currentRequest = currentConfig.templateRequests?.[key];
    if (
      !currentRequest ||
      currentRequest.status !== 'pending' ||
      currentRequest.name !== request.name ||
      currentRequest.body !== request.body ||
      currentRequest.mode !== request.mode ||
      JSON.stringify(currentRequest.variables) !== JSON.stringify(request.variables)
    ) {
      throw new BusinessError(
        'WHATSAPP_TEMPLATE_NOT_PENDING',
        'La versión pendiente cambió mientras se registraba. Recarga la configuración e inténtalo de nuevo.'
      );
    }

    const updatedRequest: OrganizationWhatsAppTemplateRequest = {
      ...currentRequest,
      contentSid,
      status: 'approved',
      reviewedAt: new Date().toISOString(),
    };
    delete updatedRequest.rejectionReason;

    return {
      ...currentConfig,
      templates: { ...currentConfig.templates, [key]: contentSid },
      templateModes: { ...currentConfig.templateModes, [key]: mode },
      templateContracts: {
        ...currentConfig.templateContracts,
        [key]: {
          contentSid,
          name: request.name,
          body: request.body,
          variables,
          mode,
        },
      },
      templateRequests: {
        ...currentConfig.templateRequests,
        [key]: updatedRequest,
      },
    };
  });
}

export async function reviewTemplateDraft(
  organization: Organization,
  key: OrganizationWhatsAppTemplateKey,
  status: 'approved' | 'rejected',
  rejectionReason?: string
): Promise<Organization> {
  const config = resolveWhatsAppNotificationConfig(organization);
  const request = config.templateRequests?.[key];
  if (!request || request.status !== 'pending') {
    throw new BusinessError(
      'WHATSAPP_TEMPLATE_NOT_PENDING',
      'No hay una versión pendiente de revisión en Meta para esta plantilla.'
    );
  }

  let contentSid = request.contentSid;
  const activeContract = resolveWhatsAppTemplateContract(organization, key, config);
  const mode = request.mode ?? activeContract.mode;
  const variables = validateTemplateVariables(
    key,
    request.variables ?? activeContract.variables,
    mode
  );
  if (status === 'approved' && !contentSid) {
    const body = validateTemplateBody(key, request.body, mode, variables);
    const credentials = requireCredentials(organization);
    const button = getTemplateButton(key);
    const buttonUrl = button ? resolveTemplateButtonUrl(key, mode, variables) : undefined;
    if (button && !buttonUrl) {
      throw new BusinessError(
        'WHATSAPP_PORTAL_NOT_CONFIGURED',
        'Configura PORTAL_BASE_URL con la dirección pública https del portal para configurar plantillas con botón.'
      );
    }

    try {
      const template = {
        friendlyName: request.name,
        language: 'es',
        body,
        samples: buildTemplateSamples(key, mode, {}, variables),
      };
      contentSid =
        button && buttonUrl
          ? await whatsappService.createTemplate(credentials, {
              ...template,
              button: { title: button.title, url: buttonUrl },
            })
          : await whatsappService.createTextTemplate(credentials, template);
    } catch (error) {
      rethrowAsCredentialsError(error);
      throw error;
    }
  }

  const reviewedAt = new Date().toISOString();
  return configStore(organization).mutateWhatsAppNotifications(organization.id, (current) => {
    const currentConfig = resolveWhatsAppNotificationConfig(current);
    const currentRequest = currentConfig.templateRequests?.[key];
    if (
      !currentRequest ||
      currentRequest.status !== 'pending' ||
      currentRequest.name !== request.name ||
      currentRequest.body !== request.body ||
      currentRequest.mode !== request.mode ||
      JSON.stringify(currentRequest.variables) !== JSON.stringify(request.variables)
    ) {
      throw new BusinessError(
        'WHATSAPP_TEMPLATE_NOT_PENDING',
        'La versión pendiente cambió mientras se procesaba. Recarga la configuración e inténtalo de nuevo.'
      );
    }

    const updatedRequest: OrganizationWhatsAppTemplateRequest = {
      ...currentRequest,
      ...(status === 'approved' && contentSid ? { contentSid } : {}),
      status,
      reviewedAt,
    };
    delete updatedRequest.rejectionReason;
    if (status === 'rejected' && rejectionReason?.trim()) {
      updatedRequest.rejectionReason = rejectionReason.trim();
    }
    const templateRequests = {
      ...currentConfig.templateRequests,
      [key]: updatedRequest,
    };
    const templates =
      status === 'approved' && contentSid
        ? { ...currentConfig.templates, [key]: contentSid }
        : currentConfig.templates;
    if (status !== 'approved' || !contentSid) {
      return { ...currentConfig, templates, templateRequests };
    }
    return {
      ...currentConfig,
      templates,
      templateModes: { ...currentConfig.templateModes, [key]: mode },
      templateContracts: {
        ...currentConfig.templateContracts,
        [key]: {
          contentSid,
          name: request.name,
          body: request.body,
          variables,
          mode,
        },
      },
      templateRequests,
    };
  });
}

export function toTemplateVariablesResponse(variables: readonly WhatsAppTemplateVariable[]) {
  return variables.map((variable, index) => ({
    key: variable,
    placeholder: `{{${index + 1}}}`,
    description: describeTemplateVariable(variable),
    sample: sampleTemplateVariable(variable),
    scope: templateVariableScope(variable),
  }));
}

export function toTemplatesResponse(organization: Organization) {
  const config = resolveWhatsAppNotificationConfig(organization);
  return {
    templates: WHATSAPP_CURRENT_TEMPLATE_KEYS.map((key) => {
      const definition = WHATSAPP_TEMPLATE_CATALOG[key];
      const availableVariables = [
        ...new Set([
          ...getTemplateText(key, 'own').variables,
          ...getTemplateText(key, 'platform').variables,
        ]),
      ].map((variable) => ({
        key: variable,
        description: describeTemplateVariable(variable),
        sample: sampleTemplateVariable(variable),
        scope: templateVariableScope(variable),
      }));
      const activeContract = resolveWhatsAppTemplateContract(organization, key, config);
      const text = getTemplateText(key, activeContract.mode);
      const request = config.templateRequests?.[key];
      const requestMode = request?.mode ?? activeContract.mode;
      const requestVariables =
        request?.variables ??
        (requestMode === activeContract.mode
          ? activeContract.variables
          : getTemplateText(key, requestMode).variables);
      const buttonVariables = request?.status === 'pending' ? requestVariables : activeContract.variables;
      const buttonMode = request?.status === 'pending' ? requestMode : activeContract.mode;
      const button = definition.button;
      const buttonIndex = button ? buttonVariables.indexOf(button.variable) + 1 : undefined;
      const buttonUrlTemplate =
        button && buttonIndex
          ? resolveTemplateButtonUrl(key, buttonMode, buttonVariables) ??
            button.urlTemplate.replace('{{N}}', `{{${buttonIndex}}}`)
          : undefined;
      const activeBody =
        activeContract.body ??
        (request?.status === 'approved' && request.contentSid === activeContract.contentSid ? request.body : undefined);
      return {
        key,
        label: definition.label,
        defaultName: definition.templateName,
        defaultBody: remapTemplateBody(text.defaultBody, text.variables, activeContract.variables),
        variables: toTemplateVariablesResponse(activeContract.variables),
        availableVariables,
        activeBody,
        activeContractStored: activeContract.stored,
        // Si una regla activa la envía sola: sin ella, ese aviso no sale.
        required: definition.requiredWhen?.(config.rules) ?? false,
        activeContentSid: config.templates[key] ?? null,
        request: request
          ? {
              ...request,
              variables: requestVariables,
              mode: requestMode,
            }
          : null,
        maxBodyLength: definition.maxBodyLength,
        ...(button && buttonIndex && buttonUrlTemplate
          ? {
              button: {
                title: button.title,
                variable: button.variable,
                urlTemplate: buttonUrlTemplate,
                sampleUrl: buttonUrlTemplate.replace(
                  `{{${buttonIndex}}}`,
                  sampleTemplateVariable(button.variable)
                ),
              },
            }
          : {}),
      };
    }),
  };
}

export type WhatsAppConnectionStatus =
  | 'not_configured'
  | 'invalid_credentials'
  | 'sender_not_found'
  | 'sender_offline'
  | 'unverified'
  | 'ok';

export interface WhatsAppConnectionCheck {
  status: WhatsAppConnectionStatus;
  message: string;
  /** `null` cuando no se pudo comprobar. */
  inboundWebhookConnected: boolean | null;
  /** URL a la que el número entrega hoy las respuestas; `null` si no tiene o no se pudo comprobar. */
  inboundWebhookUrl: string | null;
}

function uncheckedConnection(status: WhatsAppConnectionStatus, message: string): WhatsAppConnectionCheck {
  return { status, message, inboundWebhookConnected: null, inboundWebhookUrl: null };
}

export async function checkWhatsAppConnection(organization: Organization): Promise<WhatsAppConnectionCheck> {
  const credentials = resolveTwilioCredentials(organization);
  if (!credentials) return uncheckedConnection('not_configured', 'Falta conectar la cuenta de Twilio.');

  try {
    await whatsappService.verifyAccount(credentials);
  } catch (error) {
    if (extractTwilioError(error)?.code === TWILIO_AUTH_ERROR_CODE) {
      return uncheckedConnection('invalid_credentials', TWILIO_ERROR_DESCRIPTIONS[TWILIO_AUTH_ERROR_CODE]);
    }
    console.error('[WhatsApp] No se pudo verificar la cuenta de Twilio:', error);
    return uncheckedConnection(
      'unverified',
      'No pudimos comunicarnos con Twilio. Inténtalo de nuevo en unos minutos.'
    );
  }

  try {
    const sender = await whatsappService.findSender(credentials);
    if (!sender) {
      return uncheckedConnection(
        'sender_not_found',
        `La cuenta es válida, pero ${credentials.phoneNumber} no aparece como número de WhatsApp en ella.`
      );
    }
    const webhookUrls = getWhatsAppWebhookUrls();
    const webhook = {
      inboundWebhookConnected: webhookUrls ? sender.callbackUrl === webhookUrls.inbound : null,
      inboundWebhookUrl: sender.callbackUrl ?? null,
    };
    if (!sender.status.startsWith('ONLINE')) {
      return {
        status: 'sender_offline',
        message: `El número existe, pero WhatsApp aún no lo tiene activo (estado: ${sender.status}).`,
        ...webhook,
      };
    }
    return { status: 'ok', message: 'Cuenta y número verificados con Twilio.', ...webhook };
  } catch (error) {
    console.error('[WhatsApp] No se pudo consultar el número en Twilio:', error);
    return uncheckedConnection(
      'unverified',
      'Las credenciales son válidas, pero no pudimos comprobar el número. El mensaje de prueba lo confirma.'
    );
  }
}

/**
 * Apunta el número a esta app para que las respuestas de los clientes lleguen a Chats,
 * sin que el administrador tenga que pegar la URL en la consola de Twilio.
 */
export async function connectInboundWebhook(organization: Organization): Promise<WhatsAppConnectionCheck> {
  const credentials = requireCredentials(organization);
  const webhookUrls = getWhatsAppWebhookUrls();
  if (!webhookUrls) {
    throw new BusinessError(
      'INVALID_DATA',
      'Este servidor no tiene una dirección pública https para recibir mensajes.'
    );
  }

  try {
    const sender = await whatsappService.findSender(credentials);
    if (!sender) {
      throw new BusinessError(
        'INVALID_TWILIO_CONFIG',
        `${credentials.phoneNumber} no aparece como número de WhatsApp en tu cuenta de Twilio.`
      );
    }
    if (sender.callbackUrl !== webhookUrls.inbound) {
      await whatsappService.setSenderInboundWebhook(credentials, sender.sid, webhookUrls.inbound);
    }
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    rethrowAsCredentialsError(error);
    const twilioError = extractTwilioError(error);
    if (!twilioError) throw error;
    throw new BusinessError('TWILIO_ERROR', describeWhatsAppError(twilioError.code, twilioError.message), {
      twilioCode: twilioError.code,
      moreInfo: twilioError.moreInfo,
    });
  }
  return checkWhatsAppConnection(organization);
}

/** Solo rechaza lo que Twilio niega: una caída de su API no debe impedir guardar. */
export async function assertTwilioCredentialsAccepted(credentials: TwilioCredentials): Promise<void> {
  try {
    await whatsappService.verifyAccount(credentials);
  } catch (error) {
    rethrowAsCredentialsError(error);
    console.error('[WhatsApp] No se pudieron verificar las credenciales al guardar:', error);
  }
}

/**
 * La prueba usa una plantilla activa con datos de ejemplo porque quien prueba normalmente
 * no ha escrito al número en las últimas 24 horas.
 */
export function pickTestTemplate(
  config: OrganizationWhatsAppConfig,
  mode: WhatsAppMode = 'own',
  organizationName?: string,
  requestedKey?: OrganizationWhatsAppTemplateKey
): { key: OrganizationWhatsAppTemplateKey; contentSid: string; variables: Record<string, string> } {
  // Primero las plantillas actuales; las anteriores solo si ninguna de las nuevas está activa.
  const key = requestedKey && config.templates[requestedKey]
    ? requestedKey
    : WHATSAPP_CURRENT_TEMPLATE_KEYS.find((candidate) => config.templates[candidate]) ??
      WHATSAPP_TEMPLATE_KEYS.find((candidate) => config.templates[candidate]);
  if (!key) {
    throw new BusinessError(
      'WHATSAPP_TEMPLATE_REQUIRED',
      'Necesitas al menos una plantilla aprobada para enviar una prueba.'
    );
  }
  const savedContract = config.templateContracts?.[key];
  const activeContract =
    savedContract?.contentSid === config.templates[key] ? savedContract : undefined;
  const templateMode = activeContract?.mode ?? config.templateModes?.[key] ?? mode;
  const variables = activeContract?.variables ?? getTemplateText(key, templateMode).variables;
  return {
    key,
    contentSid: config.templates[key]!,
    variables: buildTemplateSamples(
      key,
      templateMode,
      organizationName ? { organizationName } : {},
      variables
    ),
  };
}

/** Lo necesario para enviar una plantilla por su clave, sin conocer su SID ni sus posiciones. */
export function resolveTemplateForSend(
  organization: Organization,
  key: unknown,
  context: unknown,
  clientDni?: string
): { contentSid: string; variables: Record<string, string> } {
  if (!isWhatsAppTemplateKey(key)) {
    throw new BusinessError('INVALID_DATA', 'La plantilla indicada no existe.');
  }
  let resolvedKey = key;
  const config = resolveWhatsAppNotificationConfig(organization);
  if (!isLegacyTemplate(key)) {
    const category = resolveTemplateCategory(key);
    const noButtonKey = WHATSAPP_NOTIFICATION_CATEGORIES[category].noButtonKey;
    const canUseButton = Boolean(normalizeDni(clientDni ?? '')) && Boolean(organization.slug);
    if (!canUseButton && config.templates[noButtonKey]) resolvedKey = noButtonKey;
  }
  const definition = WHATSAPP_TEMPLATE_CATALOG[resolvedKey];
  const contentSid = config.templates[resolvedKey];
  if (!contentSid) {
    throw new BusinessError(
      'WHATSAPP_TEMPLATE_REQUIRED',
      `La plantilla "${definition.label}" todavía no está activa. Actívala en Configuración › WhatsApp.`
    );
  }
  const contract = resolveWhatsAppTemplateContract(organization, resolvedKey, config);
  const mode = contract.mode;
  // El negocio y el portal los pone el servidor: quien envía no puede hacerse pasar por otro.
  const raw = (context ?? {}) as Partial<Record<WhatsAppTemplateVariable, unknown>>;
  const provided: WhatsAppTemplateContext = {};
  for (const variable of contract.variables) {
    const value = raw[variable];
    if (typeof value === 'string') provided[variable] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) provided[variable] = String(value);
  }
  provided.organizationName = organization.name;
  provided.portalSlug = organization.slug;

  // El servidor formatea fechas y montos; el cliente envía valores crudos.
  if (!isLegacyTemplate(resolvedKey)) {
    if (provided.amount) {
      const amount = Number(provided.amount);
      if (Number.isFinite(amount)) provided.amount = formatWhatsAppCurrency(amount);
    }
    if (provided.dueDate) provided.dueDate = formatWhatsAppDate(provided.dueDate);
  }

  const missing = contract.variables.filter((variable) => {
    const value = provided[variable];
    return typeof value !== 'string' || !value.trim();
  });
  if (missing.length > 0) {
    throw new BusinessError(
      'INVALID_DATA',
      `Faltan datos para la plantilla "${definition.label}": ${missing.map(describeTemplateVariable).join(', ')}.`
    );
  }
  return { contentSid, variables: buildTemplateVariables(resolvedKey, provided, mode, contract.variables) };
}

export interface WhatsAppFailureGroup {
  message: string;
  errorCode?: number;
  count: number;
  lastAt: string;
  /** Hasta tres destinatarios afectados, para que el admin pueda reconocer el caso. */
  recipients: string[];
}

const FAILURE_WINDOW_DAYS = 7;
const MAX_FAILURE_RECIPIENTS = 3;

export async function listRecentWhatsAppFailures(
  organizationId: string,
  now = new Date()
): Promise<WhatsAppFailureGroup[]> {
  const since = new Date(now.getTime() - FAILURE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [logs, failedMessages] = await Promise.all([
    schedulerLogRepository.listByOrganization(organizationId, FAILURE_WINDOW_DAYS * 2),
    whatsappMessageRepository.listFailedSince(organizationId, since).catch((error) => {
      // Mientras se crea el índice se siguen mostrando los fallos del job.
      if (isFirestoreIndexError(error)) {
        console.error('[WhatsApp] Índice de mensajes fallidos en construcción:', (error as Error).message);
        return [];
      }
      throw error;
    }),
  ]);

  const groups = new Map<string, WhatsAppFailureGroup>();
  const add = (input: { at: Date; recipient: string; errorCode?: number; fallback: string }): void => {
    const message = describeWhatsAppError(input.errorCode, input.fallback);
    const group = groups.get(message);
    const at = input.at.toISOString();
    if (!group) {
      groups.set(message, {
        message,
        errorCode: input.errorCode,
        count: 1,
        lastAt: at,
        recipients: [input.recipient],
      });
      return;
    }
    group.count += 1;
    if (at > group.lastAt) group.lastAt = at;
    if (group.recipients.length < MAX_FAILURE_RECIPIENTS && !group.recipients.includes(input.recipient)) {
      group.recipients.push(input.recipient);
    }
  };

  for (const log of logs) {
    if (log.startedAt < since) continue;
    for (const failure of log.notificationFailures ?? []) {
      add({
        at: log.startedAt,
        recipient: failure.clientName || failure.phone,
        errorCode: failure.errorCode,
        fallback: failure.errorMessage,
      });
    }
  }
  for (const message of failedMessages) {
    // El callback de estado guarda `ErrorMessage` o, si no viene, solo el código.
    const parsedCode = Number(message.errorMessage);
    add({
      at: message.createdAt,
      recipient: message.phone,
      errorCode: Number.isInteger(parsedCode) && parsedCode > 0 ? parsedCode : undefined,
      fallback: message.errorMessage || 'WhatsApp no pudo entregar el mensaje.',
    });
  }

  return [...groups.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}
