import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { itemErrorText } from '../../../src/api/rest/item-error.js';
import { t } from '../../../src/i18n/index.js';
import { ConflictError } from '../../../src/utils/errors.js';
import { logger } from '../../../src/utils/logger.js';

const res = { locals: {}, req: { headers: {} } } as unknown as Response;

const databaseError = (): Error =>
  Object.assign(new Error('duplicate key value violates unique constraint "vendors_pkey"'), {
    code: '23505', severity: 'ERROR', detail: 'Key (tax_id)=(SIN060101AB1) already exists.',
  });

describe('itemErrorText', () => {
  it('answers a general text for an error of the database, or of its cause, and logs it', () => {
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    for (const err of [databaseError(), new Error('wrapped', { cause: databaseError() })]) {
      const text = itemErrorText(err, res);
      expect([t('error.INTERNAL_SERVER_ERROR.item', undefined, 'en'), t('error.INTERNAL_SERVER_ERROR.item', undefined, 'es')]).toContain(text);
    }
    expect(logged).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('SIN060101AB1');
    logged.mockRestore();
  });

  it("keeps the program's own words", () => {
    expect(itemErrorText(new Error('Invalid CFDI: no Comprobante'), res)).toBe('Invalid CFDI: no Comprobante');
    const refusal = new ConflictError({ key: 'ap.bill.inbox.run.not_rejectable' });
    expect([refusal.localized('en'), refusal.localized('es')]).toContain(itemErrorText(refusal, res));
  });
});
