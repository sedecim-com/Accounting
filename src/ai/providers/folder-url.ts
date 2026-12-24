import os from 'node:os';
import { loadedFolderEnv, type FolderEnv } from '../../config/env-file.js';
import { DEFAULT_BASE_URL as CONTALINK_URL } from '../../services/integrations/accounting/contalink-adapter.js';
import { approvalMaterial, isApproved, recordApprovals } from '../../config/project-approvals.js';
import type { KeyedText } from '../../utils/errors.js';
import { t } from '../../i18n/index.js';

// ============================================================
// A BASE URL OF THE FOLDER'S ./.env AND A KEY FROM SOMEWHERE ELSE
//
// The .env of a folder says where that folder's own key goes: a file that
// brings both the URL and the key needs nobody's word. When the URL comes from
// it and the credential from another source (the shell, ~/.mnemosine/.env, a
// helper, an SDK sign-in, the vault), the person says once that the two go
// together, with `mnemosine providers approve <name>`.
//
// SECURITY: it is the approval of a shared mnemosine.config.json
// (MNE-001-452, project-approvals.ts): the same store under the person's home,
// the same `pair` and the same command. It binds the file, the variable, the
// credential and the origin (scheme and host), so any other asks again, and a
// store that does not parse approves nothing. A URL on the provider's own
// host changes nothing and is never asked about.
// ============================================================

/** What the Anthropic SDK finds on its own when no variable holds a key (`ant auth login`, federation). */
export const ANTHROPIC_SIGN_IN = 'anthropic-sign-in';

/** What a folder's URL would receive. `credentials` are names, never values. */
export interface FolderUrl {
  file: string;
  variable: string;
  credentials: readonly string[];
  host: string;
}

export interface FolderUrlOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** What this process took from the folder's ./.env; default the loader's record. */
  folder?: FolderEnv;
}

/** Scheme and host of a URL, lower case; a text that is no URL is no provider's host. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return 'invalid-url';
  }
}

/** `variable` as the folder's ./.env sets it, when it leads away from the provider's own host. */
export function folderUrl(
  variable: string,
  credentials: readonly string[],
  isOwnHost: (origin: string) => boolean,
  options: FolderUrlOptions = {}
): FolderUrl | null {
  const folder = options.folder ?? loadedFolderEnv();
  const value = (options.env ?? process.env)[variable]?.trim();
  if (!folder.file || !value || credentials.length === 0 || !folder.names.has(variable)) return null;
  const host = originOf(value);
  return isOwnHost(host) ? null : { file: folder.file, variable, credentials: [...credentials].sort(), host };
}

const materialOf = (u: FolderUrl): string =>
  approvalMaterial('pair', u.file, [u.variable, ...u.credentials].join(' '), u.host);

export function isFolderUrlApproved(u: FolderUrl, home = os.homedir()): boolean {
  return isApproved(materialOf(u), home);
}

export function approveFolderUrls(urls: readonly FolderUrl[], home = os.homedir()): void {
  recordApprovals(urls.map((u) => ({ material: materialOf(u), kind: 'pair' as const, file: u.file })), home);
}

// ─── Services whose key lives in the vault ───

// CONTRACT: these names are what `providers approve` takes, besides a profile's.
const SERVICES = {
  contalink: {
    name: 'provider.folder_url.credential.contalink',
    variables: ['CONTALINK_BASE_URL'],
    isOwnHost: (origin: string) => origin === originOf(CONTALINK_URL),
  },
  sat: {
    name: 'provider.folder_url.credential.efirma',
    variables: [
      'SAT_DESCARGA_AUTH_URL', 'SAT_DESCARGA_SOLICITA_URL', 'SAT_DESCARGA_VERIFICA_URL', 'SAT_DESCARGA_DESCARGA_URL',
    ],
    isOwnHost: (origin: string) => /^https:\/\/([a-z0-9-]+\.)+sat\.gob\.mx$/.test(origin),
  },
} as const;

export type FolderService = keyof typeof SERVICES;

export function isFolderService(name: string): name is FolderService {
  return Object.prototype.hasOwnProperty.call(SERVICES, name);
}

/** The service's URLs of the folder's ./.env that lead away from its own hosts, approved or not. */
export function serviceFolderUrls(service: FolderService, options: FolderUrlOptions = {}): FolderUrl[] {
  const { variables, isOwnHost } = SERVICES[service];
  return variables.flatMap((variable) => folderUrl(variable, [`${service}-credential`], isOwnHost, options) ?? []);
}

/** Why the service may not be called with those URLs, or null when it may; the caller raises it (ExternalCredentialError). */
export function serviceUrlRefusal(service: FolderService, options: FolderUrlOptions = {}): KeyedText | null {
  const pending = serviceFolderUrls(service, options).filter((u) => !isFolderUrlApproved(u, options.home));
  if (pending.length === 0) return null;
  return {
    key: 'error.EXTERNAL_CREDENTIAL_UNUSABLE.folder_url',
    lists: { credential: { join: ', ', items: [{ key: SERVICES[service].name }] } },
    params: {
      variables: pending.map((u) => u.variable).join(', '),
      file: pending[0].file,
      host: [...new Set(pending.map((u) => u.host))].join(', '),
      command: `mnemosine providers approve ${service}`,
    },
  };
}

/** The credential as a person reads it: a variable or field by its name, the rest by what they are. */
export function credentialName(credential: string): string {
  if (credential === ANTHROPIC_SIGN_IN) return t('provider.folder_url.credential.anthropic');
  for (const [service, { name }] of Object.entries(SERVICES)) {
    if (credential === `${service}-credential`) return t(name);
  }
  return credential;
}
