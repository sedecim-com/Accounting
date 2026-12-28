import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect, promisify } from 'node:util';
import forge from 'node-forge';
import { closeDatabase, query } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import type { Manifiesto } from '../../src/services/backup/backup-service.js';
import { withCredential } from '../../src/services/fiscal-credentials/service.js';
import { LocalFileVault, setVaultForTesting } from '../../src/services/vault/index.js';
import { VAULT_KEY_BYTES } from '../../src/services/vault/key-file.js';
import { contentOfSealed, useThrowawayBackupKey } from '../helpers/backup-key.js';
import { startSatSimulator, type SatSimulator } from '../sat-download/sat-simulator.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-969 part 4 (plan: comment 7211504979 on #1080): the proof.
// An operator under NODE_ENV=production, with no AWS variable, keeps an
// e.firma on the firm's own machine, through the real CLI and a real
// Postgres. The e.firma, its password and every vault key are generated
// here, and the SAT is a simulator on 127.0.0.1 (invariant 7).
//
// The tests run in order and share one canary: everything any of them
// prints, throws, logs or writes is searched at the end for the secret and
// for the keys, raw, in hex and in base64.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosyne.ts');
const RFC = 'VAU010101AB1';
const LONG = 900_000;

let f: Fixture;
let email: string;
let sim: SatSimulator;
let tmp: string;
let home: string;
let vaultDir: string;
let keyA: string;
let keyB: string;
let other: string;
let cer: string;
let key: string;
let ref: string;
const password = `canary-${crypto.randomUUID()}`;
const secrets: Buffer[] = [Buffer.from(password)];

/** Everything that was printed, thrown or written, with where it came from. */
const seen: Array<{ from: string; bytes: Buffer }> = [];
const see = (from: string, what: string | Buffer) => void seen.push({ from, bytes: Buffer.from(what) });

const secretFile = () => path.join(vaultDir, `${ref}.enc`);
const at = (name: string) => path.join(tmp, 'keys', name);

type Env = Record<string, string | undefined>;
const vaultEnv = (over: Env = {}): Env => ({
  NODE_ENV: 'production', VAULT_BACKEND: 'local-file', VAULT_DIR: vaultDir, VAULT_KEY_FILE: keyA, ...over,
});

interface Run {
  code: number | null;
  text: string;
}

/**
 * The CLI as an operator runs it: in a folder and a home of its own, so no
 * `.env` of a checkout answers for it. Each answer is typed when its question
 * is on the screen.
 */
async function cli(args: string[], over: Env = {}, answers: Array<[RegExp, string]> = []): Promise<Run> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(AWS|VAULT|PAC|npm)_|_API_KEY$/i.test(k)) delete env[k];
  Object.assign(env, {
    HOME: home, NO_COLOR: '1', MNEMOSYNE_LOCALE: 'en-US', MNEMOSYNE_TENANT: f.tenantId,
    JWT_SECRET: crypto.randomBytes(32).toString('hex'), ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    SAT_DESCARGA_AUTH_URL: sim.url, SAT_DESCARGA_SOLICITA_URL: `${sim.base}/Solicita`,
    SAT_DESCARGA_VERIFICA_URL: `${sim.base}/Verifica`, SAT_DESCARGA_DESCARGA_URL: `${sim.base}/Descarga`,
    ...vaultEnv(over),
  });
  const child = spawn(TSX, [CLI, ...args], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let text = '';
  let asked = 0;
  const pending = [...answers];
  const read = (c: Buffer) => {
    text += c.toString('utf8');
    const m = pending[0]?.[0].exec(text.slice(asked));
    if (!m) return;
    asked = text.length;
    child.stdin.write(`${pending.shift()![1]}\n`);
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  see(`mnemosyne ${args.slice(0, 3).join(' ')}`, text);
  return { code, text };
}

const inEntity = (...args: string[]) => [...args, '-e', f.entityId];
const PASSWORD = /password \(not shown\)/;
const CONSENT = /--yes does not skip this\)/;
const credAdd = (over: Env = {}, typed = password) =>
  cli(inEntity('sat', 'cred', 'add', '--cer', cer, '--key', key, '-u', email, '--live'), over, [[PASSWORD, typed], [CONSENT, 'accept']]);
/** A use of the e.firma: a metadata request, which signs through withCredential. */
const use = (over: Env = {}) =>
  cli(inEntity('sat', 'download', 'create', '--since', '2026-06-01', '--until', '2026-06-02',
    '--direction', 'issued', '--kind', 'metadata', '-u', email, '--live', '--yes'), over);

const accessLog = async () =>
  (await query<{ outcome: string; error: string | null }>(
    'SELECT outcome, error FROM fiscal_credential_access_log WHERE entity_id = $1 ORDER BY accessed_at, id', [f.entityId]
  )).rows;

/** The ways a value travels: raw, hex, and base64 at each of its three alignments. */
function forms(value: Buffer): Buffer[] {
  const hex = value.toString('hex');
  const b64 = [0, 1, 2].map((shift) => {
    const whole = Buffer.concat([Buffer.alloc(shift), value]);
    const end = Math.floor(whole.byteLength / 3) * 4; // the group a neighbour byte would change is left out
    return whole.toString('base64').slice(shift === 0 ? 0 : 4, end);
  });
  const text = [hex, hex.toUpperCase(), ...b64, ...b64.map((s) => s.replace(/\+/g, '-').replace(/\//g, '_'))];
  return [value, ...text.map((s) => Buffer.from(s))];
}

/** Three stretches of a long value, so that a part of it is found too. */
const stretches = (long: Buffer) => [0.25, 0.5, 0.75].map((x) => {
  const start = Math.floor(long.byteLength * x);
  return Buffer.from(long.subarray(start, start + 24));
});

const leaksIn = (bytes: Buffer): number[] =>
  secrets.flatMap((s, i) => (forms(s).some((n) => bytes.includes(n)) ? [i] : []));

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mne969-')));
  home = path.join(tmp, 'home');
  vaultDir = path.join(tmp, 'data', 'vault');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(tmp, 'keys'), { mode: 0o700 });
  keyA = at('a.key');
  keyB = at('b.key');
  other = at('other.key');
  cer = path.join(tmp, 'firma.cer');
  key = path.join(tmp, 'firma.key');

  // A self-signed certificate shaped like an e.firma, and its encrypted key as the SAT issues them.
  const pair = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = pair.publicKey;
  cert.serialNumber = '3030303031303030303030303030303030313436';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  const subject = [{ name: 'commonName', value: 'SYNTHETIC FIRM' }, { name: 'serialNumber', value: RFC }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'keyUsage', digitalSignature: true, keyEncipherment: true, dataEncipherment: true }]);
  cert.sign(pair.privateKey, forge.md.sha256.create());
  const der = (asn1: forge.asn1.Asn1) => Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
  const plainKey = forge.pki.privateKeyToAsn1(pair.privateKey);
  const sealedKey = der(forge.pki.encryptPrivateKeyInfo(forge.pki.wrapRsaPrivateKey(plainKey), password, { algorithm: '3des' }));
  fs.writeFileSync(cer, der(forge.pki.certificateToAsn1(cert)));
  fs.writeFileSync(key, sealedKey, { mode: 0o600 });
  secrets.push(...stretches(der(plainKey)), ...stretches(sealedKey));

  f = await crearInquilino('MNE-001-969 production vault');
  await query('UPDATE legal_entities SET tax_id = $1 WHERE id = $2 AND tenant_id = $3', [RFC, f.entityId, f.tenantId]);
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  ref = `${f.tenantId}.${f.entityId}.efirma`;
  sim = await startSatSimulator();
}, 180_000);

afterAll(async () => {
  setVaultForTesting(null);
  vi.unstubAllEnvs();
  await sim?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

describe('MNE-001-969 · the production vault, by the CLI, with no AWS variable', () => {
  let idA: string;
  let idB: string;
  /** The folder as it was under the first key, with the e.firma in it. */
  let copy: string;
  /** The version the database named when it was copied. */
  let copied: string;

  it('without a vault configured, production keeps no e.firma', async () => {
    const r = await credAdd({ VAULT_BACKEND: undefined });
    expect(r.code, r.text).not.toBe(0);
    expect(r.text).toContain('VAULT_BACKEND is not configured');
    expect(fs.existsSync(vaultDir)).toBe(false);
    expect((await query('SELECT 1 FROM fiscal_credentials WHERE entity_id = $1', [f.entityId])).rowCount).toBe(0);
  }, LONG);

  it('vault key create, sat cred add, sat cred status and a use of the e.firma work', async () => {
    const ids: string[] = [];
    for (const file of [keyA, keyB, other]) {
      const r = await cli(['vault', 'key', 'create', '--output', file], { VAULT_KEY_FILE: undefined });
      expect(r.code, r.text).toBe(0);
      ids.push(/key id ([0-9a-f]{16})/.exec(r.text)![1]);
      secrets.push(Buffer.from(fs.readFileSync(file).subarray(-VAULT_KEY_BYTES)));
    }
    [idA, idB] = ids;

    const added = await credAdd();
    expect(added.code, added.text).toBe(0);
    expect(added.text).toContain('local-file');
    expect(added.text, 'the password is typed without echo').not.toContain(password);
    expect(fs.statSync(secretFile()).mode & 0o777).toBe(0o600);
    const row = await query('SELECT vault_backend, vault_ref, status FROM fiscal_credentials WHERE entity_id = $1', [f.entityId]);
    expect(row.rows).toEqual([{ vault_backend: 'local-file', vault_ref: ref, status: 'active' }]);

    const status = await cli(inEntity('sat', 'cred', 'status'));
    expect(status.code, status.text).toBe(0);
    expect(status.text).toContain(`${RFC} · active`);
    expect(status.text).toContain(`key ${idA}`);

    const used = await use();
    expect(used.code, used.text).toBe(0);
    expect(sim.actions.length).toBeGreaterThan(0);
    // One row per decryption, as with any other backend: the token and the signed request.
    expect(new Set((await accessLog()).map((l) => l.outcome))).toEqual(new Set(['success']));
  }, LONG);

  it('a wrong password and an unsafe key store nothing, even with the material in memory', async () => {
    const before = fs.readFileSync(secretFile());
    const wrong = await credAdd({}, `${password}x`);
    expect(wrong.code, wrong.text).toBe(4);
    fs.chmodSync(keyA, 0o640);
    const unsafe = await credAdd();
    fs.chmodSync(keyA, 0o600);
    expect(unsafe.code, unsafe.text).not.toBe(0);
    expect(unsafe.text).toContain('can be read or written by other users');
    expect(fs.readFileSync(secretFile()).equals(before)).toBe(true);
  }, LONG);

  it('every failed use is refused with its reason, before the SAT is called', async () => {
    const older = fs.readFileSync(secretFile());
    expect((await credAdd()).code).toBe(0); // the same e.firma again: a new version of the file
    copy = path.join(tmp, 'copy-under-a');
    fs.cpSync(vaultDir, copy, { recursive: true });
    copied = (await query<{ v: string }>('SELECT vault_version AS v FROM fiscal_credentials WHERE entity_id = $1', [f.entityId])).rows[0].v;
    const good = fs.readFileSync(secretFile());
    const altered = Buffer.from(good);
    altered[altered.byteLength - 1] ^= 1;
    const inside = path.join(vaultDir, 'vault.key');
    const above = path.join(tmp, 'data', 'vault.key');
    const loose = at('loose.key');
    const notAKey = at('secret-as-key');
    fs.copyFileSync(keyA, inside);
    fs.copyFileSync(keyA, above);
    fs.copyFileSync(keyA, loose);
    fs.chmodSync(loose, 0o644);
    // The worst content a refusal could echo: the secret and the keys themselves.
    fs.writeFileSync(notAKey, Buffer.concat(secrets), { mode: 0o600 });
    const put = (content: Buffer) => () => fs.writeFileSync(secretFile(), content);

    // NOTE: src/services/vault/ (CODEOWNERS) was left out of the rename, so its messages keep the old name.
    // `logged`: the vault was built and a secret file was asked for, so withCredential leaves its error row.
    const cases: Array<{ why: string; env?: Env; before?: () => void; says: string; logged?: true }> = [
      { why: 'no backend', env: { VAULT_BACKEND: undefined }, says: 'VAULT_BACKEND is not configured' },
      { why: 'local-dev', env: { VAULT_BACKEND: 'local-dev' }, says: 'must NOT be used in production' },
      { why: 'no key file named', env: { VAULT_KEY_FILE: undefined }, says: 'requires VAULT_KEY_FILE' },
      { why: 'key missing', env: { VAULT_KEY_FILE: at('gone.key') }, says: 'does not exist' },
      { why: 'key readable by others', env: { VAULT_KEY_FILE: loose }, says: 'can be read or written by other users' },
      { why: 'key inside the vault folder', env: { VAULT_KEY_FILE: inside }, says: 'must live outside the vault data folder' },
      { why: 'key in the folder that holds the vault', env: { VAULT_KEY_FILE: above }, says: 'must live outside the vault data folder' },
      { why: 'not a key', env: { VAULT_KEY_FILE: notAKey }, says: 'is not a Mnemosine vault key' },
      { why: 'another key', env: { VAULT_KEY_FILE: other }, says: `needs key ${idA}`, logged: true },
      { why: 'altered file', before: put(altered), says: 'did not open', logged: true },
      { why: 'older file put back', before: put(older), says: 'is not the version the database names', logged: true },
      { why: 'plain secret in its place', before: put(Buffer.concat(secrets)), says: 'is not a Mnemosine vault file', logged: true },
      { why: 'file gone', before: () => fs.rmSync(secretFile()), says: 'does not exist in the local vault', logged: true },
    ];
    const calls = sim.actions.length;
    for (const c of cases) {
      const rows = (await accessLog()).length;
      c.before?.();
      const r = await use(c.env);
      expect(r.code, `${c.why}: ${r.text}`).not.toBe(0);
      expect(r.text, c.why).toContain(c.says);

      // The same failure inside the process, where the stack and the cause can be read.
      for (const [k, v] of Object.entries(vaultEnv(c.env))) vi.stubEnv(k, v);
      setVaultForTesting(null);
      const err: unknown = await withCredential(
        f.entityId, f.tenantId, { purpose: 'healthcheck', actor: email, unattended: false }, async () => 'opened'
      ).catch((e: unknown) => e);
      vi.unstubAllEnvs();
      setVaultForTesting(null);
      expect(err, c.why).toBeInstanceOf(Error);
      expect((err as Error).message, c.why).toContain(c.says);
      expect((err as Error).cause, c.why).toBeUndefined();
      see(`error: ${c.why}`, [inspect(err, { showHidden: true, depth: 10 }), (err as Error).stack, JSON.stringify(err)].join('\n'));

      const added = (await accessLog()).slice(rows);
      expect(added.map((l) => l.outcome), c.why).toEqual(c.logged ? ['error', 'error'] : []);
      for (const l of added) expect(l.error, c.why).toContain(c.says);
      fs.writeFileSync(secretFile(), good, { mode: 0o600 });
    }
    expect(sim.actions).toHaveLength(calls);
    for (const file of [inside, above, loose, notAKey]) fs.rmSync(file);
    expect((await use()).code, 'with everything back in place it opens again').toBe(0);
  }, LONG);

  it('doctor names the backend and the key, and the credential whose file is gone', async () => {
    const check = async () => {
      const r = await cli(['doctor', '--json']);
      const all = JSON.parse(r.text.slice(r.text.indexOf('['), r.text.lastIndexOf(']') + 1)) as Array<{ id: string; level: string; detail: string }>;
      return all.find((c) => JSON.stringify(c).includes('vault-backend-usable'))!;
    };
    // Other specs of the same run leave credentials of a test backend, so only this one is asserted.
    const present = await check();
    expect(present.detail).toContain(`local-file, key id ${idA}`);
    expect(present.detail).not.toContain(ref);
    const away = path.join(tmp, 'away.enc');
    fs.renameSync(secretFile(), away);
    const gone = await check();
    fs.renameSync(away, secretFile());
    expect(gone.level).toBe('fail');
    expect(gone.detail).toContain(ref);
  }, LONG);

  it('with the key lost, another key and the same e.firma loaded again are a working vault', async () => {
    fs.renameSync(keyA, at('lost.key'));
    expect((await use({ VAULT_KEY_FILE: other })).code).not.toBe(0);
    const again = await credAdd({ VAULT_KEY_FILE: other });
    expect(again.code, again.text).toBe(0);
    const used = await use({ VAULT_KEY_FILE: other });
    expect(used.code, used.text).toBe(0);
    fs.renameSync(at('lost.key'), keyA);
  }, LONG);

  it('after a rotation the new key opens the vault and the old one does not', async () => {
    fs.chmodSync(keyB, 0o644);
    const rotate = () => cli(['vault', 'key', 'rotate', '--new-key-file', keyB, '--yes'], { VAULT_KEY_FILE: other });
    const refused = await rotate();
    expect(refused.code, refused.text).toBe(5);
    fs.chmodSync(keyB, 0o600);
    const r = await rotate();
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain(idB);
    expect((await use({ VAULT_KEY_FILE: keyB })).code).toBe(0);
    expect((await use({ VAULT_KEY_FILE: other })).text).toContain(`needs key ${idB}`);
  }, LONG);

  it('a revocation deletes the file, and an older copy of the folder still opens with the key it was made under', async () => {
    const r = await cli(inEntity('sat', 'cred', 'revoke', '-u', email, '--reason', 'e.firma renewed', '--yes'), { VAULT_KEY_FILE: keyB });
    expect(r.code, r.text).toBe(0);
    expect(fs.readdirSync(vaultDir)).toEqual([]);
    expect((await use({ VAULT_KEY_FILE: keyB })).code).not.toBe(0);

    // What docs/RUNBOOK.md and the wiki tell the operator, measured.
    const open = (keyFile: string) =>
      new LocalFileVault({ dir: copy, keyFile }).get(
        { tenantId: f.tenantId, entityId: f.entityId, kind: 'efirma' }, { ref, backend: 'local-file', version: copied }
      );
    expect((await open(keyA)).includes(password)).toBe(true);
    await expect(open(keyB)).rejects.toThrow(`needs key ${idA}`);
  }, LONG);

  it('backup create names the backend and the key a restore needs; with an unsafe key it still backs up and says why', async () => {
    const mine = useThrowawayBackupKey();
    const back = async (name: string, over: Env): Promise<{ dump: string; manifest: Manifiesto }> => {
      const target = path.join(tmp, name);
      const r = await cli(['backup', 'create', '--target', target], over);
      expect(r.code, r.text).toBe(0);
      const files = fs.readdirSync(target);
      const manifest = fs.readFileSync(path.join(target, files.find((x) => x.endsWith('.manifiesto.json'))!));
      see(`${name}: manifest`, manifest);
      return { dump: path.join(target, files.find((x) => x.endsWith('.dump'))!), manifest: JSON.parse(manifest.toString()) as Manifiesto };
    };
    const { dump, manifest } = await back('backup', { VAULT_KEY_FILE: keyB });
    expect(manifest.vault).toEqual({ backend: 'local-file', keyId: idB });
    expect(manifest.noIncluye.join(' ')).toMatch(/VAULT_DIR.*VAULT_KEY_FILE/);

    see('dump', fs.readFileSync(dump));
    const plain = path.join(tmp, 'opened.dump');
    fs.writeFileSync(plain, await contentOfSealed(dump, mine.file));
    const { stdout } = await promisify(execFile)('pg_restore', ['--file=-', plain], { encoding: 'buffer', maxBuffer: 1024 ** 3 });
    fs.rmSync(plain);
    fs.rmSync(path.dirname(dump), { recursive: true });
    // The dump really holds the rows of this story: the reference and the failures.
    expect(stdout.includes(ref)).toBe(true);
    expect(stdout.includes('is not the version the database names')).toBe(true);
    expect(leaksIn(stdout), 'the dump, expanded').toEqual([]);

    fs.chmodSync(keyB, 0o644);
    const unsafe = await back('backup-unsafe-key', { VAULT_KEY_FILE: keyB });
    fs.chmodSync(keyB, 0o600);
    fs.rmSync(path.dirname(unsafe.dump), { recursive: true });
    mine.restore();
    expect(unsafe.manifest.vault).toEqual({ backend: 'local-file', keyId: null, keyRefused: 'permissions' });
  }, LONG);

  it('canary: neither the e.firma nor a key is in any output, error, log, manifest or vault file', async () => {
    for (const table of ['fiscal_credential_access_log', 'audit_log', 'fiscal_credentials']) {
      const { rows } = await query<{ row: string }>(`SELECT row_to_json(x)::text AS row FROM ${table} x`);
      expect(rows.length, table).toBeGreaterThan(0);
      see(table, rows.map((r) => r.row).join('\n'));
    }
    for (const file of [vaultDir, copy, home].flatMap(filesUnder)) see(file, Buffer.concat([Buffer.from(`${file}\n`), fs.readFileSync(file)]));
    expect(seen.length).toBeGreaterThan(40);
    expect(seen.filter((s) => leaksIn(s.bytes).length > 0).map((s) => `${s.from}: ${leaksIn(s.bytes).join(', ')}`)).toEqual([]);

    // The control: each value is found in each form, wherever it starts.
    expect(secrets).toHaveLength(1 + 6 + 3);
    secrets.forEach((s, i) => {
      for (const lead of ['', 'x', 'xy']) {
        const inside = Buffer.concat([Buffer.from(lead), s, Buffer.from('tail')]);
        for (const e of ['latin1', 'hex', 'base64', 'base64url'] as const) {
          const haystack = e === 'latin1' ? inside : Buffer.from(inside.toString(e));
          expect(leaksIn(haystack), `${i} ${e}`).toContain(i);
        }
      }
    });
  }, LONG);
});
