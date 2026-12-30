import { vi } from 'vitest';

/**
 * The network, doubled where both SDKs of the lockfile reach it: the global
 * `fetch`. The clients, their retries, URLs and headers are the real ones, so a
 * test reads what would have gone out. No provider is ever called.
 */

/** One request as it would have left. */
export interface Sent {
  url: string;
  headers: Headers;
  redirect: RequestRedirect | undefined;
  model: string;
  /** A turn declares its tools; the summary of a compaction has none. */
  isTurn: boolean;
  /** Without the system one. */
  messages: Array<{ role: string; text: string }>;
  /** The whole body, to look for what must not be in it. */
  raw: string;
}

export interface Answer {
  text?: string;
  /** Asks for this tool in place of answering. */
  tool?: { name: string; input: unknown };
  /** Any other than 200 is an error; the SDK does not try it again unless `retry` says so. */
  status?: number;
  retry?: boolean;
  headers?: Record<string, string>;
}

type Block = { text?: string; content?: unknown };
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : ((content ?? []) as Block[]).map((b) => b.text ?? (b.content === undefined ? '' : textOf(b.content))).join('');

const events = (list: Array<{ type: string } & Record<string, unknown>>): string =>
  list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

function anthropicBody({ text = 'ok', tool }: Answer, stream: boolean): string {
  const block = tool ? { type: 'tool_use', id: 'c1', name: tool.name, input: tool.input } : { type: 'text', text };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: 'm', type: 'message', role: 'assistant', model: 'm', stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null, usage };
  if (!stream) return JSON.stringify({ ...message, content: [block] });
  return events([
    { type: 'message_start', message: { ...message, stop_reason: null, content: [] } },
    { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } },
    {
      type: 'content_block_delta', index: 0,
      delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text },
    },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]);
}

function openAiBody({ text = 'ok', tool }: Answer): string {
  const calls = tool && [{ id: 'c1', type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.input) } }];
  return JSON.stringify({
    choices: [{ index: 0, message: { role: 'assistant', content: tool ? null : text, tool_calls: calls }, finish_reason: tool ? 'tool_calls' : 'stop' }],
  });
}

/** Doubles the network until `vi.unstubAllGlobals()`. Returns the requests, in order. */
export function fakeTransport(answer: (sent: Sent) => Answer): Sent[] {
  const requests: Sent[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const raw = String(init.body);
    const body = JSON.parse(raw) as { model: string; tools?: unknown; stream?: boolean; messages: Array<{ role: string; content: unknown }> };
    const sent: Sent = {
      url, raw, redirect: init.redirect, headers: new Headers(init.headers), model: body.model, isTurn: body.tools !== undefined,
      messages: body.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, text: textOf(m.content) })),
    };
    requests.push(sent);
    const given = answer(sent);
    if (given.status && given.status !== 200) {
      return new Response(JSON.stringify({ error: { message: 'refused by the double' } }), {
        status: given.status,
        headers: { 'x-should-retry': String(given.retry === true), 'retry-after-ms': '1', ...given.headers },
      });
    }
    const native = new URL(url).pathname.endsWith('/messages');
    return new Response(native ? anthropicBody(given, body.stream === true) : openAiBody(given), {
      headers: { 'content-type': native && body.stream ? 'text/event-stream' : 'application/json' },
    });
  });
  return requests;
}
