import { createSubscriptionSchema, updateSubscriptionSchema } from '../api/validation';

describe('subscription account number validation', () => {
  it.each([
    ['create', createSubscriptionSchema, { clientId: 'client_1', planId: 'plan_1' }],
    ['update', updateSubscriptionSchema, {}],
  ])('collapses repeated ACC prefixes on %s', (_operation, schema, requiredFields) => {
    const result = schema.parse({
      ...requiredFields,
      accountNumber: 'ACC-ACC-DF-9631401',
    });

    expect(result.accountNumber).toBe('ACC-DF-9631401');
  });

  it('preserves account numbers with one or no ACC prefix', () => {
    expect(
      createSubscriptionSchema.parse({
        clientId: 'client_1',
        planId: 'plan_1',
        accountNumber: 'ACC-8381534-78084-24',
      }).accountNumber,
    ).toBe('ACC-8381534-78084-24');
    expect(
      createSubscriptionSchema.parse({
        clientId: 'client_1',
        planId: 'plan_1',
        accountNumber: '8381534-78084-24',
      }).accountNumber,
    ).toBe('8381534-78084-24');
  });
});
