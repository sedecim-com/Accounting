import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { restoreNextSteps } from '../../../src/services/backup/backup-service.js';

/**
 * MNE-001-1218: the commands `backup restore` prints. They were run as printed
 * against a scratch cluster; here is what can be held without one.
 */
const ROOT = path.resolve(__dirname, '..', '..', '..');
const steps = restoreNextSteps('restored_db', 'mnemosine_backup', false);
const command = (step: string): string => steps.find((s) => s.step === step)!.run!;

describe('what a restore leaves to do', () => {
  it('creates the roles before handing anything over to one of them, and ends checking', () => {
    expect(steps.map((s) => s.step)).toEqual(['roles', 'owner', 'env', 'isolation', 'doctor']);
    expect(steps.find((s) => s.step === 'env')).toEqual({
      step: 'env', run: null, variables: ['DATABASE_URL', 'MIGRATION_DATABASE_URL'],
    });
  });

  it('the passwords reach psql through the pipe, and a missing one sends nothing', () => {
    const [producer] = command('roles').split(' | psql');
    const run = (env: Record<string, string>) =>
      spawnSync('sh', ['-c', producer], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });

    const both = run({ APP_PW: 'one', OWNER_PW: 'two' });
    expect(both.stdout.startsWith('\\set app_pw one\n\\set owner_pw two\n')).toBe(true);
    expect(both.stdout).toContain(fs.readFileSync(path.join(ROOT, 'scripts/provision-roles.sql'), 'utf8'));

    expect(run({ APP_PW: 'one' }).stdout).toBe('');
    expect(run({ APP_PW: '', OWNER_PW: 'two' }).stdout).toBe('');
  });

  it('withdraws from PUBLIC every function a migration withdraws: the dump carries no permissions', () => {
    const migrations = path.join(ROOT, 'src/database/migrations');
    const withdrawn = fs
      .readdirSync(migrations)
      .flatMap((f) =>
        fs.readFileSync(path.join(migrations, f), 'utf8').match(/^\s*REVOKE [^;]*\bON FUNCTION\b[^;]*\bFROM PUBLIC\b/gim) ?? []
      )
      .map((sql) => sql.trim().replace(/\s+/g, ' '));
    expect(withdrawn.length).toBeGreaterThan(0);
    for (const sql of withdrawn) expect(command('owner')).toContain(`-c '${sql}'`);
  });

  it('quotes a role whose name needs it', () => {
    expect(restoreNextSteps('d', 'Backup Role', false)[1].run).toContain('REASSIGN OWNED BY "Backup Role" TO');
  });

  it('the superuser of the cluster cannot hand over: a restore by a backup role is what is left', () => {
    expect(restoreNextSteps('d', 'postgres', true)).toEqual([{ step: 'restore-as-backup-role', run: null }]);
  });
});
