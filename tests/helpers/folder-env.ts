import fs from 'node:fs';
import path from 'node:path';
import { approveEnvFile } from '../../src/config/env-file.js';

/**
 * Writes a folder's ./.env and approves it, as `mnemosine config approve` does,
 * for a test whose subject is what an approved one means. `home` is the
 * temporary home of the test; without it os.homedir(), which the test mocks.
 */
export function writeApprovedEnv(folder: string, content: string, home?: string): string {
  const file = path.join(folder, '.env');
  fs.writeFileSync(file, content);
  approveEnvFile(file, Buffer.from(content), home);
  return file;
}
