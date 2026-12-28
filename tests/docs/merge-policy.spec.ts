import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(resolve(path), 'utf8');
const rules = read('.github/CODEOWNERS').split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => line.split(/\s+/))
  .reverse();

const ownerOf = (file: string): string[] | undefined => rules.find(([path]) =>
  path.endsWith('/') ? `/${file}`.startsWith(path) : `/${file}` === path,
)?.slice(1);

describe('risk-based merge policy', () => {
  it('restricts CODEOWNERS to concrete existing root paths with a single owner', () => {
    const paths = new Set<string>();
    for (const [path, ...owners] of rules) {
      expect(path).toMatch(/^\/[\w./-]+$/);
      expect(paths.has(path), path).toBe(false);
      paths.add(path);
      expect(owners, path).toEqual(['@vic2099']);
      const stat = statSync(resolve(`.${path}`));
      expect(path.endsWith('/') ? stat.isDirectory() : stat.isFile(), path).toBe(true);
    }
  });

  it.each([
    'src/services/accounting/posting.ts', 'src/services/fiscal/iva-workpaper.ts',
    'src/services/payroll/common/employee-service.ts', 'src/services/entity/fiscal-identity.ts',
    'src/auth/roles.ts', 'src/api/rest/middleware/auth.ts', 'src/database/scope.ts',
    'src/database/rls-policies.sql', 'scripts/provision-roles.sql', 'src/ai/floor.ts',
    'src/services/fiscal-credentials/certificate.ts', 'src/services/vault/index.ts',
    'src/database/migrate.ts', 'docs/openapi.json', 'docker/Dockerfile', 'firebase.json',
    '.github/workflows/ci.yml', '.github/CODEOWNERS', 'docs/ROUTING.md', 'AGENTS.md',
  ])('reserves %s for the owner', (file) => {
    expect(statSync(resolve(file)).isFile()).toBe(true);
    expect(ownerOf(file)).toEqual(['@vic2099']);
  });

  it.each(['docs/PROCESS.md', 'CONTRIBUTING.md', 'src/gateway/public/app.css', 'tests/docs/merge-policy.spec.ts'])(
    'does not reserve routine path %s', (file) => expect(ownerOf(file)).toBeUndefined(),
  );

  it('reserves every existing migration', () => {
    const dir = 'src/database/migrations';
    const migrations = readdirSync(dir).filter((file) => file.endsWith('.sql'));
    expect(migrations.length).toBeGreaterThan(0);
    for (const file of migrations) expect(ownerOf(`${dir}/${file}`), file).toEqual(['@vic2099']);
  });

  it('reserves each path that triggers the web deployment on push', () => {
    const push = read('.github/workflows/deploy-firebase.yml').split(/^  push:\s*$/m)[1]?.split(/^\S/m)[0];
    expect(push).toContain('branches: [develop]');
    const paths = [...(push ?? '').matchAll(/^ {6}- '([^']+)'$/gm)].map((match) => match[1]);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      const rule = path.endsWith('/**') ? path.slice(0, -2) : path;
      expect(ownerOf(rule), path).toEqual(['@vic2099']);
    }
  });

  it('defaults to A2, permits non-critical D3 and requires a review hold for off-path risk', () => {
    const routing = read('docs/ROUTING.md');
    expect(routing).toMatch(/^\| \*\*A2 .*valor por omisión/im);
    expect(routing).toMatch(/^\| \*\*D3\*\*.*auto-merge/im);
    expect(routing).toMatch(/^\| \*\*D4\*\*.*@vic2099/im);
    expect(routing).toMatch(/FUSION-HUMANA.*warden\/review.*pending.*APPROVE.*@vic2099/);
    for (const doc of ['docs/PROCESS.md', 'CONTRIBUTING.md']) {
      expect(read(doc)).toContain('FUSION-HUMANA');
      expect(read(doc)).not.toMatch(/D1–D2\s*\/\s*A1–A2|D3–D4\s*\/\s*A3/);
    }
  });
});
