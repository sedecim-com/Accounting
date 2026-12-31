import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// I8b · the root speaks by key, slices 4 (part 1 MNE-001-800, part 2 MNE-001-859) and 5 (part 1 MNE-001-801, part 2
// MNE-001-1149), #150. Under es-MX the provider failures, the agent's question, the repair, broken-startup and rescue
// lines, the tenant of the invocation, `entities`, `chat`, `sessions`, `drafts`, the review helpers above `review`
// (part 2), `review`, `ingest`, `onboard` and the outbox code (slice 5), the banner, `web start` and the trace's dry-run note are Spanish from the catalogue, written here
// by hand before the code. Commands, flags, variables, ids and counts pass through untranslated. The English was
// compared by a dump, before and after. The last slice (MNE-001-810, #1360) adds `question`, `login`, `logout`, `whoami`,
// the two old one-leaf names and the notes of `render()`; its English is in root-family-texts-before-keys.spec.ts.

const world = vi.hoisted(() => ({ answers: [] as Array<string | null>, currentTenant: undefined as string | undefined, estado: 'activo',
  sessionFails: 0, setup: { state: 'fresh', reasons: [] as string[] }, resumed: null as unknown, messages: [] as unknown[], compact: [] as unknown[], drafts: [] as unknown[],
  verdicts: [] as string[], sigint: undefined as undefined | (() => void), thresholds: { autoPost: false, minConfidence: 0.9, maxAmount: 5000 } as Record<string, unknown>,
  profiles: { anthropic: { type: 'openai-compatible', model: 'm1', base_url: 'https://claude.example/v1' }, hermes: { type: 'openai-compatible', model: 'h', base_url: 'https://hermes.example/v1' } } as Record<string, { type: 'openai-compatible'; model: string; base_url: string }>,
  noProvider: false, report: null as unknown, plan: null as unknown, onboarded: null as unknown, hit: null as unknown, diff: null as unknown,
  ops: {} as Record<string, unknown[]>, stale: [] as string[], questions: [] as unknown[], saved: 'file' as 'file' | 'keychain', token: null as unknown }));
vi.mock('../../src/database/connection.js', async (o) => ({ ...(await o<Record<string, unknown>>()), initDatabase: vi.fn(async () => ({ tunneled: true })),
  closeDatabase: vi.fn(async () => undefined), currentTenant: () => world.currentTenant, query: vi.fn(async () => ({ rows: world.stale.map((id) => ({ id })) })) }));
vi.mock('../../src/ai/context.js', async (o) => ({ ...(await o<Record<string, unknown>>()), listEntities: vi.fn(async () => []), estadoDelInquilino: vi.fn(async () => world.estado),
  resolveEntity: vi.fn(async () => ({ tenantId: 't1', entityId: 'e1', entityName: 'Entidad Sintetica SA', taxId: 'ESI010101AA1', currency: 'MXN' })) }));
const session = { label: 'anthropic · m1', runTurn: vi.fn(async () => ''), reset: vi.fn(), compact: vi.fn(async () => world.compact.shift() ?? null) };
/** The session of a profile says who it sends to, as the real one does. */
const sendsTo = async (name = 'anthropic', model = world.profiles[name]?.model) => ({ ...session,
  recipient: world.profiles[name] && await (await import('../../src/ai/providers/recipient.js')).recipientOf({ ...world.profiles[name], name, model }) });
vi.mock('../../src/ai/providers/index.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  createLlmSessionWithFailover: vi.fn(async (name?: string, _ctx?: unknown, _callbacks?: unknown, opts?: { model?: string }) => { if (world.sessionFails-- > 0) throw new Error('startup failed'); return sendsTo(name, opts?.model); }),
  createLlmSession: vi.fn(async (profile: { name: string }) => sendsTo(profile.name)),
  resolveProfile: (name = 'anthropic') => { if (world.noProvider) throw new Error('no credential'); return { name, model: name === 'anthropic' ? 'm1' : 'h' }; },
  listProfiles: () => ({ profiles: world.profiles, defaultName: 'anthropic' }) }));
vi.mock('../../src/ai/providers/trial-endpoint.js', () => ({ acceptTrialTermsFor: vi.fn(async () => undefined) }));
vi.mock('../../src/ai/session-store.js', async (o) => ({ ...(await o<Record<string, unknown>>()), createSession: vi.fn(async () => 's-new'), getSession: vi.fn(async () => world.resumed), latestSession: vi.fn(async () => world.resumed),
  getSessionMessages: vi.fn(async () => world.messages), recordTurn: vi.fn(async () => undefined),
  listSessions: vi.fn(async () => [{ id: 's1', title: null, provider: 'hermes', model: 'h', message_count: 1, last_active_at: '2026-11-21' }]) }));
vi.mock('../../src/ai/draft-service.js', async (o) => {
  const real = await o<Record<string, unknown>>();
  const Invalid = real.DraftValidationError as new (errors: string[]) => Error;
  /** `world.verdicts` decides each approval and rejection in turn: 'invalid' and 'fails' refuse, anything else goes through. */
  const next = () => { const v = world.verdicts.shift(); if (v === 'invalid') throw new Invalid(['account 9999 does not exist']); if (v === 'fails') throw new Error('already reviewed'); };
  return { ...real, listDrafts: vi.fn(async () => world.drafts), resolveReviewer: vi.fn(async () => ({ id: 'u1', email: 'revisor@example.test' })),
    rejectDraft: vi.fn(async () => next()), approveDraft: vi.fn(async () => { next(); return { entryNumber: 'PD-7' }; }) };
});
vi.mock('../../src/ai/ingest-thresholds.js', async (o) => ({ ...(await o<Record<string, unknown>>()), resolverUmbralesConPanel: vi.fn(async () => world.thresholds) }));
vi.mock('../../src/ai/ingest-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), ingestCfdiFiles: vi.fn(async () => world.report),
  previewCfdiFiles: vi.fn(async () => [{ file: 'a.xml', verdict: 'would_process', direction: 'received', tipo: 'I', total: '116.00' }]),
  resolveIngestProfile: (f: () => unknown) => (world.noProvider ? { profile: null, warning: 'no credential for anthropic' } : { profile: f() }) }));
vi.mock('../../src/ai/ingest-runs.js', () => ({ conCorridaRegistrada: vi.fn(async (o: Record<string, unknown>) => (o.cuerpo as (id: string) => unknown)('run-1')) }));
vi.mock('../../src/ai/onboarding-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), planOnboarding: vi.fn(async () => world.plan),
  executeOnboarding: vi.fn(async () => world.onboarded) }));
vi.mock('../../src/services/idempotency/idempotency-store.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  conLlave: vi.fn(async (_c: unknown, _a: unknown, f: () => unknown) => (world.hit ? { repetido: true, resultado: world.hit } : { repetido: false, resultado: await f() })) }));
vi.mock('../../src/ai/external-service.js', async (o) => {
  const { ExternalCredentialError } = await import('../../src/services/integrations/accounting/entity-credentials.js');
  /** Like the drafts': 'credential' and 'fails' refuse, anything else goes through. */
  const next = () => { const v = world.verdicts.shift(); if (v === 'credential') throw new ExternalCredentialError('no key'); if (v === 'fails') throw new Error('already reviewed'); };
  return { ...(await o<Record<string, unknown>>()), listExternalOps: vi.fn(async (_c: unknown, s: string) => world.ops[s] ?? []), diffTrialBalance: vi.fn(async () => world.diff),
    executeExternalOp: vi.fn(async () => { next(); return { result: { ok: true } }; }), rejectExternalOp: vi.fn(async () => next()), recoverExecutingOp: vi.fn(async () => next()) };
});
vi.mock('../../src/ai/question-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()), listQuestions: vi.fn(async () => world.questions),
  answerQuestion: vi.fn(async () => undefined), dismissQuestion: vi.fn(async () => undefined) }));
vi.mock('../../src/auth/token-store.js', async (o) => ({ ...(await o<Record<string, unknown>>()), credentialsPath: '/home/u/credentials.json', saveToken: vi.fn(async () => world.saved),
  loadToken: vi.fn(async () => world.token), clearToken: vi.fn(async () => undefined) }));
vi.mock('../../src/auth/login-flows.js', async (o) => {
  type Presenter = { showUrl: (url: string, note?: string) => void; showCode: (code: string, url: string) => void };
  const token = () => ({ issuer: 'https://id.example.test', expiresAt: Date.now() + 42 * 60_000 });
  return { ...(await o<Record<string, unknown>>()),
    loginWithPkce: vi.fn(async (_c: unknown, p: Presenter) => { p.showUrl('https://id.example.test/a', 'Authorize in the browser; this terminal is waiting.'); return token(); }),
    loginWithDeviceCode: vi.fn(async (_c: unknown, p: Presenter) => { p.showCode('AB-12', 'https://id.example.test/d'); return token(); }) };
});
vi.mock('../../src/ai/memory-service.js', () => ({ teachMemory: vi.fn(async () => 'q-1') }));
vi.mock('../../src/services/policy/today.js', async (o) => ({ ...(await o<Record<string, unknown>>()), zoneFor: vi.fn(async () => 'America/Mexico_City') }));
vi.mock('../../src/cli/first-run.js', async (o) => ({ ...(await o<Record<string, unknown>>()), detectSetupState: vi.fn(async () => world.setup) }));
vi.mock('../../src/cli/rls-bypass-notice.js', () => ({ noticeRlsBypassOnce: vi.fn(async () => undefined) }));
vi.mock('node:readline/promises', async (o) => ({ ...(await o<Record<string, unknown>>()), createInterface: () => ({
  question: async (p: string) => { process.stdout.write(p); return world.answers.length ? world.answers.shift()! : null; },
  once: () => undefined, removeListener: () => undefined, on: (ev: string, f: () => void) => { if (ev === 'SIGINT') world.sigint = f; }, close: () => undefined }) }));

import OpenAI from 'openai';
import { recipientOf } from '../../src/ai/providers/recipient.js';
import Anthropic from '@anthropic-ai/sdk';
import type { Command } from 'commander';
import type { TurnRecipient } from '../../src/ai/providers/types.js';
import { fijarInquilinoDeLaOrden, freshRescueIntro, inquilinoPedido, makeAskUser, program, renderBrokenFlow, repairCommandFor, reportError } from '../../src/cli/mnemosine.js';
import { renderBanner } from '../../src/cli/banner.js';
import { listeningMismatch, registerWebCommand } from '../../src/cli/web-command.js';
import { writeTraceCompletion } from '../../src/cli/trace-completion-output.js';
import { createLlmSession, createLlmSessionWithFailover, RecipientChangedError } from '../../src/ai/providers/index.js';
import { createSession, getSessionMessages, recordTurn } from '../../src/ai/session-store.js';
import { CliError, ExitCode, render } from '../../src/cli/kernel/index.js';
import { config } from '../../src/config/index.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { olvidarInquilinoDeLaSesion } from '../../src/ai/context.js';
import { palette } from '../../src/cli/palette.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { englishUserStrings } from '../../scripts/language/lanes/cli-strings.js';

const plain = palette({ isTTY: false } as NodeJS.WriteStream);
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
afterEach(() => { resetLanguage(); delete process.env.MNEMOSINE_TENANT; olvidarInquilinoDeLaSesion(); });

/** Everything written while `f` runs, under es unless the test names another language. */
async function es(f: () => unknown, language: 'es' | 'en' = 'es'): Promise<string> {
  setLanguage(language);
  let out = '';
  const w = (s: unknown) => { out += String(s); return true; };
  const line = (...a: unknown[]) => { out += `${a.join(' ')}\n`; };
  const spies = [vi.spyOn(process.stdout, 'write').mockImplementation(w as never), vi.spyOn(process.stderr, 'write').mockImplementation(w as never),
    vi.spyOn(console, 'log').mockImplementation(line), vi.spyOn(console, 'error').mockImplementation(line),
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { out += `[exit ${code}]\n`; }) as never)];
  try { await f(); } finally { for (const s of spies) s.mockRestore(); }
  return out;
}
program.command('zz-probe').option('-v, --verbose').option('-t, --tenant <uuid>').action(() => undefined);
/** The shipped program, its option values cleared between runs; a refusal of the hook reported as the entry does. */
const run = (...argv: string[]) => async () => {
  const all = (c: Command): Command[] => [c, ...c.commands.flatMap(all)];
  for (const c of all(program)) for (const o of c.options) c.setOptionValue(o.attributeName(), o.defaultValue);
  olvidarInquilinoDeLaSesion();
  await program.parseAsync(['node', 'mnemosine', ...argv]).catch((err: unknown) => reportError(err));
};
const fake = (root?: string, leaf?: string) => ({ optsWithGlobals: () => ({ tenant: root }), opts: () => ({ tenant: leaf }) }) as unknown as Command;
const refusal = (f: () => unknown): CliError => { try { f(); } catch (e) { return e as CliError; } throw new Error('no refusal'); };

describe('under es-MX, the shared helpers of the root speak Spanish', () => {
  it('the provider failures, with their next step', async () => {
    const out = await es(() => {
      reportError(new OpenAI.AuthenticationError(401, undefined, 'bad key', new Headers()));
      reportError(new OpenAI.APIConnectionError({ message: 'down' }));
      reportError(new Anthropic.AuthenticationError(401, undefined, 'bad', new Headers()));
      reportError(new OpenAI.InternalServerError(500, undefined, 'boom', new Headers()));
    });
    expect(out).toContain('El proveedor rechazó la credencial (401).\nRevisa la variable de entorno que nombra api_key_env en el perfil (mnemosine providers).');
    expect(out).toContain('No se pudo conectar con el endpoint del proveedor.\nSi es un modelo local (ollama, hermes-agent), revisa que el servidor esté corriendo.');
    expect(out).toContain('Error de autenticación con la API de Anthropic.');
    expect(out).toContain('Error de la API del proveedor (500): 500 boom');
  });

  it("the agent's question, its prompt and the bare yes left pending", async () => {
    const { createInterface } = await import('node:readline/promises');
    const iface = createInterface({ input: process.stdin });
    const askUser = makeAskUser(() => iface);
    world.answers = ['sí', 'yes'];
    const out = await es(() => askUser({ question: '¿Se deduce?' }));
    expect(out).toContain('❓ El agente pregunta:\n¿Se deduce?\n  (número de opción o texto libre; vacío = dejarla pendiente para `mnemosine question answer`)\nrespuesta> ');
    expect(out).toContain('Quedó pendiente: no se registró nada como precedente.');
  });

  it('the repair of a dead database, the broken startup and the rescue', async () => {
    setLanguage('es');
    expect(repairCommandFor('sin conexión con la base de datos: ECONNREFUSED')).toBe('mnemosine doctor   (y revisa DATABASE_URL en .env)');
    expect(freshRescueIntro([], plain)[0]).toBe('Bienvenido. Mnemosine es un contador con IA que mantiene tu contabilidad auditable: él propone, tú apruebas.');
    const broken = await es(() => renderBrokenFlow({ state: 'broken', reasons: ['el proveedor de IA no está configurado'] }));
    expect(broken).toBe('Algo necesita atención antes de poder conversar:\n  · el proveedor de IA no está configurado\n      → mnemosine init --section ai\n');
  });
});

describe('under es-MX, the tenant of the invocation speaks Spanish', () => {
  it('the two refusals keep exit 2 and their remedy', async () => {
    setLanguage('es');
    const both = refusal(() => inquilinoPedido(fake('A', 'B')));
    expect(both.exitCode).toBe(ExitCode.USAGE);
    expect(both.localized()).toBe('--tenant dice A y -t dice B. Elige uno: son la misma bandera y dos inquilinos distintos.');
    const bad = refusal(() => fijarInquilinoDeLaOrden(fake(undefined, 'basura')));
    expect(bad.exitCode).toBe(ExitCode.USAGE);
    expect(bad.localized()).toBe('El inquilino debe ser un UUID; --tenant trae "basura".\n  → mnemosine entity list --tenant <uuid>   (el id que imprimió `mnemosine init`)');
  });

  it('the verbose lines, the tunnel, and a tenant that is missing or inactive', async () => {
    expect(await es(run('zz-probe', '-v'))).toContain('  sin contexto de inquilino: toda consulta acotada por RLS devolverá cero filas\n  Túnel SSH establecido');
    process.env.MNEMOSINE_TENANT = U2;
    expect(await es(run('zz-probe', '-t', U1))).toContain(`  inquilino ${U1} (--tenant); se ignora MNEMOSINE_TENANT=${U2}`);
    world.estado = 'inexistente';
    expect(await es(run('zz-probe'))).toContain(`No hay ningún inquilino con id ${U2}. Nada sería visible bajo él, y un informe vacío no es lo mismo que una contabilidad vacía. (viene de MNEMOSINE_TENANT)`);
    expect(await es(run('zz-probe', '-t', U1))).toContain('\n  → revisa el id que imprimió `mnemosine init`, o MNEMOSINE_TENANT en .env');
    world.estado = 'inactivo';
    expect(await es(run('zz-probe'))).toContain(`El inquilino ${U2} existe pero no está activo. Sus datos siguen donde están; reactívalo antes de operar sobre él.`);
    world.estado = 'activo';
  });

  it('entities: the old name, and no entities with and without a tenant', async () => {
    world.currentTenant = U1;
    const none = await es(run('entities'));
    expect(none).toContain('`mnemosine entities` ahora es `mnemosine entity list`; el nombre anterior sigue funcionando.\nNo hay entidades activas en este inquilino.');
    world.currentTenant = undefined;
    expect(await es(run('entities'))).toContain('No hay entidades visibles. Si la base aplica aislamiento por inquilino, indica uno con --tenant <uuid> o MNEMOSINE_TENANT.');
  });
});

describe('under es-MX, chat speaks Spanish', () => {
  it('not configured without a terminal; the commands line, /provider, /new, /compact, /help and the goodbye', async () => {
    world.sessionFails = 1;
    expect(await es(run('chat'))).toContain('Sin configurar. Corre: mnemosine init\n[exit 1]');
    world.answers = ['/provider', '/new', '/compact', '/compact', '/help', null];
    world.compact = [{ droppedMessages: 1, dropTokens: 3400, keepTokens: 900 }, null];
    const out = await es(run('chat'));
    expect(out).toContain('Comandos: /exit  /new (reiniciar)  /provider [nombre] (cambiar de modelo)  /help');
    expect(out).toContain('tú> Actual: anthropic · m1. Disponibles: anthropic, hermes (predeterminado: anthropic)');
    expect(out).toContain('Conversación reiniciada.');
    expect(out).toContain('Compactado: se resumió 1 mensaje antiguo (~3400 tokens); se conservaron ~900 tokens intactos.');
    expect(out).toContain('No hay nada que compactar.');
    expect(out).toContain('Pregunta sobre tu contabilidad en lenguaje natural. Ejemplos:\n  ¿Cómo va la balanza de comprobación?');
    expect(out).toContain('  /compact           ← resume los turnos antiguos para liberar contexto\n  mnemosine usage · status · jobs   ← más herramientas fuera del chat\n');
    expect(out).toContain('tú> Hasta luego.');
  });

  it('a resumed session, its tail and the reminder; a missing one is refused', async () => {
    world.resumed = { id: 's1', title: null, provider: 'anthropic', model: 'm1', last_active_at: new Date('2026-11-20T15:00:00Z') };
    world.messages = [{ role: 'user', content: 'hola' }, { role: 'assistant', content: 'saldo' }];
    const out = await es(run('chat', '--resume', 's1'));
    expect(out).toContain('Se reanuda la sesión s1\n  anthropic · m1 · última actividad 2026-11-20 09:00\ntú> hola\nIA> saldo\n(sólo los últimos intercambios: con tu primer mensaje, el modelo recibe los turnos anteriores de esta sesión que quepan)');
    world.resumed = null;
    expect(await es(run('chat', '--resume', 'abc'))).toContain('La sesión abc no existe en esta entidad.\n[exit 3]');
  });
});

// MNE-001-392: what the chat hands to the session it opens. What each runner does with it is in
// tests/ai/providers/resumed-history.spec.ts.
describe('a chat that goes on with a session opens the model with its turns', () => {
  const opened = () => vi.mocked(createLlmSessionWithFailover).mock.lastCall?.[3]?.historial;
  const stored = { id: 's1', title: null, provider: 'anthropic', model: 'm1', last_active_at: new Date('2026-11-20T15:00:00Z') };
  const home = structuredClone(world.profiles);
  /** Who a profile sends to: one of the two configured, or one that is not. */
  const at = (provider: string, base_url = home[provider]?.base_url ?? `https://${provider}.example/v1`): Promise<TurnRecipient> =>
    recipientOf({ type: 'openai-compatible', name: provider, model: home[provider]?.model ?? 'x', base_url });
  const NAMES: Record<string, string> = {
    anthropic: 'anthropic · m1 · claude.example', hermes: 'hermes · h · hermes.example', ollama: 'ollama · x · ollama.example',
  };
  /** One turn, and who answered it; with none, as the store kept it before it said who. */
  const turn = async (provider?: string, base_url?: string) => [
    { role: 'user', content: '¿Cuánto debemos?', tool_calls: provider ? { answered_by: await at(provider, base_url) } : null },
    { role: 'assistant', content: 'Son 19,720.00.', tool_calls: null },
  ];
  const elsewhere = (...before: string[]) =>
    `Esta sesión se tuvo con ${before.map((name) => NAMES[name] ?? name).join(', ')}; con tu primer mensaje, sus turnos anteriores van a ${NAMES.anthropic}. Con /new empiezas sin ellos.`;
  const unknown = (onRecord: string, now = NAMES.anthropic) =>
    `Esta sesión no dice a dónde se envió cada uno de sus turnos anteriores (consta: ${onRecord}); con tu primer mensaje van a ${now}. Con /new empiezas sin ellos.`;
  /** A turn of the open session that completes, answered by `provider`. */
  const recorded = () => vi.mocked(recordTurn).mock.calls.map(([id, { answeredBy }]) => [id, answeredBy?.provider, answeredBy?.model]);
  const completes = (provider: string) => session.runTurn.mockImplementationOnce(async () => {
    vi.mocked(createLlmSessionWithFailover).mock.lastCall?.[2]?.onTurnComplete?.({ userInput: 'hola', assistantText: 'ok', toolUses: [], answeredBy: await at(provider) });
    return 'ok';
  });
  // `/provider` switches only to a profile with a credential; the session it opens is doubled.
  beforeEach(() => { vi.stubEnv('NOUS_API_KEY', 'fake'); vi.stubEnv('ANTHROPIC_API_KEY', 'fake'); });
  afterEach(() => { vi.unstubAllEnvs(); world.resumed = null; world.messages = []; world.noProvider = false; world.profiles = home; });

  it.each([['--continue'], ['--resume', 's1']])('%s: the stored messages and when it was, in the zone of the entity', async (...flags) => {
    world.resumed = stored;
    world.messages = [{ role: 'user', content: '¿Cuánto debemos?' }, { role: 'assistant', content: 'Son 19,720.00.' }];
    await es(run('chat', ...flags));
    expect(opened()).toEqual({ lastActive: '2026-11-20 09:00 (America/Mexico_City)',
      messages: [{ role: 'user', text: '¿Cuánto debemos?' }, { role: 'assistant', text: 'Son 19,720.00.' }] });
  });

  it('--continue with no session, and a chat with no flag, start as always', async () => {
    expect(await es(run('chat', '--continue'))).toContain('Hasta luego.');
    expect(opened()).toBeUndefined();
    world.resumed = stored;
    await es(run('chat'));
    expect(opened()).toBeUndefined();
  });

  it('another provider answers now: one line says who gets the earlier turns, before the first message', async () => {
    world.messages = await turn('anthropic');
    world.resumed = stored;
    expect(await es(run('chat', '--continue'))).not.toContain('Esta sesión');
    world.messages = await turn('ollama');
    world.resumed = { ...stored, provider: 'ollama' };
    const out = await es(run('chat', '--continue'));
    expect(out.split(elsewhere('ollama'))).toHaveLength(2);
    expect(out.indexOf(elsewhere('ollama'))).toBeLessThan(out.indexOf('Hasta luego.'));
    // Nothing was said in it: nothing goes anywhere.
    world.messages = [];
    expect(await es(run('chat', '--continue'))).not.toContain('Esta sesión');
  });

  // SECURITY: the column of the session names whoever answered last, or whoever it was opened with.
  it('the turns say who held them, not the session: an earlier provider, or an unknown one, is told', async () => {
    world.resumed = stored;
    world.messages = [...await turn('ollama'), ...await turn('anthropic')];
    expect(await es(run('chat', '--continue'))).toContain(elsewhere('ollama'));
    expect(vi.mocked(createLlmSessionWithFailover).mock.lastCall?.[3]?.historyHeldBy).toBeNull();
    world.messages = [...await turn('ollama'), ...await turn('hermes')];
    expect(await es(run('chat', '--continue'))).toContain(elsewhere('ollama', 'hermes'));
    // Recorded before the turns said it: the column does not vouch for them.
    world.messages = await turn();
    expect(await es(run('chat', '--continue'))).toContain(unknown('anthropic · m1'));
    world.messages = [...await turn(), ...await turn('anthropic')];
    expect(await es(run('chat', '--continue'))).toContain(unknown(`${NAMES.anthropic}, anthropic · m1`));
    // Also when there is a name to show, of the column or of other turns: the session is not said to be theirs.
    const asked = ['chat', '--continue', '--provider', 'hermes'];
    world.messages = await turn();
    expect(await es(run(...asked))).toContain(unknown('anthropic · m1', NAMES.hermes));
    world.messages = [...await turn(), ...await turn('ollama')];
    const mixed = await es(run(...asked));
    expect(mixed).toContain(unknown(`${NAMES.ollama}, anthropic · m1`, NAMES.hermes));
    expect(mixed).not.toContain('Esta sesión se tuvo con');
    // The only one that answered them all is the one a failover may give them to.
    world.messages = [...await turn('hermes'), ...await turn('hermes')];
    expect(await es(run('chat', '--continue'))).toContain(elsewhere('hermes'));
    expect(vi.mocked(createLlmSessionWithFailover).mock.lastCall?.[3]?.historyHeldBy).toEqual(await at('hermes'));
    expect(vi.mocked(createLlmSessionWithFailover).mock.lastCall?.[3]?.historySession).toBe('s1');
  });

  // The name and the model stay; what was said went to a server that is no longer the one asked.
  it('the same profile at another address is another recipient, and it is told', async () => {
    world.resumed = stored;
    world.messages = await turn('anthropic', 'https://old.example/v1');
    expect(await es(run('chat', '--continue'))).toContain(elsewhere('anthropic · m1 · old.example'));
    // With the same host the label does not tell them apart: the line does.
    world.messages = await turn('anthropic', 'https://claude.example/v2');
    expect(await es(run('chat', '--continue'))).toContain(elsewhere(`${NAMES.anthropic}, en otra dirección`));
    world.profiles = { ...home, anthropic: { ...home.anthropic, model: 'm2' } };
    world.messages = await turn('anthropic');
    expect(await es(run('chat', '--continue'))).toContain(`Esta sesión se tuvo con ${NAMES.anthropic}; con tu primer mensaje, sus turnos anteriores van a anthropic · m2 · claude.example.`);
  });

  it('/provider and out, twice: nothing was sent there, and the next time the line is the same', async () => {
    world.resumed = stored;
    world.messages = await turn('ollama');
    vi.mocked(recordTurn).mockClear();
    vi.mocked(createLlmSession).mockClear();
    for (let i = 0; i < 2; i++) {
      world.answers = ['/provider hermes', null];
      expect(await es(run('chat', '--continue'))).toContain(elsewhere('ollama'));
      expect(recordTurn).not.toHaveBeenCalled();
    }
    expect(createLlmSession).toHaveBeenCalledTimes(2);
  });

  it('the provider asked for has no credential and a fallback will answer: the line is printed and the chat is recorded', async () => {
    world.noProvider = true;
    world.resumed = stored;
    world.messages = await turn('ollama');
    session.reset.mockClear();
    expect(await es(run('chat', '--continue'))).toContain(elsewhere('ollama'));
    expect(session.reset).not.toHaveBeenCalled();
    vi.mocked(createSession).mockClear();
    world.resumed = null;
    await es(run('chat', '--continue'));
    expect(vi.mocked(createSession).mock.calls.map((c) => c[1])).toEqual([expect.objectContaining({ provider: 'anthropic', model: 'm1' })]);
    // Who is left out is said when it happens, on the error output.
    vi.mocked(createLlmSessionWithFailover).mock.lastCall?.[3]?.onHistoryWithheld?.('hermes');
  });

  it('the session changes provider with the first turn that completes, so who leaves reads the line again', async () => {
    world.resumed = { ...stored, provider: 'ollama' };
    world.messages = [{ role: 'user', content: '¿Cuánto debemos?' }];
    vi.mocked(recordTurn).mockClear();
    await es(run('chat', '--continue'));
    expect(recordTurn).not.toHaveBeenCalled();

    // The first turn fails and the second completes: the change is not lost.
    session.runTurn.mockRejectedValueOnce(new Error('the provider is down'));
    completes('anthropic');
    world.answers = ['hola', 'hola', null];
    await es(run('chat', '--continue'));
    expect(recorded()).toEqual([['s1', 'anthropic', 'm1']]);
  });

  // The walk says nothing of a provider that is cooling down: the turn does say who answered it.
  it('the turn that completes decides the row: a fallback with no event of its own, then the requested one', async () => {
    world.resumed = stored;
    world.messages = await turn('anthropic');
    vi.mocked(recordTurn).mockClear();
    session.runTurn.mockRejectedValueOnce(new Error('every provider failed'));
    completes('hermes');
    completes('hermes');
    completes('anthropic');
    world.answers = ['hola', 'hola', 'hola', 'hola', null];
    await es(run('chat', '--continue'));
    // Every one says it: the row is written with the turn, whatever it said before (session-store.ts).
    expect(recorded()).toEqual([['s1', 'hermes', 'h'], ['s1', 'hermes', 'h'], ['s1', 'anthropic', 'm1']]);
    // A new chat, the same.
    world.resumed = null;
    vi.mocked(recordTurn).mockClear();
    completes('hermes');
    world.answers = ['hola', null];
    await es(run('chat'));
    expect(recorded()).toEqual([['s-new', 'hermes', 'h']]);
  });

  // SECURITY: `/provider` opens another session of the model, and what was set apart stays so in it.
  describe('/provider in a chat that goes on with a session', () => {
    /** What the last session `/provider` opened leaves out of its search. */
    const setApart = () => vi.mocked(createLlmSession).mock.lastCall?.[3]?.withheldSession?.();
    const types = async (...lines: string[]): Promise<void> => {
      vi.mocked(createLlmSession).mockClear();
      world.resumed = stored;
      world.answers = [...lines, null];
      await es(run('chat', '--continue'));
      expect(createLlmSession).toHaveBeenCalled();
    };

    it.each([['the same one', 'anthropic'], ['another', 'hermes']])('after /new, %s cannot search the session, whoever held it', async (_who, name) => {
      for (const holder of ['ollama', 'anthropic', 'hermes']) {
        world.messages = await turn(holder);
        await types('/new', `/provider ${name}`);
        expect(setApart(), holder).toBe('s1');
        await types(`/provider ${name}`, '/new');
        expect(setApart(), holder).toBe('s1');
        await types('/new', '/provider hermes', `/provider ${name}`);
        expect(setApart(), holder).toBe('s1');
      }
    });

    it('with no /new, only the one that held every turn can: nothing was announced to any other', async () => {
      world.messages = await turn('hermes');
      await types('/provider hermes');
      expect(setApart()).toBeUndefined();
      await types('/provider anthropic');
      expect(setApart()).toBe('s1');
      world.messages = [...await turn('hermes'), ...await turn()];
      await types('/provider hermes');
      expect(setApart()).toBe('s1');
      world.messages = await turn('hermes', 'https://old.example/v1');
      await types('/provider hermes');
      expect(setApart()).toBe('s1');
      // Another one answered in it today.
      world.messages = await turn('hermes');
      completes('anthropic');
      await types('hola', '/provider hermes');
      expect(setApart()).toBe('s1');
    });

    it('a chat that goes on with none sets nothing apart', async () => {
      vi.mocked(createLlmSession).mockClear();
      world.answers = ['/new', '/provider hermes', null];
      await es(run('chat'));
      expect(createLlmSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createLlmSession).mock.lastCall?.[3]).toBeUndefined();
    });
  });

  it('the one announced is no longer the one that would receive them: the notice again, and the prompt', async () => {
    world.resumed = stored;
    world.messages = await turn('anthropic');
    session.runTurn.mockClear().mockRejectedValueOnce(new RecipientChangedError(await at('anthropic', 'https://new.example/v1')));
    world.answers = ['hola', 'hola', null];
    const out = await es(run('chat', '--continue'));
    expect(out.split('Tu mensaje no se envió: desde el aviso cambió el proveedor o su dirección, y los turnos anteriores de esta sesión irían ahora a anthropic · m1 · new.example. Envíalo otra vez para seguir ahí; con /new empiezas sin ellos.')).toHaveLength(2);
    expect(session.runTurn).toHaveBeenCalledTimes(2);
    expect(out).toContain('Hasta luego.');
  });

  it('--continue when the store cannot be read: the chat goes on, without the turns and unrecorded', async () => {
    world.resumed = stored;
    vi.mocked(getSessionMessages).mockRejectedValueOnce(new Error('relation ai_messages does not exist'));
    const out = await es(run('chat', '--continue'));
    expect(out).toContain('relation ai_messages does not exist');
    expect(out).toContain('Hasta luego.');
    expect(opened()).toBeUndefined();
  });
});

describe('under es-MX, sessions, drafts and the review helpers speak Spanish', () => {
  it('sessions and drafts: none, and their rows with plurals', async () => {
    expect(await es(run('sessions'))).toContain('(sin título)  (2026-11-21 · hermes · h · 1 mensaje)');
    world.drafts = [];
    expect(await es(run('drafts'))).toContain('No hay borradores.');
    expect(await es(run('drafts', '--status', 'approved'))).toContain('No hay borradores con estado approved.');
  });

  it('the draft card, the menu, the editor and the precedent offer', async () => {
    const payload = { entry_date: '2026-11-03', description: 'Renta', lines: [{ account_code: '6100', debit: 100 }, { account_code: '1020', credit: 100 }] };
    world.drafts = [{ id: 'd1', status: 'pending_review', ai_confidence: 0.8, ai_reasoning: 'renta', origin: null, payload }, { id: 'd2', status: 'pending_review', ai_confidence: 0.8, ai_reasoning: 'x', origin: null, payload }];
    expect(await es(run('drafts'))).toContain('⏳ 2026-11-03  Renta  (2 líneas · confianza 0.8 · pending_review · d1)');
    world.answers = ['sí', 'e', 'x', '1', '', 'abc', 'y', 'z', 'n', 'r', 'otra cuenta', 'y', null];
    const out = await es(run('review', '--yes'));
    expect(out).toContain('─── Borrador 1/2 ───\nid: d1\nfecha: 2026-11-03   confianza de la IA: 0.8\ndescripción: Renta\nrazonamiento: renta');
    expect(out).toContain('  cuenta      descripción                                     cargo        abono');
    expect(out).toContain('[a]probar y contabilizar  [e]ditar y aprobar  [r]echazar  ENTER siguiente  [q] salir > ');
    expect(out).toContain('«sí» es un sí, y ésta no es una pregunta de sí o no: en español se lee como «sí» y en inglés como «skip» (saltar)');
    expect(out).toContain('  1) 6100       cargo 100.00\n  2) 1020       abono 100.00\n¿Qué línea corriges? (1-2, «d» descripción, ENTER termina) > ');
    expect(out).toContain('No entendí «x»: un número de línea 1-2, «d» o ENTER.');
    expect(out).toContain('Código de cuenta de la línea 1 (ENTER conserva «6100») > Importe de cargo de la línea 1 (ENTER conserva 100.00) > ');
    expect(out).toContain('«abc» no es un importe positivo; la línea 1 conserva lo que tenía.');
    expect(out).toContain('Sigo sin entender; se sale del editor con lo corregido hasta ahora.');
    expect(out).toContain('  Precedente que esto podría sembrar, para que la IA deje de repetirlo:\n    cuando: ');
    expect(out).toContain('    entonces: otra cuenta\n  ¿Lo siembro como criterio firme, atribuido a ti? [s/N] ');
    expect(out).toContain('  ✔ Criterio sembrado por revisor@example.test; revísalo con: mnemosine memory');
  });
});

describe('under es-MX, review and ingest speak Spanish (MNE-001-801)', () => {
  const payload = { entry_date: '2026-11-03', description: 'Renta', lines: [{ account_code: '6100', debit: 100 }, { account_code: '1020', credit: 100 }] };
  const drafts = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d${i + 1}`, status: 'pending_review', ai_confidence: 0.8, ai_reasoning: 'renta', origin: null, payload }));

  it('review: the empty queue and the dry run', async () => {
    world.drafts = [];
    expect(await es(run('review', '--yes'))).toContain('No hay borradores pendientes de revisión.\n[exit 0]');
    world.drafts = drafts(2);
    expect(await es(run('review', '--dry-run'))).toContain('\n(ensayo: 2 borradores pendientes; no se aprobó ni se rechazó nada)\n[exit 0]');
  });

  it('review: a line with a foreign origin shows it under the line (MNE-001-1025)', async () => {
    const usd = { currency: 'USD', foreign_amount: 10000, exchange_rate: 18.5 };
    const loan = { entry_date: '2026-11-03', description: 'Préstamo', lines: [{ account_code: '1102', debit: 185000, ...usd }, { account_code: '2510', credit: 185000, ...usd }] };
    world.drafts = [{ id: 'd1', status: 'pending_review', ai_confidence: 0.9, ai_reasoning: 'contrato', origin: null, payload: loan }];
    world.answers = [null];
    const out = await es(run('review', '--yes'));
    expect(out).toMatch(/\n {2}1102 +185000\.00 +\n {14}en USD: 10000 a 18\.5\n {2}2510 +185000\.00\n {14}en USD: 10000 a 18\.5\n/);
  });

  it('review: the queue, from its header to its closing count', async () => {
    world.drafts = drafts(8);
    world.verdicts = ['ok', 'invalid', 'ok', 'fails'];
    world.answers = ['x', 'x', '', 'e', '', 'n', 'e', 'd', 'Renta nov', '', 'n', 'a', 'a', 'r', 'otra cuenta', 'n', 'r', 'x', null];
    const out = await es(run('review', '--yes', '--idempotency-key', 'k1'));
    expect(out).toContain('  --idempotency-key no aplica a la cola interactiva: cada aprobación queda atada al contenido exacto que se revisó (hash), y el estado del borrador niega una repetición.\n');
    expect(out).toContain('\nmnemosine review · Entidad Sintetica SA · 8 pendientes · revisor: revisor@example.test\n');
    expect(out).toContain('No entendí «x»; las teclas están arriba.\nNo se hizo nada con este borrador; se pasa al siguiente.\n');
    expect(out).toContain('Se saltó: el borrador sigue pendiente.\n');
    expect(out).toContain('No cambió nada: se contabilizaría tal como lo propuso el modelo.\n¿Apruebo y contabilizo ESTA versión? [s/N] ');
    expect(out).toContain('\nModelo → tú:\n  description: "Renta" → "Renta nov"\n');
    expect(out).toContain('No se aprobó: la corrección se descarta y el borrador sigue pendiente.\n');
    expect(out).toContain('✔ Asiento PD-7 creado y contabilizado.\n');
    expect(out).toContain('El borrador ya no pasa la validación (puede que el catálogo de cuentas haya cambiado):\n  - account 9999 does not exist\nSigue pendiente; recházalo si ya no aplica.\n');
    expect(out).toContain('Motivo del rechazo: ✘ Borrador rechazado.\n');
    expect(out).toContain('El borrador se queda como está; se sigue con el siguiente.\n');
    expect(out).toContain('\nListo: 1 aprobado (0 corregidos antes), 1 rechazado, 0 criterios sembrados.\n');
  });

  it('review: an interrupted queue', async () => {
    world.drafts = drafts(1);
    world.sigint = undefined;
    const out = await es(async () => { await run('review', '--yes')(); world.sigint?.(); await new Promise((r) => setTimeout(r, 5)); });
    expect(out).toContain('\nInterrumpido.\n');
  });

  it('ingest: the dry run, a run without a provider, and one with auto-post', async () => {
    const dry = await es(run('ingest', '--dry-run', 'a.xml', 'b.xml'));
    expect(dry).toContain('a.xml  would_process · received · tipo I · 116.00\n');
    expect(dry).toContain('\nmnemosine ingest --dry-run · Entidad Sintetica SA · 2 archivos\n');
    expect(dry).toContain('\n(ensayo: no se escribió nada ni se llamó a nada externo. Las reglas del despacho, la clasificación de la IA y el plan del asiento se deciden en la corrida real.)\n');
    world.noProvider = true;
    world.report = { results: [], counts: { auto_post: 1, rules: 0, draft: 1, blocked: 2, duplicate: 1, invalid: 0, error: 1 }, toCode: 0, issuedToCode: 0, toInbox: 0 };
    const out = await es(run('ingest', '--yes', '--idempotency-key', 'k', 'a.xml'));
    expect(out).toContain('  --idempotency-key no aplica al lote: cada CFDI se deduplica por su propio UUID/hash.\n');
    expect(out).toContain('Aviso: no credential for anthropic\n  Sólo corre la capa determinista.\n');
    expect(out).toContain('\nmnemosine ingest · Entidad Sintetica SA · 1 archivo · sin proveedor de modelo · sin auto-posteo (todo a borrador)\n');
    expect(out).toContain('\nResumen: 1 auto-posteado, 0 por reglas, 1 borrador, 2 bloqueados, 1 duplicado, 1 con errores\nRevisa los borradores con: mnemosine review\nContesta las preguntas con: mnemosine question answer\n');
    world.noProvider = false;
    world.thresholds = { autoPost: true, minConfidence: 0.9, maxAmount: 5000 };
    expect(await es(run('ingest', '--yes', 'a.xml', 'b.xml'))).toContain(' · 2 archivos · anthropic · m1 · auto-posteo ≥0.9 hasta 5000\n');
  });
});

it('under en-US, ingest --dry-run says the type of the CFDI in English (MNE-001-1153)', async () => {
  expect(await es(run('ingest', '--dry-run', 'a.xml'), 'en')).toContain('a.xml  would_process · received · type I · 116.00\n');
});

describe('under es-MX, onboard and the outbox speak Spanish (MNE-001-1149)', () => {
  const U3 = '33333333-3333-4333-8333-333333333333';
  const acct = (code: string, confident = true) => ({ code, name: `Cuenta ${code}`, account_type: 'asset', normal_balance: 'debit', confident });
  const plan = (lines: number) => ({ reference: 'onboarding:contalink:2026-10-31', remoteAccounts: 43, existingAccounts: 1, needsBalancingAccount: true,
    accountsToCreate: [acct('1020', false), ...Array.from({ length: 41 }, (_, i) => acct(`6${i}`))], totals: { debits: '100.00', credits: '90.00', imbalance: '10.00' },
    openingLines: Array.from({ length: lines }, () => ({ account_code: '1020', debit: 100, description: 'x' })) });
  const op = (id: string) => ({ id, provider: 'contalink', operation: 'create_entry', payload: { a: 1 }, ai_reasoning: 'póliza', status: 'pending', created_at: '2026-11-01' });
  const interrupt = async () => { world.sigint?.(); await new Promise((r) => setTimeout(r, 5)); };
  const onboard = (...a: string[]) => run('onboard', '-p', 'contalink', '--cutoff', '2026-10-31', ...a);
  /** With a terminal on stdin, so the leaves ask instead of refusing. */
  const tty = async (f: () => unknown) => { Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try { return await es(f); } finally { Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true }); } };

  it('onboard: the bad cutoff, the plan of a dry run, and the refusal without a terminal', async () => {
    expect(await es(run('onboard', '-p', 'contalink', '--cutoff', 'nope'))).toContain('--cutoff debe ser YYYY-MM-DD');
    world.plan = plan(1);
    world.onboarded = { accountsCreated: 1, draftId: 'dr-9' };
    world.diff = { differences: [], only_remote: [], matched_equal: 43 };
    const dry = await es(onboard('--dry-run'));
    expect(dry).toContain('\nmnemosine onboard · Entidad Sintetica SA ← contalink · corte 2026-10-31\nLeyendo la balanza de comprobación remota…\n');
    expect(dry).toContain('\nCuentas remotas: 43 · ya existen: 1 · por crear: 42\n');
    expect(dry).toContain('asset/debit  ⚠ tipo inferido con poca confianza\n');
    expect(dry).toContain('  … y 2 más\n\nSaldo inicial: 1 línea · cargos 100.00 · abonos 90.00\n');
    expect(dry).toContain('⚠ La balanza de comprobación remota no cuadra (diferencia 10.00): hace falta --balance-account (sugerida: 3200)\n\n(ensayo: no se creó nada)\n');
    expect(await es(onboard('--post'))).toContain('¿Creo 42 cuentas y el saldo inicial Y LO CONTABILIZO? — no hay terminal donde preguntar. Vuelve a correr con --yes cuando estés seguro, o con --dry-run para ver primero el plan.');
  });

  it('onboard: a no, an answer not understood, an interruption, and nothing to import', async () => {
    world.answers = ['n'];
    expect(await tty(onboard())).toContain('\n¿Creo 42 cuentas y el saldo inicial como borrador? [s/N] > Cancelado.\n');
    world.answers = ['x', 'x'];
    expect(await tty(onboard())).toContain('no entendí «x»: responde y/s para sí, n para no — Cancelado.\n');
    expect(await es(interrupt)).toContain('\nInterrumpido.\n');
    world.plan = plan(0);
    expect(await es(onboard('--yes'))).toContain('\nNada que importar: la balanza de comprobación remota no tiene saldos.\n');
  });

  it('onboard: an idempotency hit, a posted run with and without differences, and a draft', async () => {
    world.plan = plan(2);
    world.hit = { accountsCreated: 2, entryNumber: 'PD-1', draftId: null };
    expect(await es(onboard('--yes', '--idempotency-key', 'k1'))).toContain('↩ Llave repetida: la llave «k1» ya corrió esta importación — 2 cuentas, PD-1. No se volvió a ejecutar nada.\n');
    world.hit = null;
    world.onboarded = { accountsCreated: 2, entryNumber: 'PD-1' };
    world.diff = { differences: [], only_remote: [], matched_equal: 43 };
    const posted = await es(onboard('--yes', '--post'));
    expect(posted).toContain('\n✔ Se crearon 2 cuentas.\n✔ Saldo inicial contabilizado: PD-1 (ref onboarding:contalink:2026-10-31)\nVerificando contra el sistema externo…\n');
    expect(posted).toContain('✔ Verificación: 43 cuentas coinciden con contalink; sin diferencias.\n');
    world.diff = { differences: [{}, {}], only_remote: [{}], matched_equal: 40 };
    expect(await es(onboard('--yes', '--post'))).toContain('⚠ Verificación: 2 diferencias, 1 sólo en el remoto — revísalas con external_diff_trial_balance en el chat.\n');
    world.onboarded = { accountsCreated: 1, draftId: 'dr-9' };
    expect(await es(onboard('--yes'))).toContain('\n✔ Se creó 1 cuenta.\n✔ Saldo inicial en el borrador dr-9 — apruébalo con: mnemosine review\n');
  });

  it('outbox: an unknown status, the key that does not apply, an empty queue and missing ids', async () => {
    expect(await es(run('outbox', 'list', '--status', 'bogus'))).toContain('--status desconocido: «bogus». Usa uno de: pending, executing, executed, failed, rejected.');
    world.ops = {};
    world.stale = [];
    const empty = await es(run('outbox', 'run', '--idempotency-key', 'k'));
    expect(empty).toContain('  --idempotency-key no aplica aquí: cada operación se toma de forma atómica y queda atada al contenido exacto que se revisó (hash); su estado niega una repetición.\n');
    expect(empty).toContain('No hay operaciones externas pendientes.\n[exit 0]');
    world.ops = { pending: [op(U1)] };
    expect(await es(run('outbox', 'run', U2))).toContain(`No están pendientes (o no existen) en la bandeja de esta entidad: ${U2}. Mira la cola con: mnemosine outbox list`);
  });

  it('outbox run with ids: the dry run, without --live, without a terminal, a skip, and the run', async () => {
    world.ops = { pending: [op(U1), op(U2), op(U3)] };
    const dry = await es(run('outbox', 'run', '--dry-run', U1));
    expect(dry).toContain('\n─── Operación 1/1 ───\ndestino: contalink   operación: create_entry\nrazonamiento de la IA: póliza\ncontenido:\n');
    expect(dry).toContain('\n(ensayo: se ejecutaría 1 operación; no se llamó a nada)\n');
    expect(await es(run('outbox', 'run', U1))).toContain('outbox run ejecuta contra el sistema externo REAL del cliente y no existe un endpoint de pruebas: el efecto real se pide a propósito. Vuelve a correr con --live (y --yes en guiones), o usa --dry-run para ver qué se ejecutaría.');
    expect(await es(run('outbox', 'run', '--live', U1))).toContain('¿Ejecuto en el sistema externo? — no hay terminal donde preguntar. Vuelve a correr con --yes cuando estés seguro.');
    world.answers = ['n', 'x', 'x'];
    const asked = await tty(run('outbox', 'run', '--live', U1, U2));
    expect(asked).toContain('\n¿Ejecuto en el sistema externo? [s/N] > Se saltó.\n');
    expect(asked).toContain('no entendí «x»: responde y/s para sí, n para no — Se saltó.\n');
    world.verdicts = ['ok', 'credential', 'fails'];
    const out = await es(run('outbox', 'run', '--live', '--yes', U1, U2, U3));
    expect(out).toContain('✔ Ejecutada. Respuesta: {"ok":true}\n');
    expect(out).toContain('No se envió nada; la operación volvió a pendiente. Haz lo que dice el mensaje de arriba (una llave se registra con mnemosine init --section import) y vuelve a correrla; se sigue.\n');
    expect(out).toContain('La operación se queda como está (revisa outbox list --status failed); se sigue.\n');
    expect(out).toContain('\nListo: 1 ejecutada, 2 fallidas.\n');
  });

  it('the outbox queue: the dry run, the stranded operations, the menu, and its closing counts', async () => {
    world.ops = { pending: [op(U1), op(U2), op(U3)], executing: [op(U1), op(U2), op(U3)] };
    world.stale = [U1];
    const dry = await es(run('outbox', 'run', '--dry-run'));
    expect(dry).toContain("AVISO: atascada en 'executing' — una corrida anterior murió a media ejecución; la escritura externa pudo o no haber llegado. Verifica en contalink antes de resolverla.\n");
    expect(dry).toContain('\n(ensayo: no se ejecutó ni se cambió nada)\n');
    world.stale = [U1, U2, U3];
    world.verdicts = ['ok', 'ok', 'fails', 'ok', 'fails'];
    world.answers = ['f', 'p', 'f', 'e', 'r', 'motivo', 'r', 'motivo'];
    const out = await es(run('outbox', 'run'));
    expect(out).toContain('\nmnemosine outbox run · Entidad Sintetica SA · 3 pendientes · ejecuta: revisor@example.test\nAVISO: ejecutar ESCRIBE en el sistema externo (Contalink, etc.).\n');
    expect(out).toContain('Sin --live, [e] ejecutar está desactivado (no existe un endpoint de pruebas; el efecto real se pide a propósito). Aún puedes rechazar y saltar; vuelve a correr con --live para ejecutar.\n');
    expect(out).toContain('\n[f] marcar fallida (la escritura pudo llegar)  [p] devolver a pendiente (la escritura NO llegó)  [s] saltar > ✘ Marcada como fallida. Verifica en el sistema externo si la escritura llegó.\n');
    expect(out).toContain('↩ Volvió a la cola de pendientes (vuelve a correr outbox run para revisarla otra vez).\n');
    expect(out).toContain('La operación se queda como está; la cola sigue.\n');
    expect(out).toContain('\n[e] ejecutar en el sistema externo  [r] rechazar  [s] saltar  [q] salir > No se ejecutó: vuelve a correr con --live para llegar al sistema externo real.\n');
    expect(out).toContain('Motivo del rechazo: ✘ Rechazada.\n');
    expect(out).toContain('La operación se queda como está (revisa list_external_ops/failed); la cola sigue.\n');
    expect(out).toContain('\nListo: 0 ejecutadas, 1 rechazada, 1 fallida.\n');
    expect(await es(interrupt)).toContain('\nInterrumpido.\n');
    world.stale = [];
    world.ops = { pending: [op(U1)] };
    world.verdicts = [];
    world.answers = ['e'];
    expect(await es(run('outbox', 'run', '--live'))).toContain('✔ Ejecutada. Respuesta: {"ok":true}\n\nListo: 1 ejecutada, 0 rechazadas.\n');
  });
});

describe('under es-MX, question, login and the notes of the kernel speak Spanish (MNE-001-810)', () => {
  const q = (id: string, options: string[] | null = null) => ({ id, status: 'pending', question: `¿Qué cuenta lleva ${id}?`, context: null, options, topic: null, created_at: '2026-11-01' });
  const BARE = 'Lo que escribas aquí SE GUARDA COMO PRECEDENTE FIRME y entra en las instrucciones de cada sesión posterior, así que «sí» sería todo el criterio que el agente llegaría a leer. Responde con ';
  const MENU = '\n[respuesta / número de opción / ENTER=saltar / d=descartar / q=salir] > ';

  it('the two old one-leaf names say what replaced them', async () => {
    world.ops = {};
    world.questions = [];
    expect(await es(run('outbox', '--list'))).toContain('  ⚠ obsoleto: `mnemosine outbox` se partió en `outbox list` y `outbox run`; este atajo va a desaparecer.\n');
    expect(await es(run('questions'))).toContain('  ⚠ obsoleto: `mnemosine questions` se partió en `question list` y `question answer`; este atajo va a desaparecer.\nNo hay preguntas pendientes.\n[exit 0]');
  });

  it('question list: an unknown status, no rows and a cut page', async () => {
    expect(await es(run('question', 'list', '--status', 'bogus'))).toContain('--status desconocido: «bogus». Usa uno de: pending, answered, dismissed.');
    world.questions = [];
    expect(await es(run('question', 'list'))).toContain('Sin filas.\n');
    world.questions = [q('q1'), q('q2'), q('q3')];
    expect(await es(run('question', 'list', '--limit', '1'))).toContain('Se muestra 1 fila de 3. Sube --limit, pagina con --offset, o usa --all para ver el resto.\n');
    expect(await es(() => render([{ id: '1' }, { id: '2' }], { total: 1234, quiet: true }))).toContain('Se muestran 2 filas de 1234.');
  });

  it('the queue: the card, the menu, a bare yes, a number out of range, and the closing count', async () => {
    world.questions = [q('q1'), q('q2', ['6130', '5201']), q('q3'), q('q4'), q('q5')];
    world.answers = ['sí', 'va a 6130', '5', '2', 'no', 'no', '', 'd'];
    const out = await es(run('question', 'answer'));
    expect(out).toContain('\nmnemosine question answer · Entidad Sintetica SA · 5 pendientes · responde: revisor@example.test\n');
    expect(out).toContain('\n─── Pregunta 1/5 ───  (2026-11-01)\n¿Qué cuenta lleva q1?\nid: q1\n' + MENU);
    expect(out).toContain(`«sí» es un sí o un no a secas, y aquí también hay un menú: no puedo distinguirlo de una tecla. ${BARE}el criterio en palabras (p. ej. «sí, se deduce al 100%»); ENTER deja la pregunta pendiente.\n${MENU}`);
    expect(out).toContain('✔ Respondida y guardada como precedente: va a 6130\n');
    expect(out).toContain('No existe la opción «5»: esta pregunta ofrece 1-2. Escribe una de ésas, o repite «5» para registrarlo tal cual como la respuesta.\n');
    expect(out).toContain('✔ Respondida y guardada como precedente: 5201\n');
    expect(out).toContain('No se registró nada: la pregunta sigue pendiente y no se sembró ningún precedente.\n');
    expect(out).toContain('Se saltó: la pregunta sigue pendiente.\n');
    expect(out).toContain('Pregunta descartada.\n\nListo: 2 respondidas, 1 descartada.\n[exit 0]');
    expect(await es(async () => { world.sigint?.(); await new Promise((r) => setTimeout(r, 5)); })).toContain('\nInterrumpido.\n');
  });

  it('question answer <id>: no answer, no such question, a bare yes and a saved one', async () => {
    world.questions = [q('q1', ['6130', '5201'])];
    expect(await es(run('question', 'answer', 'q1'))).toContain('question answer <id> necesita la respuesta: mnemosine question answer <id> "<texto o número de opción>"');
    expect(await es(run('question', 'answer', 'q9', 'x'))).toContain('No hay ninguna pregunta pendiente con id q9. Míralas con: mnemosine question list');
    expect(await es(run('question', 'answer', 'q1', 'sí'))).toContain(`«sí» es un sí o un no a secas. ${BARE}el número de una opción (1-2), o el criterio en palabras (p. ej.`);
    expect(await es(run('question', 'answer', 'q1', '2'))).toContain('✔ Respondida y guardada como precedente: 5201\n[exit 0]');
  });

  it('login, logout and whoami', async () => {
    const enabled = vi.spyOn(config.auth, 'enabled', 'get');
    try {
      enabled.mockReturnValue(false);
      expect(await es(run('login'))).toContain('OIDC no está configurado.\nDefine AUTH_OIDC_ISSUER, AUTH_OIDC_CLIENT_ID y AUTH_OIDC_AUDIENCE en tu .env.\n[exit 1]');
      enabled.mockReturnValue(true);
      world.saved = 'file';
      expect(await es(run('login'))).toContain('Autoriza en el navegador; esta terminal está esperando.\n\nhttps://id.example.test/a\n\n✔ Sesión iniciada. La credencial se guardó en /home/u/credentials.json.\nVence en 42 min; se renueva sola.\n[exit 0]');
      world.saved = 'keychain';
      const device = await es(run('login', '--device'));
      expect(device).toContain('\nAbre esta dirección:\n  https://id.example.test/d\ny escribe el código:  AB-12\n\n');
      expect(device).toContain('La credencial se guardó en el llavero del sistema.\n');
    } finally { enabled.mockRestore(); }
    expect(await es(run('logout'))).toContain('Sesión cerrada.\n');
    const whoami = async (token: unknown) => { world.token = token; return es(run('whoami')); };
    const min = (n: number) => Date.now() + n * 60_000;
    expect(await whoami(null)).toContain('No hay sesión. Usa `mnemosine login`.\n');
    expect(await whoami({ issuer: 'https://id.example.test', expiresAt: min(42) })).toContain('Proveedor: https://id.example.test\nSirve 42 min más.\n');
    expect(await whoami({ issuer: 'i', expiresAt: min(42), refreshToken: 'r' })).toContain('Sirve 42 min más (renovable).\n');
    expect(await whoami({ issuer: 'i', expiresAt: min(-1), refreshToken: 'r' })).toContain('Vencida. Se renovará en el próximo uso.\n');
    expect(await whoami({ issuer: 'i', expiresAt: min(-1) })).toContain('Vencida. Vuelve a iniciar sesión.\n');
  });
});

describe('under es-MX, the banner, web start and the trace speak Spanish', () => {
  it('the banner: tagline, hint, labels padded to the longest plus one, plural counts', () => {
    setLanguage('es');
    const info = { version: '0.1.0', entityName: 'Entidad Sintetica SA', providerLabel: 'anthropic · m1', language: 'es', pending: { drafts: 1, questions: 2, ops: 3 } };
    const wide = renderBanner(info, 140, plain).join('\n');
    expect(wide).toContain('v0.1.0 · Tu contabilidad, recordada.');
    expect(wide).toContain('entidad   Entidad Sintetica SA');
    expect(wide).toContain('proveedor anthropic · m1');
    expect(wide).toContain('pendiente 1 borrador · 2 dudas · 3 escrituras en cola');
    expect(wide).toContain('chat: sólo escribe · /help para los comandos · mnemosine status para una revisión');
    expect(renderBanner(info, 60, plain)).toEqual(['mnemosine v0.1.0 — Tu contabilidad, recordada.', 'Entidad Sintetica SA · anthropic · m1']);
  });

  it('web start: the listening mismatch and the refusal keep exit 2', async () => {
    setLanguage('es');
    const m = listeningMismatch({ publicOrigin: 'http://127.0.0.1:8080' } as never, { port: 8081 } as never);
    expect(new CliError(m as never).localized()).toBe('el navegador llega al gateway en http://127.0.0.1:8080, donde esta corrida no escucha (--port 8081 frente a http://127.0.0.1:8080). Pasa --public-origin con la dirección que abre el navegador, define GATEWAY_PUBLIC_ORIGIN o quita la bandera.');
    resetDeclarations();
    const web = new (await import('commander')).Command('mnemosine').exitOverride();
    let said = '';
    registerWebCommand(web, {
      shutdown: async (code) => { said += `[exit ${code}]`; return undefined as never; },
      reportError: (e) => { said += (e as CliError).localized(); },
      loadGateway: async () => ({ readConfig: () => ({ publicOrigin: 'http://127.0.0.1:8080' }) as never, configProblems: () => ['GATEWAY_API_URL is required'], missingAssets: () => undefined, start: async () => { throw new Error('no'); } }),
    });
    await web.parseAsync(['node', 'mnemosine', 'web', 'start']);
    expect(said).toBe('el gateway web se niega a arrancar:\n  - GATEWAY_API_URL is required[exit 2]');
  });

  it("the trace's dry-run note", async () => {
    const result = { paymentNumber: 'P-1', status: 'posted', filled: [], unchanged: [], journalEntry: null, period: '2026-11', periodStatus: 'open', archivedVoucherFiles: 0 };
    expect(await es(() => writeTraceCompletion(result as never, { dryRun: true, palette: plain }))).toBe('Ensayo: no se escribió nada.\n');
  });
});

describe('the lane', () => {
  const lane = (rel: string) => englishUserStrings(fs.readFileSync(path.resolve(rel), 'utf8'), rel);
  it('counts nothing in the root and in what it hands its texts to', () => {
    for (const f of ['mnemosine', 'banner', 'web-command', 'trace-completion-output', 'kernel/output']) expect(lane(`src/cli/${f}.ts`), f).toEqual([]);
  });
});
