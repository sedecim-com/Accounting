import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DOC_TOPICS } from '../../src/ai/tools/docs-tools.js';
import {
  freshnessProblem, monthsSince, parseFreshnessMaxMonths, readFreshnessMaxMonths, regenerateIndice,
} from '../../scripts/build-niif-indice.js';

// __dirname instead of import.meta.url: the test project compiles as CommonJS,
// where import.meta is a syntax error. Same directory either way, and it is what
// src/ai/tools/docs-tools.ts already uses to find this very folder.
const DOCS = path.join(__dirname, '..', '..', 'src', 'ai', 'docs');

interface RegistryEntry {
  code: string;
  title_es: string;
  status: string;
  effective: string;
  topic: string;
  confidence: string;
  sources: string[];
  amendments?: string[];
}

const registry = JSON.parse(fs.readFileSync(path.join(DOCS, 'ifrs-registry.json'), 'utf-8')) as {
  verified_at: string;
  verification: string;
  scope: string;
  standards: RegistryEntry[];
};

describe('ifrs-registry.json — la fuente de verdad del corpus NIIF', () => {
  it('has a parseable verification date and a declared scope', () => {
    expect(registry.verified_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(registry.verified_at))).toBe(false);
    expect(registry.scope).toContain('ISSB');
  });

  it('every entry is complete and points to a registered, existing doc topic', () => {
    expect(registry.standards.length).toBeGreaterThanOrEqual(70);
    for (const s of registry.standards) {
      expect(s.code, s.code).toBeTruthy();
      expect(['vigente', 'sustituida_pendiente', 'futura', 'derogada']).toContain(s.status);
      expect(s.effective, s.code).toBeTruthy();
      expect(Object.keys(DOC_TOPICS), `${s.code} → topic ${s.topic}`).toContain(s.topic);
      expect(fs.existsSync(path.join(DOCS, `${s.topic}.md`)), `${s.topic}.md`).toBe(true);
      expect(s.sources.length, `${s.code} sin fuentes`).toBeGreaterThan(0);
    }
  });

  it('covers the corpus backbone (spot checks)', () => {
    const codes = registry.standards.map((s) => s.code);
    for (const must of [
      'NIIF 9 / IFRS 9', 'NIIF 15 / IFRS 15', 'NIIF 16 / IFRS 16', 'NIIF 18 / IFRS 18',
      'NIIF 20 / IFRS 20', 'NIC 12 / IAS 12', 'NIC 21 / IAS 21', 'CINIIF 23 / IFRIC 23',
      'NIIF para las PyMEs (3a ed.)',
    ]) {
      expect(codes, must).toContain(must);
    }
    // IAS 1 must carry its replacement marker (IFRS 18, 2027)
    const ias1 = registry.standards.find((s) => s.code === 'NIC 1 / IAS 1');
    expect(ias1?.status).toBe('sustituida_pendiente');
  });

  it('the 2026 agenda-decision updates are reflected on the affected cards, backed by official sources', () => {
    const card = (code: string) => registry.standards.find((s) => s.code === code);
    const official = (code: string) =>
      (card(code)?.sources ?? []).filter((u: string) => u.startsWith('https://www.ifrs.org/'));
    const affected = [
      'NIIF 18 / IFRS 18',
      'NIC 7 / IAS 7',
      'NIIF 9 / IFRS 9',
      'NIC 12 / IAS 12',
      'NIIF 20 / IFRS 20',
      'AD: Depósitos a la vista con restricciones de uso (IAS 7)',
    ];
    for (const code of affected) {
      expect(card(code), code).toBeDefined();
      expect(official(code).length, code).toBeGreaterThanOrEqual(1);
    }
    // NIIF 20 left its single weak listing source behind and is now high confidence.
    expect(card('NIIF 20 / IFRS 20')?.confidence).toBe('high');
    expect(card('NIIF 20 / IFRS 20')?.sources).not.toContain('https://www.ifrs.org/news-and-events/news/2026/05/');
    // The Vol. 14 compilation (May 2026) is cited by every card it touches.
    const vol14 = 'https://www.ifrs.org/news-and-events/news/2026/05/compilation-of-agenda-decisions-volume-14-published/';
    for (const code of ['NIIF 18 / IFRS 18', 'NIC 7 / IAS 7', 'NIIF 9 / IFRS 9', affected[5]!]) {
      expect(card(code)?.sources, code).toContain(vol14);
    }
    // The IFRS 18 / IAS 12 substitute-tax project is cited by both cards.
    const taxProject =
      'https://www.ifrs.org/projects/work-plan/presentation-taxes-other-changes-not-income-taxes-scope-ias-12-ifrs-18/';
    for (const code of ['NIIF 18 / IFRS 18', 'NIC 12 / IAS 12']) {
      expect(card(code)?.sources, code).toContain(taxProject);
    }
    // The new amendments entries are counted, not matched by prose.
    const amendmentCount = (code: string) => card(code)?.amendments?.length ?? 0;
    expect(amendmentCount('NIIF 18 / IFRS 18')).toBeGreaterThanOrEqual(5);
    expect(amendmentCount('NIC 7 / IAS 7')).toBeGreaterThanOrEqual(5);
    expect(amendmentCount('NIIF 9 / IFRS 9')).toBeGreaterThanOrEqual(6);
    expect(amendmentCount('NIC 12 / IAS 12')).toBeGreaterThanOrEqual(6);
    // The IAS 7 withdrawal of the reverse-factoring decision is sourced to the July 2026 IASB Update.
    expect(card('NIC 7 / IAS 7')?.sources).toContain(
      'https://www.ifrs.org/news-and-events/updates/iasb/2026/iasb-update-july-2026/',
    );
  });

  it('niif-indice.md is in sync with the registry (regenerating changes nothing)', () => {
    const { changed } = regenerateIndice();
    expect(changed, 'corre: npx tsx scripts/build-niif-indice.ts').toBe(false);
  });

  it('every niif-* doc topic registered in DOC_TOPICS has a file with real content', () => {
    const niifTopics = Object.keys(DOC_TOPICS).filter((t) => t.startsWith('niif-'));
    expect(niifTopics.length).toBe(10);
    for (const topic of niifTopics) {
      const file = path.join(DOCS, `${topic}.md`);
      expect(fs.existsSync(file), file).toBe(true);
      const content = fs.readFileSync(file, 'utf-8');
      expect(content.length, `${topic}.md muy corto`).toBeGreaterThan(1500);
      expect(content.startsWith('# NIIF'), `${topic}.md sin título NIIF`).toBe(true);
    }
  });
});

// An official page on every card (MNE-001-367, #133; acceptance amended by its
// /confirmar of 2026-11-15). What counts as official depends on the kind of card.
// The bare list-of-standards/ index counts for no card, and the cinif.org.mx
// homepage counts for no NIF card; nor do the ifrs.org homepage and the CINIF
// pages behind a sign-up screen. The cards' pages come from table §8.1 of
// docs/investigacion/2026-09-06-normas-y-motores/normas/ifrs-nif-delta.md (read at the
// commit docs/historical-documents.md names), where
// each one answered HTTP 200 on 2026-09-06.
const IFRS_HOST = 'www.ifrs.org';
const STANDARDS_INDEX = '/issued-standards/list-of-standards/';
const SMES_PAGE = 'https://www.ifrs.org/issued-standards/ifrs-for-smes/';
const CINIF_HOSTS = ['www.cinif.org.mx', 'cinif.org.mx'];
/**
 * cinif.org.mx paths that hold no document: the homepage under both of its
 * paths, the sign-in screen itself, and the pages that send a reader without an
 * account there (report §1 and §8.2; on 2026-11-24 each answered HTTP 302 to
 * usuario_login.php?info=DENIED, MNE-001-365), so that reader sees no standard.
 */
const CINIF_NOT_DOCUMENTS = [
  '/',
  '/index.php',
  '/usuario_login.php',
  '/normatividad_listadonormas.php',
  '/normatividad_plandetrabajo.php',
  '/exclusivo_mejoras.php',
  '/exclusivo_orientacion.php',
];

interface OfficialRule {
  /** What the card is missing, as the failure names it. */
  readonly needs: string;
  readonly accepts: (url: string) => boolean;
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * The card's own page under list-of-standards/. `slugStart` is `ias-10-` for a
 * numbered standard, whose slug goes on with at least one word of its title, or
 * `conceptual-framework/` for a page with a fixed slug. A slug is lowercase words
 * joined by single hyphens, so neither the bare index nor the bare prefix
 * (`ias-10-/`) matches.
 */
function ownStandardPage(slugStart: string): OfficialRule {
  const base = `https://${IFRS_HOST}${STANDARDS_INDEX}`;
  return {
    needs: slugStart.endsWith('/') ? base + slugStart : `${base}${slugStart}…/`,
    accepts: (url) => {
      const u = parseUrl(url);
      if (u?.protocol !== 'https:' || u.hostname !== IFRS_HOST) return false;
      if (!u.pathname.startsWith(STANDARDS_INDEX)) return false;
      const slug = u.pathname.slice(STANDARDS_INDEX.length);
      return /^[a-z0-9]+(?:-[a-z0-9]+)*\/$/.test(slug) && slug.startsWith(slugStart);
    },
  };
}

const SMES_RULE: OfficialRule = { needs: SMES_PAGE, accepts: (url) => url === SMES_PAGE };

const IFRS_SOURCE: OfficialRule = {
  needs: 'a source on www.ifrs.org other than its homepage or the bare list-of-standards/ index',
  accepts: (url) => {
    const u = parseUrl(url);
    if (u?.protocol !== 'https:' || u.hostname !== IFRS_HOST) return false;
    const pathname = `${u.pathname.replace(/\/+$/, '')}/`;
    return pathname !== '/' && pathname !== STANDARDS_INDEX;
  },
};

const CINIF_DOCUMENT: OfficialRule = {
  needs: 'a document on www.cinif.org.mx, not its homepage nor a page behind its sign-up screen',
  accepts: (url) => {
    const u = parseUrl(url);
    if (u?.protocol !== 'https:' || !CINIF_HOSTS.includes(u.hostname)) return false;
    const pathname = u.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    return !CINIF_NOT_DOCUMENTS.includes(pathname);
  },
};

/** Cards whose page has a fixed slug instead of one derived from a number. */
const FIXED_SLUGS: Record<string, string> = {
  'Marco Conceptual / Conceptual Framework': 'conceptual-framework/',
  'IFRS Practice Statement 1': 'management-commentary-practice-statement/',
  'IFRS Practice Statement 2': 'materiality-practice-statement/',
  // NOTE: MAPA is a NIF-IFRS map, not a standard. It is held to the IFRS 18 page
  // it cites, by the ifrs.org rule and not the NIF one, because its only CINIF
  // source is the homepage and its rewrite belongs to another task.
  'MAPA NIF-IFRS': 'ifrs-18-',
};

/** The rule for a card, by what its code says it is; undefined for an unknown kind. */
function officialRule(code: string): OfficialRule | undefined {
  const numbered = /^(?:NIC|NIIF|CINIIF|SIC) \d+ \/ (IAS|IFRS|IFRIC|SIC)[ -](\d+)$/.exec(code);
  if (numbered) return ownStandardPage(`${numbered[1]!.toLowerCase()}-${numbered[2]!}-`);
  const fixedSlug = FIXED_SLUGS[code];
  if (fixedSlug) return ownStandardPage(fixedSlug);
  if (code.startsWith('NIIF para las PyMEs')) return SMES_RULE;
  if (code.startsWith('AD: ')) return IFRS_SOURCE;
  if (/^(?:NIF [A-E]-\d+|ONIF \d+|SUPLETORIEDAD)$/.test(code)) return CINIF_DOCUMENT;
  return undefined;
}

/**
 * Cards that cannot meet the rule of their kind today, each with its reason
 * (#133, answer 3 of 2026-11-15). An exemption that stops being needed fails
 * the test below, so it gets removed instead of hiding a card.
 */
const EXEMPT: Record<string, string> = {
  'NIIF 20 / IFRS 20':
    'ifrs.org has no list-of-standards page for it (the report records 404s); its four sources are ifrs.org pages',
  'ONIF 7': "its text is only in CINIF's paid section, so there is no open cinif.org.mx document to cite",
  SUPLETORIEDAD:
    "its only cinif.org.mx source is the homepage (its other four are secondary) and the standard sits in CINIF's paid book",
};

describe('an official page on every card (MNE-001-367)', () => {
  it('every card cites the official page its kind calls for', () => {
    const missing: string[] = [];
    for (const s of registry.standards) {
      if (s.code in EXEMPT) continue;
      const rule = officialRule(s.code);
      if (!rule) missing.push(`${s.code}: no rule for this kind of card`);
      else if (!s.sources.some(rule.accepts)) missing.push(`${s.code}: needs ${rule.needs}`);
    }
    expect(missing, `${missing.length} cards without their official page`).toEqual([]);
  });

  it('the bare list-of-standards index, both homepages and the CINIF pages behind sign-up count for no card', () => {
    const notOfficial = [
      'https://www.ifrs.org/issued-standards/list-of-standards/',
      'https://www.ifrs.org/issued-standards/list-of-standards',
      'https://www.ifrs.org/',
      'https://www.ifrs.org',
      'https://www.cinif.org.mx/',
      'https://www.cinif.org.mx',
      'https://www.cinif.org.mx/index.php',
      'https://www.cinif.org.mx/normatividad_listadonormas.php',
      'https://www.cinif.org.mx/normatividad_plandetrabajo.php',
    ];
    for (const s of registry.standards) {
      const rule = officialRule(s.code);
      expect(rule, s.code).toBeDefined();
      for (const url of notOfficial) expect(rule?.accepts(url), `${s.code} ← ${url}`).toBe(false);
    }
  });

  it("a standard's page has words after its number, and the number is the card's own", () => {
    // Not in the list above: the AD rule takes any other ifrs.org page, these included.
    const page = (slug: string) => `https://${IFRS_HOST}${STANDARDS_INDEX}${slug}/`;
    const accepts = (code: string, slug: string) => officialRule(code)?.accepts(page(slug));
    expect(accepts('NIC 10 / IAS 10', 'ias-10-events-after-the-reporting-period')).toBe(true);
    expect(accepts('NIC 10 / IAS 10', 'ias-10-'), 'the bare prefix').toBe(false);
    expect(accepts('NIC 10 / IAS 10', 'ias-10'), 'no title').toBe(false);
    expect(accepts('NIC 1 / IAS 1', 'ias-10-events-after-the-reporting-period'), "IAS 10's page").toBe(false);
    expect(accepts('MAPA NIF-IFRS', 'ifrs-18-'), 'the bare prefix').toBe(false);
  });

  it('each exemption names a real card that still lacks its official page', () => {
    for (const [code, reason] of Object.entries(EXEMPT)) {
      const card = registry.standards.find((s) => s.code === code);
      expect(card, `${code} is not in the registry`).toBeDefined();
      expect(reason.length, code).toBeGreaterThan(30);
      const rule = officialRule(code);
      expect(rule, code).toBeDefined();
      const hasPage = card?.sources.some((url) => rule?.accepts(url) ?? false);
      expect(hasPage, `${code} has its page now: drop the exemption`).toBe(false);
    }
  });
});

// The agenda decisions of Compilation Vol. 14 (MNE-001-368, #133; answer 4 of
// 2026-11-15) and those of the November 2026 IFRIC Update (MNE-001-1385): the
// eight that the June 2026 Update published as tentative are final since the
// addendum to the November Update, which also publishes two new tentative ones.
// Two of the eight conclusions are not the ones June gave (paragraph 66 of IFRS 18
// and the manufacturer-lessor), so a test holds those two sections to the final text.
// The other six kept theirs, and the manual's summary of a tentative text, put back
// under a final heading, would read as final: each of the eight is held to things
// its final text says and that summary did not.
// The titles are the IFRS Foundation's own, copied by hand from the Vol. 14 news
// page and PDF (read on 2026-11-24) and from the June and November 2026 IFRIC
// Updates (read on 2026-12-24).
const VOL14_NEW = [
  'Determining and Accounting for Transaction Costs (IFRS 9)',
  'Embedded Prepayment Option (IFRS 9)',
  'Economic Benefits from Use of a Battery under an Offtake Arrangement (IFRS 16)',
  'Assessment of a Specified Main Business Activity for the Purposes of the Separate Financial Statements of a Parent (IFRS 18)',
  'Classification of a Foreign Exchange Difference from an Intragroup Monetary Liability (or Asset) (IFRS 18)',
  'Classification of Gains and Losses on a Derivative Managing a Foreign Currency Exposure (IFRS 18)',
  'Scope of the Requirement to Disclose Expenses by Nature (IFRS 18)',
  'Fair Presentation and Compliance with IFRS Accounting Standards (IAS 1)',
];
const VOL14_UPDATED = [
  'Disclosure of Revenues and Expenses for Reportable Segments (IFRS 8)',
  'Physical Settlement of Contracts to Buy or Sell a Non-financial Item (IFRS 9)',
  'Normal operating cycle (IAS 1)',
  'Demand Deposits with Restrictions on Use arising from a Contract with a Third Party (IAS 7)',
  'Disclosure of Changes in Liabilities Arising from Financing Activities (IAS 7)',
  'Subsequent Expenditure on Biological Assets (IAS 41)',
];
/**
 * The eight decisions the June 2026 Update published as tentative. For each one:
 * the Agenda Paper of the November 2026 meeting that finalised it; the one of the
 * June meeting (the papers were renumbered: Public Communications was Paper 3 in
 * June and is Paper 9 in November); and two things its section says from the final
 * text that the manual's summary of the tentative text did not say. The comment
 * over each pair gives the words of the addendum they stand for.
 */
interface FinalInNovember2026 {
  paper: string;
  junePaper: string;
  fromTheFinalText: [string | RegExp, string | RegExp];
}
const FINAL_IN_NOVEMBER_2026: Record<string, FinalInNovember2026> = {
  'Management-defined Performance Measures—Hypothetical Income and Expenses (IFRS 18)': {
    paper: 'Agenda Papers 2–2B',
    junePaper: 'Agenda Paper 2',
    // «A performance measure is a management-defined performance measure only if it meets all the criteria in
    // paragraph 117»; «Paragraphs 121–125 and the related application guidance in paragraphs B132–B142».
    fromTheFinalText: [/si cumple todos los criterios del párr\. 117/, 'B132–B142'],
  },
  'Management-defined Performance Measures—Public Communications (IFRS 18)': {
    paper: 'Agenda Paper 9',
    junePaper: 'Agenda Paper 3',
    // «a private entity … with a small number of identifiable shareholders or potential investors»; «In paragraph BC335».
    fromTheFinalText: [/número reducido de accionistas o posibles inversionistas identificables/, 'BC335'],
  },
  'Classification of Income and Expenses from Cash and Cash Equivalents (IFRS 18)': {
    paper: 'Agenda Paper 7',
    junePaper: 'Agenda Paper 4A',
    // «regardless of whether the entity has another specified main business activity or any other business activity»;
    // «the requirements in paragraphs 56(b) and 57 of IFRS 18 … are not applicable to the entity».
    fromTheFinalText: ['cualquier otra actividad de negocio', /no le son aplicables los párr\. 56\(b\) y 57/],
  },
  'Classification of Income and Expenses when an Entity Has a Main Business Activity of Providing Financing to Customers (IFRS 18)': {
    paper: 'Agenda Paper 8',
    junePaper: 'Agenda Paper 4B',
    // «to classify income and expenses from ‘all such liabilities’ in the operating category»; «the expected benefits of a
    // standard-setting project to clarify the application of paragraph 66 of IFRS 18 would not outweigh the costs».
    fromTheFinalText: ['«all such liabilities»', /los beneficios de aclarar el párr\. 66 no superarían sus costos/],
  },
  'Control Assessment for a Single-investor Fund (IFRS 10)': {
    paper: 'Agenda Paper 10',
    junePaper: 'Agenda Paper 5',
    // «all three elements of control set out in paragraph 7 of IFRS 10»; «paragraphs B58–B59 require».
    fromTheFinalText: [/los tres elementos del párr\. 7/, 'B58–B59'],
  },
  'Assessment of Specified Main Business Activities for a Manufacturer-Lessor (IFRS 18)': {
    paper: 'Agenda Paper 4',
    junePaper: 'Agenda Paper 6',
    // «the entity’s business as described in the fact pattern»; «those examples are illustrative; they are not an
    // exhaustive list».
    fromTheFinalText: [/su negocio tal como se describe/, /ilustrativos, no una lista exhaustiva/],
  },
  'Labels of Subtotals (IFRS 18)': {
    paper: 'Agenda Paper 6',
    junePaper: 'Agenda Paper 7A',
    // «paragraph B134(a) requires an entity to»; a label used «only for a subtotal that excludes from operating profit
    // all expenses identified by the entity as non-recurring».
    fromTheFinalText: ['B134(a)', /todos los gastos que la entidad identificó como no recurrentes/],
  },
  'Presentation of Operating Expenses (IFRS 18)': {
    paper: 'Agenda Paper 5',
    junePaper: 'Agenda Paper 7B',
    // «it is not required to include all expenses of that nature in function line items»; «Paragraphs 78–85 and B80–B85».
    fromTheFinalText: [/no está obligada a incluir en partidas por función todos los gastos de esa naturaleza/, 'B80–B85'],
  },
};
/**
 * The two tentative decisions of the November 2026 Update, each with what its
 * tentative conclusion says and the paragraphs the question turns on.
 */
const NOVEMBER_2026_TENTATIVE: Record<string, [string | RegExp, string | RegExp]> = {
  // «is similar to gross profit and is, therefore, not a management-defined performance measure»; «paragraph B123».
  'Management-defined Performance Measures—Gross Profit Measures (IFRS 18)': [
    /es similar a la utilidad bruta y, por tanto, no es una medida de desempeño definida por la administración/,
    'párr. B123',
  ],
  // «the matter described in the request does not have widespread effect»; «applying paragraphs 12–13 of IAS 28».
  'Reduction of an Interest in an Associate using a Price Return Swap (IAS 28)': [
    /no tiene efecto generalizado/,
    'párr. 12–13 de la NIC 28',
  ],
};
const IFRIC_UPDATE_JUNE_2026 = 'https://www.ifrs.org/news-and-events/updates/ifric/2026/ifric-update-june-2026/';
const IFRIC_UPDATE_NOVEMBER_2026 =
  'https://www.ifrs.org/news-and-events/updates/ifric/2026/ifric-update-november-2026/';
const AGENDA_DECISION_DOCS = 'https://www.ifrs.org/content/dam/ifrs/supporting-implementation/agenda-decisions/';
/**
 * A text that still counts the June 2026 decisions as tentative, in the three
 * wordings develop had on 2026-12-24: one in English (the topic summary) and two
 * in Spanish (the manuals, the registry and the wiki).
 */
const JUNE_2026_STILL_TENTATIVE =
  /\b(?:8|ocho|siete) (?:decisiones )?tentativ[ae]s?(?: ones)? (?:of|de|en el IFRIC Update de) (?:June|junio|jun-)/i;

/** The `## ` sections of a manual, each with its heading and its body. */
function sections(markdown: string): { heading: string; body: string }[] {
  return markdown
    .split(/^(?=## )/m)
    .filter((chunk) => chunk.startsWith('## '))
    .map((chunk) => ({ heading: chunk.slice(0, chunk.indexOf('\n')), body: chunk }));
}

describe('agenda decisions: Vol. 14 (MNE-001-368) and the November 2026 IFRIC Update (MNE-001-1385)', () => {
  const doc = fs.readFileSync(path.join(DOCS, 'niif-interpretaciones.md'), 'utf-8');
  const all = sections(doc);
  const holding = (title: string) => all.filter((s) => s.body.includes(`*${title}*`));
  const guide = all.find((s) => s.heading.startsWith('## Decisiones de agenda de 2026'))?.body ?? '';
  const FINAL_STATUS = /\*\*Estado \(leído el (\d{4}-\d{2}-\d{2})\):\*\* concluida[^\n]*«[^»]+»/;

  it('the 14 decisions of Vol. 14 each have one final section, sourced to ifrs.org, with the status read that day', () => {
    for (const title of [...VOL14_NEW, ...VOL14_UPDATED]) {
      const found = holding(title);
      expect(found.length, title).toBe(1);
      const { heading, body } = found[0]!;
      expect(heading, title).toMatch(/^## AD — /);
      expect(body, `${title}: its decision document on ifrs.org`).toContain(AGENDA_DECISION_DOCS);
      expect(body, `${title}: the status in the source's own words, with the day it was read`).toMatch(FINAL_STATUS);
      expect(body, title).not.toContain('no definitiva');
    }
  });

  it('the 8 decisions that were tentative in June 2026 each have one final section, from the addendum to the November 2026 IFRIC Update', () => {
    for (const [title, { paper, junePaper, fromTheFinalText }] of Object.entries(FINAL_IN_NOVEMBER_2026)) {
      const found = holding(title);
      expect(found.length, title).toBe(1);
      const { heading, body } = found[0]!;
      expect(heading, title).toMatch(/^## AD — /);
      const readOn = FINAL_STATUS.exec(body)?.[1];
      expect(readOn, `${title}: «concluida», the day it was read and the source's own words`).toBeDefined();
      // The addendum heads each one «Published in December 2026»: read earlier, it was not final yet.
      expect(readOn! >= '2026-12-01', `${title}: read on ${readOn}, before the addendum`).toBe(true);
      expect(body, title).not.toContain('no definitiva');
      expect(body, `${title}: a final section has no conclusion labelled tentative`).not.toMatch(/^Conclusión tentativa:/m);
      for (const said of fromTheFinalText) expect(body, `${title}: what its final text says`).toMatch(said);
      expect(body, `${title}: its decision document on ifrs.org`).toContain(AGENDA_DECISION_DOCS);
      expect(body, `${title}: the Update that finalised it`).toContain(IFRIC_UPDATE_NOVEMBER_2026);
      expect(body, `${title}: the Update where it was tentative`).toContain(IFRIC_UPDATE_JUNE_2026);
      // The line under the heading names the paper of the November meeting, then the June Update as its tentative
      // version, with the paper of that meeting.
      const titleLine = body.split('\n').find((line) => line.startsWith(`*${title}*`)) ?? '';
      expect(titleLine, title).toContain(`IFRIC Update de noviembre de 2026, ${paper} ·`);
      expect(titleLine, title).toMatch(/versión tentativa[^·]*IFRIC Update de junio de 2026/);
      expect(titleLine, `${title}: the paper of the June meeting`).toContain(`IFRIC Update de junio de 2026 (${junePaper}).`);
    }
  });

  it('where the final text changed the tentative conclusion, the section gives the final one and says what June said', () => {
    // Paragraph 66 of IFRS 18: one required reading in June; in the addendum, «two reasonable readings» and an IAS 8 policy.
    const financing = holding(
      'Classification of Income and Expenses when an Entity Has a Main Business Activity of Providing Financing to Customers (IFRS 18)'
    )[0]?.body ?? '';
    expect(financing).toMatch(/dos lecturas razonables/);
    expect(financing).toMatch(/NIC 8, párr\. 13/);
    expect(financing).toMatch(/tentativo de junio/);
    // The manufacturer-lessor: «it is likely» under paragraph B34 in June; «could reasonably conclude» under B33–B35 in the addendum.
    const lessor = holding('Assessment of Specified Main Business Activities for a Manufacturer-Lessor (IFRS 18)')[0]?.body ?? '';
    expect(lessor).toContain('«could reasonably conclude»');
    expect(lessor).toMatch(/párr\. B33–B35/);
    expect(lessor).toMatch(/tentativo de junio/);
  });

  it('the 2 tentative decisions of November 2026 each say «tentativa, no definitiva», with the deadline in the words of that IFRIC Update', () => {
    for (const [title, saidTentatively] of Object.entries(NOVEMBER_2026_TENTATIVE)) {
      const found = holding(title);
      expect(found.length, title).toBe(1);
      const { heading, body } = found[0]!;
      expect(heading, title).toMatch(/^## AD tentativa — /);
      expect(body, title).toMatch(/\*\*Estado \(leído el \d{4}-\d{2}-\d{2}\):\*\* tentativa, no definitiva\./);
      expect(body, `${title}: the deadline, in the source's own words`).toContain('«Open for comment until 2 February 2027»');
      expect(body, title).toContain(IFRIC_UPDATE_NOVEMBER_2026);
      const conclusion = body.split('\n').find((line) => line.startsWith('Conclusión tentativa: ')) ?? '';
      expect(conclusion, `${title}: its conclusion, said to be tentative`).not.toBe('');
      for (const said of saidTentatively) expect(conclusion, `${title}: what its tentative text says`).toMatch(said);
    }
  });

  it('the manual counts its decisions: no section is left over, and the intro and the reading guide count what there is', () => {
    const final = all.filter((s) => s.heading.startsWith('## AD — '));
    const tentative = all.filter((s) => s.heading.startsWith('## AD tentativa — '));
    // 2 older decisions (crypto-assets 2019, SaaS 2021), the 14 of Vol. 14 and the 8 of the November 2026 addendum.
    const finalInNovember = Object.keys(FINAL_IN_NOVEMBER_2026).length;
    expect(final.length).toBe(2 + VOL14_NEW.length + VOL14_UPDATED.length + finalInNovember);
    expect(tentative.length).toBe(Object.keys(NOVEMBER_2026_TENTATIVE).length);
    const intro = doc.slice(0, doc.indexOf('\n## '));
    expect(intro).not.toMatch(/tres decisiones de agenda/);
    for (const [where, text] of [['the intro', intro], ['the reading guide', guide]] as const) {
      expect(text, where).toMatch(/las catorce/);
      expect(text, where).toMatch(/las ocho concluidas en la adenda de la IFRIC Update de noviembre de 2026/);
      expect(text, where).toMatch(/las dos tentativas de (esa|la) (IFRIC )?Update/);
    }
    // What the guide said on 2026-11-24, before the November Update existed.
    expect(doc).not.toContain('ninguna de las ocho');
  });

  it('the reading guide says what the addendum expects of an entity once a decision is final: sufficient time, a timely change and, if material, its disclosure', () => {
    // The preamble of the addendum: an entity «would be entitled to sufficient time» to determine whether it needs
    // to change an accounting policy and to implement the change, how much being «a matter of judgement»;
    // «Nonetheless an entity would be expected to implement any change on a timely basis and, if material,
    // consider whether disclosure related to the change is required by IFRS Accounting Standards».
    const concluded = guide.split('\n').find((line) => line.startsWith('- **Concluida:**')) ?? '';
    expect(concluded, 'sufficient time').toMatch(/tiempo suficiente/);
    expect(concluded, 'a matter of judgement').toMatch(/cuestión de juicio/);
    expect(concluded, 'on a timely basis').toContain('«on a timely basis»');
    expect(concluded, 'disclosure of a material change').toMatch(/si el cambio es material[^.]*revelar/);
    expect(concluded, 'where it says so').toMatch(/adenda de la IFRIC Update de noviembre de 2026/);
  });

  it('nothing in the corpus, its topic summary or the wiki still counts the June 2026 decisions as tentative', () => {
    const wiki = path.join(DOCS, '..', '..', '..', 'docs', 'wiki', 'Normas-contables.md');
    const texts: [string, string][] = [
      ['DOC_TOPICS[niif-interpretaciones]', DOC_TOPICS['niif-interpretaciones']],
      ['docs/wiki/Normas-contables.md', fs.readFileSync(wiki, 'utf-8')],
      ...fs
        .readdirSync(DOCS)
        .filter((f) => /\.(md|json)$/.test(f))
        .map((f): [string, string] => [f, fs.readFileSync(path.join(DOCS, f), 'utf-8')]),
    ];
    const stale = texts.flatMap(([name, text]) =>
      text.split('\n').flatMap((line, i) => (JUNE_2026_STILL_TENTATIVE.test(line) ? [`${name}:${i + 1}`] : []))
    );
    expect(stale).toEqual([]);
    // Each place that named them says where they stand now.
    expect(DOC_TOPICS['niif-interpretaciones']).toMatch(/the 8 concluded in the addendum to the November 2026 IFRIC Update/);
    expect(DOC_TOPICS['niif-interpretaciones']).toMatch(/2 tentative ones/);
    expect(registry.verification).toMatch(/MNE-001-1385[^.]*concluidas[^.]*noviembre de 2026/);
    const ifrs18 = registry.standards.find((s) => s.code === 'NIIF 18 / IFRS 18');
    expect(ifrs18?.amendments?.some((a) => /siete[^.]*concluidas[^.]*noviembre de 2026/.test(a))).toBe(true);
    const presentation = fs.readFileSync(path.join(DOCS, 'niif-marco-presentacion.md'), 'utf-8');
    expect(presentation).toMatch(/siete[^.\n]*concluidas[^.\n]*noviembre de 2026/);
    expect(fs.readFileSync(wiki, 'utf-8')).toMatch(/MNE-001-1385[^.\n]*concluidas[^.\n]*noviembre de 2026/);
  });
});

describe('freshness of the normative corpus (docs/PROCESS.md)', () => {
  it('PROCESS.md declares N as a positive whole number of months', () => {
    // Throws when the line is missing or malformed: there is no default N.
    const maxMonths = readFreshnessMaxMonths();
    expect(Number.isInteger(maxMonths) && maxMonths > 0).toBe(true);
  });

  it('reads N from exactly one FRESHNESS_MAX_MONTHS line, and anything else is an error', () => {
    expect(parseFreshnessMaxMonths('## Frescura\n\nFRESHNESS_MAX_MONTHS: 6\n')).toBe(6);
    expect(parseFreshnessMaxMonths('FRESHNESS_MAX_MONTHS:12')).toBe(12);
    const invalid = ['', '- **Plazo máximo (N): 6 meses.**', 'see `FRESHNESS_MAX_MONTHS: 6`', 'FRESHNESS_MAX_MONTHS: 0',
      'FRESHNESS_MAX_MONTHS: -6', 'FRESHNESS_MAX_MONTHS: 6.5', 'FRESHNESS_MAX_MONTHS: 6\nFRESHNESS_MAX_MONTHS: 12'];
    for (const text of invalid) expect(() => parseFreshnessMaxMonths(text), JSON.stringify(text)).toThrow(/FRESHNESS_MAX_MONTHS/);
  });

  it('counts whole months from verified_at', () => {
    const now = new Date('2026-09-30T12:00:00Z');
    expect(monthsSince('2026-09-30', now)).toBe(0);
    expect(monthsSince('2026-03-30', now)).toBe(6);
    expect(monthsSince('2026-03-31', now)).toBe(5);
    expect(monthsSince('2025-09-30', now)).toBe(12);
  });

  it('the guard fails at N+1 months, passes at N, and rejects a future or malformed date', () => {
    const now = new Date('2026-09-30T12:00:00Z');
    expect(freshnessProblem('2026-03-30', now, 6)).toBeNull(); // exactly N
    expect(freshnessProblem('2026-02-28', now, 6)).toMatch(/7 months old; max 6/); // N+1
    expect(freshnessProblem('2026-10-01', now, 6)).toMatch(/future/);
    expect(freshnessProblem('2026-9-1', now, 6)).toMatch(/not a YYYY-MM-DD/);
    expect(freshnessProblem('2026-13-45', now, 6)).toMatch(/not a YYYY-MM-DD/);
    expect(freshnessProblem('2026-02-29', now, 6)).toMatch(/not a YYYY-MM-DD/); // 2026 has no 29 February
  });

  // Goes red on its own: for verified_at 2026-09-06 and N = 6 on 2027-04-06 (UTC),
  // the date scripts/corpus-renewal.ts prints (on 2027-03-06, exactly six months
  // old, it still passes). Renew as docs/RUNBOOK.md says, then bump the date.
  it('verified_at is no older than N months (renew the corpus, then bump the date)', () => {
    expect(freshnessProblem(registry.verified_at, new Date(), readFreshnessMaxMonths())).toBeNull();
  });

  it('indexes the new NIF A-2 and ONIF 7 (MNE-001-078)', () => {
    const indexDoc = fs.readFileSync(path.join(DOCS, 'niif-indice.md'), 'utf-8');
    for (const code of ['NIF A-2', 'ONIF 7']) {
      expect(registry.standards.map((s) => s.code), code).toContain(code);
      expect(indexDoc, code).toContain(`| ${code} |`);
    }
    const frameworkDoc = fs.readFileSync(path.join(DOCS, 'nif-marco.md'), 'utf-8');
    expect(frameworkDoc).toContain('Incertidumbres sobre negocio en marcha');
  });
});

// ============================================================
// THE CINIF CHANGES OF 2026-2028 IN THE NIF MANUALS (MNE-001-365, #133)
//
// Plan of 14 Nov 2026 on #133, task 3: nif-registro.md and
// niif-marco-presentacion.md name the Mejoras a las NIF 2026 (B-11, C-10,
// C-13), the Mejoras 2027 project (B-7, D-1, D-4) and the B-4/B-6 changes of
// 2028, each with its effective date and a cinif.org.mx document; the B-3
// «PENDIENTE DE VERIFICAR» is closed from the B-3 project; and the corpus says
// that a CINIF page behind its sign-in screen is not an open source.
// ============================================================

/** A manual cut into items: a bullet with its indented lines, or a paragraph. */
function manualItems(file: string): string[] {
  const items: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length) items.push(current.join(' '));
    current = [];
  };
  for (const line of fs.readFileSync(path.join(DOCS, file), 'utf-8').split('\n')) {
    if (line.trim() === '' || /^(- |#|\*\*)/.test(line)) flush();
    if (line.trim() !== '') current.push(line.trim());
  }
  flush();
  return items;
}

function urlsIn(text: string): string[] {
  return (text.match(/https:\/\/[^\s()«»]+/g) ?? []).map((url) => url.replace(/[.,;:]+$/, ''));
}

/** «B-1» must not match «B-11», nor «D-1» match «D-10». */
const namesNif = (text: string, code: string) => new RegExp(`(?<![\\w-])${code}(?!\\d)`).test(text);

const CINIF_CHANGES = [
  {
    group: 'Mejoras a las NIF 2026',
    codes: ['B-11', 'C-10', 'C-13'],
    effective: '1-ene-2026',
    source: 'https://www.cinif.org.mx/uploads/Mejoras_NIF_2026_PROYECTO_AUSCULTACION.pdf',
  },
  {
    group: 'Mejoras a las NIF 2027',
    codes: ['B-7', 'D-1', 'D-4'],
    effective: '1-ene-2027',
    source: 'https://www.cinif.org.mx/uploads/Auscultacion_Mejoras_NIF_2027.pdf',
  },
  {
    group: 'B-4/B-6 2028',
    codes: ['B-4', 'B-6'],
    effective: '1-ene-2028',
    source: 'https://www.cinif.org.mx/uploads/2025-Carta_Invitacion_Auscultacion_B1_B3.pdf',
  },
] as const;

const CHANGE_MANUALS = ['nif-registro.md', 'niif-marco-presentacion.md'] as const;

describe('the CINIF changes of 2026-2028 in the NIF manuals (MNE-001-365)', () => {
  it('leaves no «PENDIENTE DE VERIFICAR» in any manual', () => {
    const open = fs
      .readdirSync(DOCS)
      .filter((f) => f.endsWith('.md'))
      .flatMap((f) =>
        fs
          .readFileSync(path.join(DOCS, f), 'utf-8')
          .split('\n')
          .flatMap((line, i) => (/PENDIENTE DE VERIFICAR/i.test(line) ? [`${f}:${i + 1}`] : []))
      );
    expect(open).toEqual([]);
  });

  it('names each changed NIF with its effective date and its CINIF document, in both manuals', () => {
    const missing: string[] = [];
    for (const manual of CHANGE_MANUALS) {
      const items = manualItems(manual);
      for (const change of CINIF_CHANGES) {
        for (const code of change.codes) {
          const found = items.some(
            (item) => namesNif(item, code) && item.includes(change.effective) && urlsIn(item).includes(change.source)
          );
          if (!found) missing.push(`${manual}: ${change.group} ${code} (${change.effective}, ${change.source})`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('cites only CINIF documents, never a page behind its sign-in screen', () => {
    for (const manual of CHANGE_MANUALS) {
      for (const url of manualItems(manual).flatMap(urlsIn)) {
        if (new URL(url).hostname.endsWith('cinif.org.mx')) expect(CINIF_DOCUMENT.accepts(url), url).toBe(true);
      }
    }
  });

  it('records the Mejoras 2027 as a project in consultation, not as promulgated text', () => {
    for (const manual of CHANGE_MANUALS) {
      const items = manualItems(manual).filter((item) => urlsIn(item).includes(CINIF_CHANGES[1].source));
      expect(items.length, manual).toBeGreaterThan(0);
      for (const item of items) expect(item, manual).toMatch(/proyecto/i);
    }
  });

  it('closes the B-3 point on management-defined measures from the B-3 project', () => {
    const items = manualItems('niif-marco-presentacion.md').filter((item) => /\bMDM\b/.test(item));
    expect(items.length).toBeGreaterThan(0);
    expect(
      items.some(
        (item) =>
          /proyecto/i.test(item) &&
          urlsIn(item).includes('https://www.cinif.org.mx/uploads/NIF_B-3_proyecto_auscultacion.pdf')
      )
    ).toBe(true);
  });

  it('says that the CINIF pages behind its sign-in screen are not an open source', () => {
    const item = manualItems('nif-registro.md').find(
      (i) => i.includes('normatividad_listadonormas.php') && i.includes('normatividad_plandetrabajo.php')
    );
    expect(item).toBeDefined();
    expect(item).toMatch(/no (es|son) fuente abierta/);
    expect(item).toContain('usuario_login.php');
  });
});
