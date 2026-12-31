import { t, getLanguage } from '../i18n/index.js';
import { textIn } from '../utils/errors.js';
import { whyNotPosted } from '../services/accruals/instalment-state.js';
import type { RevisionDeCierre } from '../services/accruals/prepaid-service.js';
import type { Palette } from './palette.js';

/**
 * MNE-001-1433 · Says, one line each, the schedules the run of the month leaves out though they are not run as
 * they should: a later date returned its charge, or what was charged cannot be told. True when there is one of
 * the second kind: the run ends in error for it, so the preview does too.
 */
export function sayNotPosted(review: RevisionDeCierre, palette: Pick<Palette, 'dim' | 'yellow'>): boolean {
  for (const s of review.settledLater) {
    if (s.after !== 'reversed' && s.after !== 'unproven') continue;
    const line = t('ap.prepaid.run.skipped_line', {
      description: s.description,
      reason: textIn(whyNotPosted(s, review.periodo), getLanguage()),
    });
    process.stderr.write(s.after === 'unproven' ? palette.yellow(`  ⚠ ${line}\n`) : palette.dim(`  · ${line}\n`));
  }
  return review.settledLater.some((s) => s.after === 'unproven');
}
