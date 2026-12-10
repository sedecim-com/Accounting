import { describe, expect, it } from 'vitest';
import { t } from '../../../src/i18n/index.js';
import { yearResultDestinationRole } from '../../../src/services/accounting/period-close.js';

// MNE-001-867 (#1068). The annual close refuses a missing role by naming it,
// what it is, and the command that points it at the client's account.

describe('error.MISSING_ROLE_ACCOUNT.year_end_close', () => {
  it.each([
    ['resumen_de_resultados', 'the income summary', 'el resumen'],
    ['resultado_del_ejercicio', 'the result of the year', 'el resultado del ejercicio'],
    ['resultados_acumulados', 'the retained earnings', 'los resultados acumulados'],
  ])('%s: names the role, what it is and its remedy, in both languages', (role, en, es) => {
    const english = t('error.MISSING_ROLE_ACCOUNT.year_end_close', { role }, 'en');
    expect(english).toContain(`no account is mapped to the role "${role}" on this entity, ${en}`);
    expect(english).toContain(`mnemosine account role set ${role} <code>`);
    const spanish = t('error.MISSING_ROLE_ACCOUNT.year_end_close', { role }, 'es');
    expect(spanish).toContain(`no hay cuenta mapeada al rol "${role}" en esta entidad, ${es}`);
    expect(spanish).toContain(`mnemosine account role set ${role} <código>`);
  });

  it('the destination role it names is the one the panel picks', () => {
    expect(yearResultDestinationRole('dos_pasos_hasta_asamblea')).toBe('resultado_del_ejercicio');
    expect(yearResultDestinationRole('directo_a_acumulados')).toBe('resultados_acumulados');
  });
});
