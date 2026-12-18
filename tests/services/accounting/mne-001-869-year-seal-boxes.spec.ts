import { describe, it, expect } from 'vitest';
import {
  yearAttestationsBox,
  yearMonthsRevaluedAccruedBox,
  yearSealNeedsAttestations,
} from '../../../src/services/accounting/period-close.js';
import { signYearCloseAttestation } from '../../../src/services/accounting/year-close-attestations.js';
import { REMEDIO_DE } from '../../../src/services/accounting/close-explain.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-869 (#1068) · The two boxes of a fiscal year's last period, apart
// and without a database, and the signer's refusals before any write.
// ============================================================

describe('MNE-001-869 · year_seal_attestations', () => {
  it('only the literal warn lets the year be sealed without the three; an odd value requires them', () => {
    expect(yearSealNeedsAttestations('require')).toBe(true);
    expect(yearSealNeedsAttestations('warn')).toBe(false);
    expect(yearSealNeedsAttestations('avisar')).toBe(true);
  });
});

describe('MNE-001-869 · the year-attestations-signed box', () => {
  it('at the seal, under require, the box blocks and names each kind with its norm', () => {
    const box = yearAttestationsBox(['going_concern', 'subsequent_events', 'inflationary_environment'], 'require', 'soft_close');
    expect(box).toMatchObject({ codigo: 'year-attestations-signed', is_complete: false, severity: 'blocking' });
    expect(box.details).toBe(
      'Not signed for the fiscal year: going_concern (NIF A-2, going concern uncertainties), subsequent_events (NIF B-13), ' +
        'inflationary_environment (NIF B-10) (closing attestation record <kind> <year> --text <statement>)'
    );
  });

  it('at the soft close it only warns, and under warn it warns at the seal too', () => {
    expect(yearAttestationsBox(['going_concern'], 'require', 'open').severity).toBe('warning');
    expect(yearAttestationsBox(['going_concern'], 'warn', 'soft_close').severity).toBe('warning');
  });

  it('with the three signed the box is complete and says nothing', () => {
    expect(yearAttestationsBox([], 'require', 'soft_close')).toMatchObject({ is_complete: true, details: undefined });
  });

  it('closing explain names the command that signs', () => {
    expect(REMEDIO_DE['year-attestations-signed']).toMatch(/^mnemosine closing attestation record <kind> <year> --text/);
  });
});

describe('MNE-001-869 · the year-months-revalued-accrued box', () => {
  const march = { period_name: 'March 2026', revaluation: true, accrual: false };
  const june = { period_name: 'June 2026', revaluation: false, accrual: true };

  it('at the seal a month without its revaluation blocks under the default and names the month', () => {
    const box = yearMonthsRevaluedAccruedBox([march, june], { fx: 'block', benefits: 'block' }, 'soft_close');
    expect(box).toMatchObject({ codigo: 'year-months-revalued-accrued', is_complete: false, severity: 'blocking' });
    expect(box.details).toBe('Months of the fiscal year without them: March 2026 (revaluation); June 2026 (benefit accrual)');
  });

  it('each half weighs as its own key: a revaluation gap under fx warn does not block', () => {
    expect(yearMonthsRevaluedAccruedBox([march], { fx: 'warn', benefits: 'block' }, 'soft_close').severity).toBe('warning');
    expect(yearMonthsRevaluedAccruedBox([june], { fx: 'warn', benefits: 'block' }, 'soft_close').severity).toBe('blocking');
    expect(yearMonthsRevaluedAccruedBox([june], { fx: 'block', benefits: 'warn' }, 'soft_close').severity).toBe('warning');
  });

  it('before the seal it only warns, and a year with every month whole is complete', () => {
    expect(yearMonthsRevaluedAccruedBox([march], { fx: 'block', benefits: 'block' }, 'open').severity).toBe('warning');
    expect(yearMonthsRevaluedAccruedBox([], { fx: 'block', benefits: 'block' }, 'soft_close').is_complete).toBe(true);
  });
});

describe('MNE-001-869 · signYearCloseAttestation refuses before any write', () => {
  const scope = { tenantId: '00000000-0000-0000-0000-000000000001', entityId: '00000000-0000-0000-0000-000000000002' };

  it('an unknown kind, listing the three', async () => {
    const act = signYearCloseAttestation(scope, { year: 2026, kind: 'audit_opinion', statement: 'x', signedBy: 'u' });
    await expect(act).rejects.toBeInstanceOf(ValidationError);
    await expect(act).rejects.toMatchObject({ field: 'kind' });
  });

  it('a blank statement', async () => {
    const act = signYearCloseAttestation(scope, { year: 2026, kind: 'going_concern', statement: '   ', signedBy: 'u' });
    await expect(act).rejects.toMatchObject({ field: 'statement' });
  });
});
