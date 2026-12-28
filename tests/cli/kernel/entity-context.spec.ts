import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/ai/context.js', () => ({
  resolveEntity: vi.fn(),
  listEntities: vi.fn(),
}));

import {
  resolveActiveEntity,
  requireExplicitEntity,
  esFalloDeConexion,
  useEntity,
  readState,
  writeState,
  clearActiveEntity,
  statePath,
  cachedEntityLocale,
  refreshEntityLanguage,
  followEntityLanguage,
  followCreatedEntity,
} from '../../../src/cli/kernel/entity-context.js';
import { resolveEntity, listEntities } from '../../../src/ai/context.js';

const mockResolve = resolveEntity as unknown as Mock;
const mockList = listEntities as unknown as Mock;

const CTX = {
  entityId: 'e-1', entityName: 'Demo Corp MX', tenantId: 't-1',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
};

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemo-state-'));
  mockResolve.mockReset();
  mockList.mockReset();
  delete process.env.MNEMOSYNE_ENTITY;
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env.MNEMOSYNE_ENTITY;
});

describe('precedence: explicit beats stored beats the only one', () => {
  it('--entity wins over everything', async () => {
    writeState({ entityId: 'pinned' }, home);
    process.env.MNEMOSYNE_ENTITY = 'from-env';
    mockResolve.mockResolvedValueOnce(CTX);
    const r = await resolveActiveEntity({ entity: 'explicit' }, { home });
    expect(r.source).toBe('flag');
    expect(mockResolve).toHaveBeenCalledWith('explicit');
  });

  it('the environment beats the stored pin, for CI and scripts', async () => {
    writeState({ entityId: 'pinned' }, home);
    process.env.MNEMOSYNE_ENTITY = 'from-env';
    mockResolve.mockResolvedValueOnce(CTX);
    const r = await resolveActiveEntity({}, { home });
    expect(r.source).toBe('env');
    expect(mockResolve).toHaveBeenCalledWith('from-env');
  });

  it('the stored pin is used when nothing else is given', async () => {
    writeState({ entityId: 'pinned' }, home);
    mockResolve.mockResolvedValueOnce(CTX);
    const r = await resolveActiveEntity({}, { home });
    expect(r.source).toBe('stored');
    expect(mockResolve).toHaveBeenCalledWith('pinned');
  });

  it('falls back to the single-entity rule with no pin at all', async () => {
    mockResolve.mockResolvedValueOnce(CTX);
    const r = await resolveActiveEntity({}, { home });
    expect(r.source).toBe('only');
    expect(mockResolve).toHaveBeenCalledWith();
  });
});

describe('a failed lookup must never destroy the pin — and each cause gets ITS remedy', () => {
  it('base caída: lanza UNA vez, remedia con doctor/DATABASE_URL y jamás sugiere entity use', async () => {
    writeState({ entityId: 'pinned', entityName: 'Cliente SA' }, home);
    mockResolve.mockRejectedValueOnce(new Error('connection terminated unexpectedly'));

    const fallo = await resolveActiveEntity({}, { home }).then(
      () => null,
      (e: unknown) => e as Error & { exitCode?: number }
    );

    expect(fallo).not.toBeNull();
    expect(fallo!.name).toBe('CliError');
    expect(fallo!.message).toMatch(/mnemosyne doctor/);
    expect(fallo!.message).toMatch(/DATABASE_URL/);
    // `entity use` necesita la base: sugerirlo aquí mandaría al usuario a
    // estrellarse con el mismo fallo otra vez.
    expect(fallo!.message).not.toMatch(/entity use/);
    // The whole point: a transient failure is not a reason to lose user state.
    expect(readState(home).entityId).toBe('pinned');
    // Sin segundo intento contra resolveEntity(): así el error salía DOS veces.
    expect(mockResolve).toHaveBeenCalledTimes(1);
  });

  it('entidad desaparecida: remedio entity use / entity unset, pin conservado, sin fallback', async () => {
    writeState({ entityId: 'deleted-entity' }, home);
    mockResolve.mockRejectedValueOnce(new Error('No active entity exists with id deleted-entity'));

    const fallo = await resolveActiveEntity({}, { home }).then(
      () => null,
      (e: unknown) => e as Error & { exitCode?: number }
    );

    expect(fallo).not.toBeNull();
    expect(fallo!.name).toBe('CliError');
    expect(fallo!.exitCode).toBe(3); // NOT_FOUND del contrato de salidas
    expect(fallo!.message).toMatch(/entity use/);
    expect(fallo!.message).toMatch(/entity unset/);
    expect(readState(home).entityId).toBe('deleted-entity');
    expect(mockResolve).toHaveBeenCalledTimes(1);
  });

  it('clears only when asked to, explicitly', () => {
    writeState({ entityId: 'pinned', entityName: 'X' }, home);
    clearActiveEntity(home);
    expect(readState(home).entityId).toBeUndefined();
  });
});

describe('esFalloDeConexion — la frontera entre «no hay base» y «no hay entidad»', () => {
  it('reconoce los códigos de red y de pg aunque el mensaje no diga nada', () => {
    for (const code of ['ECONNREFUSED', 'ETIMEDOUT', '08006', '28000', '57P01', '3D000']) {
      const err = Object.assign(new Error('boom'), { code });
      expect(esFalloDeConexion(err), `code ${code}`).toBe(true);
    }
  });

  it('reconoce las firmas de texto del primer día (role postgres, terminated, tunnel)', () => {
    for (const msg of [
      'role "postgres" does not exist',
      'connection terminated unexpectedly',
      'connect ECONNREFUSED 127.0.0.1:5432',
      'could not open SSH tunnel to bastion',
      'timed out after 3000ms',
    ]) {
      expect(esFalloDeConexion(new Error(msg)), msg).toBe(true);
    }
  });

  it('los errores de resolución de entidad NO son fallos de conexión', () => {
    for (const msg of [
      'No active entity exists with id deleted-entity',
      'No active entity matches "Demmo"',
      '"Demo" is ambiguous. Matches:',
      'There are no active legal entities in this tenant. Create one first (POST /v1/entities or seed).',
    ]) {
      expect(esFalloDeConexion(new Error(msg)), msg).toBe(false);
    }
  });
});

describe('the state file', () => {
  it('is written under the home directory, readable only by its owner', () => {
    const file = writeState({ entityId: 'e-9' }, home);
    expect(file).toBe(statePath(home));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('survives corruption: a broken cursor must not block every command', () => {
    fs.mkdirSync(path.dirname(statePath(home)), { recursive: true });
    fs.writeFileSync(statePath(home), '{ not json');
    expect(readState(home)).toEqual({});
  });

  it('ignores values of the wrong type instead of trusting them', () => {
    fs.mkdirSync(path.dirname(statePath(home)), { recursive: true });
    fs.writeFileSync(statePath(home), JSON.stringify({ entityId: 42 }));
    expect(readState(home).entityId).toBeUndefined();
  });

  it('merges rather than replacing, so unrelated keys survive', () => {
    writeState({ entityId: 'a', entityName: 'A' }, home);
    writeState({ entityId: 'b' }, home);
    expect(readState(home)).toEqual({ entityId: 'b', entityName: 'A' });
  });
});

describe('useEntity', () => {
  it('resolves before pinning, so a typo never becomes the active company', async () => {
    mockResolve.mockRejectedValueOnce(new Error('No active entity matches "Demmo"'));
    await expect(useEntity('Demmo', home)).rejects.toThrow(/Demmo/);
    expect(readState(home).entityId).toBeUndefined();
  });

  it('stores the resolved id and name', async () => {
    mockResolve.mockResolvedValueOnce(CTX);
    const { ctx } = await useEntity('Demo', home);
    expect(ctx.entityId).toBe('e-1');
    expect(readState(home)).toEqual({
      entityId: 'e-1',
      entityName: 'Demo Corp MX',
      entityLanguage: { entityId: 'e-1', entityName: 'Demo Corp MX', tag: 'es-MX' },
    });
  });
});

describe('requireExplicitEntity — a write never guesses', () => {
  it('refuses the only-entity fallback when the firm has several', async () => {
    mockResolve.mockResolvedValueOnce(CTX);
    mockList.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
    await expect(requireExplicitEntity({}, { home })).rejects.toThrow(
      expect.objectContaining({ name: 'CliError', message: expect.stringContaining('will not guess the entity') })
    );
  });

  it('allows it when there is genuinely only one', async () => {
    mockResolve.mockResolvedValueOnce(CTX);
    mockList.mockResolvedValueOnce([{ id: 'a' }]);
    expect((await requireExplicitEntity({}, { home })).entityId).toBe('e-1');
  });

  it('is satisfied by an explicit --entity', async () => {
    mockResolve.mockResolvedValueOnce(CTX);
    expect((await requireExplicitEntity({ entity: 'Demo' }, { home })).entityId).toBe('e-1');
    expect(mockList).not.toHaveBeenCalled();
  });

  it('is satisfied by a pinned entity', async () => {
    writeState({ entityId: 'pinned' }, home);
    mockResolve.mockResolvedValueOnce(CTX);
    expect((await requireExplicitEntity({}, { home })).entityId).toBe('e-1');
    expect(mockList).not.toHaveBeenCalled();
  });
});

// ============================================================
// THE ENTITY'S LANGUAGE NEXT TO THE PIN (MNE-001-468 · #655)
// ============================================================
describe('the language of the entity in context, cached for the next command', () => {
  const US = { ...CTX, entityId: 'e-us', entityName: 'Synthetic US LLC', country: 'US', currency: 'USD', language: null };
  const cacheOf = (entityId: string, tag: string) => ({ entityId, entityName: `Name of ${entityId}`, tag });
  const bytes = () => fs.readFileSync(statePath(home), 'utf-8');
  let spoken: string[];

  beforeEach(() => {
    spoken = [];
    followEntityLanguage((e) => void spoken.push(String(e.tag)));
  });
  afterEach(() => followEntityLanguage(null));

  it('is the pinned entity\'s, or the only one\'s when nothing is pinned', () => {
    expect(cachedEntityLocale(home)).toBeNull();
    writeState({ entityLanguage: cacheOf('e-us', 'en-US') }, home);
    expect(cachedEntityLocale(home)).toEqual({ tag: 'en-US', label: 'Name of e-us' });
    writeState({ entityId: 'e-us' }, home);
    expect(cachedEntityLocale(home)?.tag).toBe('en-US');
  });

  it('is ignored when it belongs to an entity that is not the pinned one', () => {
    writeState({ entityId: 'e-1', entityLanguage: cacheOf('e-us', 'en-US') }, home);
    expect(cachedEntityLocale(home)).toBeNull();
  });

  it.each([
    ['an unsupported tag', { entityId: 'e-1', entityName: 'X', tag: 'pt-BR' }],
    ['a missing name', { entityId: 'e-1', tag: 'es-MX' }],
    ['a string', 'es-MX'],
    ['null', null],
  ])('is ignored when it is %s, and the pin survives', (_what, entityLanguage) => {
    fs.mkdirSync(path.dirname(statePath(home)), { recursive: true });
    fs.writeFileSync(statePath(home), JSON.stringify({ entityId: 'e-1', entityLanguage }));
    expect(cachedEntityLocale(home)).toBeNull();
    expect(readState(home).entityId).toBe('e-1');
  });

  it('a pin written before this change gets its language when a command resolves it, and only then is the file written', async () => {
    writeState({ entityId: 'e-us', entityName: US.entityName }, home);
    mockResolve.mockResolvedValue(US);
    await resolveActiveEntity({}, { home });
    expect(cachedEntityLocale(home)).toEqual({ tag: 'en-US', label: US.entityName });
    const before = fs.statSync(statePath(home)).mtimeMs;
    const written = bytes();
    fs.utimesSync(statePath(home), 1, 1);
    await resolveActiveEntity({}, { home });
    expect(bytes()).toBe(written);
    expect(before).toBeGreaterThan(1);
    expect(fs.statSync(statePath(home)).mtimeMs).toBe(1000);
  });

  it('the only entity is cached without being pinned, and dropped when there are two', async () => {
    mockResolve.mockResolvedValueOnce(US);
    await resolveActiveEntity({}, { home });
    expect(readState(home).entityId).toBeUndefined();
    expect(cachedEntityLocale(home)?.tag).toBe('en-US');
    mockResolve.mockRejectedValueOnce(new Error('There are 2 active entities; name one.'));
    await expect(resolveActiveEntity({}, { home })).rejects.toThrow('2 active entities');
    expect(cachedEntityLocale(home)).toBeNull();
  });

  it('a pin that no longer resolves keeps the pin and loses the language; a dropped connection loses neither', async () => {
    writeState({ entityId: 'e-us', entityLanguage: cacheOf('e-us', 'en-US') }, home);
    mockResolve.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    await expect(resolveActiveEntity({}, { home })).rejects.toThrow();
    expect(cachedEntityLocale(home)?.tag).toBe('en-US');
    mockResolve.mockRejectedValueOnce(new Error('No active entity exists with id e-us'));
    await expect(resolveActiveEntity({}, { home })).rejects.toThrow();
    expect(cachedEntityLocale(home)).toBeNull();
    expect(readState(home).entityId).toBe('e-us');
  });

  it('--entity decides the language of the run and leaves the pin\'s for the next one', async () => {
    writeState({ entityId: 'e-1', entityLanguage: cacheOf('e-1', 'es-MX') }, home);
    const written = bytes();
    mockResolve.mockResolvedValueOnce(US);
    await resolveActiveEntity({ entity: 'e-us' }, { home });
    expect(spoken).toEqual(['en-US']);
    expect(bytes()).toBe(written);
  });

  it('the language is decided again once per process, by the first entity resolved', async () => {
    mockResolve.mockResolvedValueOnce(US).mockResolvedValueOnce(CTX);
    await resolveActiveEntity({ entity: 'e-us' }, { home });
    await resolveActiveEntity({ entity: 'e-1' }, { home });
    expect(spoken).toEqual(['en-US']);
  });

  it('a home that cannot be written does not fail the command', async () => {
    fs.writeFileSync(path.join(home, '.mnemosyne'), 'a file where the directory goes');
    mockResolve.mockResolvedValueOnce(US);
    await expect(resolveActiveEntity({}, { home })).resolves.toMatchObject({ source: 'only' });
  });

  it('outside the binary nothing is decided again and nothing is written', async () => {
    followEntityLanguage(null);
    mockResolve.mockResolvedValueOnce(US);
    await resolveActiveEntity({}, { home });
    await followCreatedEntity('e-us', home);
    expect(fs.existsSync(statePath(home))).toBe(false);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('an edit refreshes the cached entity and no other', () => {
    writeState({ entityLanguage: { entityId: 'e-us', entityName: US.entityName, tag: 'en-US' } }, home);
    refreshEntityLanguage({ ...CTX, language: 'en-US' }, false, home);
    expect(cachedEntityLocale(home)?.label).toBe(US.entityName);
    refreshEntityLanguage({ ...US, language: 'es-MX' }, false, home);
    expect(cachedEntityLocale(home)?.tag).toBe('es-MX');
  });

  it('unsetting the entity forgets its language too', () => {
    writeState({ entityId: 'e-us', entityLanguage: cacheOf('e-us', 'en-US') }, home);
    clearActiveEntity(home);
    expect(cachedEntityLocale(home)).toBeNull();
  });

  describe('a created entity', () => {
    const row = (id: string, country: string) => ({ id, name: `Name of ${id}`, incorporation_country: country, language: null });

    it('is cached when it is the only one', async () => {
      mockList.mockResolvedValueOnce([row('e-us', 'US')]);
      await followCreatedEntity('e-us', home);
      expect(cachedEntityLocale(home)).toEqual({ tag: 'en-US', label: 'Name of e-us' });
    });

    it('drops the only-entity language when it is the second', async () => {
      writeState({ entityLanguage: cacheOf('e-1', 'es-MX') }, home);
      mockList.mockResolvedValueOnce([row('e-1', 'MX'), row('e-us', 'US')]);
      await followCreatedEntity('e-us', home);
      expect(cachedEntityLocale(home)).toBeNull();
    });

    it('changes nothing when another entity is pinned', async () => {
      writeState({ entityId: 'e-1', entityLanguage: cacheOf('e-1', 'es-MX') }, home);
      await followCreatedEntity('e-us', home);
      expect(cachedEntityLocale(home)?.tag).toBe('es-MX');
      expect(mockList).not.toHaveBeenCalled();
    });

    it('does not fail the creation when the list cannot be read', async () => {
      mockList.mockRejectedValueOnce(new Error('connection terminated'));
      await expect(followCreatedEntity('e-us', home)).resolves.toBeUndefined();
    });
  });
});

describe('upgrade from the pre-rename state', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(home, '.mnemosine'), { recursive: true });
    fs.writeFileSync(path.join(home, '.mnemosine', 'state.json'), JSON.stringify({
      entityId: 'e-1', entityName: 'Demo Corp MX',
      entityLanguage: { entityId: 'e-1', entityName: 'Demo Corp MX', tag: 'en-US' },
    }));
  });

  it('`entity unset` drops the selection and its language for the next process too', () => {
    clearActiveEntity(home);
    expect(readState(home)).toEqual({ entityId: undefined, entityName: undefined, entityLanguage: undefined });
    expect(cachedEntityLocale(home)).toBeNull();
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['an empty new variable does not hide the old one', '', 'old-env', 'old-env'],
    ['a blank new variable does not hide the old one', '  ', 'old-env', 'old-env'],
    ['the new variable wins over the old one', 'new-env', 'old-env', 'new-env'],
    ['the new variable alone', 'new-env', undefined, 'new-env'],
    ['both empty leave the stored selection', '', '', 'e-1'],
  ])('MNEMOSYNE_ENTITY / MNEMOSINE_ENTITY: %s', async (_what, next, old, expected) => {
    vi.stubEnv('MNEMOSYNE_ENTITY', next);
    vi.stubEnv('MNEMOSINE_ENTITY', old);
    mockResolve.mockResolvedValue(CTX);
    await resolveActiveEntity({}, { home });
    expect(mockResolve).toHaveBeenLastCalledWith(expected);
    await resolveActiveEntity({ entity: 'from-flag' }, { home });
    expect(mockResolve).toHaveBeenLastCalledWith('from-flag');
  });
});
