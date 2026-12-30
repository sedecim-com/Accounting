import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// I8b · the init family speaks by key, part 2 (MNE-001-798, #150): the identity,
// users and AI-provider steps print from the catalogue. Under es-MX they are
// Spanish, with their plurals; under the suite's en-US the English is the one
// they printed before, but for a count of 1 (MNE-001-814). The Spanish is written by hand.

const m = vi.hoisted(() => ({ seedAccounting: vi.fn(), createEntity: vi.fn(), fiscalYear: vi.fn() }));
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(), withTransaction: vi.fn(), enterTenant: vi.fn(), currentTenant: vi.fn(),
  withTenant: vi.fn(async (_tenant: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../../src/services/entity/entity-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()), createEntity: m.createEntity,
}));
vi.mock('../../../src/services/accounting/entity-accounting.js', () => ({ ensureEntityAccounting: m.seedAccounting }));
vi.mock('../../../src/services/accounting/fiscal-calendar-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ensureFiscalYear: m.fiscalYear, currentFiscalYearNumber: vi.fn(async () => new Date().getFullYear()),
}));

import { resetLanguage, setLanguage } from '../../../src/i18n/index.js';
import { enterTenant, query, withTenant } from '../../../src/database/connection.js';
import { AccountingError } from '../../../src/utils/errors.js';
import { IdentidadSection } from '../../../src/cli/init/s1-identity.js';
import { cachedEntityLocale, followEntityLanguage } from '../../../src/cli/kernel/entity-context.js';
import { UsuariosSection } from '../../../src/cli/init/s2-users.js';
import { IaSection } from '../../../src/cli/init/s3-ai.js';
import { englishUserStrings } from '../../../scripts/language/lanes/cli-strings.js';

const mockQuery = query as unknown as Mock;

function ctx(o: { text?: (string | null)[]; secrets?: (string | null)[]; confirms?: boolean[]; flags?: object } = {}) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const text = [...(o.text ?? [])];
  const secrets = [...(o.secrets ?? [])];
  const confirms = [...(o.confirms ?? [])];
  return {
    lines, prompts, rl: null, flags: o.flags ?? {},
    print: (l = '') => void lines.push(l),
    askText: async (p: string, d?: string) => (prompts.push(p), text.length ? text.shift()! : (d ?? null)),
    askSecret: async (p: string) => (prompts.push(p), secrets.length ? secrets.shift()! : null),
    confirm: async (p: string, d = true) => (prompts.push(p), confirms.length ? confirms.shift()! : d),
  };
}

const ALFA = { id: 'e1', name: 'Alfa', tax_id: 'AAA010101AAA', tenant_id: 't1' };
/** The existing-entities path: the tenant of the first one is pinned. */
const entities = (rows: object[]) =>
  mockQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes('SELECT id, name, tax_id') ? rows : [] }));

let tmp: string;
const ENV = { ...process.env };
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'init-798-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmp);
  delete process.env.MNEMOSINE_TENANT;
  delete process.env.MNEMOSINE_PROVIDER;
  mockQuery.mockReset();
  m.fiscalYear.mockResolvedValue({ created: false, periods: 1 });
  const unmapped = [{ role: 'bank', code: '102' }];
  m.seedAccounting.mockResolvedValue({ cuentasBaseCreadas: ['1'], accountsCreated: [], rolesMapped: 0, unmapped });
});
afterEach(() => {
  resetLanguage();
  vi.restoreAllMocks();
  process.env = { ...ENV };
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('under es-MX the identity step prints Spanish', () => {
  it('the existing entities, the pinned tenant, the fiscal year and the chart, with their plurals', async () => {
    setLanguage('es');
    entities([ALFA, { ...ALFA, id: 'e2', name: 'Beta' }]);
    const c = ctx({ confirms: [false] });
    await new IdentidadSection({ cwd: tmp, home: tmp }).configure(c);
    expect(c.lines).toContain('  Ya hay 2 entidades:');
    expect(c.prompts).toContain('  ¿Agrego otra entidad?');
    expect(c.lines).toContain(`  ✔ Inquilino fijado en ${path.join(tmp, '.mnemosine', '.env')} (aislamiento RLS activo)`);
    expect(c.lines).toContain(`  ✔ El ejercicio fiscal ${new Date().getFullYear()} ya tiene 1 periodo`);
    expect(c.lines).toContain('  ✔ Se sembró el catálogo de cuentas (1 cuenta)');
    expect(c.lines).toContain('  ⚠ 1 rol sin cuenta en este catálogo:');
    expect(c.lines).toContain('      bank → código esperado 102');
    expect(c.lines).toContain('      Asígnalos con: mnemosine doctor');
  });

  it('the first entity is what the next run starts from: its language is cached (#655)', async () => {
    mockQuery.mockImplementation(async (sql: string) => ({
      rows: sql.includes('is_active = true ORDER BY name') ? [{ id: 'e1', name: 'Synthetic US LLC', incorporation_country: 'US', language: null }] : [],
    }));
    m.createEntity.mockResolvedValue({ tenantId: 't1', entityId: 'e1' });
    followEntityLanguage(() => undefined);
    try {
      await new IdentidadSection({ cwd: tmp, home: tmp }).configure(ctx({ flags: { country: 'USA', rfc: '12-3456789' }, text: ['Synthetic US LLC'] }));
    } finally {
      followEntityLanguage(null);
    }
    expect(cachedEntityLocale(tmp)).toEqual({ tag: 'en-US', label: 'Synthetic US LLC' });
  });

  it('a company is asked the day it was incorporated before its year is created; a person is not (MNE-001-348)', async () => {
    const PROMPT = 'Día en que se constituyó la sociedad, AAAA-MM-DD (Enter: antes de este ejercicio):';
    setLanguage('es');
    mockQuery.mockResolvedValue({ rows: [] });
    m.createEntity.mockReset();
    m.createEntity.mockResolvedValue({ tenantId: 't1', entityId: 'e1' });
    m.fiscalYear.mockResolvedValue({ created: true, periods: 9, calendar: { start: '2026-05-15', months: 8 } });
    const wizard = async (rfc: string, ...text: (string | null)[]) => {
      const c = ctx({ flags: { entity: 'Nueva SA', country: 'MX', rfc }, text });
      await new IdentidadSection({ cwd: tmp, home: tmp }).configure(c);
      return { c, input: m.createEntity.mock.lastCall![0] as { incorporatedOn?: string } };
    };

    const typed = await wizard('SIN260515AB1', '2026-02-30', '2026-05-15');
    expect(typed.c.prompts.filter((p) => p.includes(PROMPT))).toHaveLength(2);
    expect(typed.c.lines).toContain('  "2026-02-30" no es un día del calendario: escribe el día en que se constituyó la sociedad como AAAA-MM-DD. No se escribió nada.');
    expect(typed.input.incorporatedOn).toBe('2026-05-15');
    expect(typed.c.lines).toContain(
      `  ✔ Se creó el ejercicio fiscal ${new Date().getFullYear()} con 8 periodos mensuales desde el 2026-05-15 y el periodo de ajuste de cierre (13)`
    );
    expect(m.createEntity.mock.invocationCallOrder.at(-1)!).toBeLessThan(m.fiscalYear.mock.invocationCallOrder.at(-1)!);

    expect((await wizard('SIN260515AB1', null)).input.incorporatedOn).toBeUndefined();
    const person = await wizard('SIPE800101AB1');
    expect(person.c.prompts.join()).not.toContain(PROMPT);
    expect(person.input.incorporatedOn).toBeUndefined();
  });

  it('a day after the year the step creates is refused and asked again, before anything is written (MNE-001-348)', async () => {
    setLanguage('es');
    mockQuery.mockResolvedValue({ rows: [] });
    const thisYear = new Date().getFullYear();
    const order: string[] = [];
    m.createEntity.mockReset();
    m.createEntity.mockImplementation(async () => (order.push('entity'), { tenantId: 't1', entityId: 'e1' }));
    m.fiscalYear.mockResolvedValue({ created: true, periods: 2, calendar: { start: `${thisYear}-12-31`, months: 1 } });
    for (const [country, rfc] of [['MX', 'SIN260515AB1'], ['USA', '12-3456789']]) {
      order.length = 0;
      const c = ctx({ flags: { entity: 'Nueva SA', country, rfc }, text: [`${thisYear + 1}-01-01`, `${thisYear}-12-31`] });
      const ask = c.askText;
      c.askText = async (p: string) => (order.push('question'), ask(p));
      await new IdentidadSection({ cwd: tmp, home: tmp }).configure(c);
      expect(order).toEqual(['question', 'question', 'entity']);
      expect(m.createEntity.mock.lastCall![0]).toMatchObject({ incorporatedOn: `${thisYear}-12-31` });
      expect(c.lines).toContain(
        `  El ejercicio ${thisYear} termina el ${thisYear}-12-31, antes de que la sociedad se constituyera el ${thisYear + 1}-01-01: nunca tuvo ese ejercicio. No se escribió nada.`
      );
      expect(c.lines).toContain(
        '  Este asistente crea el ejercicio en curso. Una sociedad constituida después se da de alta con mnemosine entity create --incorporated-on, y su primer ejercicio con mnemosine year create.'
      );
    }
  });

  it('the RFC is judged as the entity will keep it: a hyphen or a space does not make a person a company (MNE-001-348)', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    m.createEntity.mockReset();
    m.createEntity.mockResolvedValue({ tenantId: 't1', entityId: 'e1' });
    for (const [rfc, asked, kept] of [['sipe-800101 ab1', 0, 'SIPE800101AB1'], ['sin-260515 ab1', 1, 'SIN260515AB1']] as const) {
      const c = ctx({ flags: { entity: 'Nueva', country: 'MX', rfc } });
      await new IdentidadSection({ cwd: tmp, home: tmp }).configure(c);
      expect(c.prompts.filter((p) => p.includes('incorporated')), rfc).toHaveLength(asked);
      expect(m.createEntity.mock.lastCall![0]).toMatchObject({ taxId: kept });
    }
  });

  it('a year refused for the entity already there pins no tenant, neither in the .env nor in the process (MNE-001-348)', async () => {
    entities([ALFA]);
    const refused = new AccountingError('FISCAL_YEAR_BEFORE_INCORPORATION', 'never had that year');
    m.fiscalYear.mockRejectedValue(refused);
    (enterTenant as unknown as Mock).mockClear();
    await expect(new IdentidadSection({ cwd: tmp, home: tmp }).configure(ctx({ confirms: [false] }))).rejects.toBe(refused);
    // The year was judged under the entity's own tenant, for that call only.
    expect(withTenant).toHaveBeenLastCalledWith('t1', expect.any(Function));
    expect(enterTenant).not.toHaveBeenCalled();
    expect(process.env.MNEMOSINE_TENANT).toBeUndefined();
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('the refusals, the prompts, the checks and the title', async () => {
    setLanguage('es');
    mockQuery.mockResolvedValue({ rows: [] });
    const noName = ctx({ text: [null] });
    await new IdentidadSection({ cwd: tmp, home: tmp }).configure(noName);
    expect(noName.prompts).toEqual(['  Nombre de la entidad legal: ']);
    expect(noName.lines).toEqual(['  Sin un nombre no puedo crear la entidad; la sección queda incompleta.']);
    const noRfc = ctx({ text: ['Nueva SA', null, null] });
    await new IdentidadSection({ cwd: tmp, home: tmp }).configure(noRfc);
    expect(noRfc.prompts).toContain('  País [MX/USA] (MX): ');
    expect(noRfc.lines).toEqual(['  Sin RFC no puedo crear la entidad; la sección queda incompleta.']);

    mockQuery.mockImplementation(async (sql: string) => ({ rows: [{ n: sql.includes('fiscal_periods') ? '0' : '1' }] }));
    const [, closed] = await new IdentidadSection().verify();
    expect(closed.detail).toBe('no hay periodos abiertos: no se puede contabilizar ninguna póliza');
    expect(new IdentidadSection().title).toBe('Identidad fiscal (inquilino, entidad legal, ejercicio fiscal)');
  });

  it('under en-US the English keeps its words, and says «1 period» (MNE-001-814)', async () => {
    entities([ALFA]);
    const c = ctx({ confirms: [false] });
    await new IdentidadSection({ cwd: tmp, home: tmp }).configure(c);
    expect(c.lines).toContain('  There are already 1 entity(ies):');
    expect(c.lines).toContain(`  ✔ Fiscal year ${new Date().getFullYear()} already has 1 period`);
    expect(c.lines).toContain('  ⚠ 1 role(s) without an account in this chart:');
  });
});

describe('under es-MX the users step prints Spanish', () => {
  it('the three verdicts of its check, with their plurals', async () => {
    setLanguage('es');
    const verdict = async (n: string, owners: string) => {
      mockQuery.mockResolvedValue({ rows: [{ n, owners }] });
      return (await new UsuariosSection().verify())[0];
    };
    expect((await verdict('0', '0')).detail).toBe('no hay ningún usuario activo: review/outbox/questions no pueden atribuir');
    expect((await verdict('1', '0')).detail).toBe('1 usuario, pero ninguno con el rol owner');
    const many = await verdict('3', '1');
    expect(many.detail).toBe('3 activos, 1 con el rol owner');
    expect(many.fix).toBe('con varios usuarios, review/questions exigen --user <email>');
    expect(new UsuariosSection().title).toBe('Usuarios y roles');
  });

  it('the listing, the prompts, the created user and the two-firm refusal', async () => {
    setLanguage('es');
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT email, roles')) return { rows: [{ email: 'a@demo.mx', roles: [] }] };
      if (sql.includes('public.tenants')) return { rows: [{ id: 't1', name: 'Uno' }] };
      return { rows: [], rowCount: 1 };
    });
    const c = ctx({ confirms: [true], text: ['nueva@demo.mx', '1'], secrets: ['unPasswordLargoSeguro'] });
    await new UsuariosSection().configure(c);
    expect(c.lines).toContain('  Usuarios actuales:');
    expect(c.lines).toContain('    · a@demo.mx [sin rol]');
    expect(c.lines).toContain('  Roles disponibles:');
    expect(c.prompts).toEqual([
      '  ¿Agrego otro usuario?', '  Correo del usuario: ', '  Rol [1-7] (1): ', '  Contraseña (mínimo 12 caracteres): ',
    ]);
    expect(c.lines).toContain('  ✔ Se creó el usuario nueva@demo.mx con el rol owner');

    mockQuery.mockResolvedValue({ rows: [{ id: 't1', name: 'Uno' }, { id: 't2', name: 'Dos' }] });
    const two = ctx();
    await new UsuariosSection().configure(two);
    expect(two.lines).toEqual([
      '  Esta instalación tiene más de un inquilino: nombra el despacho con --tenant.',
      '  Elegir por ti podría darle a este acceso los libros de otro despacho:',
      '    - Uno → t1', '    - Dos → t2', '  La sección queda incompleta.',
    ]);
  });
});

describe('under es-MX the AI-provider step prints Spanish', () => {
  const writeConfig = (cfg: unknown) => fs.writeFileSync(path.join(tmp, 'mnemosine.config.json'), JSON.stringify(cfg));
  const local = { type: 'openai-compatible', model: 'm', base_url: 'http://localhost:9/v1' };

  it('a persisted provider that fails goes to repair, with the cause and the retry', async () => {
    setLanguage('es');
    writeConfig({ default_provider: 'p1', providers: { p1: local } });
    const probe = vi.fn().mockResolvedValue({ chat: false, tools: false, detail: 'ECONNREFUSED' });
    const c = ctx({ confirms: [false] });
    await new IaSection({ cwd: tmp, home: tmp, probe, listOllamaModels: async () => [] }).configure(c);
    expect(c.lines).toContain('  El proveedor "p1" ya está configurado; lo verifico en vivo…');
    expect(c.lines).toContain('  ✘ Sin respuesta: ECONNREFUSED');
    expect(c.lines).toContain('     Causa: no se pudo llegar al servicio. Revisa base_url, tu red,');
    expect(c.lines).toContain('     y que el servicio esté corriendo (en los locales: ollama serve, hermes gateway…).');
    expect(c.lines).toContain('  Proveedores disponibles:');
    expect(c.prompts.filter((p) => /^ {2}¿Cuál uso por omisión\? \(\S+\): $/.test(p))).toHaveLength(1);
    expect(c.prompts).toContain('  ¿Pruebo otro proveedor?');
    expect(c.lines).toContain('  No se guardó nada: se conserva la configuración anterior (si la había).');
    expect(new IaSection().title).toBe('Proveedor de IA');
  });

  it('a provider without tools is saved, and the project file that wins is named', async () => {
    setLanguage('es');
    writeConfig({ providers: { p1: local } });
    const probe = vi.fn().mockResolvedValue({ chat: true, tools: false, detail: 'ok' });
    const c = ctx({ flags: { provider: 'p1' }, confirms: [true] });
    await new IaSection({ cwd: tmp, home: tmp, probe, listOllamaModels: async () => [] }).configure(c);
    const file = path.join(tmp, 'mnemosine.config.json');
    expect(c.lines).toContain('  ✔ Responde a un chat mínimo');
    expect(c.lines).toContain('  ⚠ NO admite llamadas a herramientas: sirve para conversar, no para operar');
    expect(c.lines).toContain('     Marca tools:false en su perfil, o elige otro proveedor.');
    expect(c.lines).toContain(`  ! todos los que corren mnemosine en ${tmp} leen ${file}.`);
    expect(c.prompts).toContain(`  ¿Guardo tu elección ahí (No: en ${path.join(tmp, '.mnemosine', 'config.json')})?`);
    expect(c.lines).toContain(`  ✔ Se guardó en ${file}`);
    expect(c.lines).toContain('  ✔ Proveedor por omisión: p1');
  });
});

describe('the lane: these three files print no English literal but the probe text', () => {
  const lane = (file: string) =>
    englishUserStrings(fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8'), file).map((h) => h.text);

  it('the identity and users steps have none', () => {
    for (const file of ['src/cli/init/s1-identity.ts', 'src/cli/init/s2-users.ts']) expect(lane(file), file).toEqual([]);
  });

  it('nor the provider step: what its probe sends to the model is named in NOT_USER_TEXT (MNE-001-810)', () => {
    expect(lane('src/cli/init/s3-ai.ts')).toEqual([]);
  });
});
