import { describe, it, expect, vi } from 'vitest';
import { entityLocaleOf } from '../../../src/services/jurisdiction/jurisdiction.js';
import type { AgentContext } from '../../../src/ai/context.js';

/**
 * MNE-001-467 (#651). One resolver of the language an entity gives its users
 * and stores its text in: the configured one, or, when nobody configured any,
 * its fiscal authority's (the owner's rule of 16 Nov 2026 for an entity whose
 * authority and books point to different countries).
 */
const row = (incorporation_country: string | null, language: string | null = null, accounting_standard?: string) => ({
  incorporation_country, accounting_standard, language,
});

describe('entityLocaleOf', () => {
  it.each([
    ['MX', 'es-MX'],
    ['US', 'en-US'],
    ['USA', 'en-US'],
    ['us', 'en-US'],
    ['  ', 'es-MX'],
    [null, 'es-MX'],
    ['CA', 'es-MX'],
  ])('with nothing configured, country %j reads its jurisdiction’s %s', (country, tag) => {
    expect(entityLocaleOf(row(country))).toEqual({ tag, source: 'jurisdiction' });
  });

  it('follows the fiscal authority, not the books, in both mixed cases', () => {
    expect(entityLocaleOf(row('US', null, 'mx_nif'))).toEqual({ tag: 'en-US', source: 'jurisdiction' });
    expect(entityLocaleOf(row('MX', null, 'us_gaap'))).toEqual({ tag: 'es-MX', source: 'jurisdiction' });
  });

  it('the configured language beats the jurisdiction, whichever way they differ', () => {
    expect(entityLocaleOf(row('US', 'es-MX'))).toEqual({ tag: 'es-MX', source: 'configured' });
    expect(entityLocaleOf(row('MX', 'en-US'))).toEqual({ tag: 'en-US', source: 'configured' });
    // Configured and equal to the jurisdiction's is still a choice someone made.
    expect(entityLocaleOf(row('MX', 'es-MX'))).toEqual({ tag: 'es-MX', source: 'configured' });
  });

  it('a stored value that is no locale warns, naming it, and falls to the jurisdiction', () => {
    const onWarning = vi.fn();
    expect(entityLocaleOf(row('US', 'pt-BR'), { onWarning })).toEqual({ tag: 'en-US', source: 'jurisdiction' });
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0][0]).toMatch(/"pt-BR".*es-MX\|en-US/);
  });

  it('warns on stderr when the caller brings no listener', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      entityLocaleOf(row('MX', 'klingon'));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('warns about nothing when nobody configured one', () => {
    const onWarning = vi.fn();
    entityLocaleOf(row('MX'), { onWarning });
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('answers the same for the session context, whose country has another name', () => {
    const ctx: AgentContext = {
      entityId: 'e', entityName: 'Synthetic US LLC', tenantId: 't', currency: 'USD', country: 'US',
      accountingStandard: 'us_gaap', taxId: '123456789',
    };
    // Without `language` (the literals that predate it) and with null: nobody configured one.
    expect(entityLocaleOf(ctx)).toEqual({ tag: 'en-US', source: 'jurisdiction' });
    expect(entityLocaleOf({ ...ctx, language: null })).toEqual({ tag: 'en-US', source: 'jurisdiction' });
    expect(entityLocaleOf({ ...ctx, language: 'es-MX' })).toEqual({ tag: 'es-MX', source: 'configured' });
  });

  it('does not compile for a row that forgot to read the column', () => {
    // @ts-expect-error a query that leaves `language` out would read as «nobody configured one»
    entityLocaleOf({ incorporation_country: 'US' });
  });
});
