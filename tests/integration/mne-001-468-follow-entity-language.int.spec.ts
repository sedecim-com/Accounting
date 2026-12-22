import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createEntity } from '../../src/services/entity/entity-service.js';
import { DEFAULT_LOCALE } from '../../src/i18n/locale.js';

/**
 * MNE-001-468 (#655): the real binary, on a machine where nobody chose a
 * language, against the real database. The default and what it falls back to
 * are read from DEFAULT_LOCALE, so the day it flips nothing here is rewritten.
 * All data is synthetic.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosine.ts');

const MX = 'MXL010101AB1';
const US = '987650468';

let f: Fixture;
let home: string;

beforeAll(async () => {
  f = await crearInquilino('MNE-468 follow the entity');
  await createEntity({ name: 'Sintetica SA', taxId: MX, country: 'MX', tenantId: f.tenantId, createdBy: f.userId });
  await createEntity({ name: 'Synthetic US LLC', taxId: US, country: 'USA', tenantId: f.tenantId, createdBy: f.userId });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne468-'));
}, 120_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

function cli(...args: string[]): { out: string; err: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, NO_COLOR: '1', MNEMOSINE_TENANT: f.tenantId };
  delete env.MNEMOSINE_LOCALE;
  delete env.MNEMOSINE_LANG;
  delete env.MNEMOSINE_ENTITY;
  const r = spawnSync(TSX, [CLI, ...args], { cwd: home, encoding: 'utf-8', timeout: 120_000, env });
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  return { out: r.stdout, err: r.stderr };
}
const usage = (): string => cli('--help').out.trimStart().split(/\s+/)[0];
const state = (): { entityId?: string; entityLanguage?: { tag: string } } =>
  JSON.parse(fs.readFileSync(path.join(home, '.mnemosine', 'state.json'), 'utf-8')) as never;

describe('the binary follows the entity, from `entity use` to `entity archive`', () => {
  it('entity use caches the language, and says when the next commands will change it', () => {
    const other = DEFAULT_LOCALE === 'es-MX' ? US : MX;
    const same = other === US ? MX : US;
    expect(cli('entity', 'use', same).err).not.toContain('mnemosine lang');
    expect(cli('entity', 'use', other).err).toContain(`mnemosine lang ${DEFAULT_LOCALE}`);

    cli('entity', 'use', US);
    expect(state().entityLanguage?.tag).toBe('en-US');
    expect(usage()).toBe('Usage:');
    cli('entity', 'use', MX);
    expect(usage()).toBe('Uso:');
  }, 240_000);

  it('with the Mexican entity pinned, a command on the US one prints English and help stays Spanish', () => {
    expect(cli('entity', 'show', US, '--format', 'table').out).toMatch(/en-US\s+jurisdiction\s/);
    expect(cli('entity', 'show', '--entity', US, '--format', 'table').out).toMatch(/en-US\s+jurisdiction\s/);
    expect(cli('entity', 'show', '--format', 'table').out).toMatch(/es-MX\s+jurisdicción\s/);
    expect(usage()).toBe('Uso:');
  }, 240_000);

  it('entity edit --language of the pinned entity reaches the next help', () => {
    cli('entity', 'edit', MX, '--language', 'en-US');
    expect(usage()).toBe('Usage:');
    cli('entity', 'edit', US, '--language', 'es-MX');
    expect(usage()).toBe('Usage:');
  }, 240_000);

  it('entity archive of the pinned entity, and entity unset, forget it', () => {
    cli('entity', 'archive', MX, '--yes', '--reason', 'synthetic');
    expect(state()).toEqual({});
    cli('entity', 'use', US);
    cli('entity', 'unset');
    expect(state()).toEqual({});
  }, 240_000);
});
