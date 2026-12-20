import { SubscriptionBusinessService, HistoricalPaymentInput } from '../domain/subscription-service';
import { Client, Plan, Subscription, BillingPeriod } from '../domain/entities';
import { createId, getBillingPeriodRange, getFirstBillingPeriodEnd, getNextBillingPeriodEnd, isValidBillingDay } from '../domain/business-rules';

describe('SubscriptionBusinessService', () => {
  let service: SubscriptionBusinessService;
  let testClient: Client;
  let testPlan: Plan;

  beforeEach(() => {
    service = new SubscriptionBusinessService();
    
    testClient = {
      id: 'client_test_1',
      organizationId: 'org_test_1',
      firstName: 'Cliente',
      lastName: 'Test',
      phone: '+1234567890',
      dni: 'V-12345678',
      email: 'test@example.com',
      createdAt: new Date(),
    };

    testPlan = {
      id: 'plan_test_1',
      organizationId: 'org_test_1',
      name: 'Plan Test',
      price: 50,
      description: 'Plan de prueba',
      active: true,
      createdAt: new Date(),
    };
  });

  describe('createSubscription', () => {
    it('debería crear una suscripción con el primer período PENDING', () => {
      const registrationDate = new Date('2026-07-20T10:00:00Z');
      
      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-001',
        billingDay: 5,
        maxOverduePeriods: 2,
        registrationDate,
      });

      expect(result.subscription).toBeDefined();
      expect(result.subscription.status).toBe('ACTIVE');
      expect(result.subscription.clientId).toBe(testClient.id);
      expect(result.subscription.planId).toBe(testPlan.id);
      expect(result.subscription.billingDay).toBe(5);

      expect(result.billingPeriods).toBeDefined();
      expect(result.billingPeriods.length).toBe(1);
      expect(result.billingPeriods[0].status).toBe('PENDING');
      expect(result.billingPeriods[0].amount).toBe(testPlan.price);
      expect(result.billingPeriods[0].paymentMethod).toBeUndefined();
      expect(result.billingPeriods[0].paidAt).toBeUndefined();
      expect(result.billingPeriods[0].subscriptionId).toBe(result.subscription.id);
    });

    it('debería rechazar un billingDay inválido', () => {
      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 31,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
        });
      }).toThrow('El día de corte debe ser un número entre 1 y 30.');
    });

    it('debería rechazar un plan inactivo', () => {
      const inactivePlan = { ...testPlan, active: false };

      expect(() => {
        service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: inactivePlan,
          kitNumber: 'KIT-001',
          billingDay: 5,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
        });
      }).toThrow('El plan debe existir y estar activo.');
    });

    it('debería rechazar un clientId vacío', () => {
      expect(() => {
        service.createSubscription({
          clientId: '',
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 5,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
        });
      }).toThrow('El cliente es obligatorio.');
    });

    it('debería retornar billingPeriods y summary en la respuesta', () => {
      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-001',
        billingDay: 5,
        maxOverduePeriods: 2,
        registrationDate: new Date('2026-07-20T10:00:00Z'),
      });

      expect(result.billingPeriods).toBeDefined();
      expect(Array.isArray(result.billingPeriods)).toBe(true);
      expect(result.billingPeriods.length).toBe(1);
      expect(result.summary).toBeDefined();
      expect(result.summary.totalPeriods).toBe(1);
      expect(result.summary.pendingPeriods).toBe(1);
      expect(result.summary.paidPeriods).toBe(0);
      expect(result.summary.totalPaid).toBe(0);
      expect(result.summary.totalPending).toBe(testPlan.price);
    });
  });

  describe('createSubscription (retroactiva)', () => {
    it('debería crear suscripción retroactiva con períodos históricos pagados', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      const activationDate = new Date(Date.UTC(2026, 4, 5));
      const historicalPayments: HistoricalPaymentInput[] = [
        {
          periodLabel: 'Mayo - Junio',
          startDate: new Date(Date.UTC(2026, 4, 5)),
          endDate: new Date(Date.UTC(2026, 5, 6)),
          amount: testPlan.price,
          paidAt: new Date(2026, 4, 5, 10, 30),
          paymentMethod: 'CASH',
          notes: 'Pago en oficina',
        },
        {
          periodLabel: 'Junio - Julio',
          startDate: new Date(Date.UTC(2026, 5, 6)),
          endDate: new Date(Date.UTC(2026, 6, 6)),
          amount: testPlan.price,
          paidAt: new Date(2026, 6, 4, 15, 20),
          paymentMethod: 'TRANSFER',
          notes: 'Transferencia bancaria',
        },
      ];

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-002',
        billingDay: 6,
        maxOverduePeriods: 2,
        registrationDate: new Date(),
        activationDate,
        historicalPayments,
      });

      expect(result.subscription.activationDate).toEqual(activationDate);
      expect(result.billingPeriods.length).toBe(3);

      expect(result.billingPeriods[0].status).toBe('PAID');
      expect(result.billingPeriods[0].paymentMethod).toBe('CASH');
      expect(result.billingPeriods[0].startDate).toEqual(new Date(Date.UTC(2026, 4, 5)));
      expect(result.billingPeriods[0].endDate).toEqual(new Date(Date.UTC(2026, 5, 6)));

      expect(result.billingPeriods[1].status).toBe('PAID');
      expect(result.billingPeriods[1].paymentMethod).toBe('TRANSFER');
      expect(result.billingPeriods[1].startDate).toEqual(new Date(Date.UTC(2026, 5, 6)));
      expect(result.billingPeriods[1].endDate).toEqual(new Date(Date.UTC(2026, 6, 6)));

      expect(result.billingPeriods[2].status).toBe('PENDING');
      expect(result.billingPeriods[2].startDate).toEqual(new Date(Date.UTC(2026, 6, 6)));
      expect(result.billingPeriods[2].endDate).toEqual(new Date(Date.UTC(2026, 7, 6)));

      expect(result.summary.totalPeriods).toBe(3);
      expect(result.summary.paidPeriods).toBe(2);
      expect(result.summary.pendingPeriods).toBe(1);
      expect(result.summary.overduePeriods).toBe(0);
      expect(result.summary.totalPaid).toBe(100);
      expect(result.summary.totalPending).toBe(50);

      jest.useRealTimers();
    });

    it('debería crear suscripción retroactiva sin pagos históricos (primer mes PENDING, siguientes vencidos)', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      const activationDate = new Date(Date.UTC(2026, 4, 5));

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-003',
        billingDay: 6,
        maxOverduePeriods: 3,
        registrationDate: new Date(),
        activationDate,
      });

      expect(result.billingPeriods.length).toBe(3);
      expect(result.billingPeriods[0].status).toBe('PENDING');
      expect(result.billingPeriods[1].status).toBe('OVERDUE');
      expect(result.billingPeriods[2].status).toBe('PENDING');

      expect(result.summary.overduePeriods).toBe(1);
      expect(result.summary.pendingPeriods).toBe(2);
      expect(result.summary.totalPending).toBe(150);
      expect(result.subscription.status).toBe('ACTIVE');

      jest.useRealTimers();
    });

    it('no salta meses al activar cerca del corte ni al encadenar ciclos a través del año', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2027, 0, 10)));

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-YEAR',
        billingDay: 5,
        maxOverduePeriods: 3,
        registrationDate: new Date(),
        activationDate: new Date(Date.UTC(2026, 9, 28)),
      });

      expect(result.billingPeriods.map(({ startDate, endDate, periodLabel }) => [
        startDate.toISOString().slice(0, 10),
        endDate.toISOString().slice(0, 10),
        periodLabel,
      ])).toEqual([
        ['2026-10-28', '2026-11-05', 'Octubre - Noviembre'],
        ['2026-11-05', '2026-12-05', 'Noviembre - Diciembre'],
        ['2026-12-05', '2027-01-05', 'Diciembre - Enero'],
        ['2027-01-05', '2027-02-05', 'Enero - Febrero'],
      ]);
      expect(result.billingPeriods[0].status).toBe('PENDING');
      expect(result.billingPeriods.slice(1, 3).map((period) => period.status)).toEqual(['OVERDUE', 'OVERDUE']);
      expect(result.billingPeriods[3].status).toBe('PENDING');

      jest.useRealTimers();
    });

    it('conserva Noviembre - Diciembre y Diciembre - Enero al activar a finales de noviembre', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 11, 10)));

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-NOV',
        billingDay: 5,
        maxOverduePeriods: 3,
        registrationDate: new Date(),
        activationDate: new Date(Date.UTC(2026, 10, 28)),
      });

      expect(result.billingPeriods.map(({ periodLabel }) => periodLabel)).toEqual([
        'Noviembre - Diciembre',
        'Diciembre - Enero',
      ]);
      expect(result.billingPeriods[0].endDate).toEqual(new Date(Date.UTC(2026, 11, 5)));

      jest.useRealTimers();
    });

    it('debería rechazar fecha de activación futura', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 11, 31)),
          historicalPayments: [],
        });
      }).toThrow('La fecha de activación no puede ser futura.');

      jest.useRealTimers();
    });

    it('debería rechazar pagos con fecha futura', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Mayo - Junio',
              startDate: new Date(Date.UTC(2026, 4, 5)),
              endDate: new Date(Date.UTC(2026, 5, 6)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2027, 0, 1)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('El pago 0 tiene fecha futura.');

      jest.useRealTimers();
    });

    it('debería rechazar períodos que inician antes de la activación', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Abril - Mayo',
              startDate: new Date(Date.UTC(2026, 3, 1)),
              endDate: new Date(Date.UTC(2026, 4, 6)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 4, 1)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('El período 0 inicia antes de la activación.');

      jest.useRealTimers();
    });

    it('debería rechazar períodos con rango inválido (endDate <= startDate)', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Invalid',
              startDate: new Date(Date.UTC(2026, 5, 6)),
              endDate: new Date(Date.UTC(2026, 4, 5)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 5, 1)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('El período 0 tiene rango inválido.');

      jest.useRealTimers();
    });

    it('debería rechazar monto diferente al precio del plan', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Mayo - Junio',
              startDate: new Date(Date.UTC(2026, 4, 5)),
              endDate: new Date(Date.UTC(2026, 5, 6)),
              amount: 30,
              paidAt: new Date(Date.UTC(2026, 5, 1)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('El pago 0 tiene monto diferente al precio del plan.');

      jest.useRealTimers();
    });

    it('debería rechazar INITIAL_PAYMENT en pagos históricos', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Mayo - Junio',
              startDate: new Date(Date.UTC(2026, 4, 5)),
              endDate: new Date(Date.UTC(2026, 5, 6)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 5, 1)),
              paymentMethod: 'INITIAL_PAYMENT',
            },
          ],
        });
      }).toThrow('Método de pago inválido.');

      jest.useRealTimers();
    });

    it('debería rechazar un pago histórico sin período coincidente', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Mayo - Junio',
              startDate: new Date(Date.UTC(2026, 4, 10)),
              endDate: new Date(Date.UTC(2026, 5, 10)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 5, 1)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('no coincide con un único período');

      jest.useRealTimers();
    });

    it('debería rechazar un pago histórico cuya etiqueta o fin no coincide con el ciclo', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Mayo - Junio',
              startDate: new Date(Date.UTC(2026, 4, 5)),
              endDate: new Date(Date.UTC(2026, 4, 6)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 4, 6)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('no coincide con el período');

      jest.useRealTimers();
    });

    it('debería rechazar un máximo de períodos vencidos fuera de 1..3', () => {
      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 4,
          registrationDate: new Date(),
        });
      }).toThrow('entre 1 y 3');
    });

    it('debería rechazar períodos históricos superpuestos', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      expect(() => {
        service.createSubscription({
          clientId: testClient.id,
          plan: testPlan,
          kitNumber: 'KIT-001',
          billingDay: 6,
          maxOverduePeriods: 2,
          registrationDate: new Date(),
          activationDate: new Date(Date.UTC(2026, 4, 5)),
          historicalPayments: [
            {
              periodLabel: 'Mayo - Junio',
              startDate: new Date(Date.UTC(2026, 4, 5)),
              endDate: new Date(Date.UTC(2026, 5, 10)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 5, 1)),
              paymentMethod: 'CASH',
            },
            {
              periodLabel: 'Junio - Julio',
              startDate: new Date(Date.UTC(2026, 5, 6)),
              endDate: new Date(Date.UTC(2026, 6, 6)),
              amount: testPlan.price,
              paidAt: new Date(Date.UTC(2026, 6, 1)),
              paymentMethod: 'CASH',
            },
          ],
        });
      }).toThrow('Los períodos históricos se superponen.');

      jest.useRealTimers();
    });

    it('debería permitir activationDate igual a hoy', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-004',
        billingDay: 6,
        maxOverduePeriods: 2,
        registrationDate: new Date(),
        activationDate: new Date(Date.UTC(2026, 6, 30)),
      });

      expect(result.billingPeriods.length).toBe(1);
      expect(result.billingPeriods[0].status).toBe('PENDING');
      expect(result.billingPeriods[0].startDate).toEqual(new Date(Date.UTC(2026, 6, 30)));

      jest.useRealTimers();
    });

    it('debería crear suscripción SUSPENDED cuando hay suficientes períodos OVERDUE', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-005',
        billingDay: 6,
        maxOverduePeriods: 2,
        registrationDate: new Date(),
        activationDate: new Date(Date.UTC(2026, 3, 5)),
      });

      expect(result.subscription.status).toBe('SUSPENDED');
      expect(result.billingPeriods.length).toBe(3);
      expect(result.billingPeriods[0].status).toBe('PENDING');
      expect(result.billingPeriods[1].status).toBe('OVERDUE');
      expect(result.billingPeriods[2].status).toBe('OVERDUE');
      expect(result.summary.overduePeriods).toBe(2);
      expect(result.summary.pendingPeriods).toBe(1);
      expect(result.summary.totalPending).toBe(150);

      jest.useRealTimers();
    });

    it('debería crear suscripción ACTIVE cuando no hay suficientes períodos OVERDUE', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 6, 30)));

      const result = service.createSubscription({
        organizationId: 'org_test_1',
        clientId: testClient.id,
        plan: testPlan,
        kitNumber: 'KIT-006',
        billingDay: 6,
        maxOverduePeriods: 3,
        registrationDate: new Date(),
        activationDate: new Date(Date.UTC(2026, 4, 5)),
      });

      expect(result.subscription.status).toBe('ACTIVE');
      expect(result.billingPeriods.length).toBe(3);
      expect(result.billingPeriods[0].status).toBe('PENDING');
      expect(result.billingPeriods[1].status).toBe('OVERDUE');
      expect(result.billingPeriods[2].status).toBe('PENDING');

      jest.useRealTimers();
    });
  });

  describe('createNextBillingPeriod', () => {
    it('debería generar el siguiente período PENDING', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      const pastDate = new Date('2025-08-06');
      const currentPeriod: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: subscription.id,
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2025-07-05'),
        endDate: new Date('2025-08-05'),
        amount: testPlan.price,
        status: 'PAID',
        paidAt: new Date('2025-07-20'),
        paymentMethod: 'INITIAL_PAYMENT',
        createdAt: new Date(),
      };

      jest.useFakeTimers();
      jest.setSystemTime(pastDate);

      const nextPeriod = service.createNextBillingPeriod({
        currentPeriod,
        subscription,
        plan: testPlan,
      });

      expect(nextPeriod.status).toBe('PENDING');
      expect(nextPeriod.amount).toBe(testPlan.price);
      expect(nextPeriod.startDate.getTime()).toBe(currentPeriod.endDate.getTime());

      jest.useRealTimers();
    });

    it('no salta diciembre al generar el ciclo siguiente después de cambiar el corte', () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 10, 21)));

      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };
      const current: BillingPeriod = {
        id: 'period_1',
        organizationId: subscription.organizationId,
        subscriptionId: subscription.id,
        periodLabel: 'Octubre - Noviembre',
        startDate: new Date(Date.UTC(2026, 9, 20)),
        endDate: new Date(Date.UTC(2026, 10, 20)),
        amount: testPlan.price,
        status: 'PAID',
        createdAt: new Date(),
      };

      const next = service.createNextBillingPeriod({ currentPeriod: current, subscription, plan: testPlan });
      expect(next.periodLabel).toBe('Noviembre - Diciembre');
      expect(next.startDate).toEqual(current.endDate);
      expect(next.endDate).toEqual(new Date(Date.UTC(2026, 11, 5)));

      jest.useRealTimers();
    });

    it('debería rechazar si el período actual no está PAID ni OVERDUE', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      const pendingPeriod: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: subscription.id,
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: testPlan.price,
        status: 'PENDING',
        createdAt: new Date(),
      };

      expect(() => {
        service.createNextBillingPeriod({
          currentPeriod: pendingPeriod,
          subscription,
          plan: testPlan,
        });
      }).toThrow('Solo se puede generar un nuevo período cuando el período actual está PAID o OVERDUE.');
    });

    it('debería generar el siguiente período cuando el actual está OVERDUE y finalizado', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      jest.useFakeTimers();
      jest.setSystemTime(new Date('2025-08-06'));

      const overduePeriod: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: subscription.id,
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2025-07-05'),
        endDate: new Date('2025-08-05'),
        amount: testPlan.price,
        status: 'OVERDUE',
        createdAt: new Date(),
      };

      const nextPeriod = service.createNextBillingPeriod({
        currentPeriod: overduePeriod,
        subscription,
        plan: testPlan,
      });

      expect(nextPeriod.status).toBe('PENDING');
      expect(nextPeriod.amount).toBe(testPlan.price);
      expect(nextPeriod.startDate.getTime()).toBe(overduePeriod.endDate.getTime());

      jest.useRealTimers();
    });

    it('debería rechazar si la suscripción está suspendida', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'SUSPENDED',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      const paidPeriod: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: subscription.id,
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: testPlan.price,
        status: 'PAID',
        paidAt: new Date('2026-07-20'),
        paymentMethod: 'CASH',
        createdAt: new Date(),
      };

      expect(() => {
        service.createNextBillingPeriod({
          currentPeriod: paidPeriod,
          subscription,
          plan: testPlan,
        });
      }).toThrow('No se puede generar un período para una suscripción suspendida.');
    });
  });

  describe('generateCurrentPeriod', () => {
    it('debería generar el período actual PENDING desde hoy + billingDay', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 7, 14)));

      const currentPeriod = service.generateCurrentPeriod({
        subscription,
        plan: testPlan,
        now: new Date(),
      });

      expect(currentPeriod.status).toBe('PENDING');
      expect(currentPeriod.amount).toBe(testPlan.price);
      expect(currentPeriod.startDate).toEqual(new Date(Date.UTC(2026, 7, 5)));
      expect(currentPeriod.endDate).toEqual(new Date(Date.UTC(2026, 8, 5)));
      expect(currentPeriod.subscriptionId).toBe(subscription.id);
      expect(currentPeriod.paidAt).toBeUndefined();
      expect(currentPeriod.paymentMethod).toBeUndefined();

      jest.useRealTimers();
    });

    it('debería generar el período actual cuando hoy es antes del billingDay', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 20,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      jest.useFakeTimers();
      jest.setSystemTime(new Date(Date.UTC(2026, 7, 14)));

      const currentPeriod = service.generateCurrentPeriod({
        subscription,
        plan: testPlan,
        now: new Date(),
      });

      expect(currentPeriod.startDate).toEqual(new Date(Date.UTC(2026, 6, 20)));
      expect(currentPeriod.endDate).toEqual(new Date(Date.UTC(2026, 7, 20)));
      expect(currentPeriod.status).toBe('PENDING');

      jest.useRealTimers();
    });

    it('debería rechazar generar período actual para una suscripción SUSPENDED', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'SUSPENDED',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      expect(() => {
        service.generateCurrentPeriod({
          subscription,
          plan: testPlan,
          now: new Date(),
        });
      }).toThrow('No se puede generar un período para una suscripción suspendida.');
    });
  });

  describe('applyPaymentToBillingPeriod', () => {
    it('debería marcar un período como PAID', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PENDING',
        createdAt: new Date(),
      };

      const paidPeriod = service.applyPaymentToBillingPeriod({
        billingPeriod: period,
        paymentMethod: 'USDT',
        amount: 50,
        paidAt: new Date('2026-07-20'),
        notes: 'Pago recibido',
      });

      expect(paidPeriod.status).toBe('PAID');
      expect(paidPeriod.paymentMethod).toBe('USDT');
      expect(paidPeriod.paidAt).toBeDefined();
    });

    it('debería rechazar si el monto no coincide', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PENDING',
        createdAt: new Date(),
      };

      expect(() => {
        service.applyPaymentToBillingPeriod({
          billingPeriod: period,
          paymentMethod: 'USDT',
          amount: 40,
          paidAt: new Date(),
        });
      }).toThrow('El monto pagado debe ser igual al monto del período.');
    });

    it('debería rechazar si el período ya está PAID', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PAID',
        paidAt: new Date(),
        createdAt: new Date(),
      };

      expect(() => {
        service.applyPaymentToBillingPeriod({
          billingPeriod: period,
          paymentMethod: 'USDT',
          amount: 50,
          paidAt: new Date(),
        });
      }).toThrow('El período ya se encuentra pagado.');
    });
  });

  describe('updateBillingPeriodPaymentData', () => {
    it('debería actualizar todos los campos de un período PAID', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PAID',
        paidAt: new Date('2026-07-10'),
        paymentMethod: 'INITIAL_PAYMENT',
        notes: 'Nota original',
        createdAt: new Date(),
      };

      const updated = service.updateBillingPeriodPaymentData({
        billingPeriod: period,
        paymentMethod: 'CASH',
        amount: 75,
        paidAt: new Date('2026-07-15'),
        notes: 'Nota actualizada',
      });

      expect(updated.status).toBe('PAID');
      expect(updated.paymentMethod).toBe('CASH');
      expect(updated.amount).toBe(75);
      expect(updated.paidAt).toEqual(new Date('2026-07-15'));
      expect(updated.notes).toBe('Nota actualizada');
      expect(updated.id).toBe(period.id);
      expect(updated.subscriptionId).toBe(period.subscriptionId);
      expect(updated.periodLabel).toBe(period.periodLabel);
      expect(updated.startDate).toEqual(period.startDate);
      expect(updated.endDate).toEqual(period.endDate);
    });

    it('debería actualizar solo los campos proporcionados (actualización parcial)', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PAID',
        paidAt: new Date('2026-07-10'),
        paymentMethod: 'INITIAL_PAYMENT',
        notes: 'Nota original',
        createdAt: new Date(),
      };

      const updated = service.updateBillingPeriodPaymentData({
        billingPeriod: period,
        paymentMethod: 'TRANSFER',
      });

      expect(updated.paymentMethod).toBe('TRANSFER');
      expect(updated.amount).toBe(50);
      expect(updated.paidAt).toEqual(new Date('2026-07-10'));
      expect(updated.notes).toBe('Nota original');
    });

    it('debería rechazar actualización de un período PENDING', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PENDING',
        createdAt: new Date(),
      };

      expect(() => {
        service.updateBillingPeriodPaymentData({
          billingPeriod: period,
          paymentMethod: 'CASH',
        });
      }).toThrow('Solo se pueden editar períodos pagados.');
    });

    it('debería rechazar actualización de un período OVERDUE', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'OVERDUE',
        createdAt: new Date(),
      };

      expect(() => {
        service.updateBillingPeriodPaymentData({
          billingPeriod: period,
          paymentMethod: 'CASH',
        });
      }).toThrow('Solo se pueden editar períodos pagados.');
    });

    it('debería rechazar monto inválido (<= 0)', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PAID',
        paidAt: new Date('2026-07-10'),
        paymentMethod: 'CASH',
        createdAt: new Date(),
      };

      expect(() => {
        service.updateBillingPeriodPaymentData({
          billingPeriod: period,
          amount: 0,
        });
      }).toThrow('El monto debe ser mayor a cero.');

      expect(() => {
        service.updateBillingPeriodPaymentData({
          billingPeriod: period,
          amount: -10,
        });
      }).toThrow('El monto debe ser mayor a cero.');
    });

    it('debería rechazar método de pago vacío', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PAID',
        paidAt: new Date('2026-07-10'),
        paymentMethod: 'CASH',
        createdAt: new Date(),
      };

      expect(() => {
        service.updateBillingPeriodPaymentData({
          billingPeriod: period,
          paymentMethod: '  ',
        });
      }).toThrow('El método de pago no puede estar vacío.');
    });

    it('debería preservar campos no editables (id, subscriptionId, periodLabel, fechas, createdAt)', () => {
      const createdAt = new Date('2026-07-01');
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Julio - Agosto',
        startDate: new Date('2026-07-05'),
        endDate: new Date('2026-08-05'),
        amount: 50,
        status: 'PAID',
        paidAt: new Date('2026-07-10'),
        paymentMethod: 'INITIAL_PAYMENT',
        createdAt,
      };

      const updated = service.updateBillingPeriodPaymentData({
        billingPeriod: period,
        paymentMethod: 'USDT',
      });

      expect(updated.id).toBe('period_1');
      expect(updated.subscriptionId).toBe('sub_1');
      expect(updated.periodLabel).toBe('Julio - Agosto');
      expect(updated.startDate).toEqual(new Date('2026-07-05'));
      expect(updated.endDate).toEqual(new Date('2026-08-05'));
      expect(updated.createdAt).toEqual(createdAt);
      expect(updated.status).toBe('PAID');
    });
  });

  describe('createAdvanceBillingPeriod', () => {
    const makeActiveSubscription = (): Subscription => ({
      id: 'sub_1',
      organizationId: 'org_test_1',
      clientId: testClient.id,
      planId: testPlan.id,
      kitNumber: 'KIT-001',
      billingDay: 5,
      status: 'ACTIVE',
      maxOverduePeriods: 2,
      createdAt: new Date(),
    });

    const makePaidAnchor = (subscriptionId: string): BillingPeriod => ({
      id: 'period_anchor',
      organizationId: 'org_test_1',
      subscriptionId,
      periodLabel: 'Julio - Agosto',
      startDate: new Date(Date.UTC(2026, 6, 5)),
      endDate: new Date(Date.UTC(2026, 7, 5)),
      amount: testPlan.price,
      status: 'PAID',
      paidAt: new Date(Date.UTC(2026, 6, 20)),
      paymentMethod: 'CASH',
      createdAt: new Date(),
    });

    it('debería generar el ciclo futuro PAID encadenado al ancla', () => {
      const subscription = makeActiveSubscription();
      const anchor = makePaidAnchor(subscription.id);

      const next = service.createAdvanceBillingPeriod({
        anchorPeriod: anchor,
        subscription,
        plan: testPlan,
        paymentMethod: 'TRANSFER',
        paidAt: new Date(Date.UTC(2026, 7, 2)),
        notes: 'Adelanto agosto',
      });

      expect(next.status).toBe('PAID');
      expect(next.amount).toBe(testPlan.price);
      expect(next.startDate.getTime()).toBe(anchor.endDate.getTime());
      expect(next.endDate).toEqual(new Date(Date.UTC(2026, 8, 5)));
      expect(next.paymentMethod).toBe('TRANSFER');
      expect(next.paidAt).toEqual(new Date(Date.UTC(2026, 7, 2)));
      expect(next.subscriptionId).toBe(subscription.id);
    });

    it('debería encadenar un segundo adelanto sobre el primero', () => {
      const subscription = makeActiveSubscription();
      const anchor = makePaidAnchor(subscription.id);

      const first = service.createAdvanceBillingPeriod({
        anchorPeriod: anchor,
        subscription,
        plan: testPlan,
        paymentMethod: 'CASH',
        paidAt: new Date(Date.UTC(2026, 7, 2)),
      });

      const second = service.createAdvanceBillingPeriod({
        anchorPeriod: first,
        subscription,
        plan: testPlan,
        paymentMethod: 'CASH',
        paidAt: new Date(Date.UTC(2026, 7, 2)),
      });

      expect(second.startDate.getTime()).toBe(first.endDate.getTime());
      expect(second.endDate).toEqual(new Date(Date.UTC(2026, 9, 5)));
      expect(second.status).toBe('PAID');
    });

    it('no salta diciembre al adelantar después de un cambio de corte', () => {
      const subscription = { ...makeActiveSubscription(), billingDay: 5 };
      const anchor = {
        ...makePaidAnchor(subscription.id),
        startDate: new Date(Date.UTC(2026, 9, 20)),
        endDate: new Date(Date.UTC(2026, 10, 20)),
      };

      const next = service.createAdvanceBillingPeriod({
        anchorPeriod: anchor,
        subscription,
        plan: testPlan,
        paymentMethod: 'CASH',
        paidAt: new Date(Date.UTC(2026, 10, 20)),
      });

      expect(next.periodLabel).toBe('Noviembre - Diciembre');
      expect(next.endDate).toEqual(new Date(Date.UTC(2026, 11, 5)));
    });

    it('debería rechazar si la suscripción está suspendida', () => {
      const subscription = { ...makeActiveSubscription(), status: 'SUSPENDED' as const };
      const anchor = makePaidAnchor(subscription.id);

      expect(() => {
        service.createAdvanceBillingPeriod({
          anchorPeriod: anchor,
          subscription,
          plan: testPlan,
          paymentMethod: 'CASH',
          paidAt: new Date(),
        });
      }).toThrow('No se puede generar un período por adelantado para una suscripción suspendida.');
    });

    it('debería rechazar si el ancla no está PAID', () => {
      const subscription = makeActiveSubscription();
      const anchor = { ...makePaidAnchor(subscription.id), status: 'PENDING' as const };

      expect(() => {
        service.createAdvanceBillingPeriod({
          anchorPeriod: anchor,
          subscription,
          plan: testPlan,
          paymentMethod: 'CASH',
          paidAt: new Date(),
        });
      }).toThrow('Solo se puede pagar por adelantado cuando el último período está PAID y no hay deuda.');
    });

    it('debería rechazar si el ancla pertenece a otra suscripción', () => {
      const subscription = makeActiveSubscription();
      const anchor = { ...makePaidAnchor('sub_other'), status: 'PAID' as const };

      expect(() => {
        service.createAdvanceBillingPeriod({
          anchorPeriod: anchor,
          subscription,
          plan: testPlan,
          paymentMethod: 'CASH',
          paidAt: new Date(),
        });
      }).toThrow('El período ancla no pertenece a la suscripción.');
    });
  });

  describe('markPendingPeriodsOverdue', () => {
    it('debería marcar períodos PENDING vencidos como OVERDUE', () => {
      const periods: BillingPeriod[] = [
        {
          id: 'period_1',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Junio - Julio',
          startDate: new Date('2026-06-05'),
          endDate: new Date('2026-07-05'),
          amount: 50,
          status: 'PENDING',
          createdAt: new Date(),
        },
        {
          id: 'period_2',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Julio - Agosto',
          startDate: new Date('2026-07-05'),
          endDate: new Date('2026-08-05'),
          amount: 50,
          status: 'PENDING',
          createdAt: new Date(),
        },
      ];

      const referenceDate = new Date('2026-07-10');
      const result = service.markPendingPeriodsOverdue(periods, referenceDate);

      expect(result[0].status).toBe('OVERDUE');
      expect(result[1].status).toBe('PENDING');
    });

    it('debería no marcar períodos protegidos (primer mes de activación) como OVERDUE', () => {
      const periods: BillingPeriod[] = [
        {
          id: 'period_1',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Junio - Julio',
          startDate: new Date('2026-06-05'),
          endDate: new Date('2026-07-05'),
          amount: 50,
          status: 'PENDING',
          createdAt: new Date(),
        },
        {
          id: 'period_2',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Julio - Agosto',
          startDate: new Date('2026-07-05'),
          endDate: new Date('2026-08-05'),
          amount: 50,
          status: 'PENDING',
          createdAt: new Date(),
        },
      ];

      const referenceDate = new Date('2026-07-10');
      const result = service.markPendingPeriodsOverdue(
        periods,
        referenceDate,
        new Set(['period_1'])
      );

      expect(result[0].status).toBe('PENDING');
      expect(result[1].status).toBe('PENDING');
    });

    it('debería mantener PENDING durante todo el día de corte y vencer al día siguiente', () => {
      const period: BillingPeriod = {
        id: 'period_1',
        organizationId: 'org_test_1',
        subscriptionId: 'sub_1',
        periodLabel: 'Junio - Julio',
        startDate: new Date('2026-06-05'),
        endDate: new Date('2026-07-05'),
        amount: 50,
        status: 'PENDING',
        createdAt: new Date(),
      };

      expect(service.markPendingPeriodsOverdue([period], new Date('2026-07-05T23:59:59Z'))[0].status).toBe('PENDING');
      expect(service.markPendingPeriodsOverdue([period], new Date('2026-07-06T00:00:00Z'))[0].status).toBe('OVERDUE');
    });
  });

  describe('suspensión manual y reactivación', () => {
    const plan: Plan = {
      id: 'plan_1',
      organizationId: 'org_test_1',
      name: 'Plan',
      price: 50,
      description: 'Plan',
      active: true,
      createdAt: new Date(),
    };
    const subscription: Subscription = {
      id: 'sub_1',
      organizationId: 'org_test_1',
      clientId: 'client_1',
      planId: 'plan_1',
      kitNumber: 'KIT',
      billingDay: 5,
      status: 'SUSPENDED',
      maxOverduePeriods: 2,
      createdAt: new Date(),
    };
    const paidPeriod: BillingPeriod = {
      id: 'period_1',
      organizationId: 'org_test_1',
      subscriptionId: 'sub_1',
      periodLabel: 'Julio - Agosto',
      startDate: new Date(Date.UTC(2026, 6, 5)),
      endDate: new Date(Date.UTC(2026, 7, 5)),
      amount: 50,
      status: 'PAID',
      createdAt: new Date(),
    };

    it('debería marcar como AUTOMATIC la suspensión por deuda', () => {
      const result = service.evaluateSubscriptionStatus(
        { ...subscription, status: 'ACTIVE', maxOverduePeriods: 1 },
        [{ ...paidPeriod, status: 'OVERDUE' }]
      );

      expect(result.status).toBe('SUSPENDED');
      expect(result.suspensionSource).toBe('AUTOMATIC');
    });

    it('no debería levantar una suspensión MANUAL al saldar la deuda', () => {
      const result = service.evaluateSubscriptionStatus(
        { ...subscription, suspensionSource: 'MANUAL' },
        [paidPeriod]
      );

      expect(result.status).toBe('SUSPENDED');
      expect(result.suspensionSource).toBe('MANUAL');
    });

    it('debería levantar una suspensión AUTOMATIC o sin origen al saldar la deuda', () => {
      for (const suspensionSource of ['AUTOMATIC', undefined] as const) {
        const result = service.evaluateSubscriptionStatus(
          { ...subscription, suspensionSource },
          [paidPeriod]
        );

        expect(result.status).toBe('ACTIVE');
        expect(result.suspensionSource).toBeUndefined();
      }
    });

    it('no debería generar un período si otro ya cubre el ciclo actual', () => {
      const result = service.generateReactivationPeriod({
        subscription: { ...subscription, status: 'ACTIVE' },
        plan,
        periods: [paidPeriod],
        now: new Date(Date.UTC(2026, 6, 20)),
      });

      expect(result).toBeUndefined();
    });

    it('debería generar el ciclo actual si ningún período lo cubre', () => {
      const result = service.generateReactivationPeriod({
        subscription: { ...subscription, status: 'ACTIVE' },
        plan,
        periods: [paidPeriod],
        now: new Date(Date.UTC(2026, 9, 20)),
      });

      expect(result?.startDate).toEqual(new Date(Date.UTC(2026, 9, 5)));
      expect(result?.endDate).toEqual(new Date(Date.UTC(2026, 10, 5)));
    });
  });

  describe('evaluateSubscriptionStatus', () => {
    it('debería suspender suscripción cuando se alcanza maxOverduePeriods', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'ACTIVE',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      const periods: BillingPeriod[] = [
        {
          id: 'period_1',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Junio - Julio',
          startDate: new Date('2026-06-05'),
          endDate: new Date('2026-07-05'),
          amount: 50,
          status: 'OVERDUE',
          createdAt: new Date(),
        },
        {
          id: 'period_2',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Julio - Agosto',
          startDate: new Date('2026-07-05'),
          endDate: new Date('2026-08-05'),
          amount: 50,
          status: 'OVERDUE',
          createdAt: new Date(),
        },
      ];

      const result = service.evaluateSubscriptionStatus(subscription, periods);
      expect(result.status).toBe('SUSPENDED');
    });

    it('debería mantener SUSPENDED cuando queda deuda parcial (regla estricta)', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'SUSPENDED',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      const periods: BillingPeriod[] = [
        {
          id: 'period_1',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Junio - Julio',
          startDate: new Date('2026-06-05'),
          endDate: new Date('2026-07-05'),
          amount: 50,
          status: 'PAID',
          paidAt: new Date(),
          createdAt: new Date(),
        },
        {
          id: 'period_2',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Julio - Agosto',
          startDate: new Date('2026-07-05'),
          endDate: new Date('2026-08-05'),
          amount: 50,
          status: 'OVERDUE',
          createdAt: new Date(),
        },
      ];

      const result = service.evaluateSubscriptionStatus(subscription, periods);
      expect(result.status).toBe('SUSPENDED');
    });

    it('debería reactivar suscripción cuando se paga TODA la deuda (overdueCount === 0)', () => {
      const subscription: Subscription = {
        id: 'sub_1',
        organizationId: 'org_test_1',
        clientId: testClient.id,
        planId: testPlan.id,
        kitNumber: 'KIT-001',
        billingDay: 5,
        status: 'SUSPENDED',
        maxOverduePeriods: 2,
        createdAt: new Date(),
      };

      const periods: BillingPeriod[] = [
        {
          id: 'period_1',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Mayo - Junio',
          startDate: new Date('2026-05-05'),
          endDate: new Date('2026-06-05'),
          amount: 50,
          status: 'PAID',
          paidAt: new Date(),
          createdAt: new Date(),
        },
        {
          id: 'period_2',
        organizationId: 'org_test_1',
          subscriptionId: 'sub_1',
          periodLabel: 'Junio - Julio',
          startDate: new Date('2026-06-05'),
          endDate: new Date('2026-07-05'),
          amount: 50,
          status: 'PAID',
          paidAt: new Date(),
          createdAt: new Date(),
        },
      ];

      const result = service.evaluateSubscriptionStatus(subscription, periods);
      expect(result.status).toBe('ACTIVE');
    });
  });
});

describe('Business Rules', () => {
  describe('isValidBillingDay', () => {
    it('debería aceptar días entre 1 y 30', () => {
      expect(isValidBillingDay(1)).toBe(true);
      expect(isValidBillingDay(15)).toBe(true);
      expect(isValidBillingDay(29)).toBe(true);
      expect(isValidBillingDay(30)).toBe(true);
    });

    it('debería rechazar días fuera del rango', () => {
      expect(isValidBillingDay(0)).toBe(false);
      expect(isValidBillingDay(31)).toBe(false);
      expect(isValidBillingDay(-1)).toBe(false);
    });

    it('debería rechazar valores no enteros', () => {
      expect(isValidBillingDay(5.5)).toBe(false);
      expect(isValidBillingDay(NaN)).toBe(false);
    });
  });

  describe('billing cycle anchoring', () => {
    it('el primer periodo no salta el mes siguiente aunque queden pocos dias hasta su corte', () => {
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 4, 5)), 6)).toEqual(new Date(Date.UTC(2026, 5, 6)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 4, 25)), 6)).toEqual(new Date(Date.UTC(2026, 5, 6)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 4, 6)), 6)).toEqual(new Date(Date.UTC(2026, 5, 6)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 6, 8)), 5)).toEqual(new Date(Date.UTC(2026, 7, 5)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 6, 9)), 5)).toEqual(new Date(Date.UTC(2026, 7, 5)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 6, 1)), 30)).toEqual(new Date(Date.UTC(2026, 6, 30)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 10, 28)), 5)).toEqual(new Date(Date.UTC(2026, 11, 5)));
      expect(getFirstBillingPeriodEnd(new Date(Date.UTC(2026, 11, 28)), 5)).toEqual(new Date(Date.UTC(2027, 0, 5)));
    });

    it('encadena siempre al dia de corte', () => {
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 0, 31)), 28)).toEqual(new Date(Date.UTC(2026, 1, 28)));
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 1, 28)), 28)).toEqual(new Date(Date.UTC(2026, 2, 28)));
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 0, 30)), 30)).toEqual(new Date(Date.UTC(2026, 1, 28)));
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 2, 30)), 29)).toEqual(new Date(Date.UTC(2026, 3, 29)));
    });

    it('al cambiar el día de corte el ciclo de transición termina en el mes siguiente', () => {
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 7, 20)), 5)).toEqual(new Date(Date.UTC(2026, 8, 5)));
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 7, 5)), 20)).toEqual(new Date(Date.UTC(2026, 8, 20)));
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 7, 5)), 4)).toEqual(new Date(Date.UTC(2026, 8, 4)));
      expect(getNextBillingPeriodEnd(new Date(Date.UTC(2026, 10, 20)), 5)).toEqual(new Date(Date.UTC(2026, 11, 5)));
    });
  });

  describe('getBillingPeriodRange', () => {
    it('debería calcular el período correcto cuando la fecha es después del día de corte', () => {
      const referenceDate = new Date(Date.UTC(2026, 6, 20));
      const result = getBillingPeriodRange(referenceDate, 5);

      expect(result.startDate.getUTCDate()).toBe(5);
      expect(result.startDate.getUTCMonth()).toBe(6);
      expect(result.endDate.getUTCDate()).toBe(5);
      expect(result.endDate.getUTCMonth()).toBe(7);
    });

    it('debería calcular el período correcto cuando la fecha es antes del día de corte', () => {
      const referenceDate = new Date(Date.UTC(2026, 6, 3));
      const result = getBillingPeriodRange(referenceDate, 5);

      expect(result.startDate.getUTCDate()).toBe(5);
      expect(result.startDate.getUTCMonth()).toBe(5);
      expect(result.endDate.getUTCDate()).toBe(5);
      expect(result.endDate.getUTCMonth()).toBe(6);
    });

    it('abre el nuevo ciclo en el último día de febrero cuando el corte configurado no existe', () => {
      for (const [year, lastDay] of [[2026, 28], [2028, 29]]) {
        const result = getBillingPeriodRange(new Date(Date.UTC(year, 1, lastDay)), 30);
        expect(result.startDate).toEqual(new Date(Date.UTC(year, 1, lastDay)));
        expect(result.endDate).toEqual(new Date(Date.UTC(year, 2, 30)));
        expect(result.periodLabel).toBe('Febrero - Marzo');

        const previous = getBillingPeriodRange(new Date(Date.UTC(year, 1, lastDay - 1)), 30);
        expect(previous.startDate).toEqual(new Date(Date.UTC(year, 0, 30)));
        expect(previous.endDate).toEqual(result.startDate);
        expect(previous.periodLabel).toBe('Enero - Febrero');
      }
    });

    it('ajusta enero después del último día de diciembre y conserva el año correcto', () => {
      const result = getBillingPeriodRange(new Date(Date.UTC(2027, 0, 2)), 5);
      expect(result.startDate).toEqual(new Date(Date.UTC(2026, 11, 5)));
      expect(result.endDate).toEqual(new Date(Date.UTC(2027, 0, 5)));
      expect(result.periodLabel).toBe('Diciembre - Enero');
    });
  });
});
