import type { TranslationKey } from '../../i18n/index.js';
import type { VaultKeyRefusal } from './key-file.js';

/** The sentence of each key-file refusal, for the CLI and `doctor`; every one takes `file`. */
export const KEY_REFUSAL_KEYS: Readonly<Record<VaultKeyRefusal, TranslationKey>> = {
  'unsupported-platform': 'vault.key.refused.unsupported_platform',
  'not-absolute': 'vault.key.refused.not_absolute',
  missing: 'vault.key.refused.missing',
  unreadable: 'vault.key.refused.unreadable',
  'not-a-file': 'vault.key.refused.not_a_file',
  permissions: 'vault.key.refused.permissions',
  owner: 'vault.key.refused.owner',
  malformed: 'vault.key.refused.malformed',
  'shares-data-dir': 'vault.key.refused.shares_data_dir',
  exists: 'vault.key.refused.exists',
};
