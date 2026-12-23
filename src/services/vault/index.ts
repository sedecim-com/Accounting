import { AwsSecretsManagerVault } from './aws-secrets-manager.js';
import { LocalDevVault } from './local-dev.js';
import { LocalFileVault } from './local-file.js';
import { SecretVaultError, type SecretVault } from './types.js';

export * from './types.js';
export { AwsSecretsManagerVault } from './aws-secrets-manager.js';
export { LocalDevVault } from './local-dev.js';
export { LocalFileVault } from './local-file.js';

// ============================================================
// VAULT FACTORY
// Backend via env var, so the same code runs in dev (without
// AWS) and in production (Secrets Manager, or the firm's own
// machine) without conditionals scattered through the code.
//   VAULT_BACKEND=aws-secrets-manager | local-file | local-dev
//   aws-secrets-manager: AWS_REGION, VAULT_PREFIX, VAULT_KMS_KEY_ID
//   local-file: VAULT_DIR, VAULT_KEY_FILE (required, absolute)
// ============================================================

let cached: SecretVault | null = null;

export function getVault(): SecretVault {
  if (cached) return cached;
  cached = buildVault();
  return cached;
}

/** For tests only: injects a vault and clears the cache. */
export function setVaultForTesting(vault: SecretVault | null): void {
  cached = vault;
}

/** The backend the environment asks for; '' when production names none. */
export function vaultBackendName(): string {
  return process.env.VAULT_BACKEND || (process.env.NODE_ENV === 'production' ? '' : 'local-dev');
}

function buildVault(): SecretVault {
  const backend = vaultBackendName();

  switch (backend) {
    case 'aws-secrets-manager': {
      const region = process.env.AWS_REGION;
      if (!region) {
        throw new SecretVaultError('VAULT_BACKEND=aws-secrets-manager requires AWS_REGION');
      }
      const prefix = process.env.VAULT_PREFIX || `mnemosine/${process.env.NODE_ENV || 'development'}`;
      return new AwsSecretsManagerVault({
        region,
        prefix,
        kmsKeyId: process.env.VAULT_KMS_KEY_ID,
      });
    }
    case 'local-file': {
      const { VAULT_DIR: dir, VAULT_KEY_FILE: keyFile } = process.env;
      if (!dir) throw new SecretVaultError('VAULT_BACKEND=local-file requires VAULT_DIR (an absolute path)');
      if (!keyFile) throw new SecretVaultError('VAULT_BACKEND=local-file requires VAULT_KEY_FILE (an absolute path)');
      return new LocalFileVault({ dir, keyFile });
    }
    case 'local-dev':
      return new LocalDevVault({ dir: process.env.VAULT_DIR });
    case '':
      throw new SecretVaultError(
        'VAULT_BACKEND is not configured and NODE_ENV=production: ' +
          'set VAULT_BACKEND=local-file or aws-secrets-manager (local-dev is not valid in production).'
      );
    default:
      throw new SecretVaultError(`Unknown VAULT_BACKEND: "${backend}"`);
  }
}
