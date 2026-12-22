import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

// The hidden prompt of `sat cred add` (MNE-001-969), run in a process of its
// own because it owns the real stdin and stdout.
const ROOT = path.resolve(__dirname, '..', '..');

it('sat cred add: what is typed at the password prompt is read whole and never printed', async () => {
  const typed = `canary-${randomUUID()}`;
  const script =
    "import('./src/cli/sat-commands.ts').then(async (m) => {" +
    " const s = await (m.askHidden ?? m.default.askHidden)('Password (not shown): ');" +
    " process.stdout.write('read ' + [...s].reverse().join('') + '\\n'); process.exit(0); })";
  const child = spawn(path.join(ROOT, 'node_modules', '.bin', 'tsx'), ['-e', script], { cwd: ROOT, stdio: 'pipe' });
  let out = '';
  let answered = false;
  const read = (c: Buffer) => {
    out += c.toString('utf8');
    if (answered || !out.includes('(not shown): ')) return;
    answered = true;
    child.stdin.write(`${typed}\n`);
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  const code = await new Promise((resolve) => child.on('close', resolve));
  expect(code, out).toBe(0);
  expect(out).toContain(`read ${[...typed].reverse().join('')}`);
  expect(out).not.toContain(typed);
}, 60_000);
