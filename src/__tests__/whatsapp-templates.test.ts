import {
  buildTemplateSamples,
  formatWhatsAppCurrency,
  formatWhatsAppDate,
  isWhatsAppTemplateKey,
  resolveActiveTemplateKey,
  WHATSAPP_CURRENT_TEMPLATE_KEYS,
  WHATSAPP_LEGACY_TEMPLATE_KEYS,
  WHATSAPP_NOTIFICATION_CATEGORIES,
} from '../domain/whatsapp-templates';

describe('plantillas de cobranza', () => {
  it('mantiene seis plantillas actuales para los tres disparadores y tres anteriores', () => {
    expect(WHATSAPP_CURRENT_TEMPLATE_KEYS).toHaveLength(6);
    expect(WHATSAPP_LEGACY_TEMPLATE_KEYS).toEqual(['reminder', 'dueDateWarning', 'suspensionNotice']);
    expect(Object.keys(WHATSAPP_NOTIFICATION_CATEGORIES)).toEqual([
      'reminder',
      'dueDateWarning',
      'suspensionNotice',
    ]);
    expect(isWhatsAppTemplateKey('overdueReminder')).toBe(false);
    expect(isWhatsAppTemplateKey('paymentConfirmation')).toBe(false);
  });

  it('formatea montos y fechas igual que el frontend', () => {
    expect(formatWhatsAppCurrency(50)).toBe('USD\u00A050,00');
    expect(formatWhatsAppDate('2026-12-15')).toBe('15 dic 2026');
  });

  it('elige la variante según el DNI y cae a la anterior solo si no hay V2', () => {
    const templates = {
      reminderV2: 'HX_button',
      reminderV2NoButton: 'HX_plain',
      reminder: 'HX_legacy',
    };
    expect(resolveActiveTemplateKey({ templates }, 'reminder', true)).toBe('reminderV2');
    expect(resolveActiveTemplateKey({ templates }, 'reminder', false)).toBe('reminderV2NoButton');
    expect(resolveActiveTemplateKey({ templates: { reminderV2: 'HX_button' } }, 'reminder', false)).toBeUndefined();
    expect(resolveActiveTemplateKey({ templates: { reminderV2: 'HX_button', reminder: 'HX_legacy' } }, 'reminder', true)).toBe('reminderV2');
    expect(resolveActiveTemplateKey({ templates: { reminder: 'HX_legacy' } }, 'reminder', true)).toBe('reminder');
    expect(resolveActiveTemplateKey({ templates: {} }, 'reminder', true)).toBeUndefined();
  });

  it('usa el ejemplo propio de la plantilla sin cambiar el de la anterior', () => {
    expect(buildTemplateSamples('reminderV2')['6']).toBe('15 dic 2026');
    expect(buildTemplateSamples('reminder')['2']).toBe('2026-12-15');
  });
});
