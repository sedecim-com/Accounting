import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { anthropicSdkSource } from './credential-state.js';
import { ANTHROPIC_DEFAULT_URL, carriesCredential, OPENAI_DEFAULT_URL, urlCarriesCredential } from './config.js';
import type { ProviderProfile, TurnRecipient } from './types.js';

// ============================================================
// WHO RECEIVES WHAT A SESSION SENDS (MNE-001-392)
//
// A profile's name does not say it: the person may point the same name and
// model at another server, and what was said there never went to the new one.
// So a turn keeps its recipient, and two are the same only when the name, the
// model and the address match. The model counts because at a gateway it
// chooses the company that answers.
//
// SECURITY: the address is a digest, since a path may identify an account,
// and no credential enters it. A header that is not one does enter, because
// some gateways take the upstream from a header. An address that cannot be
// told is left out, and then nothing is ever the same recipient.
// ============================================================

/** Where the client that index.ts builds will send, or undefined when it cannot be told from here. */
function sessionUrl(profile: ProviderProfile & { apiKey?: string }, env: NodeJS.ProcessEnv): string | undefined {
  if (profile.type !== 'anthropic') return profile.base_url ?? (env.OPENAI_BASE_URL?.trim() || OPENAI_DEFAULT_URL);
  // An anthropic session never passes `base_url` (anthropic-client.ts).
  const fromEnv = env.ANTHROPIC_BASE_URL?.trim();
  if (fromEnv) return fromEnv;
  const ownKey = profile.apiKey || profile.api_key_cmd || (profile.api_key_env && env[profile.api_key_env]?.trim());
  if (ownKey) return ANTHROPIC_DEFAULT_URL;
  const source = anthropicSdkSource(env);
  switch (source?.via) {
    case 'api_key':
    case 'auth_token':
    case 'custom_header':
      return ANTHROPIC_DEFAULT_URL;
    case 'profile':
      // The SDK moves to the `base_url` of the file of `ant auth login` with its first request.
      try {
        const own = (JSON.parse(fs.readFileSync(source.file, 'utf-8')) as { base_url?: unknown }).base_url;
        return typeof own === 'string' && own ? own : ANTHROPIC_DEFAULT_URL;
      } catch {
        return undefined;
      }
    default:
      return undefined;
  }
}

/** The recipient of what a session of this profile sends. Reads no credential's value into it. */
export function recipientOf(
  profile: ProviderProfile & { name: string; apiKey?: string },
  env: NodeJS.ProcessEnv = process.env
): TurnRecipient {
  const who = { provider: profile.name, model: profile.model };
  const url = sessionUrl(profile, env);
  if (!url || !URL.canParse(url) || urlCarriesCredential(url)) return who;
  const at = new URL(url);
  // An anthropic session sends none of the profile's headers.
  const headers = profile.type === 'anthropic' ? [] : Object.entries(profile.headers ?? {})
    .map(([header, value]) => [
      header.trim().toLowerCase(),
      carriesCredential([header, value]) || urlCarriesCredential(value) ? '' : value.trim(),
    ])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const route = [profile.type, at.origin, at.pathname.replace(/\/+$/, ''), at.search, headers];
  return {
    ...who,
    host: at.host,
    address: createHash('sha256').update(JSON.stringify(route)).digest('hex').slice(0, 32),
  };
}

/** True only when both are known to be the same one. */
export function sameRecipient(a: TurnRecipient | null | undefined, b: TurnRecipient | null | undefined): boolean {
  return !!a?.address && a.address === b?.address && a.provider === b.provider && a.model === b.model;
}
