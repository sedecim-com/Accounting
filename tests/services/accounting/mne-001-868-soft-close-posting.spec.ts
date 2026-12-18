import { describe, it, expect } from 'vitest';
import {
  PERIOD_CLOSE_SOURCE,
  isEngineEntry,
  softCloseRefusal,
  softCloseVerdict,
} from '../../../src/services/accounting/soft-close-posting.js';
import { t } from '../../../src/i18n/index.js';

// ============================================================
// MNE-001-868 (#1068) · WHAT A SOFT-CLOSED PERIOD TAKES, ENTRY BY ENTRY.
//
// The rule apart from the database: the entry type and the origin decide,
// under each answer of `soft_close_posting`. A source is the mark an engine
// leaves, except the two whose lines a person or the agent wrote.
// ============================================================

const hand = (entry_type: string) => ({ entry_type, source_type: null, is_reversal: false }) as never;
const sourced = (entry_type: string, source_type: string) => ({ entry_type, source_type, is_reversal: false }) as never;
const mirror = { entry_type: 'reversing', source_type: null, is_reversal: true } as never;

describe('soft_close_posting · adjustments_and_engines (the default)', () => {
  const v = 'adjustments_and_engines';

  it('refuses a standard entry a person wrote, and a correction or a reversing type typed by hand', () => {
    expect(softCloseVerdict(v, hand('standard'))).toBe('refuse');
    expect(softCloseVerdict(v, hand('correction'))).toBe('refuse');
    expect(softCloseVerdict(v, hand('reversing'))).toBe('refuse');
  });

  it('takes an adjusting or a closing entry a person wrote', () => {
    expect(softCloseVerdict(v, hand('adjusting'))).toBe('admit');
    expect(softCloseVerdict(v, hand('closing'))).toBe('admit');
  });

  it('takes what an engine computed: the revaluation, the accrual, a document, a reversal mirror', () => {
    expect(softCloseVerdict(v, sourced('adjusting', 'fx_revaluation'))).toBe('admit');
    expect(softCloseVerdict(v, sourced('adjusting', 'benefit_provision'))).toBe('admit');
    expect(softCloseVerdict(v, sourced('auto_invoice', 'invoice'))).toBe('admit');
    expect(softCloseVerdict(v, sourced('standard', 'depreciation'))).toBe('admit');
    expect(softCloseVerdict(v, mirror)).toBe('admit');
  });

  it('an imported batch and an approved AI draft are hand entries: standard is refused, adjusting is taken', () => {
    expect(softCloseVerdict(v, sourced('standard', 'import_batch'))).toBe('refuse');
    expect(softCloseVerdict(v, sourced('standard', 'ai_draft'))).toBe('refuse');
    expect(softCloseVerdict(v, sourced('adjusting', 'ai_draft'))).toBe('admit');
    expect(isEngineEntry(sourced('standard', 'import_batch'))).toBe(false);
    expect(isEngineEntry(sourced('standard', 'ai_draft'))).toBe(false);
  });

  it('an odd value falls on the default, which refuses the standard entry', () => {
    expect(softCloseVerdict('bloquear', hand('standard'))).toBe('refuse');
    expect(softCloseVerdict('bloquear', hand('adjusting'))).toBe('admit');
  });
});

describe('soft_close_posting · the other two answers', () => {
  it('anything_with_warning takes every entry with the old warning', () => {
    for (const e of [hand('standard'), hand('adjusting'), sourced('standard', 'import_batch'), mirror]) {
      expect(softCloseVerdict('anything_with_warning', e)).toBe('admit_with_warning');
    }
  });

  it('nothing refuses every entry, engines and adjustments included', () => {
    for (const e of [hand('standard'), hand('adjusting'), sourced('adjusting', 'fx_revaluation'), mirror]) {
      expect(softCloseVerdict('nothing', e)).toBe('refuse');
    }
  });

  it('the seal sweeping the year into the period it seals is never refused', () => {
    for (const v of ['adjustments_and_engines', 'anything_with_warning', 'nothing']) {
      expect(softCloseVerdict(v, sourced('closing', PERIOD_CLOSE_SOURCE))).toBe('admit');
    }
  });
});

describe('the refusal names the period, the key and the remedy, in both languages', () => {
  it('under the default: reopen, or post it as an adjusting entry', () => {
    const r = softCloseRefusal('March 2026', 'adjustments_and_engines', hand('standard'));
    expect(t(r.key, r.params, 'en')).toBe(
      'March 2026 is in soft close and soft_close_posting is "adjustments_and_engines": only adjusting and closing ' +
        'entries and the entries an engine computes post into it, and this one is a standard entry. Reopen the period ' +
        '(mnemosine period reopen "March 2026" --reason ...) or post it as an adjusting entry (--type adjusting); nothing was posted.'
    );
    expect(t(r.key, r.params, 'es')).toBe(
      'March 2026 está en cierre suave y soft_close_posting vale «adjustments_and_engines»: sólo entran las pólizas de ' +
        'ajuste y de cierre y las que calcula un motor, y ésta es de tipo standard. Reabre el periodo ' +
        '(mnemosine period reopen "March 2026" --reason ...) o regístrala como póliza de ajuste (--type adjusting); no se aplicó nada.'
    );
  });

  it('under nothing: reopen, or answer the key otherwise', () => {
    const r = softCloseRefusal('March 2026', 'nothing', hand('adjusting'));
    expect(t(r.key, r.params, 'en')).toMatch(/is "nothing": no entry posts into it until it is reopened\. Reopen the period .* or answer soft_close_posting otherwise in the panel; nothing was posted\.$/);
    expect(t(r.key, r.params, 'es')).toMatch(/vale «nothing»: no entra ninguna póliza hasta reabrirlo\. Reabre el periodo .* o contesta soft_close_posting de otro modo en el panel; no se aplicó nada\.$/);
  });

  it('an odd value is named as the default it fell on', () => {
    expect(softCloseRefusal('March 2026', 'bloquear', hand('standard')).params.value).toBe('adjustments_and_engines');
  });
});
