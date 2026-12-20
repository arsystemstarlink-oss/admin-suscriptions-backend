import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { createFakeFirestore } from './support/fake-firestore';
import badgesRouter from '../api/routes/badges';
import whatsappRouter from '../api/routes/whatsapp';
import { errorHandler } from '../api/middleware/error-handler';
import { badgesCache } from '../infrastructure/badge-cache';
import { whatsappConversationRepository } from '../infrastructure/repositories';
import { whatsappService } from '../infrastructure/whatsapp-service';
import { WhatsAppMessage } from '../domain/entities';

jest.mock('../infrastructure/firebase', () => {
  const { createFakeFirestore: create } = jest.requireActual('./support/fake-firestore');
  const fake = create();
  return { __fake: fake, getFirestore: () => fake.db, admin: fake.admin };
});
jest.mock('../api/middleware/auth', () => ({
  authenticateAdmin: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { auth: unknown }).auth = { userId: 'admin', role: 'admin', organizationId: 'org_1' };
    next();
  },
}));
jest.mock('../infrastructure/push-service', () => ({
  pushService: { sendBroadcastToOrganization: jest.fn(async () => 0) },
}));

const fake: ReturnType<typeof createFakeFirestore> = jest.requireMock('../infrastructure/firebase').__fake;
const ORG = 'org_1';
const PHONE = '+584120000000';
const message = (id: string, direction: WhatsAppMessage['direction'], phone = PHONE): WhatsAppMessage => ({
  id,
  organizationId: ORG,
  phone,
  direction,
  messageSid: id,
  body: 'Mensaje',
  status: 'SENT',
  createdAt: new Date(),
});

describe('WhatsApp: estado de chats sin leer', () => {
  let server: Server;
  let baseUrl: string;
  const originalValidation = process.env.TWILIO_WEBHOOK_VALIDATION;

  beforeAll((done) => {
    process.env.TWILIO_WEBHOOK_VALIDATION = 'false';
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as Request & { auth: unknown }).auth = { userId: 'admin', role: 'admin', organizationId: ORG };
      next();
    });
    app.use('/api/whatsapp', whatsappRouter);
    app.use('/api/badges', badgesRouter);
    app.use('/communications', whatsappRouter);
    app.use(errorHandler);
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  afterAll((done) => {
    if (originalValidation === undefined) delete process.env.TWILIO_WEBHOOK_VALIDATION;
    else process.env.TWILIO_WEBHOOK_VALIDATION = originalValidation;
    server.close(done);
  });

  beforeEach(() => {
    fake.clear();
    badgesCache.clear();
    jest.restoreAllMocks();
    fake.seed('organizations', {
      id: ORG,
      name: 'ORG',
      active: true,
      plan: 'pro',
      clientLimit: 75,
      planStatus: 'activo',
      planExpiresAt: new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 1)),
      clientCount: 0,
      createdAt: new Date(),
      twilio: { accountSid: 'AC1', authToken: 'token', phoneNumber: '+584111111111', enabled: true },
    });
  });

  const get = async (path: string) => {
    const response = await fetch(`${baseUrl}${path}`);
    expect(response.status).toBe(200);
    return response.json();
  };

  it('el listado y el badge coinciden aunque el último mensaje sea la respuesta del bot', async () => {
    await whatsappConversationRepository.upsertFromMessage(message('outbound', 'OUTBOUND', '+584129999999'), ORG);
    expect((await get('/api/badges')).unreadChats).toBe(0);
    expect((await get('/api/whatsapp/conversations')).conversations).toEqual([
      expect.objectContaining({ phone: '+584129999999', hasUnread: false }),
    ]);

    const send = jest.spyOn(whatsappService, 'sendMessage').mockResolvedValue('SM_bot');
    const response = await fetch(`${baseUrl}/communications/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        From: `whatsapp:${PHONE}`,
        To: 'whatsapp:+584111111111',
        Body: 'Hola',
        MessageSid: 'SM_inbound',
      }),
    });
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);

    const conversations = (await get('/api/whatsapp/conversations')).conversations;
    expect(conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ phone: PHONE, hasUnread: true, lastMessage: expect.objectContaining({ direction: 'OUTBOUND' }) }),
    ]));
    expect((await get('/api/badges')).unreadChats).toBe(1);

    const read = await fetch(`${baseUrl}/api/whatsapp/conversations/${encodeURIComponent(PHONE)}/read`, { method: 'POST' });
    expect(await read.json()).toEqual({ success: true, read: true });
    expect((await get('/api/badges')).unreadChats).toBe(0);
    expect((await get('/api/whatsapp/conversations')).conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ phone: PHONE, hasUnread: false }),
    ]));
  });

  it('no se reactivan los chats al responder y un nuevo entrante vuelve a contar', async () => {
    await whatsappConversationRepository.upsertFromMessage(message('one', 'INBOUND'), ORG);
    await whatsappConversationRepository.upsertFromMessage(message('two', 'INBOUND'), ORG);
    expect((await get('/api/badges')).unreadChats).toBe(1);
    await whatsappConversationRepository.markRead(ORG, PHONE);
    await whatsappConversationRepository.upsertFromMessage(message('reply', 'OUTBOUND'), ORG);
    expect((await get('/api/badges')).unreadChats).toBe(0);
    await whatsappConversationRepository.upsertFromMessage(message('three', 'INBOUND'), ORG);
    expect((await get('/api/badges')).unreadChats).toBe(1);
    await whatsappConversationRepository.deleteByPhone(ORG, PHONE);
    expect((await get('/api/badges')).unreadChats).toBe(0);
  });
});
