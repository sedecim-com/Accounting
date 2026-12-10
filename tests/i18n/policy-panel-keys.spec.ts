import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EN } from '../../src/i18n/en.js';
import { ES } from '../../src/i18n/es.js';
import { CATALOGS, LANGUAGES, t, type TranslationKey } from '../../src/i18n/index.js';
import { POLICY_CATALOG, type PolicySpec } from '../../src/services/policy/pending-catalog.js';
import {
  POLICY_TEXT_FIELDS,
  policyOptionKey,
  policyTextKey,
} from '../../src/services/policy/policy-text-key.js';

// ============================================================
// THE POLICY PANEL, BY KEY, IN EVERY LANGUAGE (I10 · #152, MNE-001-090)
//
// `tsc` cannot see these keys: they are built at run time from
// `PolicySpec.textKey` and the persisted option values, so `es.ts` being a
// `Record<keyof typeof EN, string>` only proves the two catalogs agree with
// EACH OTHER, not that they agree with the panel. This file walks
// `POLICY_CATALOG` and asks the catalogs for every key the panel will ask for
// (owner's note on #152: "what really protects is sync.spec, or a criterion
// that walks POLICY_CATALOG").
//
// The English half is the spec's prose, extracted as is. Until the readers
// render by key (part 2/2) the spec keeps its prose too, so the last block
// holds the two equal: a rewording made in one place and not the other would
// otherwise print one text in `en` and another in the row seeded from the spec.
// ============================================================

type Prose = Partial<Record<(typeof POLICY_TEXT_FIELDS)[number][0], string>>;

/** Every key the panel needs for one policy, with the English it must carry. */
function expectedOf(spec: PolicySpec): [string, string][] {
  const prose = spec as unknown as Prose;
  const out: [string, string][] = [];
  for (const [field, segment] of POLICY_TEXT_FIELDS) {
    const text = prose[field];
    if (typeof text === 'string') out.push([policyTextKey(spec.textKey, segment), text]);
  }
  for (const option of spec.options) out.push([policyOptionKey(spec.textKey, option.value), option.label]);
  // MNE-001-324: the fields a jurisdiction overrides have a key of their own.
  for (const [code, override] of Object.entries(spec.jurisdictions ?? {})) {
    for (const [field, segment] of POLICY_TEXT_FIELDS) {
      const text = (override as Prose)[field];
      if (typeof text === 'string') out.push([policyTextKey(spec.textKey, segment, code as 'MX' | 'US'), text]);
    }
    // MNE-001-325: and so do the options it offers instead of the universal ones.
    for (const option of override.options ?? []) {
      out.push([policyOptionKey(spec.textKey, option.value, code as 'MX' | 'US'), option.label]);
    }
  }
  return out;
}

const EXPECTED = new Map(POLICY_CATALOG.flatMap(expectedOf));

describe('every key the policy panel asks for exists in every language', () => {
  it('each prose field and each option label has its key in es and in en', () => {
    // The walk itself must not be empty, or every check below passes on nothing.
    for (const spec of POLICY_CATALOG) {
      for (const segment of ['question', 'impact', 'rationale'] as const) {
        expect(EXPECTED.has(policyTextKey(spec.textKey, segment)), `${spec.key} lacks ${segment}`).toBe(true);
      }
    }
    for (const language of LANGUAGES) {
      const catalog = CATALOGS[language] as Readonly<Record<string, string>>;
      const missing = [...EXPECTED.keys()].filter((key) => typeof catalog[key] !== 'string');
      expect(missing, `${language} lacks panel keys`).toEqual([]);
    }
  });

  it('the policy.* keys are exactly the texts the panel asks for, none missing and none left over', () => {
    const block = Object.keys(EN).filter((key) => key.startsWith('policy.')).sort();
    expect(block).toEqual([...EXPECTED.keys()].sort());
  });

  it('each key renders in es and in en with nothing left to fill', () => {
    for (const language of LANGUAGES) {
      for (const key of EXPECTED.keys()) {
        const rendered = t(key as TranslationKey, {}, language);
        expect(rendered.trim(), `${language}.${key} is empty`).not.toBe('');
      }
    }
  });

  it('es.ts carries Spanish, not the extracted English, for every question', () => {
    for (const spec of POLICY_CATALOG) {
      const key = policyTextKey(spec.textKey, 'question') as TranslationKey;
      expect(ES[key], `es.${key}`).not.toBe(EN[key]);
      expect(ES[key], `es.${key} does not open as a Spanish question`).toMatch(/¿/);
    }
  });
});

describe('the English of the panel is the spec prose, until the readers render by key', () => {
  it('each en entry equals the spec field or option label it was extracted from', () => {
    const drift = [...EXPECTED.entries()]
      .filter(([key, text]) => (EN as Readonly<Record<string, string>>)[key] !== text)
      .map(([key]) => key);
    expect(drift).toEqual([]);
  });
});

// ---- Mexican accounting vocabulary in the es half ---------------------

/** The es text of every policy.* key, so each check below walks the whole block. */
const ES_POLICY = Object.entries(ES as Readonly<Record<string, string>>).filter(([key]) =>
  key.startsWith('policy.'),
);

describe('the es panel does not borrow a tax term for a plain verb', () => {
  it('"retener" means to withhold tax, never to hold a document or the tax back', () => {
    // English "hold" was once rendered as "retener", which a Mexican accountant
    // reads as withholding: the default of fees_without_withholding read as
    // "withhold it", next to the option that really withholds. The system never
    // withholds in the first person, and a document or the tax is never the
    // object of "retener".
    const holdSense = [
      /\bretengo\b/i,
      /\bretener(?:lo|la|los|las)\b/i,
      /\bret(?:en|ien|eng)\w*\s+(?:el|la|los|las|esas?|esos?)\s+(?:CFDI|facturas?|impuesto|complementos?)\b/i,
    ];
    const offenders = ES_POLICY.filter(([, text]) => holdSense.some((re) => re.test(text))).map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  it('"acreditar" is kept for the VAT credit, never for a ledger credit to the bank', () => {
    const offenders = ES_POLICY.filter(([, text]) =>
      /\bacredit\w*\s+(?:dos veces\s+)?(?:el|al)\s+banco\b/i.test(text),
    ).map(([key]) => key);
    expect(offenders).toEqual([]);
  });
});

describe('the es panel names account 3200 as the seeded chart does', () => {
  const seed = readFileSync(join(__dirname, '..', '..', 'src', 'database', 'seed.ts'), 'utf8');
  const name3200 = /code: '3200', name: '([^']+)'/.exec(seed)?.[1];

  it('every mention of 3200 by name uses the chart name, and no other name for it survives', () => {
    expect(name3200, 'seed.ts no longer seeds 3200 with a name').toBeTruthy();
    const drift = ES_POLICY.filter(
      ([, text]) =>
        /resultados acumulados/i.test(text) ||
        [...text.matchAll(/«([^»]+)» \(3200\)/g)].some((m) => m[1] !== name3200),
    ).map(([key]) => key);
    expect(drift).toEqual([]);
  });
});

// ---- rep_documento_desconocido says what the code does (#667) ----------

describe('rep_unknown_document says what the code does (#667)', () => {
  // A parked receipt is retried only by a person's run of `rep reconcile`
  // (rep-pendientes.ts has that one caller), `preguntar` reads as `esperar`
  // (rep-linkage.ts tests only for postear_sin_iva), and no node warning is
  // saved until #698, so the panel may promise none of the three.
  const text = (language: 'en' | 'es', segment: string) =>
    (language === 'en' ? EN : ES)[`policy.rep_unknown_document.${segment}` as TranslationKey];
  const changed = ['impact', 'what', 'option.esperar', 'option.preguntar'];

  it('each changed es entry is Spanish, not the extracted English', () => {
    for (const segment of changed) expect(text('es', segment), segment).not.toBe(text('en', segment));
  });

  it('what I do names the review and the person run of rep reconcile, not a link that resolves itself', () => {
    expect(text('en', 'what')).toMatch(/mnemosine rep reconcile/);
    expect(text('es', 'what')).toMatch(/mnemosine rep reconcile/);
    expect(text('en', 'what')).not.toMatch(/resolves itself/);
    expect(text('es', 'what')).not.toMatch(/se resuelve solo/);
  });

  it('the impact names waiting for rep reconcile, and neither asks about the tax nor promises a warning', () => {
    expect(text('en', 'impact')).toMatch(/mnemosine rep reconcile/);
    expect(text('es', 'impact')).toMatch(/mnemosine rep reconcile/);
    expect(text('en', 'impact')).not.toMatch(/asked about|warning/);
    expect(text('es', 'impact')).not.toMatch(/se pregunta|aviso/);
  });

  it('waiting holds the whole payment, the known invoices it pays included', () => {
    expect(text('en', 'option.esperar')).toMatch(/known invoices/);
    expect(text('es', 'option.esperar')).toMatch(/facturas conocidas/);
  });

  it('asking behaves as waiting, is kept for stored answers and asks for no amount', () => {
    expect(text('en', 'option.preguntar')).toMatch(/Wait/);
    expect(text('en', 'option.preguntar')).toMatch(/Kept/);
    expect(text('es', 'option.preguntar')).toMatch(/Esperar/);
    expect(text('es', 'option.preguntar')).toMatch(/conserva/);
    expect(text('en', 'option.preguntar')).not.toMatch(/Ask for the VAT amount/);
    expect(text('es', 'option.preguntar')).not.toMatch(/Preguntar el importe/);
  });
});
