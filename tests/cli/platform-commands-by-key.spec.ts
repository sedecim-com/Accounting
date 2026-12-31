import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// I8b · the platform speaks by key (MNE-001-808, #150). Under es-MX the refusals, headings, notes and verdicts
// of `memory`, `entity`, `user`, `skills`, `approvals` and `tenant` are Spanish from the catalogue, written here
// by hand before the code; commands, flags, option values, ids and amounts pass through untranslated, and the
// machine formats of `entity show` keep their English. The English was compared by a dump.

const CTX = { tenantId: 't1', entityId: 'e1', entityName: 'Entidad Sintetica SA', taxId: 'ESI010101AA1', country: 'MX', currency: 'MXN', accountingStandard: 'mx_nif' };
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn(), resolveEntity: vi.fn(async () => CTX), listEntities: vi.fn(async () => []), resolveArchivedEntity: vi.fn(), inquilinoDeLaSesion: vi.fn(() => ({ tenantId: 't1' })) }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ email: 'ana@example.com', userId: 'u1' })) }));
vi.mock('../../src/database/connection.js', async (o) => ({ ...(await o<Record<string, unknown>>()), withTransaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) => work({})) }));
vi.mock('../../src/services/policy/today.js', () => ({ zoneFor: vi.fn(async () => 'America/Mexico_City') }));
vi.mock('../../src/ai/memory-service.js', () => ({ listMemory: vi.fn(), memoryStats: vi.fn(), correctMemory: vi.fn(), retireMemory: vi.fn(), restoreMemory: vi.fn(), teachMemory: vi.fn(), detectMemoryConflicts: vi.fn(), digestCoverage: vi.fn() }));
vi.mock('../../src/cli/kernel/entity-context.js', async (o) => ({ ...(await o<Record<string, unknown>>()), resolveActiveEntity: vi.fn(), useEntity: vi.fn() }));
vi.mock('../../src/services/entity/entity-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), createEntity: vi.fn(), archiveEntity: vi.fn(), restoreEntity: vi.fn(), getEntityTaxProfile: vi.fn(), updateEntityTaxProfile: vi.fn() }));
vi.mock('../../src/services/payroll/mx/minimum-wage-zone.js', async (o) => ({ ...(await o<Record<string, unknown>>()), minimumWageZoneOf: vi.fn(), setEntityMinimumWageZone: vi.fn() }));
vi.mock('../../src/services/user/user-service.js', () => ({ listUsers: vi.fn(), createUser: vi.fn(), archiveUser: vi.fn(), resolveUserTenant: vi.fn(async () => 't1') }));
vi.mock('../../src/services/tenant/tenant-service.js', () => ({ listTenants: vi.fn(async () => []), createTenant: vi.fn() }));
vi.mock('../../src/ai/skills/skill-drafts.js', () => ({ approveSkillDraft: vi.fn(), rejectSkillDraft: vi.fn(), listSkillDrafts: vi.fn(), renderSkillDraftDiff: vi.fn(() => []) }));
vi.mock('../../src/ai/skills/store.js', () => ({ listSkills: vi.fn(() => []), viewSkill: vi.fn(), visibleSkills: vi.fn(() => []) }));
vi.mock('../../src/ai/approval-policy.js', async (o) => ({ ...(await o<Record<string, unknown>>()), grantApproval: vi.fn(async () => 'ap-1'), revokeApproval: vi.fn(), listApprovals: vi.fn() }));

import { registerMemoryCommand, renderConflicts, renderDigestCoverage, renderMemory } from '../../src/cli/memory-command.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { registerUserCommand, readPassword } from '../../src/cli/user-command.js';
import { registerSkillsCommand, formatScanReportCard } from '../../src/cli/skills-command.js';
import { registerApprovalsCommand } from '../../src/cli/approvals-command.js';
import { registerTenantCommand } from '../../src/cli/tenant-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { englishUserStrings } from '../../scripts/language/lanes/cli-strings.js';
import { DEFAULT_LOCALE } from '../../src/i18n/locale.js';
import * as ctxModule from '../../src/ai/context.js';
import * as mem from '../../src/ai/memory-service.js';
import * as ec from '../../src/cli/kernel/entity-context.js';
import * as ent from '../../src/services/entity/entity-service.js';
import * as mw from '../../src/services/payroll/mx/minimum-wage-zone.js';
import * as sd from '../../src/ai/skills/skill-drafts.js';
import * as st from '../../src/ai/skills/store.js';
import * as ap from '../../src/ai/approval-policy.js';
import * as tn from '../../src/services/tenant/tenant-service.js';

const m = (f: unknown) => vi.mocked(f as (...a: unknown[]) => unknown);
const pass = (s: string) => s, palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };
const HOME = path.join(os.tmpdir(), 'mnemosine-808-spec-home');
const MX = 'America/Mexico_City';
afterEach(() => { resetLanguage(); });

function build(): Command {
  resetDeclarations();
  const program = new Command('mnemosine').exitOverride();
  const deps = { palette, home: HOME, shutdown: async (c: number) => { throw new Error(`exit ${c}`); },
    reportError: (e: unknown) => { const l = (e as { localized?: () => string }).localized; if (l) process.stderr.write(l.call(e)); } };
  for (const register of [registerMemoryCommand, registerEntityCommand, registerSkillsCommand, registerApprovalsCommand, registerTenantCommand]) register(program, deps as never);
  registerUserCommand(program, { ...deps, readSecret: async () => null, env: {}, stdin: Object.assign(Readable.from([]), { isTTY: false }) } as never);
  return program;
}
async function es(...argv: string[]): Promise<string> {
  return (await raw(...argv)).replace(/[ \t]+/g, ' ');
}
async function raw(...argv: string[]): Promise<string> {
  setLanguage('es');
  let out = '';
  const w = (c: unknown) => { out += String(c); return true; };
  const spies = [vi.spyOn(process.stdout, 'write').mockImplementation(w), vi.spyOn(process.stderr, 'write').mockImplementation(w),
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out += `${a.join(' ')}\n`; })];
  await build().parseAsync(['node', 'mnemosine', ...argv]).catch(() => undefined);
  for (const s of spies) s.mockRestore();
  return out;
}
const entry = (id: string, answer: string, precedent = true) => ({ id, answer, context: null, question: 'q', topic: null, answered_by: 'ana', answered_at: new Date('2026-07-01T18:00:00Z'), is_precedent: precedent });

describe('under es-MX, memory speaks Spanish', () => {
  it('the list, the conflicts, the digest and the four writes', async () => {
    setLanguage('es');
    const empty = renderMemory([], { active: 0, retired: 0, taught: 0 }, palette, MX).join('\n');
    expect(empty).toContain('Memoria del despacho');
    expect(empty).toContain('Se crean al contestar preguntas (mnemosine question answer) o directamente:');
    expect(renderMemory([entry('m2', 'b', false) as never], { active: 1, retired: 2, taught: 1 }, palette, MX).join('\n'))
      .toContain('b [retirado]');
    expect(renderMemory([entry('m1', 'a') as never], { active: 1, retired: 2, taught: 1 }, palette, MX).join('\n'))
      .toContain('1 activo · 2 retirados · 1 enseñado directamente');
    expect(renderConflicts([], 0, palette, MX).join('\n')).toContain('Todavía no hay precedentes activos: nada puede contradecir nada.');
    expect(renderConflicts([], 4, palette, MX).join('\n')).toContain('Ninguno: los 4 precedentes activos no se contradicen entre sí.');
    const k = [{ key: 'k1', scope: 'topic', entityName: 'E', entries: [entry('m1', 'a')] }, { key: 'k2', scope: 'question', entityName: 'E', entries: [entry('m3', 'c')] }];
    const fight = renderConflicts(k as never, 1, palette, MX).join('\n');
    expect(fight).toContain('Precedentes en conflicto');
    expect(fight).toContain('k1  (tema · E)');
    expect(fight).toContain('k2  (misma pregunta · E)');
    expect(fight).toContain('→ mnemosine memory retire m1 --reason "perdió frente a un precedente en conflicto"');
    expect(fight).toContain('2 decisiones con criterios que se contradicen, de 1 precedente activo.');
    expect(fight).toContain('(mnemosine memory correct <id> "<la respuesta que vale>").');
    expect(renderDigestCoverage({ hidden: 1, active: 41, visible: 40, maxEntries: 40 } as never, palette).join('\n'))
      .toContain('⚠ 1 de 41 precedentes activos queda fuera del resumen de la sesión (lleva 40, máximo 40): la IA sólo lo ve si lo busca.');
    m(mem.listMemory).mockResolvedValue([]);
    m(mem.memoryStats).mockResolvedValue({ active: 0, retired: 0, taught: 0, topics: [{ topic: 'iva', count: 2 }] });
    m(mem.detectMemoryConflicts).mockResolvedValue({ conflicts: k.slice(0, 1), scanned: 3 });
    m(mem.digestCoverage).mockResolvedValue({ hidden: 0, active: 0, visible: 0, maxEntries: 40 });
    const list = await es('memory');
    expect(list).toContain('⚠ 1 decisión tiene precedentes que se contradicen; la IA aplica uno sin decir cuál.');
    expect(list).toContain('Temas más frecuentes:');
    expect(list).toContain('2× iva');
    m(mem.teachMemory).mockResolvedValue('m9');
    expect(await es('memory', 'teach', 'regla', 'criterio')).toContain('✔ Criterio guardado. La IA lo usará desde ahora.');
    m(mem.correctMemory).mockResolvedValue({ answer: 'otra' });
    expect(await es('memory', 'correct', 'm1', 'otra')).toContain('✔ Precedente corregido: otra');
    expect(await es('memory', 'retire', 'm1')).toContain('✔ Precedente retirado. La IA ya no lo verá.');
    expect(await es('memory', 'restore', 'm1')).toContain('✔ Precedente reactivado.');
  });
});

describe('under es-MX, entity, user and tenant speak Spanish', () => {
  it('entity: the table in Spanish while json and csv keep English, the refusals, create, edit, archive, unset', async () => {
    m(ent.getEntityTaxProfile).mockResolvedValue({ tax_regime: '601', tax_regime_name: 'General', tax_postal_code: '01000' });
    m(mw.minimumWageZoneOf).mockResolvedValue({ zone: 'general', declaredBy: null });
    m(ec.resolveActiveEntity).mockResolvedValue({ ctx: CTX, source: 'stored' });
    const table = await es('entity', 'show');
    expect(table).toContain('general (sin declarar) fijada con `mnemosine entity use`');
    expect(await es('entity', 'show', '--json')).toContain('"selected_because": "pinned with `mnemosine entity use`"');
    expect(await es('entity', 'show', '--format', 'csv')).toContain(',general (not declared),pinned with `mnemosine entity use`');
    m(ec.useEntity).mockResolvedValue({ ctx: CTX, file: '/x/state.json' });
    const use = await es('entity', 'use', 'ESI010101AA1');
    expect(use).toContain('✔ Entidad activa: Entidad Sintetica SA (ESI010101AA1, MX, MXN)');
    expect(use).toContain('guardada en /x/state.json');
    expect(await es('entity', 'create', 'X', '--tax-id', 'ESI010101AA1', '--country', 'ZZ')).toContain('--country "ZZ" desconocido. Se admiten: MX, USA.');
    expect(await es('entity', 'create', 'X', '--tax-id', 'ESI010101AA1', '--chart', 'quizá')).toContain('--chart "quizá" desconocido. Usa auto, siempre o nunca.');
    m(ent.createEntity).mockResolvedValue({ entityId: 'e9', tenantId: 't9', name: 'X', taxId: 'ESI010101AA1', country: 'MX', currency: 'MXN', attributedToSystem: true, warnings: [],
      accounting: { cuentasBaseCreadas: ['a'], accountsCreated: ['a', 'b'], nomina: { bucketsMapped: ['b'], bucketsUnmappable: [{ bucket: 'cash_payroll', code: '1111' }] }, assetClasses: { creadas: ['c', 'd'] } } });
    const create = await raw('entity', 'create', 'X', '--tax-id', 'ESI010101AA1');
    // The label column is as wide as its longest Spanish label (despacho, catálogo) plus two.
    expect(create).toContain('  entidad   e9\n  despacho  t9\n');
    expect(create).toContain('  catálogo  1 cuenta sembrada, 2 cuentas de rol, 1 grupo de nómina');
    expect(create).toContain('  activos   2 clases de activo con su tasa del art. 34/35 de la LISR');
    // MNE-001-990: a United States entity's classes carry a MACRS class, not a LISR rate.
    m(ent.createEntity).mockResolvedValueOnce({ entityId: 'e8', tenantId: 't9', name: 'Y', taxId: '12-3456789', country: 'US', currency: 'USD', attributedToSystem: false, warnings: [],
      accounting: { cuentasBaseCreadas: [], accountsCreated: [], nomina: { bucketsMapped: [], bucketsUnmappable: [] }, assetClasses: { creadas: ['c', 'd', 'e'], law: 'MACRS' } } });
    const createUs = await raw('entity', 'create', 'Y', '--tax-id', '12-3456789', '--country', 'USA');
    expect(createUs).toContain('3 clases de activo con su clase MACRS (IRS Pub. 946, tabla B-1)');
    expect(createUs).not.toContain('LISR');
    expect(create).toContain('! el grupo de nómina cash_payroll necesita la cuenta 1111, que este catálogo no tiene: asígnala antes de la primera corrida de nómina');
    expect(create).toContain('atribuida a la cuenta de sistema del despacho (no había usuario en sesión)');
    expect(create).toContain('fíjala con: mnemosine entity use ESI010101AA1');
    m(ec.resolveActiveEntity).mockResolvedValue({ ctx: CTX, source: 'flag' });
    m(ent.updateEntityTaxProfile).mockResolvedValue({ tax_regime: '626', tax_postal_code: null });
    m(mw.setEntityMinimumWageZone).mockResolvedValue({ minimum_wage_zone: 'general' });
    const edit = await es('entity', 'edit', 'e1', '--tax-regime', '626', '--minimum-wage-zone', 'general');
    expect(edit).toContain('✔ Perfil fiscal de Entidad Sintetica SA actualizado (régimen 626, código postal —)');
    expect(edit).toContain('✔ Zona de salario mínimo de Entidad Sintetica SA: general');
    m(ent.archiveEntity).mockResolvedValue({ name: 'Entidad Sintetica SA' });
    ec.writeState({ entityId: 'e1', entityName: 'Entidad Sintetica SA' }, HOME);
    const archive = await es('entity', 'archive', 'e1', '--reason', 'baja');
    expect(archive).toContain('era la entidad fijada; se quitó la fijación');
    expect(archive).toContain('✔ Se archivó Entidad Sintetica SA.');
    expect(m(ent.archiveEntity)).toHaveBeenLastCalledWith('e1', 't1', { userId: 'u1', tenantId: 't1', reason: 'baja' });
    m(ctxModule.resolveArchivedEntity).mockResolvedValue(CTX);
    m(ent.restoreEntity).mockResolvedValue({ name: 'Entidad Sintetica SA' });
    expect(await es('entity', 'restaurar', 'e1', '--reason', 'alta')).toContain('✔ Entidad Sintetica SA está activa de nuevo.');
    expect(m(ent.restoreEntity)).toHaveBeenLastCalledWith('e1', 't1', { userId: 'u1', tenantId: 't1', reason: 'alta' });
    ec.writeState({ entityId: 'e1', entityName: 'Entidad Sintetica SA' }, HOME);
    expect(await es('entity', 'unset')).toContain('✔ Se quitó la fijación de Entidad Sintetica SA.');
    expect(await es('entity', 'unset')).toContain('No había entidad fijada.');
  });

  it('entity create caches the only entity for the next run, archive forgets it, and use says when the language changes', async () => {
    const created = { id: 'e9', name: 'X', incorporation_country: 'US', language: null };
    ec.clearActiveEntity(HOME);
    ec.followEntityLanguage(() => undefined);
    try {
      m(ctxModule.listEntities).mockResolvedValue([created]);
      m(ent.createEntity).mockResolvedValue({ entityId: 'e9', tenantId: 't9', name: 'X', taxId: '12-3456789', country: 'US', currency: 'USD', attributedToSystem: false, warnings: [],
        accounting: { cuentasBaseCreadas: [], accountsCreated: [], nomina: { bucketsMapped: [], bucketsUnmappable: [] } } });
      await es('entity', 'create', 'X', '--tax-id', '12-3456789', '--country', 'USA');
      expect(ec.cachedEntityLocale(HOME)).toEqual({ tag: 'en-US', label: 'X' });

      m(ec.resolveActiveEntity).mockResolvedValue({ ctx: { ...CTX, entityId: 'e9' }, source: 'flag' });
      m(ent.archiveEntity).mockResolvedValue({ name: 'X' });
      expect(await es('entity', 'archive', 'e9', '--reason', 'baja')).not.toContain('fijación');
      expect(ec.cachedEntityLocale(HOME)).toBeNull();

      vi.stubEnv('MNEMOSINE_LOCALE', '');
      vi.stubEnv('MNEMOSINE_LANG', '');
      const other = DEFAULT_LOCALE === 'es-MX' ? 'en-US' : 'es-MX';
      m(ec.useEntity).mockImplementation(async () => {
        ec.writeState({ entityId: 'e1', entityName: 'X', entityLanguage: { entityId: 'e1', entityName: 'X', tag: other } }, HOME);
        return { ctx: CTX, file: '/x/state.json' };
      });
      const name = other === 'en-US' ? 'inglés' : 'español';
      expect(await es('entity', 'use', 'e1')).toContain(
        `los siguientes comandos saldrán en ${name} (${other}), el idioma de esta entidad; para fijar un solo idioma con todas: mnemosine lang ${DEFAULT_LOCALE}`
      );
    } finally {
      vi.unstubAllEnvs();
      ec.followEntityLanguage(null);
      ec.clearActiveEntity(HOME);
      m(ctxModule.listEntities).mockResolvedValue([]);
    }
  });

  it('user and tenant: the password refusals, the lifecycle refusal, the labels', async () => {
    expect(await es('user', 'list', '--status', 'baja')).toContain('--status baja: un usuario sólo puede estar active o archived.');
    expect(await es('tenant', 'list', '--status', 'baja')).toContain('--status baja: un despacho sólo puede estar active o archived.');
    expect(await es('user', 'create', '--role', 'viewer')).toContain('--email es obligatorio.');
    expect(await es('user', 'create', '--email', 'a@example.com')).toContain('--role es obligatorio: un acceso nunca recibe un rol por omisión.');
    setLanguage('es');
    const refusal = async (o: object, env: Record<string, string>, isTTY: boolean) => {
      let prompt = '';
      const d = { readSecret: async (p: string) => { prompt = p; return null; }, env, stdin: Object.assign(Readable.from([]), { isTTY }) };
      const e = await readPassword(o, d as never).catch((x: { localized: () => string }) => x);
      return `${prompt}|${(e as { localized: () => string }).localized()}`;
    };
    expect(await refusal({ passwordStdin: true }, { MNEMOSINE_USER_PASSWORD: 'x' }, false)).toContain('--password-stdin y MNEMOSINE_USER_PASSWORD están definidos a la vez; usa uno.');
    expect(await refusal({ passwordStdin: true }, {}, true)).toContain('--password-stdin espera una tubería; en una terminal, córrelo sin esa opción y la contraseña se pide oculta.');
    expect(await refusal({}, {}, true)).toBe('  Contraseña: |Cancelado; no se creó nada.');
    expect(await refusal({}, {}, false)).toContain('Sin contraseña: pásala por una tubería con --password-stdin o define MNEMOSINE_USER_PASSWORD. Nunca se acepta como argumento');
    m(tn.createTenant).mockResolvedValue({ tenantId: 't9', name: 'Despacho X', subdomain: 'x' });
    const tenant = await raw('tenant', 'create', 'Despacho X');
    expect(tenant).toContain('  despacho  t9\n');
    expect(tenant).toContain('  sigue     mnemosine entity create <name> --tax-id <rfc> -t t9');
  });
});

describe('under es-MX, skills and approvals speak Spanish', () => {
  it('the scan card, the list, the drafts queue, the refusals, the grant and the revoke', async () => {
    setLanguage('es');
    expect(formatScanReportCard(null, palette as never)).toEqual(['  ⚠ falta el reporte del escaneo o está mal formado: trátalo como señalado']);
    expect(formatScanReportCard({ threats: [] } as never, palette as never)).toEqual(['  ✔ escaneo de confianza: limpio']);
    expect(formatScanReportCard({ threats: [{ kind: 'exec', line: 3, excerpt: 'rm' }] } as never, palette as never))
      .toEqual(['  ⚠ escaneo de confianza: 1 amenaza; aprobar exige --accept-risk', '    [exec] línea 3: rm']);
    m(sd.listSkillDrafts).mockResolvedValue([]);
    const none = await es('skills', 'list');
    expect(none).toContain('Habilidades');
    expect(none).toContain('Ninguna habilidad es visible para esta entidad.');
    expect(await es('skills', 'drafts')).toContain('Ningún borrador de habilidad espera revisión.');
    m(st.listSkills).mockReturnValue([{ name: 'a', valid: false, gated: false }, { name: 'b', valid: true, gated: true }]);
    m(sd.listSkillDrafts).mockResolvedValue([{ id: 'd1', skill_name: 's1', action: 'create', model: null, scan_report: { threats: [] } }]);
    const list = await es('skills', 'list');
    expect(list).toContain('a [inválida]');
    expect(list).toContain('b [restringida]');
    expect(list).toContain('1 cambio preparado espera revisión: mnemosine skills drafts');
    const tty = process.stdin.isTTY;
    (process.stdin as { isTTY?: boolean }).isTTY = false;
    const queue = await es('skills', 'drafts');
    (process.stdin as { isTTY?: boolean }).isTTY = tty;
    expect(queue).toContain('1 borrador de habilidad espera revisión, pero stdin no es una terminal.');
    expect(queue).toContain('Córrelo en una terminal para aprobar o rechazar uno por uno, o usa --json para la salida de máquina.');
    expect(await es('approvals', 'list', '--scope', 'todo')).toContain('--scope "todo" no es válido; se espera uno de: draft, external_op');
    expect(await es('approvals', 'grant', '--scope', 'draft', '--mode', 'siempre')).toContain('--mode "siempre" no es válido; se espera uno de: once, session, always');
    expect(await es('approvals', 'grant', '--scope', 'draft', '--mode', 'once')).toContain('El patrón está vacío; indica al menos uno de --kind, --max-amount, --provider, --operation');
    m(ap.listApprovals).mockResolvedValue([]);
    expect(await es('approvals', 'list')).toContain('No hay políticas de aprobación.');
    m(ap.listApprovals).mockResolvedValue([{ id: 'ap-1', scope: 'draft', mode: 'always', revoked_at: null, pattern: {}, created_by: 'ana', last_used_at: '2026-07-01T00:00:00Z' }]);
    expect(await es('approvals', 'list')).toContain('por ana último uso 2026-07-01T00:00:00.000Z');
    const grant = await es('approvals', 'grant', '--scope', 'draft', '--mode', 'always', '--max-amount', '5000');
    expect(grant).toContain('Política de aprobación concedida: ap-1 (draft, always)');
    expect(grant).toContain('patrón: {"max_amount":"5000"}');
    expect(grant).toContain("Aviso: una política 'always' sigue activa hasta que se revoca. Lo que puede autorizar tiene un tope de 5,000 que fija el piso (FLOOR_MAX_AUTO_POST = 50,000); nada puede subir ese límite.");
    // MNE-001-1018: a draft-scope grant says what it never covers.
    expect(grant).toContain('Ninguna política cubre un borrador que producen los motores de Mnemosine (cierre del ejercicio, correcciones, corridas de nómina, saldos iniciales...): sólo una persona lo aprueba en mnemosine review.');
    expect(await es('approvals', 'grant', '--scope', 'external_op', '--mode', 'once', '--provider', 'pac')).not.toContain('Ninguna política cubre');
    expect(await es('approvals', 'revoke', 'ap-1')).toContain('Política de aprobación ap-1 revocada.');
  });
});

describe('the lane', () => {
  it('counts no English string without a key in the six files', () => {
    for (const f of ['memory', 'entity', 'user', 'skills', 'approvals', 'tenant']) {
      const rel = `src/cli/${f}-command.ts`;
      expect(englishUserStrings(fs.readFileSync(path.resolve(rel), 'utf8'), rel), rel).toEqual([]);
    }
  });
});
