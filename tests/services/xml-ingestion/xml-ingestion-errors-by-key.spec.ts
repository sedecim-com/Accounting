/**
 * MNE-001-728 (#151), I9 by folder, part 5: the refusals of
 * src/services/xml-ingestion that reached the requester in Spanish prose are
 * catalogue keys now. The Spanish twin must print, byte for byte, what each
 * site printed before (the strings below are written by hand from those sites,
 * with synthetic values), and the English is the source the error's `message`
 * is fixed in. A refusal that a service turns into a stored string keeps the
 * Spanish it stored before (`reasonText`), and the review reason of a REP is
 * Spanish whatever the active language.
 */
import { describe, expect, it, vi, beforeEach, afterEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  getClient: vi.fn(),
  withTransaction: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
  getPolicyNumber: vi.fn(),
}));
vi.mock('../../../src/services/payments/payment-service.js', () => ({
  recordVendorPayment: vi.fn(),
  recordCustomerPayment: vi.fn(),
}));

import { query, withTransaction } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { recordVendorPayment } from '../../../src/services/payments/payment-service.js';
import { resetLanguage, setLanguage, t, type MessageParams, type TranslationKey } from '../../../src/i18n/index.js';
import { AccountingError, NotFoundError, ValidationError } from '../../../src/utils/errors.js';
import {
  PreRegistrationService,
  PROVEEDOR_NUEVO_SIN_AUTORIZAR,
  ProveedorNuevoSinAutorizar,
  reasonText,
} from '../../../src/services/xml-ingestion/pre-registration-service.js';
import { planContabilizable, type PlanDeAsiento } from '../../../src/services/xml-ingestion/cfdi-posting-plan.js';
import { getClassificationTrail, listCfdis } from '../../../src/services/xml-ingestion/cfdi-query-service.js';
import { ligarPagoREP } from '../../../src/services/xml-ingestion/rep-linkage.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;
const mockRecordVendorPayment = recordVendorPayment as unknown as Mock;

type Case = readonly [TranslationKey, MessageParams, string];

const SEED = 'Siembra la contabilidad con: mnemosine init --section identity';
const SEED_EN = 'Seed the books with: mnemosine init --section identity';

const SPANISH_AS_BEFORE: readonly Case[] = [
  ['error.PROVEEDOR_NUEVO_SIN_AUTORIZAR', { name: 'Proveedor Ejemplo', rfc: 'AAA010101AAA' },
    'El CFDI lo emite "Proveedor Ejemplo" (RFC AAA010101AAA), que no existe en el catálogo de proveedores de ' +
      'esta entidad. Contabilizarlo aquí daría de alta la contraparte con el nombre y el RFC que ' +
      'trae el XML —dato maestro escrito por un tercero, sin que ninguna persona lo apruebe— y ' +
      'acto seguido reconocería el pasivo en el mayor. Dos salidas: da de alta al proveedor tú, ' +
      'con `mnemosine vendor create --tax-id AAA010101AAA`, y vuelve a ejecutar (el pre-registro lo ' +
      'encontrará por RFC); o repite la orden con --allow-new-vendor si aceptas crearlo tal como ' +
      'viene en el comprobante.'],
  ['error.AP_ACCOUNT_MISSING', {}, `La entidad no tiene cuenta para el rol "cxp" (proveedores). ${SEED}`],
  ['error.MISSING_ROLE_ACCOUNT.seed_identity', { role: 'iva_pendiente_acreditar' },
    `La entidad no tiene cuenta para el rol "iva_pendiente_acreditar". ${SEED}`],
  ['error.REP_SIN_XML', {}, 'No se conserva el XML del comprobante de pago.'],
  ['error.ENTITY_NOT_FOUND.pre_registration', {}, 'La entidad del pre-registro no existe.'],
  ['error.REP_SIN_PAGOS', {}, 'El comprobante es de tipo P pero no trae complemento de pagos: no hay nada que ligar.'],
  ['error.CFDI_REQUIERE_DECISION.not_a_party', { issuer: 'AAA010101AAA', receiver: 'BBB020202BBB', entity: 'CCC030303CCC' },
    'El comprobante es de AAA010101AAA para BBB020202BBB y la entidad es CCC030303CCC: no es parte de la ' +
      'operación. Revisa si se subió a la entidad equivocada.'],
  ['error.CFDI_REQUIERE_DECISION.missing_accounts', { missing: 'iva_pendiente_acreditar (1135), cxp' },
    `La entidad no tiene cuenta para: iva_pendiente_acreditar (1135), cxp. ${SEED}`],
  ['error.CFDI_REQUIERE_DECISION.unbalanced', { debits: '116.00', credits: '100.00' },
    'El asiento propuesto no cuadra: cargos 116.00 vs abonos 100.00.'],
  ['error.VALIDATION_ERROR.cfdi.direction', { direction: 'enviado' },
    '--direction ilegible "enviado": emitido, recibido o ajeno.'],
  ['error.RESOURCE_NOT_FOUND.classification_trail', { uuid: 'a1b2c3d4-0000-4000-8000-000000000001' },
    'Clasificación with id a1b2c3d4-0000-4000-8000-000000000001 (el rastro existe para lo ingerido desde F02; ' +
      'lo anterior se clasificó y se tiró) not found'],
];

const ENGLISH: readonly Case[] = [
  ['error.PROVEEDOR_NUEVO_SIN_AUTORIZAR', { name: 'Proveedor Ejemplo', rfc: 'AAA010101AAA' },
    'The CFDI is issued by "Proveedor Ejemplo" (RFC AAA010101AAA), who is not in this entity\'s vendor catalog. ' +
      'Posting it here would register the counterparty with the name and RFC the XML carries (master data ' +
      'written by a third party, approved by no one) and then recognize the liability in the ledger. Two ways ' +
      'out: register the vendor yourself with `mnemosine vendor create --tax-id AAA010101AAA` and run again ' +
      '(the pre-registration will find it by RFC); or repeat the command with --allow-new-vendor if you accept ' +
      'creating it as the receipt states it.'],
  ['error.AP_ACCOUNT_MISSING', {}, `The entity has no account for the role "cxp" (vendors). ${SEED_EN}`],
  ['error.MISSING_ROLE_ACCOUNT.seed_identity', { role: 'iva_pendiente_acreditar' },
    `The entity has no account for the role "iva_pendiente_acreditar". ${SEED_EN}`],
  ['error.REP_SIN_XML', {}, 'The XML of the payment receipt is not kept.'],
  ['error.ENTITY_NOT_FOUND.pre_registration', {}, "The pre-registration's entity does not exist."],
  ['error.REP_SIN_PAGOS', {}, 'The receipt is of type P but carries no payments complement: there is nothing to link.'],
  ['error.CFDI_REQUIERE_DECISION.not_a_party', { issuer: 'AAA010101AAA', receiver: 'BBB020202BBB', entity: 'CCC030303CCC' },
    'The receipt is from AAA010101AAA to BBB020202BBB and the entity is CCC030303CCC: it is not a party to the ' +
      'transaction. Check whether it was uploaded to the wrong entity.'],
  ['error.CFDI_REQUIERE_DECISION.missing_accounts', { missing: 'iva_pendiente_acreditar (1135), cxp' },
    `The entity has no account for: iva_pendiente_acreditar (1135), cxp. ${SEED_EN}`],
  ['error.CFDI_REQUIERE_DECISION.unbalanced', { debits: '116.00', credits: '100.00' },
    'The proposed entry does not balance: debits 116.00 vs credits 100.00.'],
  ['error.VALIDATION_ERROR.cfdi.direction', { direction: 'enviado' },
    'Unreadable --direction "enviado": the values are emitido, recibido and ajeno.'],
  ['error.RESOURCE_NOT_FOUND.classification_trail', { uuid: 'a1b2c3d4-0000-4000-8000-000000000001' },
    'Classification with id a1b2c3d4-0000-4000-8000-000000000001 not found (the trail exists for what was ' +
      'ingested since F02; earlier CFDIs were classified and their trail discarded)'],
];

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  mockPolicy.mockReset();
  mockRecordVendorPayment.mockReset();
});

afterEach(() => {
  resetLanguage();
});

describe('each key renders what its site printed', () => {
  it.each(SPANISH_AS_BEFORE)('%s in es is the Spanish of before', (key, params, spanish) => {
    expect(t(key, params, 'es')).toBe(spanish);
  });

  it.each(ENGLISH)('%s in en', (key, params, english) => {
    expect(t(key, params, 'en')).toBe(english);
  });

  it('the two unknown policy values of the approval reuse POLICY_VALUE_UNKNOWN, whose English is theirs', () => {
    expect(t('error.POLICY_VALUE_UNKNOWN', { policy: 'lineas_factura_desde', value: 'x', known: 'poliza | conceptos_cfdi' }, 'en'))
      .toBe('lineas_factura_desde = "x" is not a value this system knows (poliza | conceptos_cfdi); nothing was posted.');
    expect(t('error.POLICY_VALUE_UNKNOWN', { policy: 'proveedor_desconocido_al_aprobar', value: 'x', known: 'rechazar | preguntar' }, 'en'))
      .toBe('proveedor_desconocido_al_aprobar = "x" is not a value this system knows (rechazar | preguntar); nothing was posted.');
  });
});

describe('the sites throw the key, with the code they always had', () => {
  it('an unregistered vendor: PROVEEDOR_NUEVO_SIN_AUTORIZAR, a 422, the English message and the suggested vendor', () => {
    const err = new ProveedorNuevoSinAutorizar('Proveedor Ejemplo', 'AAA010101AAA');
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({
      code: PROVEEDOR_NUEVO_SIN_AUTORIZAR,
      statusCode: 422,
      field: 'vendor_id',
      details: { suggested_vendor: { company_name: 'Proveedor Ejemplo', tax_id: 'AAA010101AAA' } },
      messageKey: { key: 'error.PROVEEDOR_NUEVO_SIN_AUTORIZAR', params: { name: 'Proveedor Ejemplo', rfc: 'AAA010101AAA' } },
    });
    expect(err.message).toBe(ENGLISH[0][2]);
    expect(err.localized('es')).toBe(SPANISH_AS_BEFORE[0][2]);
  });

  it('#1511: a vendor with a similar name and another RFC is named in the refusal and carried in its details', () => {
    const similar = {
      vendor_id: '00000000-0000-4000-8000-000000000001', vendor_number: 'V-PAP',
      company_name: 'Papelería Central SA', tax_id: 'PCE010101AAA', name_similarity: 0.62,
    };
    const err = new ProveedorNuevoSinAutorizar('Papeleria Central SA de CV', 'PCE990101BBB', similar);
    expect(err).toMatchObject({
      code: PROVEEDOR_NUEVO_SIN_AUTORIZAR,
      details: { suggested_vendor: { tax_id: 'PCE990101BBB' }, similar_vendor: similar },
      messageKey: { key: 'error.PROVEEDOR_NUEVO_SIN_AUTORIZAR.similar_vendor' },
    });
    expect(err.message).toBe(
      'The CFDI is issued by "Papeleria Central SA de CV" (RFC PCE990101BBB), who is not in this entity\'s vendor ' +
        'catalog. Vendor V-PAP «Papelería Central SA» (RFC PCE010101AAA) has a similar name, but the RFC on the CFDI ' +
        'is what identifies its issuer, so nothing was booked to it. If it is the same company and its RFC on file ' +
        'is wrong or missing, correct it with `mnemosine vendor tax set V-PAP --tax-id PCE990101BBB --reason <why>` ' +
        'and run again. Otherwise register the issuer with `mnemosine vendor create --tax-id PCE990101BBB` and run ' +
        'again, or repeat the command with --allow-new-vendor if you accept creating it as the receipt states it.'
    );
    const noRfc = new ProveedorNuevoSinAutorizar('Papeleria Central SA de CV', 'PCE990101BBB', { ...similar, tax_id: null });
    expect(noRfc.message).toContain('Vendor V-PAP «Papelería Central SA» (no RFC on file) has a similar name');
    expect(noRfc.localized('es')).toContain(
      'El proveedor V-PAP «Papelería Central SA» (sin RFC registrado) tiene un nombre parecido'
    );
  });

  const plan = (over: Partial<PlanDeAsiento>): PlanDeAsiento =>
    ({
      clasificacion: { verdict: 'ready', reason: 'PUE purchase' },
      lineas: [],
      cuentasFaltantes: [],
      desglose: 'sin_gasto',
      avisos: [],
      ...over,
    }) as unknown as PlanDeAsiento;

  it('planContabilizable names the missing accounts by key', () => {
    const verdict = planContabilizable(plan({
      cuentasFaltantes: [{ role: 'iva_pendiente_acreditar', code: '1135' }, { role: 'cxp', code: null }],
    }));
    expect(verdict).toEqual({
      ok: false,
      motivo: { key: 'error.CFDI_REQUIERE_DECISION.missing_accounts', params: { missing: 'iva_pendiente_acreditar (1135), cxp' } },
    });
  });

  it('planContabilizable names an unbalanced entry by key', () => {
    const verdict = planContabilizable(plan({
      lineas: [
        { account_id: 'a', debit_amount: '116.0000', credit_amount: null, description: 'x' },
        { account_id: 'b', debit_amount: null, credit_amount: '100.0000', description: 'x' },
      ],
    }));
    expect(verdict).toEqual({
      ok: false,
      motivo: { key: 'error.CFDI_REQUIERE_DECISION.unbalanced', params: { debits: '116.00', credits: '100.00' } },
    });
  });

  it('a ready, balanced plan keeps the classifier reason as text', () => {
    expect(planContabilizable(plan({}))).toEqual({ ok: true, motivo: 'PUE purchase' });
  });

  it('listCfdis refuses an unreadable --direction by key, before any query', async () => {
    const err = await listCfdis('ent-1', { direction: 'enviado' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: 'VALIDATION_ERROR', messageKey: { key: 'error.VALIDATION_ERROR.cfdi.direction', params: { direction: 'enviado' } } });
    expect((err as ValidationError).localized('es')).toBe('--direction ilegible "enviado": emitido, recibido o ajeno.');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a missing classification trail is a keyed 404 that is still a NotFoundError', async () => {
    const uuid = 'a1b2c3d4-0000-4000-8000-000000000001';
    const err = await getClassificationTrail('ent-1', uuid).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ statusCode: 404, code: 'RESOURCE_NOT_FOUND', messageKey: { key: 'error.RESOURCE_NOT_FOUND.classification_trail', params: { uuid } } });
    expect((err as NotFoundError).localized('es')).toBe(SPANISH_AS_BEFORE[10][2]);
    expect((err as NotFoundError).message).toBe(ENGLISH[10][2]);
  });
});

// MNE-001-821 (#1371): the hand door of an issued CFDI answers a person, so the plan's reason travels nested, by key.
describe('error.ISSUED_CFDI_HELD carries the reason of the plan in the language of its reader', () => {
  const uuid = 'a1b2c3d4-0000-4000-8000-000000000821';
  const line = (debit: string | null, credit: string | null) => ({ debit_amount: debit, credit_amount: credit });
  const ready = { verdict: 'ready', reason: 'listo', missingRoles: [], facts: {}, decisions: [] as unknown[] };

  async function held(plan: Record<string, unknown>): Promise<AccountingError> {
    const row = {
      id: 'pre-1', x_cfdi_uuid: uuid, entity_rfc: 'AAA010101AAA', x_emisor_rfc: 'AAA010101AAA', x_receptor_rfc: 'BBB020202BBB',
      document_type: 'invoice', status: 'ready', result_id: null, currency_code: 'MXN', functional_currency: 'MXN', lines: [],
    };
    const client = { query: vi.fn((sql: string) => Promise.resolve({ rows: sql.includes('FROM xml_documents') ? [row] : [] })) };
    (withTransaction as unknown as Mock).mockImplementation((act: (c: unknown) => unknown) => act(client));
    const service = new PreRegistrationService();
    // Private: the plan is given, since what is under test is how its refusal reads.
    Object.defineProperty(service, 'planDeAsiento', {
      value: vi.fn().mockResolvedValue({ clasificacion: ready, cuentasFaltantes: [], lineas: [], ...plan }),
    });
    const err = await service.postIssuedCfdiByHand({ entityId: 'ent-1', cfdiUuid: uuid, userId: 'user-1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountingError);
    expect((err as AccountingError).code).toBe('CFDI_REQUIERE_DECISION');
    return err as AccountingError;
  }

  it('accounts that are missing: English in an English session, and the Spanish of before in a Spanish one', async () => {
    const err = await held({ cuentasFaltantes: [{ role: 'iva_trasladado', code: '2130' }, { role: 'cxc', code: null }] });
    expect(err.localized('en')).toBe(
      `CFDI ${uuid} is held and nothing was posted: The entity has no account for: iva_trasladado (2130), cxc. ${SEED_EN}`
    );
    expect(err.message).toBe(err.localized('en'));
    expect(err.localized('es')).toBe(
      `El CFDI ${uuid} queda detenido y no se posteó nada: La entidad no tiene cuenta para: iva_trasladado (2130), cxc. ${SEED}`
    );
  });

  it('an entry that does not balance, the same', async () => {
    const err = await held({ lineas: [line('116.00', null), line(null, '100.00')] });
    expect(err.localized('en')).toBe(
      `CFDI ${uuid} is held and nothing was posted: The proposed entry does not balance: debits 116.00 vs credits 100.00.`
    );
    expect(err.localized('es')).toBe(
      `El CFDI ${uuid} queda detenido y no se posteó nada: El asiento propuesto no cuadra: cargos 116.00 vs abonos 100.00.`
    );
  });

  it('prose of the classifier stays as it was written, with the command that answers it', async () => {
    const reason = 'OJO {texto} tal cual';
    const err = await held({
      clasificacion: { ...ready, verdict: 'needs_decision', reason, decisions: [{ severity: 'blocking', topic: 'cfdi_periodo_cerrado', id: 'periodo_cerrado' }] },
    });
    const command = 'mnemosine pending define cfdi_periodo_cerrado periodo_actual';
    expect(err.localized('en')).toBe(`CFDI ${uuid} is held and nothing was posted: ${reason}. Answer it with: ${command}, and run the command again`);
    expect(err.localized('es')).toBe(`El CFDI ${uuid} queda detenido y no se posteó nada: ${reason}. Contéstalo con: ${command}, y vuelve a correr el comando`);
  });
});

describe('reasonText: what a service stores or passes on keeps the language it had', () => {
  it('a key of this block is Spanish, as the stored reason was', () => {
    const err = new AccountingError('REP_SIN_XML', { key: 'error.REP_SIN_XML' });
    expect(err.message).toBe('The XML of the payment receipt is not kept.');
    expect(reasonText(err)).toBe('No se conserva el XML del comprobante de pago.');
    expect(reasonText(new ProveedorNuevoSinAutorizar('Proveedor Ejemplo', 'AAA010101AAA'))).toBe(SPANISH_AS_BEFORE[0][2]);
  });

  it('prose, and a key of another folder, keep their message', () => {
    expect(reasonText(new AccountingError('CFDI_REQUIERE_DECISION', 'OJO: texto tal cual'))).toBe('OJO: texto tal cual');
    expect(reasonText(new AccountingError('ENTRY_NOT_FOUND', { key: 'error.ENTRY_NOT_FOUND' }))).toBe('Journal entry not found');
    expect(reasonText(new Error('plain'))).toBe('plain');
  });
});

// MNE-001-894 (#1073): the refusal of a received CFDI in another currency, at every door that posts one. Since part 2 it
// names the panel key whose answer posts it converted.
describe('error.CFDI_REQUIERE_DECISION.received_foreign_currency names the currency, the rate or its absence, and the books', () => {
  const key = 'error.CFDI_REQUIERE_DECISION.received_foreign_currency' as const;
  const params = { currency: 'USD', rate: '18.5', functional: 'MXN', stated: 'yes' };
  const english =
    'This received CFDI is in USD at an exchange rate of 18.5 and the books are kept in MXN. Posting its figures as they stand would ' +
    'record USD amounts as MXN, so nothing was posted and nothing was written: it waits in the inbox. The firm chooses the rate such ' +
    'a CFDI is recorded at with `mnemosine pending define received_cfdi_exchange_rate document_rate` (the CFDI\'s own TipoCambio) ' +
    'or `published_rate` (the rate of fuente_tipo_cambio for the CFDI\'s date); while the answer is `hold`, the default, none is posted.';

  it('in en and in es, and the inbox stores the English like the other reasons born with a key', () => {
    expect(t(key, params, 'en')).toBe(english);
    expect(t(key, params, 'es')).toBe(
      'Este CFDI recibido viene en USD con tipo de cambio 18.5 y los libros se llevan en MXN. Contabilizar sus cifras tal cual ' +
        'registraría importes en USD como si fueran MXN, así que no se contabilizó ni se escribió nada: espera en la bandeja. El despacho ' +
        'elige a qué tipo de cambio se registra un CFDI así con `mnemosine pending define received_cfdi_exchange_rate document_rate` ' +
        '(el TipoCambio del propio CFDI) o `published_rate` (el tipo de fuente_tipo_cambio para la fecha del CFDI); mientras la ' +
        'respuesta sea `hold`, la de omisión, ninguno se contabiliza.'
    );
    expect(reasonText(new AccountingError('CFDI_REQUIERE_DECISION', { key, params }))).toBe(english);
  });

  it('a CFDI that carries no TipoCambio is told so, in both languages', () => {
    const none = { ...params, rate: '1', stated: 'no' };
    expect(t(key, none, 'en')).toMatch(/^This received CFDI is in USD and states no exchange rate \(TipoCambio\), and the books are kept in MXN\. Posting/);
    expect(t(key, none, 'es')).toMatch(/^Este CFDI recibido viene en USD y no declara tipo de cambio \(TipoCambio\), y los libros se llevan en MXN\. Contabilizar/);
    expect(t(key, none, 'en') + t(key, none, 'es')).not.toMatch(/exchange rate of|con tipo de cambio/);
  });

  it('under document_rate, a CFDI with no rate of its own (absent, or 1) is told which of the two, in both languages', () => {
    const k = 'error.CFDI_REQUIERE_DECISION.received_rate_not_stated' as const;
    expect(t(k, { ...params, rate: '1', stated: 'no' }, 'en')).toMatch(/this one, in USD, states no exchange rate \(TipoCambio\): there is no rate to convert it to MXN with\. Nothing was posted/);
    expect(t(k, { ...params, rate: '1' }, 'en')).toMatch(/this one, in USD, states an exchange rate of 1: there is no rate/);
    expect(t(k, { ...params, rate: '1', stated: 'no' }, 'es')).toMatch(/éste, en USD, no declara tipo de cambio \(TipoCambio\): no hay tipo con el cual convertirlo a MXN/);
    expect(t(k, { ...params, rate: '1' }, 'es')).toMatch(/éste, en USD, declara un tipo de cambio de 1: no hay tipo/);
  });

  it('a draft that pays a CFDI in another currency from the bank is sent to `payment create`, in both languages', () => {
    const k = 'error.CFDI_REQUIERE_DECISION.received_foreign_paid_draft' as const;
    const p = { uuid: 'AAAAAAAA-0000-4000-8000-000000000894', currency: 'USD' };
    expect(t(k, p, 'en')).toMatch(/^The approved entry pays CFDI AAAAAAAA-0000-4000-8000-000000000894 from the bank, and the CFDI is in USD: .*Nothing was posted\. .*`mnemosine payment create`/);
    expect(t(k, p, 'es')).toMatch(/^La póliza aprobada paga el CFDI AAAAAAAA-0000-4000-8000-000000000894 desde el banco, y el CFDI viene en USD: .*No se contabilizó nada\. .*`mnemosine payment create`/);
  });

  // MNE-001-999 (#1073): a received invoice that substitutes a live bill, or applies an advance.
  it('a substitute of a live bill names both CFDIs, the bill and `bill void`, in both languages', () => {
    const k = 'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill' as const;
    const p = { uuid: 'AAAAAAAA-0000-4000-8000-000000000999', substituted: 'BBBBBBBB-0000-4000-8000-000000000999', bill: 'BILL-000007' };
    expect(t(k, p, 'en')).toMatch(/^Received CFDI AAAAAAAA-0000-4000-8000-000000000999 substitutes \(TipoRelacion 04\) CFDI BBBBBBBB-0000-4000-8000-000000000999, which is bill BILL-000007, still live in the books: .*Nothing was posted and nothing was written.*`mnemosine bill void BILL-000007 --reason <text>`/);
    expect(t(k, p, 'es')).toMatch(/^El CFDI recibido AAAAAAAA-0000-4000-8000-000000000999 sustituye \(TipoRelacion 04\) al CFDI BBBBBBBB-0000-4000-8000-000000000999, que es el gasto BILL-000007, todavía vigente en los libros: .*No se contabilizó ni se escribió nada.*`mnemosine bill void BILL-000007 --reason <texto>`/);
    expect(reasonText(new AccountingError('CFDI_REQUIERE_DECISION', { key: k, params: p }))).toBe(t(k, p, 'en'));
  });

  it('an invoice that applies an advance names it and says the door is not built, in both languages', () => {
    const k = 'error.CFDI_REQUIERE_DECISION.received_applies_advance' as const;
    const p = { uuid: 'AAAAAAAA-0000-4000-8000-000000000999', advances: 'CCCCCCCC-0000-4000-8000-000000000999' };
    expect(t(k, p, 'en')).toMatch(/^Received CFDI AAAAAAAA-0000-4000-8000-000000000999 applies an advance \(TipoRelacion 07\) of CFDI CCCCCCCC-0000-4000-8000-000000000999: .*Nothing was posted and nothing was written.*is not built yet \(a pending task\)/);
    expect(t(k, p, 'es')).toMatch(/^El CFDI recibido AAAAAAAA-0000-4000-8000-000000000999 aplica un anticipo \(TipoRelacion 07\) del CFDI CCCCCCCC-0000-4000-8000-000000000999: .*No se contabilizó ni se escribió nada.*todavía no se construye \(tarea pendiente\)/);
  });

  // MNE-001-1027 (#1073): a received invoice that a later one substitutes, still unposted.
  it('a substituted invoice names its substitute and the reject of its own row, in both languages', () => {
    const k = 'error.CFDI_REQUIERE_DECISION.received_substituted_by' as const;
    const p = { uuid: 'AAAAAAAA-0000-4000-8000-000000001027', substitute: 'BBBBBBBB-0000-4000-8000-000000001027', id: 'pre-1027' };
    expect(t(k, p, 'en')).toMatch(/^Received CFDI AAAAAAAA-0000-4000-8000-000000001027 was substituted \(TipoRelacion 04\) by CFDI BBBBBBBB-0000-4000-8000-000000001027, of the same vendor: .*Nothing was posted and nothing was written.*`mnemosine bill inbox run pre-1027 --action reject --reason <text>`/);
    expect(t(k, p, 'es')).toMatch(/^El CFDI recibido AAAAAAAA-0000-4000-8000-000000001027 fue sustituido \(TipoRelacion 04\) por el CFDI BBBBBBBB-0000-4000-8000-000000001027, del mismo proveedor: .*No se contabilizó ni se escribió nada.*`mnemosine bill inbox run pre-1027 --action reject --reason <texto>`/);
    expect(reasonText(new AccountingError('CFDI_REQUIERE_DECISION', { key: k, params: p }))).toBe(t(k, p, 'en'));
  });

  // MNE-001-1032 (#1073): the chain A ← B ← C, and the issued side.
  it('along a chain, each refusal names the CFDIs it goes through, in both languages', () => {
    const [a, b, c] = ['A', 'B', 'C'].map((x) => `${x.repeat(8)}-0000-4000-8000-000000001032`);
    const bill = 'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill_through' as const;
    const billParams = { uuid: c, through: b, substituted: a, bill: 'BILL-000032' };
    expect(t(bill, billParams, 'en')).toMatch(new RegExp(`^Received CFDI ${c} substitutes \\(TipoRelacion 04\\), through CFDI ${b}, CFDI ${a}, which is bill BILL-000032, still live.*\`mnemosine bill void BILL-000032 --reason <text>\``));
    expect(t(bill, billParams, 'es')).toMatch(new RegExp(`^El CFDI recibido ${c} sustituye \\(TipoRelacion 04\\), a través del CFDI ${b}, al CFDI ${a}, que es el gasto BILL-000032.*\`mnemosine bill void BILL-000032 --reason <texto>\``));

    const by = 'error.CFDI_REQUIERE_DECISION.received_substituted_through' as const;
    const byParams = { uuid: a, through: b, substitute: c, id: 'pre-1032' };
    expect(t(by, byParams, 'en')).toMatch(new RegExp(`^Received CFDI ${a} was substituted \\(TipoRelacion 04\\) by CFDI ${b}, which a person rejected, and that one by CFDI ${c}, .*\`mnemosine bill inbox run pre-1032 --action reject --reason <text>\``));
    expect(t(by, byParams, 'es')).toMatch(new RegExp(`^El CFDI recibido ${a} fue sustituido \\(TipoRelacion 04\\) por el CFDI ${b}, que una persona rechazó, y ése por el CFDI ${c}, `));

    const invoice = 'error.ISSUED_CFDI_SUBSTITUTES_INVOICE.through' as const;
    const invoiceParams = { uuid: c, through: b, substituted: a, invoice: 'INV-000032', status: 'sent' };
    expect(t(invoice, invoiceParams, 'en')).toBe(`CFDI ${c} substitutes (TipoRelacion 04), through CFDI ${b}, CFDI ${a}, which is still customer invoice INV-000032 (sent): void that invoice first. Nothing was posted.`);
    expect(t(invoice, invoiceParams, 'es')).toBe(`El CFDI ${c} sustituye (TipoRelacion 04), a través del CFDI ${b}, al CFDI ${a}, que sigue siendo la factura de cliente INV-000032 (sent): anula primero esa factura. No se posteó nada.`);

    const issued = 'error.CFDI_REQUIERE_DECISION.issued_substituted_by' as const;
    const direct = { uuid: a, substitute: b, through: 'none', id: 'pre-1032' };
    expect(t(issued, direct, 'en')).toMatch(new RegExp(`^CFDI ${a} was substituted \\(TipoRelacion 04\\) by CFDI ${b}, issued by this entity too: .*Nothing was posted\\. .*\`mnemosine bill inbox run pre-1032 --action reject --reason <text>\``));
    expect(t(issued, { ...direct, substitute: c, through: b }, 'en')).toMatch(new RegExp(`^CFDI ${a} was substituted \\(TipoRelacion 04\\) by CFDI ${c}, through CFDI ${b}, which a person rejected, issued by this entity too: `));
    expect(t(issued, direct, 'es')).toMatch(new RegExp(`^El CFDI ${a} fue sustituido \\(TipoRelacion 04\\) por el CFDI ${b}, emitido también por esta entidad: .*No se contabilizó nada\\. .*\`mnemosine bill inbox run pre-1032 --action reject --reason <texto>\``));
  });
});

// MNE-001-1016 (#1073): the approval of a draft bound to an issued CFDI in another currency, refused by the receivables core.
describe('error.ISSUED_CFDI_FOREIGN_CURRENCY names the sale\'s currency, its rate or its absence, and the books', () => {
  const key = 'error.ISSUED_CFDI_FOREIGN_CURRENCY' as const;
  const params = { uuid: 'AAAAAAAA-0000-4000-8000-000000001016', currency: 'USD', rate: '18.5', functional: 'MXN', stated: 'yes' };

  it('in en and in es', () => {
    expect(t(key, params, 'en')).toBe(
      'CFDI AAAAAAAA-0000-4000-8000-000000001016 is a sale in USD at an exchange rate of 18.5, and the books are kept in MXN. ' +
        'Posting its figures as they stand would record USD amounts as MXN, and posting a sale converted is not built yet ' +
        '(a pending task): nothing was posted, and the CFDI stays open until it is.'
    );
    expect(t(key, params, 'es')).toBe(
      'El CFDI AAAAAAAA-0000-4000-8000-000000001016 es una venta en USD con tipo de cambio 18.5, y los libros se llevan en MXN. ' +
        'Contabilizar sus cifras tal cual registraría importes en USD como si fueran MXN, y contabilizar convertida una venta ' +
        'todavía no se construye (tarea pendiente): no se contabilizó nada, y el CFDI sigue abierto hasta entonces.'
    );
  });

  it('a CFDI that carries no TipoCambio is told so, never «18.5» nor «1», in both languages', () => {
    const none = { ...params, rate: '1', stated: 'no' };
    expect(t(key, none, 'en')).toMatch(/^CFDI \S+ is a sale in USD that states no exchange rate \(TipoCambio\), and the books are kept in MXN\. Posting/);
    expect(t(key, none, 'es')).toMatch(/^El CFDI \S+ es una venta en USD que no declara tipo de cambio \(TipoCambio\), y los libros se llevan en MXN\. Contabilizar/);
    expect(t(key, none, 'en') + t(key, none, 'es')).not.toMatch(/exchange rate of|con tipo de cambio/);
  });
});

describe('the review reason of a REP is one language', () => {
  it('a keyed payment refusal inside it is Spanish under an English session', async () => {
    setLanguage('en');
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      value: ({ rep_tolerancia_importe: '0.01', rep_ventana_dias: '3', rep_pago_no_registrado: 'crear_pago' } as Record<string, string>)[key] ?? '',
    }));
    mockQuery.mockImplementation(async (sql: string) =>
      /FROM bills b/.test(sql)
        ? { rows: [{ id: 'bill-1', bill_number: 'BILL-1', status: 'approved', cfdi_cancelled: false, vendor_id: 'vendor-1', currency_code: 'MXN', tax_amount: '16.00', total_amount: '116.00' }] }
        : { rows: [] }
    );
    mockRecordVendorPayment.mockRejectedValue(new ValidationError({ key: 'error.VALIDATION_ERROR.payment.no_application' }));

    const r = await ligarPagoREP({
      tenantId: 'ten-1', entityId: 'ent-1', userId: 'usr-1', cfdiUuid: 'a1b2c3d4-0000-4000-8000-000000000002',
      direction: 'recibido', indice: 0, monedaFuncional: 'MXN',
      pago: { fechaPago: '2026-08-10T12:00:00', formaDePagoP: '03', monto: 116, docsRelacionados: [{ uuid: 'a1b2c3d4-0000-4000-8000-000000000003', impPagado: 116 }] } as never,
    });

    expect(r.accion).toBe('revision');
    expect(r.motivo).toBe(
      'El comprobante no se pudo registrar como pago: ' +
        'Un pago sin aplicar a ningún documento no libera saldo ni acredita IVA: indica a qué se aplica.'
    );
  });

  // MNE-001-948 (#1079): the three reasons a node that would create a payment waits for.
  const NOTHING = 'No se creó pago ni póliza';
  it.each<[string, Record<string, string>, Array<Record<string, string | null>>, TranslationKey, MessageParams, string, string]>([
    ['a form that moved no bank', { formaDePagoP: '17' }, [],
      'error.CFDI_REQUIERE_DECISION.rep_form_moves_no_bank', { stated: 'yes', form: '17 (Compensación)' },
      'Este nodo de pago trae FormaDePagoP 17 (Compensación). Sólo las formas 02, 03, 04 y 28 crean un pago contra el banco ' +
        '(la 04 recibida, contra la tarjeta de crédito), y la 01 ' +
        'contra la caja: con cualquier otra no se movió dinero del banco, y un pago abonaría o cargaría el banco y liberaría un IVA que ' +
        `ningún pago efectivo ampara (LIVA arts. 1-B y 5 fr. III). ${NOTHING}; el comprobante espera a una persona.`,
      'This payment node states FormaDePagoP 17 (Compensación). Only forms 02, 03, 04 and 28 create a payment against the bank ' +
        '(a received 04, against the credit card), and 01 ' +
        'against the cash box: with any other no bank money moved, and a payment would credit or debit the bank and release VAT that no ' +
        'effective payment supports (LIVA arts. 1-B and 5 fr. III). No payment and no entry were created; the receipt waits for a person.'],
    ['cash with no cash box', { formaDePagoP: '01' }, [{ id: 'a', account_type: 'checking' }],
      'error.CFDI_REQUIERE_DECISION.rep_cash_box', { count: 0, command: 'payment create --bank' },
      'Este nodo de pago se pagó en efectivo (FormaDePagoP 01) y la entidad no tiene ninguna cuenta de caja (petty-cash) activa: un pago en ' +
        `efectivo sólo se crea cuando hay exactamente una, para que mueva la caja y no el banco. ${NOTHING}. Da de alta la caja con ` +
        '`mnemosine bank account create --type petty-cash` y corre `mnemosine rep reconcile`.',
      'This payment node was paid in cash (FormaDePagoP 01) and the entity has no active petty-cash account: a cash payment is created ' +
        'only when there is exactly one, so that it moves the cash box and not the bank. No payment and no entry were created. Register ' +
        'the cash box with `mnemosine bank account create --type petty-cash` and run `mnemosine rep reconcile`.'],
    ['two bank accounts and an account that is neither', { formaDePagoP: '03', payerAccount: '0121-8000-1111-2222-34' },
      [{ id: 'a', account_type: 'checking', iban: null, clabe_encrypted: 'not sealed text' }, { id: 'b', account_type: 'savings', iban: 'MX00 1234' }],
      'error.CFDI_REQUIERE_DECISION.rep_own_account', { count: 2, field: 'CtaOrdenante', named: 'yes', last4: '2234', command: 'payment create --bank' },
      'La entidad tiene 2 cuentas bancarias activas y este nodo de pago nombra en CtaOrdenante la cuenta ••••2234, que no identifica a ' +
        `una sola de ellas: crear el pago movería la cuenta de banco por omisión, sea cual sea la que el dinero dejó o recibió. ${NOTHING}. ` +
        'Regístralo a mano en su cuenta, con la fecha del pago, con `mnemosine payment create --bank <cuenta>`, y corre `mnemosine rep reconcile`, que lo liga.',
      'The entity has 2 active bank accounts and this payment node names in CtaOrdenante the account ••••2234, which does not identify ' +
        'one of them: creating the payment would move the default bank account, whichever the money left or entered. No payment and no ' +
        'entry were created. Record it by hand on its account, with the date of the payment, using `mnemosine payment create --bank <account>`, ' +
        'and run `mnemosine rep reconcile`, which links it.'],
    // MNE-001-1329 (#1529): the date and the account a received REP has to state.
    ['a FechaPago that is no date', { fechaPago: '2026-02-30T12:00:00' }, [],
      'error.CFDI_REQUIERE_DECISION.rep_payment_date', { stated: 'yes', date: '2026-02-30T12:00:00' },
      'Este nodo de pago dice la FechaPago «2026-02-30T12:00:00», que no es una fecha, así que no se sabe qué día se pagó. No se usa la ' +
        'fecha del CFDI: puede emitirse hasta el quinto día del mes siguiente (RMF regla 2.7.1.32), y el IVA sigue al mes del pago (LIVA ' +
        'arts. 1-B y 5 fr. III). No se creó ni se ligó ningún pago ni póliza. FechaPago es obligatoria en el complemento: su emisor lo ' +
        'sustituye por uno que diga la fecha, y ése se procesa.',
      'This payment node states the FechaPago «2026-02-30T12:00:00», which is not a date, so the day of the payment is not known. The ' +
        'date of the CFDI is not used: it may be issued up to the fifth day of the next month (RMF rule 2.7.1.32), and the VAT follows the ' +
        'month of the payment (LIVA arts. 1-B and 5 fr. III). No payment and no entry were created or linked. FechaPago is mandatory in ' +
        'the receipt: its issuer replaces it with one that states the date, and that one is processed.'],
    ['one bank account and an account that is not it', { formaDePagoP: '03', payerAccount: '0121-8000-1111-2222-34' },
      [{ id: 'a', account_name: 'Operativa', account_type: 'checking', iban: 'MX00 1234' }],
      'error.CFDI_REQUIERE_DECISION.rep_account_not_ours', { account: 'Operativa', last4: '2234' },
      'Este nodo de pago dice en CtaOrdenante la cuenta ••••2234, que no es «Operativa», la única cuenta bancaria activa de la entidad. La ' +
        `LISR art. 27 fr. III pide pagar «desde cuentas abiertas a nombre del contribuyente». No se creó ningún pago ni póliza. Si es el ` +
        'número de «Operativa», captúralo con `mnemosine bank account edit`; si es otra cuenta o una tarjeta de la entidad, registra el ' +
        'pago a mano en ella, con la fecha del pago, usando `mnemosine payment create --bank <cuenta>`. Después corre `mnemosine rep ' +
        'reconcile`. Si la cuenta no es de la entidad, una persona decide cómo se registra el pago.',
      'This payment node names in CtaOrdenante the account ••••2234, which is not "Operativa", the entity\'s only active bank account. LISR ' +
        'art. 27 fr. III asks for payments made from accounts opened in the name of the taxpayer. No payment and no entry were created. If ' +
        'it is the number of "Operativa", record it with `mnemosine bank account edit`; if it is another account or a card of the entity, ' +
        'record the payment by hand on it, with the date of the payment, using `mnemosine payment create --bank <account>`. Then run ' +
        '`mnemosine rep reconcile`. If the account is not of the entity, a person decides how the payment is recorded.'],
    // MNE-001-1330 (#1529): its money is already on file, on account. The mock answers the search of unapplied payments with this row.
    ['a payment that keeps the amount on account', { formaDePagoP: '03' }, [{ number: 'VPMT-2026-00019', date: '2026-08-09', left: '116.00' }],
      'error.CFDI_REQUIERE_DECISION.rep_money_on_account',
      { side: 'ap', count: 1, payments: 'VPMT-2026-00019 (2026-08-09, 116.00 MXN on account)', amount: '116.00', currency: 'MXN', date: '2026-08-10' },
      'Este nodo de pago documenta 116.00 MXN pagados el 2026-08-10, y un pago a proveedor ya registrado conserva al menos ese importe a ' +
        'cuenta: VPMT-2026-00019 (2026-08-09, 116.00 MXN a cuenta). Cada pago lleva un comprobante (CFF art. 29-A fr. VII b), y registrarlo ' +
        'otra vez movería el banco dos veces, así que no se registró ni se ligó nada. Si es el mismo dinero, aplícalo con `mnemosine payment ' +
        'apply <pago> --bill <factura> --amount <importe> --date <fecha>`. Si es otro dinero, regístralo a mano con `mnemosine payment create ' +
        '<factura> --amount <importe> --date <fecha> --method <método>`. La fecha es la del pago, cuyo mes sigue el IVA. Después corre `mnemosine rep ' +
        'reconcile`, que liga el que quede aplicado.',
      'This payment node documents 116.00 MXN paid on 2026-08-10, and a vendor payment already on file keeps at least that much on account: ' +
        'VPMT-2026-00019 (2026-08-09, 116.00 MXN on account). One payment has one receipt (CFF art. 29-A fr. VII b), and recording it again ' +
        'would move the bank twice, so nothing was recorded or linked. If it is the same money, apply it with `mnemosine payment apply ' +
        '<payment> --bill <bill> --amount <amount> --date <date>`. If it is other money, record it by hand with `mnemosine payment create ' +
        '<bill> --amount <amount> --date <date> --method <method>`. The date is the one of the payment, whose month the VAT follows. Then run `mnemosine rep ' +
        'reconcile`, which links the one applied.'],
    // Decision review #1512: a received form 04 moves the entity's credit card.
    ['a card payment and no credit-card account', { formaDePagoP: '04' }, [{ id: 'a', account_type: 'checking' }],
      'error.CFDI_REQUIERE_DECISION.rep_credit_card', { count: 0, named: 'no', last4: '', command: 'payment create --bank' },
      'Este nodo de pago se pagó con tarjeta de crédito (FormaDePagoP 04) y la entidad no tiene ninguna cuenta de tarjeta de crédito ' +
        '(credit-card) activa: el pago abona la tarjeta con la que se hizo, no el banco, así que sólo se crea cuando esa tarjeta se sabe. ' +
        `${NOTHING}. Da de alta la tarjeta con \`mnemosine bank account create --type credit-card\` y corre \`mnemosine rep reconcile\`.`,
      'This payment node was paid by credit card (FormaDePagoP 04) and the entity has no active credit-card account: the payment ' +
        'credits the card it was made with, not the bank, so it is created only when that card is known. No payment and no entry were ' +
        'created. Register the card with `mnemosine bank account create --type credit-card` and run `mnemosine rep reconcile`.'],
    ['two cards and a number that is neither', { formaDePagoP: '04', payerAccount: '4000 5555 6666 7777' },
      [{ id: 'a', account_type: 'credit-card' }, { id: 'b', account_type: 'credit-card' }],
      'error.CFDI_REQUIERE_DECISION.rep_credit_card', { count: 2, named: 'yes', last4: '7777', command: 'payment create --bank' },
      'Este nodo de pago se pagó con tarjeta de crédito (FormaDePagoP 04) y la entidad tiene 2 cuentas de tarjeta de crédito ' +
        '(credit-card) activas y el nodo nombra en CtaOrdenante la tarjeta ••••7777, que no identifica a una sola de ellas: el pago ' +
        `abona la tarjeta con la que se hizo, no el banco, así que sólo se crea cuando esa tarjeta se sabe. ${NOTHING}. Regístralo a ` +
        'mano en su tarjeta, con la fecha del pago, con `mnemosine payment create --bank <tarjeta>` y corre `mnemosine rep reconcile`.',
      'This payment node was paid by credit card (FormaDePagoP 04) and the entity has 2 active credit-card accounts and the node names ' +
        'in CtaOrdenante the card ••••7777, which does not identify one of them: the payment credits the card it was made with, not the ' +
        'bank, so it is created only when that card is known. No payment and no entry were created. Record it by hand on its card, with ' +
        'the date of the payment, using `mnemosine payment create --bank <card>` and run `mnemosine rep reconcile`.'],
  ])('%s: the reason is Spanish under an English session, and its English is the catalogue source', async (_case, node, accounts, key, params, spanish, english) => {
    setLanguage('en');
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      value: ({ rep_tolerancia_importe: '0.01', rep_ventana_dias: '3', rep_pago_no_registrado: 'crear_pago' } as Record<string, string>)[key] ?? '',
    }));
    mockQuery.mockImplementation(async (sql: string) =>
      /FROM bills b/.test(sql)
        ? { rows: [{ id: 'bill-1', bill_number: 'BILL-1', status: 'approved', cfdi_cancelled: false, vendor_id: 'vendor-1', currency_code: 'MXN', tax_amount: '16.00', total_amount: '116.00' }] }
        : { rows: ('left' in (accounts[0] ?? {}) ? / AS left/ : /FROM bank_accounts/).test(sql) ? accounts : [] }
    );
    const r = await ligarPagoREP({
      tenantId: 'ten-1', entityId: 'ent-1', userId: 'usr-1', cfdiUuid: 'a1b2c3d4-0000-4000-8000-000000000004',
      direction: 'recibido', indice: 0, monedaFuncional: 'MXN',
      pago: { fechaPago: '2026-08-10T12:00:00', ...node, monto: 116, docsRelacionados: [{ uuid: 'a1b2c3d4-0000-4000-8000-000000000003', impPagado: 116 }] } as never,
    });
    expect(r).toMatchObject({ accion: 'revision', motivo: spanish });
    expect(mockRecordVendorPayment).not.toHaveBeenCalled();
    expect(t(key, params, 'en')).toBe(english);
  });
});

