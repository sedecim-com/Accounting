import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createAnthropicClient } from './anthropic-client.js';
import { anthropicSdkSource } from './credential-state.js';
import { carriesCredential, urlCarriesCredential } from './config.js';
import { createOpenAiClient } from './openai-client.js';
import type { ProviderProfile, TurnRecipient } from './types.js';

// ============================================================
// WHO RECEIVES WHAT A SESSION SENDS (MNE-001-392)
//
// A profile's name does not say it: the person may point the same name and
// model at another server, and what was said there never went to the new one.
// So a turn keeps its recipient, and two are the same only when the name, the
// model and the route match. The model counts because at a gateway it chooses
// the company that answers.
//
// The route is read from a REQUEST of the client, never from the profile: the
// SDKs add headers and an address of the environment, and join the URL their
// own way. Before anything is sent the request is built and not sent
// (`resolveRecipient`); then every one that leaves is read too
// (`watchRequests`), the SDK's own retries included.
//
// SECURITY: what is stored is a digest, since a path may identify an account.
// The credential of the account is left out: a new key of the same account is
// the same recipient. Any other header or URL with a credential in it may
// choose the server, and its value may not be kept: the address is left out,
// and then nothing is ever the same recipient. Within the process the whole
// route is still told apart, by a keyed digest that is never stored.
// ============================================================

/** A recipient as the session that sends to it knows it. */
export interface Recipient {
  who: TurnRecipient;
  /** The whole route, the values that `address` cannot vouch for included; for this process only. Absent when unknown. */
  binding?: string;
}

/**
 * The provider would no longer be the one that was announced, and the earlier
 * turns were not sent. `to` is who it is now: announced to the person, the next
 * attempt goes there.
 */
export class RecipientChangedError extends Error {
  constructor(readonly to: TurnRecipient) {
    super(
      `Provider "${to.provider}" no longer sends where it did when the earlier turns of this session were announced: ` +
        `${[to.model, to.host].filter(Boolean).join(' at ')}. Nothing was sent.`
    );
    this.name = 'RecipientChangedError';
  }
}

type NamedProfile = ProviderProfile & { name: string; apiKey?: string };

type HeadersLike = NonNullable<RequestInit['headers']>;

/** What both SDKs offer to build a request without sending it, and to see each one that leaves. */
interface SdkClient {
  baseURL: string;
  buildRequest?(options: { method: 'post'; path: string }): Promise<{ req: { headers: HeadersLike }; url: string }>;
  prepareRequest?(request: RequestInit, context: { url: string; options: { path: string } }): Promise<void>;
  _options?: { defaultHeaders?: unknown };
}

/** The credential of the account, wherever a provider takes it. */
const ACCOUNT_HEADERS: ReadonlySet<string> = new Set(['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']);
/** What the SDKs write on their own: it changes with their version, or from one request to the next. */
const SDK_HEADERS = /^(x-stainless-.*|user-agent|accept|content-type|content-length|idempotency-key|anthropic-(version|beta)|traceparent|tracestate|baggage)$/;
const PROCESS_KEY = randomBytes(32);

/** The headers the client was given, by the profile or by the environment, in any of the shapes the SDKs keep. */
function configuredHeaders(client: SdkClient): Map<string, string> {
  const given = client._options?.defaultHeaders;
  const own = (given as { values?: unknown } | undefined)?.values;
  const entries: Array<[string, unknown]> = own instanceof Headers ? [...own] : Object.entries(given ?? {});
  return new Map(entries.filter(([, v]) => typeof v === 'string').map(([name, v]) => [name.toLowerCase(), (v as string).trim()]));
}

/** The recipient a request shows. `path` is the endpoint within the API, which is no part of who receives it. */
function readRecipient(
  client: SdkClient, profile: NamedProfile, request: { url: string; headers: HeadersLike; path: string }
): Recipient {
  const at = new URL(request.url);
  const base = at.pathname.endsWith(request.path) ? at.pathname.slice(0, -request.path.length) : at.pathname;
  const given = configuredHeaders(client);
  const headers = [...new Headers(request.headers)]
    .filter(([name]) => !ACCOUNT_HEADERS.has(name) && (!SDK_HEADERS.test(name) || given.has(name)))
    // One of the SDK's that the person also set varies with the request: what was set does not.
    .map(([name, value]): [string, string] => [name, SDK_HEADERS.test(name) ? given.get(name)! : value]);
  const route = JSON.stringify([profile.type, at.origin, base, at.search, headers]);
  const who: TurnRecipient = { provider: profile.name, model: profile.model };
  const binding = createHmac('sha256', PROCESS_KEY).update(JSON.stringify([who, at.username, at.password, route])).digest('hex');
  if (urlCarriesCredential(request.url)) return { who, binding };
  who.host = at.host;
  if (!headers.some((h) => carriesCredential(h) || urlCarriesCredential(h[1]))) {
    who.address = createHash('sha256').update(route).digest('hex').slice(0, 32);
  }
  return { who, binding };
}

/** A client as the session's, with a key that is no one's: it only builds. Undefined when the route cannot be told. */
function routeClient(profile: NamedProfile): { client: SdkClient; path: string; workspace?: string } | undefined {
  if (profile.type !== 'anthropic') {
    const { base_url, headers } = profile;
    return { client: createOpenAiClient({ base_url, headers, apiKey: 'none' }) as unknown as SdkClient, path: '/chat/completions' };
  }
  const client = createAnthropicClient({ apiKey: 'none' }) as unknown as SdkClient;
  const path = '/v1/messages';
  if (profile.apiKey || profile.api_key_cmd || (profile.api_key_env && process.env[profile.api_key_env])) return { client, path };
  const source = anthropicSdkSource(process.env);
  if (!source) return process.env.ANTHROPIC_BASE_URL?.trim() ? { client, path } : undefined;
  if (source.via !== 'profile') return { client, path };
  // The SDK moves to the `base_url` of the file of `ant auth login` with its first request, unless the
  // environment names one, and adds its workspace (lib/credentials/credential-chain.js in 1.23.0).
  const file = JSON.parse(fs.readFileSync(source.file, 'utf-8')) as {
    base_url?: string; workspace_id?: string; authentication?: { type?: string };
  };
  if (file.base_url && !process.env.ANTHROPIC_BASE_URL?.trim()) client.baseURL = file.base_url.replace(/\/+$/, '');
  const workspace = file.authentication?.type === 'user_oauth'
    ? (file.workspace_id ?? process.env.ANTHROPIC_WORKSPACE_ID?.trim())
    : undefined;
  return { client, path, workspace: workspace || undefined };
}

/** Who a session of this profile will send to, told before anything is. Runs no helper and reads no credential's value. */
export async function resolveRecipient(profile: NamedProfile): Promise<Recipient> {
  try {
    const route = routeClient(profile);
    const built = await route?.client.buildRequest?.({ method: 'post', path: route.path });
    if (route && built) {
      const { client, path, workspace } = route;
      const { req, url } = built;
      const headers = new Headers(req.headers);
      if (workspace && !headers.has('anthropic-workspace-id')) headers.set('anthropic-workspace-id', workspace);
      return readRecipient(client, profile, { url, headers, path });
    }
  } catch {
    // A file or a URL that does not parse: the session says so when it opens. Here it is not known.
  }
  return { who: { provider: profile.name, model: profile.model } };
}

/** `resolveRecipient`, as a turn keeps it. */
export const recipientOf = async (profile: NamedProfile): Promise<TurnRecipient> => (await resolveRecipient(profile)).who;

/**
 * Calls `onRequest` with the recipient of every request of `client`, right
 * before it leaves; the request does not leave if it throws. Both SDKs ask
 * `prepareRequest` on each attempt, with what goes over the wire.
 */
export function watchRequests(
  sdkClient: object, profile: NamedProfile, onRequest: (actual: Recipient, request: RequestInit) => void
): void {
  const client = sdkClient as SdkClient;
  const own = client.prepareRequest?.bind(client);
  client.prepareRequest = async (request, context) => {
    await own?.(request, context);
    onRequest(readRecipient(client, profile, { url: context.url, headers: request.headers ?? {}, path: context.options.path }), request);
  };
}

/** True only when both are known to be the same one. */
export function sameRecipient(a: TurnRecipient | null | undefined, b: TurnRecipient | null | undefined): boolean {
  return !!a?.address && a.address === b?.address && a.provider === b.provider && a.model === b.model;
}
