import RequestClient from 'twilio/lib/base/RequestClient';
import { Organization, SchedulerLog, WhatsAppMessage } from '../domain/entities';
import {
  organizationRepository,
  schedulerLogRepository,
  whatsappMessageRepository,
} from '../infrastructure/repositories';
import { getWhatsAppWebhookUrls, TwilioCredentials, whatsappService } from '../infrastructure/whatsapp-service';
import { createInitialWhatsAppNotifications } from '../infrastructure/whatsapp-configuration';
import {
  activateTemplateWithSid,
  checkWhatsAppConnection,
  connectInboundWebhook,
  listRecentWhatsAppFailures,
  pickTestTemplate,
  prepareMissingTemplateDrafts,
  prepareTemplateDraft,
  resolveTemplateForSend,
  reviewTemplateDraft,
  toTemplatesResponse,
  validateTemplateBody,
} from '../infrastructure/whatsapp-setup';
import {
  buildTemplateSamples,
  buildTemplateVariables,
  getTemplateText,
  remapTemplateBody,
  WHATSAPP_CURRENT_TEMPLATE_KEYS,
  WHATSAPP_LEGACY_TEMPLATE_KEYS,
  WHATSAPP_TEMPLATE_CATALOG,
  WHATSAPP_TEMPLATE_KEYS,
} from '../domain/whatsapp-templates';

jest.mock('../infrastructure/repositories', () => ({
  organizationRepository: { mutateWhatsAppNotifications: jest.fn() },
  schedulerLogRepository: { listByOrganization: jest.fn() },
  whatsappMessageRepository: { listFailedSince: jest.fn() },
}));

const mutate = organizationRepository.mutateWhatsAppNotifications as jest.Mock;

function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: 'org_A',
    name: 'Org A',
    active: true,
    twilio: { accountSid: 'AC_a', authToken: 'token_a', phoneNumber: '+584111111111', enabled: true },
    whatsappNotifications: createInitialWhatsAppNotifications(),
    createdAt: new Date(),
    ...overrides,
  };
}

function twilioError(code: number): Error {
  return Object.assign(new Error(`Twilio ${code}`), { code, status: 400 });
}

const pendingRequest = {
  contentSid: 'HX_new',
  name: 'payment_reminder_x',
  body: 'Hola {{1}}, vence {{2}}.',
  status: 'pending' as const,
  submittedAt: '2026-11-01T00:00:00.000Z',
};

beforeEach(() => {
  jest.restoreAllMocks();
  mutate.mockReset();
  mutate.mockImplementation(async (_id, change) => {
    const updated = {
      ...lastOrganization,
      whatsappNotifications: change(lastOrganization),
    };
    lastOrganization = updated;
    return updated;
  });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

let lastOrganization: Organization;
function given(overrides: Partial<Organization> = {}): Organization {
  lastOrganization = makeOrganization(overrides);
  return lastOrganization;
}

describe('catálogo de plantillas', () => {
  it.each(WHATSAPP_TEMPLATE_KEYS)('%s es una definición válida', (key) => {
    const definition = WHATSAPP_TEMPLATE_CATALOG[key];

    expect(definition.templateName).toMatch(/^[a-z0-9_]+$/);
    expect(new Set(definition.variables).size).toBe(definition.variables.length);
    expect(() => validateTemplateBody(key, definition.defaultBody)).not.toThrow();
    expect(Object.keys(buildTemplateSamples(key))).toHaveLength(definition.variables.length);
  });

  it('convierte los datos con nombre al orden de cada plantilla', () => {
    const context = { clientName: 'Ana', serviceCode: 'KIT1', dueDate: '2026-12-01' };

    expect(buildTemplateVariables('reminder', context)).toEqual({
      '1': 'Ana',
      '2': '2026-12-01',
      '3': 'KIT1',
    });
    expect(
      buildTemplateVariables('reminder', { ...context, organizationName: 'Internet Los Andes' }, 'platform')
    ).toEqual({
      '1': 'Ana',
      '2': 'Internet Los Andes',
      '3': '2026-12-01',
      '4': 'KIT1',
    });
    expect(buildTemplateVariables('dueDateWarning', context)).toEqual({ '1': 'Ana', '2': 'KIT1', '3': '2026-12-01' });
    expect(buildTemplateVariables('suspensionNotice', context)).toEqual({ '1': 'Ana', '2': 'KIT1' });
  });

  it.each(WHATSAPP_LEGACY_TEMPLATE_KEYS)('%s de la plataforma conserva su firma aprobada', (key) => {
    const body = getTemplateText(key, 'platform').defaultBody;

    expect(body).toContain('\n\nA|R SYSTEM\nNotificación automática. Por favor, no respondas a este mensaje.');
    expect(() => validateTemplateBody(key, body, 'platform')).not.toThrow();
  });

  it.each(WHATSAPP_CURRENT_TEMPLATE_KEYS)('%s usa el mismo texto en todas las cuentas', (key) => {
    expect(getTemplateText(key, 'platform').defaultBody).toBe(getTemplateText(key, 'own').defaultBody);
    expect(getTemplateText(key, 'platform').defaultBody).not.toContain('A|R SYSTEM');
  });
});

describe('validateTemplateBody', () => {
  it('acepta los textos predeterminados de todas las plantillas', () => {
    for (const [key, definition] of Object.entries(WHATSAPP_TEMPLATE_CATALOG)) {
      expect(validateTemplateBody(key as keyof typeof WHATSAPP_TEMPLATE_CATALOG, definition.defaultBody)).toBe(
        definition.defaultBody
      );
    }
  });

  it.each([
    ['falta una variable', 'Hola {{1}}, tu servicio fue suspendido.', /\{\{2\}\}/],
    ['variable que la app no envía', 'Hola {{1}}, kit {{2}} suspendido {{3}}.', /Quita \{\{3\}\}/],
    ['variable con nombre', 'Hola {{nombre}} y {{1}}, kit {{2}}.', /Quita \{\{nombre\}\}/],
    ['empieza con variable', '{{1}} para el kit {{2}} fue suspendido.', /empezar ni terminar/],
    ['termina con variable', 'Hola {{1}}, el kit es {{2}}', /empezar ni terminar/],
    ['vacío', '   ', /Escribe/],
  ])('rechaza: %s', (_name, body, message) => {
    expect(() => validateTemplateBody('suspensionNotice', body)).toThrow(message);
  });
});

describe('Meta template draft lifecycle', () => {
  it('prepares name, body and positional variables without creating or approving Twilio content', async () => {
    const create = jest.spyOn(whatsappService, 'createTextTemplate');
    const organization = given({
      whatsappNotifications: {
        ...createInitialWhatsAppNotifications(),
        templates: { reminderV2NoButton: 'HX_old' },
      },
    });

    const updated = await prepareTemplateDraft(
      organization,
      'reminderV2NoButton',
      'payment_reminder_new',
      WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.defaultBody
    );

    expect(create).not.toHaveBeenCalled();
    expect(updated.whatsappNotifications?.templates.reminderV2NoButton).toBe('HX_old');
    expect(updated.whatsappNotifications?.templateRequests?.reminderV2NoButton).toMatchObject({
      name: 'payment_reminder_new',
      status: 'pending',
    });
    expect(updated.whatsappNotifications?.templateRequests?.reminderV2NoButton?.contentSid).toBeUndefined();
  });

  it('rejects invalid Meta template names and bodies', async () => {
    const organization = given();

    await expect(
      prepareTemplateDraft(organization, 'reminder', 'Invalid Name', WHATSAPP_TEMPLATE_CATALOG.reminder.defaultBody)
    ).rejects.toMatchObject({ code: 'INVALID_WHATSAPP_TEMPLATE' });
    await expect(prepareTemplateDraft(organization, 'reminder', 'valid_name', 'Sin variables')).rejects.toMatchObject({
      code: 'INVALID_WHATSAPP_TEMPLATE',
    });
    expect(mutate).not.toHaveBeenCalled();
  });

  it('does not allow another draft while one awaits Meta review', async () => {
    const organization = given({
      whatsappNotifications: {
        ...createInitialWhatsAppNotifications(),
        templateRequests: { reminder: pendingRequest },
      },
    });

    await expect(
      prepareTemplateDraft(organization, 'reminder', 'payment_reminder_new', WHATSAPP_TEMPLATE_CATALOG.reminder.defaultBody)
    ).rejects.toMatchObject({ code: 'WHATSAPP_TEMPLATE_PENDING' });
  });

  it('creates the Twilio content and activates it only after Meta approval is confirmed', async () => {
    const organization = given({
      whatsappNotifications: {
        ...createInitialWhatsAppNotifications(),
        templates: { reminderV2NoButton: 'HX_old' },
      },
    });
    const draft = await prepareTemplateDraft(
      organization,
      'reminderV2NoButton',
      'payment_reminder_new',
      WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.defaultBody
    );
    const create = jest.spyOn(whatsappService, 'createTextTemplate').mockResolvedValue('HX_new');

    const updated = await reviewTemplateDraft(draft, 'reminderV2NoButton', 'approved');

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ accountSid: 'AC_a' }),
      expect.objectContaining({
        friendlyName: 'payment_reminder_new',
        language: 'es',
        samples: { '1': 'María Pérez', '2': 'Internet Los Andes', '3': 'KIT28J720NS8', '4': 'Hogar 50 Mbps', '5': 'USD 50,00', '6': '15 dic 2026', '7': '3' },
      })
    );
    expect(updated.whatsappNotifications?.templates.reminderV2NoButton).toBe('HX_new');
    expect(updated.whatsappNotifications?.templateRequests?.reminderV2NoButton).toMatchObject({
      contentSid: 'HX_new',
      status: 'approved',
    });
    expect(updated.whatsappNotifications?.templateContracts?.reminderV2NoButton).toMatchObject({
      contentSid: 'HX_new',
      variables: getTemplateText('reminderV2NoButton').variables,
    });
  });

  it('keeps a custom variable order tied to the newly approved Content SID', async () => {
    const organization = given();
    const defaultVariables = getTemplateText('reminderV2NoButton').variables;
    const variables = [...defaultVariables]
    ;[variables[0], variables[1]] = [variables[1], variables[0]]
    const body = remapTemplateBody(
      WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.defaultBody,
      defaultVariables,
      variables,
    )
    const draft = await prepareTemplateDraft(
      organization,
      'reminderV2NoButton',
      'payment_reminder_custom_order',
      body,
      variables,
    )
    jest.spyOn(whatsappService, 'createTextTemplate').mockResolvedValue('HX_custom')

    const approved = await reviewTemplateDraft(draft, 'reminderV2NoButton', 'approved')

    expect(approved.whatsappNotifications?.templateContracts?.reminderV2NoButton).toMatchObject({
      contentSid: 'HX_custom',
      variables,
    })
    expect(
      resolveTemplateForSend(approved, 'reminderV2NoButton', {
        clientName: 'Ana',
        serviceCode: 'KIT1',
        planName: 'Hogar',
        amount: 50,
        dueDate: '2026-12-01',
        daysBefore: '3',
      }),
    ).toMatchObject({
      contentSid: 'HX_custom',
      variables: { '1': 'Org A', '2': 'Ana' },
    })
  })

  it('activates an externally approved Twilio Content SID with the prepared contract', async () => {
    const organization = given()
    const draft = await prepareTemplateDraft(
      organization,
      'reminderV2NoButton',
      'payment_reminder_external',
      WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.defaultBody,
      WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.variables,
    )
    const contentSid = `HX${'a'.repeat(32)}`

    const approved = await activateTemplateWithSid(draft, 'reminderV2NoButton', contentSid)

    expect(approved.whatsappNotifications?.templates.reminderV2NoButton).toBe(contentSid)
    expect(approved.whatsappNotifications?.templateContracts?.reminderV2NoButton).toMatchObject({
      contentSid,
      variables: WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.variables,
    })
    expect(approved.whatsappNotifications?.templateRequests?.reminderV2NoButton).toMatchObject({
      contentSid,
      status: 'approved',
    })
  })

  it('rejects null instead of silently replacing the requested variable contract', async () => {
    await expect(
      prepareTemplateDraft(
        given(),
        'reminderV2NoButton',
        'payment_reminder_null_variables',
        WHATSAPP_TEMPLATE_CATALOG.reminderV2NoButton.defaultBody,
        null,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_WHATSAPP_TEMPLATE' })
  })

  it('rejects variables that the selected notification cannot provide', async () => {
    await expect(
      prepareTemplateDraft(
        given(),
        'suspensionNoticeV2NoButton',
        'suspension_with_plan_name',
        WHATSAPP_TEMPLATE_CATALOG.suspensionNoticeV2NoButton.defaultBody,
        ['clientName', 'organizationName', 'serviceCode', 'amount', 'dueDate', 'planName'],
      ),
    ).rejects.toMatchObject({ code: 'INVALID_WHATSAPP_TEMPLATE' })
  })

  it('returns only compatible data choices for each template', () => {
    const response = toTemplatesResponse(given())
    const suspension = response.templates.find((template) => template.key === 'suspensionNoticeV2NoButton')

    expect(suspension?.availableVariables.map((variable) => variable.key)).not.toContain('planName')
    expect(suspension?.availableVariables.map((variable) => variable.key)).toContain('dueDate')
  })

  it('keeps the active Twilio SID when Meta rejects a draft', async () => {
    const organization = given({
      whatsappNotifications: {
        ...createInitialWhatsAppNotifications(),
        templates: { reminder: 'HX_old' },
      },
    });
    const draft = await prepareTemplateDraft(
      organization,
      'reminder',
      'payment_reminder_new',
      WHATSAPP_TEMPLATE_CATALOG.reminder.defaultBody
    );
    const create = jest.spyOn(whatsappService, 'createTextTemplate');

    const updated = await reviewTemplateDraft(draft, 'reminder', 'rejected', 'Texto ambiguo');

    expect(create).not.toHaveBeenCalled();
    expect(updated.whatsappNotifications?.templates.reminder).toBe('HX_old');
    expect(updated.whatsappNotifications?.templateRequests?.reminder).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Texto ambiguo',
    });
  });

  it('leaves the draft pending and the old SID active if Twilio registration fails', async () => {
    const organization = given({
      whatsappNotifications: {
        ...createInitialWhatsAppNotifications(),
        templates: { reminder: 'HX_old' },
      },
    });
    const draft = await prepareTemplateDraft(
      organization,
      'reminder',
      'payment_reminder_new',
      WHATSAPP_TEMPLATE_CATALOG.reminder.defaultBody
    );
    jest.spyOn(whatsappService, 'createTextTemplate').mockRejectedValue(twilioError(20003));

    await expect(reviewTemplateDraft(draft, 'reminder', 'approved')).rejects.toMatchObject({
      code: 'INVALID_TWILIO_CREDENTIALS',
    });
    expect(lastOrganization.whatsappNotifications?.templates.reminder).toBe('HX_old');
    expect(lastOrganization.whatsappNotifications?.templateRequests?.reminder?.status).toBe('pending');
  });

  it('prepares missing drafts locally without making approval calls to Twilio', async () => {
    const organization = given({
      whatsappNotifications: {
        ...createInitialWhatsAppNotifications(),
        templates: { reminderV2: 'HX_active' },
        templateRequests: { suspensionNoticeV2: { ...pendingRequest, status: 'rejected' } },
      },
    });
    const create = jest.spyOn(whatsappService, 'createTextTemplate');

    const result = await prepareMissingTemplateDrafts(organization);

    expect(result.prepared).toEqual(
      WHATSAPP_CURRENT_TEMPLATE_KEYS.filter((key) => key !== 'reminderV2' && key !== 'suspensionNoticeV2')
    );
    expect(create).not.toHaveBeenCalled();
    expect(result.organization.whatsappNotifications?.templateRequests?.reminderV2NoButton?.status).toBe('pending');
    expect(result.organization.whatsappNotifications?.rules).toEqual(organization.whatsappNotifications?.rules);
  });
});

describe('checkWhatsAppConnection', () => {
  const originalBaseUrl = process.env.BASE_URL;
  afterEach(() => {
    process.env.BASE_URL = originalBaseUrl;
  });

  it('informa credenciales rechazadas sin consultar el número', async () => {
    jest.spyOn(whatsappService, 'verifyAccount').mockRejectedValue(twilioError(20003));
    const findSender = jest.spyOn(whatsappService, 'findSender');

    await expect(checkWhatsAppConnection(given())).resolves.toMatchObject({ status: 'invalid_credentials' });
    expect(findSender).not.toHaveBeenCalled();
  });

  it('no culpa a las credenciales si Twilio está caído', async () => {
    jest.spyOn(whatsappService, 'verifyAccount').mockRejectedValue(new Error('timeout'));

    await expect(checkWhatsAppConnection(given())).resolves.toMatchObject({ status: 'unverified' });
  });

  it('detecta un número que no pertenece a la cuenta', async () => {
    jest.spyOn(whatsappService, 'verifyAccount').mockResolvedValue();
    jest.spyOn(whatsappService, 'findSender').mockResolvedValue(undefined);

    await expect(checkWhatsAppConnection(given())).resolves.toMatchObject({ status: 'sender_not_found' });
  });

  it('confirma la conexión y compara la URL de mensajes entrantes', async () => {
    process.env.BASE_URL = 'https://api.example.com';
    jest.spyOn(whatsappService, 'verifyAccount').mockResolvedValue();
    const findSender = jest
      .spyOn(whatsappService, 'findSender')
      .mockResolvedValue({ sid: 'XE1', status: 'ONLINE', callbackUrl: 'https://api.example.com/communications/webhook' });

    await expect(checkWhatsAppConnection(given())).resolves.toEqual(
      expect.objectContaining({ status: 'ok', inboundWebhookConnected: true })
    );

    findSender.mockResolvedValue({ sid: 'XE1', status: 'ONLINE', callbackUrl: 'https://otro.example.com/hook' });
    await expect(checkWhatsAppConnection(given())).resolves.toEqual(
      expect.objectContaining({
        status: 'ok',
        inboundWebhookConnected: false,
        inboundWebhookUrl: 'https://otro.example.com/hook',
      })
    );
  });

  it('avisa si el número aún no está activo', async () => {
    jest.spyOn(whatsappService, 'verifyAccount').mockResolvedValue();
    jest.spyOn(whatsappService, 'findSender').mockResolvedValue({ sid: 'XE1', status: 'TWILIO_REVIEW' });

    await expect(checkWhatsAppConnection(given())).resolves.toMatchObject({ status: 'sender_offline' });
  });
});

describe('connectInboundWebhook', () => {
  const originalBaseUrl = process.env.BASE_URL;
  const inboundUrl = 'https://api.example.com/communications/webhook';
  let setWebhook: jest.SpyInstance;

  beforeEach(() => {
    process.env.BASE_URL = 'https://api.example.com';
    jest.spyOn(whatsappService, 'verifyAccount').mockResolvedValue();
    setWebhook = jest.spyOn(whatsappService, 'setSenderInboundWebhook').mockResolvedValue();
  });
  afterEach(() => {
    process.env.BASE_URL = originalBaseUrl;
  });

  it('apunta el número a esta app y devuelve la conexión comprobada', async () => {
    jest
      .spyOn(whatsappService, 'findSender')
      .mockResolvedValueOnce({ sid: 'XE1', status: 'ONLINE', callbackUrl: 'https://otro.example.com/hook' })
      .mockResolvedValue({ sid: 'XE1', status: 'ONLINE', callbackUrl: inboundUrl });

    await expect(connectInboundWebhook(given())).resolves.toMatchObject({
      status: 'ok',
      inboundWebhookConnected: true,
    });
    expect(setWebhook).toHaveBeenCalledWith(expect.objectContaining({ accountSid: 'AC_a' }), 'XE1', inboundUrl);
  });

  it('no toca Twilio si el número ya usa esta URL', async () => {
    jest.spyOn(whatsappService, 'findSender').mockResolvedValue({ sid: 'XE1', status: 'ONLINE', callbackUrl: inboundUrl });

    await connectInboundWebhook(given());

    expect(setWebhook).not.toHaveBeenCalled();
  });

  it('avisa si el número no pertenece a la cuenta', async () => {
    jest.spyOn(whatsappService, 'findSender').mockResolvedValue(undefined);

    await expect(connectInboundWebhook(given())).rejects.toMatchObject({ code: 'INVALID_TWILIO_CONFIG' });
    expect(setWebhook).not.toHaveBeenCalled();
  });

  it('no ofrece una URL que Twilio no pueda alcanzar', async () => {
    process.env.BASE_URL = 'http://localhost:3000';
    const findSender = jest.spyOn(whatsappService, 'findSender');

    await expect(connectInboundWebhook(given())).rejects.toMatchObject({ code: 'INVALID_DATA' });
    expect(findSender).not.toHaveBeenCalled();
  });

  it('explica el error si Twilio rechaza el cambio', async () => {
    jest.spyOn(whatsappService, 'findSender').mockResolvedValue({ sid: 'XE1', status: 'ONLINE' });
    setWebhook.mockRejectedValue(twilioError(20404));

    await expect(connectInboundWebhook(given())).rejects.toMatchObject({ code: 'TWILIO_ERROR' });
  });
});

describe('getWhatsAppWebhookUrls', () => {
  const originalBaseUrl = process.env.BASE_URL;
  afterEach(() => {
    process.env.BASE_URL = originalBaseUrl;
  });

  it('no ofrece URLs que Twilio no pueda alcanzar', () => {
    process.env.BASE_URL = 'http://localhost:3000';
    expect(getWhatsAppWebhookUrls()).toBeNull();
  });

  it('quita la barra final de BASE_URL', () => {
    process.env.BASE_URL = 'https://api.example.com/';
    expect(getWhatsAppWebhookUrls()).toEqual({
      inbound: 'https://api.example.com/communications/webhook',
      status: 'https://api.example.com/communications/status',
    });
  });
});

describe('pickTestTemplate', () => {
  it('exige una plantilla activa', () => {
    expect(() => pickTestTemplate(createInitialWhatsAppNotifications())).toThrow(/plantilla aprobada/);
  });

  it('envía las variables de ejemplo de la plantilla elegida', () => {
    const picked = pickTestTemplate({
      ...createInitialWhatsAppNotifications(),
      templates: { suspensionNotice: 'HX_s' },
    });

    expect(picked).toEqual({
      key: 'suspensionNotice',
      contentSid: 'HX_s',
      variables: { '1': 'María Pérez', '2': 'KIT28J720NS8' },
    });
  });
});

describe('listRecentWhatsAppFailures', () => {
  const now = new Date('2026-11-06T12:00:00.000Z');
  const log = (startedAt: string, failures: SchedulerLog['notificationFailures']): SchedulerLog =>
    ({ startedAt: new Date(startedAt), notificationFailures: failures }) as SchedulerLog;
  const failedMessage = (createdAt: string, errorMessage: string, phone = '+584120000001'): WhatsAppMessage =>
    ({ createdAt: new Date(createdAt), errorMessage, phone }) as WhatsAppMessage;

  it('agrupa por causa y traduce los códigos de Twilio', async () => {
    (schedulerLogRepository.listByOrganization as jest.Mock).mockResolvedValue([
      log('2026-11-06T08:00:00.000Z', [
        { type: 'reminder', clientName: 'Ana', phone: '+1', errorCode: 21656, errorMessage: 'crudo' },
        { type: 'reminder', clientName: 'Luis', phone: '+2', errorCode: 21656, errorMessage: 'crudo' },
      ]),
      log('2026-10-01T08:00:00.000Z', [
        { type: 'reminder', clientName: 'Viejo', phone: '+3', errorMessage: 'fuera de la ventana' },
      ]),
    ]);
    (whatsappMessageRepository.listFailedSince as jest.Mock).mockResolvedValue([
      failedMessage('2026-11-05T08:00:00.000Z', '63024'),
    ]);

    const failures = await listRecentWhatsAppFailures('org_A', now);

    expect(failures).toEqual([
      expect.objectContaining({ errorCode: 21656, count: 2, recipients: ['Ana', 'Luis'] }),
      expect.objectContaining({
        errorCode: 63024,
        count: 1,
        message: expect.stringContaining('no es un destinatario válido'),
      }),
    ]);
    expect(failures.map((failure) => failure.message).join()).not.toContain('fuera de la ventana');
  });

  it('sigue mostrando los fallos del job mientras se construye el índice', async () => {
    (schedulerLogRepository.listByOrganization as jest.Mock).mockResolvedValue([
      log('2026-11-06T08:00:00.000Z', [{ type: 'reminder', clientName: 'Ana', phone: '+1', errorMessage: 'Sin plantilla' }]),
    ]);
    (whatsappMessageRepository.listFailedSince as jest.Mock).mockRejectedValue(
      Object.assign(new Error('The query requires an index'), { name: 'GoogleError', code: 9 })
    );

    await expect(listRecentWhatsAppFailures('org_A', now)).resolves.toEqual([
      expect.objectContaining({ message: 'Sin plantilla' }),
    ]);
  });
});

describe('peticiones reales del SDK de Twilio', () => {
  const credentials: TwilioCredentials = {
    accountSid: 'ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    authToken: 'token_wire',
    phoneNumber: '+584111111111',
  };
  const originalBaseUrl = process.env.BASE_URL;
  let request: jest.SpyInstance;

  beforeEach(() => {
    request = jest.spyOn(RequestClient.prototype, 'request');
  });
  afterEach(() => {
    process.env.BASE_URL = originalBaseUrl;
  });

  const respondWith = (statusCode: number, body: unknown): void => {
    request.mockResolvedValue({ statusCode, body: JSON.stringify(body), headers: {} });
  };
  const sentJson = (call = 0): any => {
    const { data } = request.mock.calls[call][0];
    return typeof data === 'string' ? JSON.parse(data) : data;
  };

  it('crea la plantilla con los nombres de campo de la API', async () => {
    respondWith(201, { sid: 'HX_wire' });

    await expect(
      whatsappService.createTextTemplate(credentials, {
        friendlyName: 'payment_reminder_x',
        language: 'es',
        body: 'Hola {{1}}',
        samples: { '1': 'María' },
      })
    ).resolves.toBe('HX_wire');

    expect(request.mock.calls[0][0]).toMatchObject({
      method: 'post',
      uri: 'https://content.twilio.com/v1/Content',
    });
    expect(sentJson()).toEqual({
      friendly_name: 'payment_reminder_x',
      language: 'es',
      variables: { '1': 'María' },
      types: { 'twilio/text': { body: 'Hola {{1}}' } },
    });
  });

  it('encuentra el número y su URL de mensajes entrantes', async () => {
    respondWith(200, {
      senders: [
        {
          sid: 'XE1',
          status: 'ONLINE',
          sender_id: 'whatsapp:+584111111111',
          webhook: { callback_url: 'https://api.example.com/communications/webhook' },
        },
      ],
      meta: { key: 'senders', next_page_url: null },
    });

    await expect(whatsappService.findSender(credentials)).resolves.toEqual({
      sid: 'XE1',
      status: 'ONLINE',
      callbackUrl: 'https://api.example.com/communications/webhook',
    });
  });

  it('cambia solo la URL de mensajes entrantes y conserva el resto del webhook', async () => {
    respondWith(200, {
      sid: 'XE1',
      status: 'ONLINE',
      sender_id: 'whatsapp:+584111111111',
      webhook: {
        callback_url: 'https://otro.example.com/hook',
        callback_method: 'GET',
        status_callback_url: 'https://otro.example.com/status',
        status_callback_method: 'POST',
      },
    });

    await whatsappService.setSenderInboundWebhook(
      credentials,
      'XE1',
      'https://api.example.com/communications/webhook'
    );

    expect(request.mock.calls[1][0]).toMatchObject({
      method: 'post',
      uri: 'https://messaging.twilio.com/v2/Channels/Senders/XE1',
    });
    expect(sentJson(1)).toEqual({
      webhook: {
        status_callback_url: 'https://otro.example.com/status',
        status_callback_method: 'POST',
        callback_url: 'https://api.example.com/communications/webhook',
        callback_method: 'POST',
      },
    });
  });

  it('pide el callback de estado en cada mensaje cuando hay URL pública', async () => {
    process.env.BASE_URL = 'https://api.example.com';
    respondWith(201, { sid: 'SM1' });

    await whatsappService.sendTemplate(
      { to: '+584120000000', templateName: 'HX1', variables: { '1': 'a' } },
      makeOrganization({ twilio: { ...credentials, enabled: true } })
    );

    expect(request.mock.calls[0][0].data).toMatchObject({
      StatusCallback: 'https://api.example.com/communications/status',
      ContentSid: 'HX1',
    });
  });

  it('no pide el callback de estado en local', async () => {
    process.env.BASE_URL = 'http://localhost:3000';
    respondWith(201, { sid: 'SM1' });

    await whatsappService.sendTemplate(
      { to: '+584120000000', templateName: 'HX1' },
      makeOrganization({ twilio: { ...credentials, enabled: true } })
    );

    expect(request.mock.calls[0][0].data.StatusCallback).toBeUndefined();
  });
});
