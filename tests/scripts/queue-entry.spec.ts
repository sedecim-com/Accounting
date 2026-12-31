import { execFileSync } from 'node:child_process';
import { it } from 'vitest';

// Run in the ordinary unit job, without an active queue or a GitHub token.
it('binds queue metadata to the checked-out integration tree before exporting it', () => {
  execFileSync('python3', ['-IB', 'tests/scripts/queue_entry_test.py'], {
    env: { PATH: process.env.PATH },
    timeout: 15_000,
  });
}, 20_000);
