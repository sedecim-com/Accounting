import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import * as path from 'node:path';
import { outputDelivered, render, toleratesAReaderThatLeaves, type Row } from '../../../src/cli/kernel/output.js';

// ============================================================
// WHAT A COMMAND PRINTED REACHES ITS READER BEFORE THE PROCESS ENDS (MNE-001-1456)
//
// `process.exit` drops what a pipe has not taken yet. A test that replaces
// `stdout.write` never sees it: the bytes are in memory. So the first block
// runs the real binary against a reader in another process that does not read
// until the command has had time to end. `completion bash` needs no database
// and prints more than a pipe holds.
// ============================================================

const ROOT = path.join(__dirname, '..', '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosyne.ts');

/** `completion bash | <reader>`: what the reader printed, the exit code of the command and its stderr. */
function through(reader: string): { out: string; code: string; err: string } {
  const r = spawnSync(
    'bash',
    ['-c', `"$0" "$1" completion bash | ${reader}; code=\${PIPESTATUS[0]}; echo "exit $code" >&2`, TSX, CLI],
    { cwd: ROOT, encoding: 'utf-8', timeout: 170_000, maxBuffer: 1 << 24, env: { ...process.env, NO_COLOR: '1' } }
  );
  const [, err, code] = /^([\s\S]*)exit (\d+)\n$/.exec(r.stderr) ?? [undefined, r.stderr, 'none'];
  return { out: r.stdout, code, err };
}

describe('the real binary, with its reader in another process', () => {
  it('a reader that starts late gets every byte, and the command exits 0', () => {
    // The whole text, by the route that cannot lose any: node writes to a file before `write` returns.
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'delivered-')), 'whole.txt');
    const redirected = spawnSync(TSX, [CLI, 'completion', 'bash'], {
      cwd: ROOT, timeout: 170_000, stdio: ['ignore', openSync(file, 'w'), 'inherit'], env: { ...process.env, NO_COLOR: '1' },
    });
    const whole = readFileSync(file, 'utf-8');
    const late = through('(sleep 8; cat)');
    // Over what a pipe holds (64 KiB): below it the end of the process could lose nothing.
    expect(late.out.length).toBeGreaterThan(100_000);
    expect(late.out).toBe(whole);
    expect([redirected.status, late.code]).toEqual([0, '0']);
  }, 180_000);

  it('a reader that leaves after ten bytes ends the command with no stack trace', () => {
    const left = through('head -c 10');
    expect(left.out).toHaveLength(10);
    expect(left.err).toBe('');
    expect(left.code).toBe('0');
  }, 180_000);

  // /dev/full refuses every write with ENOSPC, as a full disk does; only Linux has it.
  it.runIf(existsSync('/dev/full'))('a write the disk refuses ends the command as failed, and says why', () => {
    const full = spawnSync(TSX, [CLI, 'completion', 'bash'], {
      cwd: ROOT, encoding: 'utf-8', timeout: 170_000, stdio: ['ignore', openSync('/dev/full', 'w'), 'pipe'], env: { ...process.env, NO_COLOR: '1' },
    });
    expect(full.status).toBe(1);
    expect(full.stderr).toContain('ENOSPC');
  }, 180_000);
});

describe('outputDelivered', () => {
  const stream = (write: Writable['_write']) => new Writable({ write }) as unknown as NodeJS.WriteStream;

  it('waits for the last chunk a slow stream has queued', async () => {
    const taken: string[] = [];
    const slow = stream((chunk: Buffer, _encoding, done) => { setTimeout(() => { taken.push(String(chunk)); done(); }, 20); });
    slow.write('one'); slow.write('two'); slow.write('three');
    expect(taken).toEqual([]);
    await outputDelivered([slow]);
    expect(taken.slice(0, 3)).toEqual(['one', 'two', 'three']);
  });

  it('ends at once with nothing queued, and with a stream already closed', async () => {
    const never = stream(() => undefined);
    await outputDelivered([never]);
    const closed = stream((_chunk, _encoding, done) => done());
    closed.destroy();
    await outputDelivered([closed]);
  });

  it('a write that has already failed is announced before the wait ends, with nothing queued', async () => {
    const seen: string[] = [];
    const full = stream((_chunk, _encoding, done) => done(Object.assign(new Error('no space'), { code: 'ENOSPC' })));
    full.on('error', (error: NodeJS.ErrnoException) => seen.push(String(error.code)));
    full.write('one');
    expect([seen, full.writableLength]).toEqual([[], 0]);
    await outputDelivered([full]);
    expect(seen).toEqual(['ENOSPC']);
  });

  it('a reader that leaves while it waits ends the wait; any other error is still an error', async () => {
    const broken = stream((_chunk, _encoding, done) => {
      setTimeout(() => done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), 5);
    });
    toleratesAReaderThatLeaves([broken]);
    broken.write('one');
    await outputDelivered([broken]);

    const full = stream((_chunk, _encoding, done) => done());
    toleratesAReaderThatLeaves([full]);
    expect(() => full.emit('error', Object.assign(new Error('no space'), { code: 'ENOSPC' }))).toThrow('no space');
    expect(() => full.emit('error', Object.assign(new Error('left'), { code: 'EPIPE' }))).not.toThrow();
  });
});

describe('the table of a list with no limit', () => {
  it('150,000 rows print, and the column is as wide as its widest value, wherever it is', () => {
    const rows: Row[] = Array.from({ length: 150_000 }, (_, i) => ({ number: `P-${i}`, note: i === 149_998 ? 'the widest one' : 'x' }));
    let out = '';
    const sink = new Writable({ write(chunk: Buffer, _encoding, done) { out += String(chunk); done(); } });
    render(rows, { stdout: sink as unknown as NodeJS.WriteStream, stderr: sink as unknown as NodeJS.WriteStream } as Parameters<typeof render>[1]);
    const lines = out.split('\n');
    expect(lines.filter((line) => line.startsWith('P-'))).toHaveLength(150_000);
    expect(lines[1]).toBe(`${'─'.repeat('P-149999'.length)}  ${'─'.repeat('the widest one'.length)}`);
  }, 60_000);
});
