import type { Response } from 'express';
import { t } from '../../i18n/index.js';
import { AppError } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import { fromPostgres, safeErrorLog } from '../../utils/safe-error-log.js';
import { responseLanguage } from './middleware/locale.js';

/**
 * What a batch answers about one item that failed. CONTRACT: an error of the
 * database answers a general text, as `errorHandler` answers it for a whole
 * request, and what the database said goes to the log.
 */
export function itemErrorText(err: unknown, res: Response): string {
  const language = responseLanguage(res);
  if (err instanceof AppError) return err.localized(language);
  const safe = safeErrorLog(err);
  if (!fromPostgres(safe)) return safe.message;
  logger.error('An item of a batch failed in the database', { err: safe });
  return t('error.INTERNAL_SERVER_ERROR.item', undefined, language);
}
