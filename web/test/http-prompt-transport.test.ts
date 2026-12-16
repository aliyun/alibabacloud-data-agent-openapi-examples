import { TurnOptions } from '../src/turn-options';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonSessionClient, type DaemonEvent } from '@qwen-code/sdk/daemon';
import { installOpenApiSessionCreation } from '../src/session-client';

const base = 'http://workbench.invalid';
const sid = 'session /中文';
const promptPath = `/api/sessions/${encodeURIComponent(sid)}/prompt`;
const question = { prompt: [{ type: 'text' as const, text: '只执行一次 🌏' }] };
const sessionResponse = {
  sessionId: sid, clientId: 'browser-client', workspaceCwd: '/data-agent', attached: false,
  sourceType: 'standalone', context: { kind: 'standalone' },
  projectlessOutputDirectory: '/data-agent/out/session', workingDirectory: { state: 'ready' },
  state: {}, hasActivePrompt: false, compactedReplay: [], liveJournal: [],
};
const done = { type: 'done', rid: 'rpc-result', stopReason: 'end_turn', rawStopReason: 'end_turn', frameCount: 1 };
const local = (event: DaemonEvent) => event._meta?.source === 'workbench_prompt_result';
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => vi.stubGlobal('window', { location: { href: `${base}/` } }));
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${phase}`)), 1500);
    })]);
  } finally { clearTimeout(timer); }
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Real byte streams, including fetch abort semantics. No SDK methods are mocked. */
function byteStream(signal?: AbortSignal | null) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  let cancelled = false;
  const encoder = new TextEncoder();
  const aborted = () => {
    if (!ended) { ended = true; controller.error(signal?.reason ?? new DOMException('Aborted', 'AbortError')); }
  };
  const body = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    cancel() { cancelled = true; ended = true; signal?.removeEventListener('abort', aborted); },
  });
  signal?.addEventListener('abort', aborted, { once: true });
  if (signal?.aborted) aborted();
  const close = () => {
    signal?.removeEventListener('abort', aborted);
    if (!ended) { ended = true; controller.close(); }
  };
  cleanups.push(close);
  return {
    body, close,
    get cancelled() { return cancelled; },
    get aborted() { return signal?.aborted ?? false; },
    bytes(value: Uint8Array) { if (!ended) controller.enqueue(value); },
    text(value: string) { if (!ended) controller.enqueue(encoder.encode(value)); },
    line(value: unknown) { if (!ended) controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`)); },
    event(value: DaemonEvent) {
      if (!ended) controller.enqueue(encoder.encode(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`));
    },
  };
}
type ByteStream = ReturnType<typeof byteStream>;

function fixture(options: { turns?: TurnOptions; recovery?: (sid: string, automatic: boolean) => void; transport?: 'http-stream' | 'daemon'; capabilityStatus?: number; capabilityBody?: unknown; capabilityError?: Error;
  http?: (signal?: AbortSignal | null) => Response | Promise<Response>; events?: (attempt: number) => Response | undefined; initialEpoch?: string; } = {}) {
  const requests: Array<{ path: string; method: string; body: unknown; signal?: AbortSignal | null; headers: Headers }> = [];
  const http: ByteStream[] = [];
  const sse: ByteStream[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const path = new URL(request?.url ?? String(input)).pathname;
    const method = init?.method ?? request?.method ?? 'GET';
    const signal = init?.signal ?? request?.signal;
    requests.push({ path, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, signal, headers: new Headers(init?.headers ?? request?.headers) });
    if (signal?.aborted) throw signal.reason;
    if (path === '/d/openapi/session-options' && options.capabilityError) throw options.capabilityError;
    if (path === '/d/openapi/session-options') return Response.json(options.capabilityBody ?? {
      agentName: 'fixture', models: [], approvalMode: 'default', promptTransport: options.transport ?? 'http-stream',
    }, { status: options.capabilityStatus ?? 200 });
    if (path === '/d/capabilities') return Response.json({ v: 1, features: ['standalone_sessions_v1'] });
    if (path === '/d/standalone/sessions' || path === '/d/session' || /\/(load|resume)$/.test(path)) return Response.json({ ...sessionResponse, ...(options.initialEpoch ? { eventEpoch: options.initialEpoch } : {}) });
    if (path.endsWith('/events')) {
      const override = options.events?.(requests.filter(request => request.path.endsWith('/events')).length);
      if (override) return override;
      const stream = byteStream(signal); sse.push(stream);
      stream.event({ v: 1, type: 'stream_open', data: {} });
      return new Response(stream.body, { headers: { 'content-type': 'text/event-stream', ...((new Headers(init?.headers).get('X-Qwen-Event-Epoch') ?? options.initialEpoch) ? { 'X-Qwen-Event-Epoch': (new Headers(init?.headers).get('X-Qwen-Event-Epoch') ?? options.initialEpoch)! } : {}) } });
    }
    if (path === promptPath) {
      expect(method).toBe('POST');
      expect(requests.at(-1)?.body).toEqual({ text: question.prompt[0]!.text, enableFollowupSuggestions: options.turns?.enabled });
      if (options.http) return options.http(signal);
      const stream = byteStream(signal); http.push(stream);
      return new Response(stream.body, { headers: { 'content-type': 'application/x-ndjson' } });
    }
    if (path === `/d/session/${encodeURIComponent(sid)}/prompt`) {
      if (options.transport !== 'daemon') throw new Error(`LIVE unexpectedly used daemon prompt: ${path}`);
      return Response.json({ stopReason: 'end_turn' });
    }
    if (path.endsWith('/heartbeat') || path.endsWith('/cancel') || path.endsWith('/detach')) return new Response(null, { status: 204 });
    throw new Error(`Unexpected fixture request: ${method} ${path}`);
  });
  function browser() {
    const client = new DaemonClient({ baseUrl: `${base}/d` });
    const restore = installOpenApiSessionCreation(client, `${base}/d`, undefined, { turns: options.turns, onRecoveryRequired: options.recovery });
    cleanups.push(() => { restore(); client.dispose(); });
    return { client, restore };
  }
  return { requests, http, sse, browser,
    prompts: () => requests.filter(request => request.path.endsWith('/prompt')),
    cancels: () => requests.filter(request => request.path.endsWith('/cancel')),
  };
}
function subscribe(session: DaemonSessionClient, onEvent?: (event: DaemonEvent) => void) {
  const abort = new AbortController();
  const connected = deferred();
  const events: DaemonEvent[] = [];
  let ended = false;
  const consume = (async () => {
    try {
      for await (const event of session.events({ signal: abort.signal })) {
        events.push(event); onEvent?.(event);
        if (event.type === 'stream_open') connected.resolve();
      }
    } finally { ended = true; }
  })();
  void consume.catch(() => {});
  cleanups.push(async () => { abort.abort(); await bounded(consume.catch(() => {}), 'subscription cleanup'); });
  return { events, abort, consume, connected: connected.promise, get ended() { return ended; } };
}
async function opened(f: ReturnType<typeof fixture>, rawSdkWaiter = false) {
  const { client, restore } = f.browser();
  const session = rawSdkWaiter
    ? new DaemonSessionClient({ client, session: sessionResponse })
    : await DaemonSessionClient.createStandalone(client);
  const subscription = subscribe(session);
  await bounded(subscription.connected, 'initial SSE');
  return { client, restore, session, subscription };
}
async function terminal(events: DaemonEvent[], promptId: string) {
  await expect.poll(() => events.find(event => local(event) && (event.data as { promptId?: string })?.promptId === promptId),
    { timeout: 1500 }).toBeDefined();
  return events.find(event => local(event) && (event.data as { promptId?: string })?.promptId === promptId)!;
}
function assertOwn(event: DaemonEvent, promptId: string, type = 'turn_complete') {
  expect(event).toMatchObject({ v: 1, type, data: { sessionId: sid, promptId }, _meta: { source: 'workbench_prompt_result' } });
  expect(event.id).toBeUndefined();
}
function assertSingleHttp(f: ReturnType<typeof fixture>) {
  expect(f.prompts()).toHaveLength(1);
  expect(f.prompts()[0]).toMatchObject({ path: promptPath, method: 'POST', body: { text: question.prompt[0]!.text } });
  expect(f.requests.some(request => /receipt|openapi-prompt/.test(request.path))).toBe(false);
}

it('caches fast done until public submitPrompt admission and publishes one browser-local terminal', async () => {
  const f = fixture({ http: () => new Response(`${JSON.stringify(done)}\n`, { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  expect(accepted.promptId).toEqual(expect.any(String));
  expect(accepted.promptId).not.toBe('rpc-result');
  const event = await terminal(subscription.events, accepted.promptId);
  assertOwn(event, accepted.promptId);
  expect(event.data).toMatchObject({ stopReason: 'end_turn' });
  await tick();
  expect(subscription.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it.each(['before replacement', 'after replacement'])('retains own HTTP across subscription replacement: terminal %s', async timing => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await bounded(session.submitPrompt(question), 'admission without terminal');
  subscription.abort.abort();
  await bounded(subscription.consume.catch(() => {}), 'unsubscribe');
  if (timing === 'before replacement') { f.http[0]!.line(done); f.http[0]!.close(); await tick(); }
  const replacement = subscribe(session);
  await bounded(replacement.connected, 'replacement SSE');
  expect(f.http[0]!.aborted).toBe(false);
  if (timing === 'after replacement') { f.http[0]!.line(done); f.http[0]!.close(); }
  assertOwn(await terminal(replacement.events, accepted.promptId), accepted.promptId);
  expect(replacement.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it('keeps the original SDK waiter pending through remote SSE EOF until own HTTP done', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f, true);
  let settled = false;
  const result = session.prompt(question);
  void result.then(() => { settled = true; }, () => { settled = true; });
  await expect.poll(() => f.http.length).toBe(1);
  f.sse[0]!.close();
  await tick(); await tick();
  expect(settled).toBe(false);
  expect(f.http[0]!.aborted).toBe(false);
  f.http[0]!.line(done); f.http[0]!.close();
  expect(await bounded(result, 'HTTP outlives SSE EOF')).toMatchObject({ stopReason: 'end_turn' });
  await expect.poll(() => subscription.events.filter(local).length).toBe(1);
  assertSingleHttp(f);
});

it('settles HTTP before SSE terminal and preserves remote events without duplicate local terminal', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(done); f.http[0]!.close();
  const own = await terminal(subscription.events, accepted.promptId);
  assertOwn(own, accepted.promptId);
  f.sse[0]!.event({ v: 1, id: 42, type: 'turn_complete', data: { sessionId: sid, promptId: 'other-browser', stopReason: 'end_turn' } });
  // A remote result claiming our local marker is never an owned HTTP result.
  f.sse[0]!.event({ ...own });
  f.sse[0]!.event({ v: 1, id: 43, type: 'turn_complete', data: { sessionId: sid, promptId: 'remote-after', stopReason: 'end_turn' } });
  await expect.poll(() => subscription.events.some(event => event.id === 43)).toBe(true);
  expect(subscription.events.some(event => event.id === 42)).toBe(true);
  expect(subscription.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it('does not let a foreign SSE terminal settle an own HTTP request or leak ownership to another browser', async () => {
  const f = fixture();
  const first = await opened(f, true);
  const second = await opened(f);
  const result = first.session.prompt(question);
  let settled = false;
  void result.then(() => { settled = true; }, () => { settled = true; });
  await expect.poll(() => f.http.length).toBe(1);
  f.sse[0]!.event({ v: 1, id: 8, type: 'turn_complete', data: { sessionId: sid, promptId: 'foreign', stopReason: 'end_turn' } });
  await expect.poll(() => first.subscription.events.some(event => event.id === 8)).toBe(true);
  expect(settled).toBe(false);
  f.http[0]!.line(done); f.http[0]!.close();
  await bounded(result, 'own completion');
  await expect.poll(() => first.subscription.events.filter(local).length).toBe(1);
  const own = first.subscription.events.find(local)!;
  f.sse[1]!.event(own);
  f.sse[1]!.event({ v: 1, id: 9, type: 'stream_open', data: {} });
  await expect.poll(() => second.subscription.events.some(event => event.id === 9)).toBe(true);
  expect(second.subscription.events.filter(local)).toHaveLength(0);
  assertSingleHttp(f);
});

it.each(['client', 'createStandalone', 'load', 'resume', 'loadStandalone', 'resumeStandalone', 'createOrAttach'] as const)(
  'public %s prompt completes over HTTP with no Events subscription', async factory => {
    const f = fixture();
    const { client } = f.browser();
    let session: DaemonSessionClient | undefined;
    if (factory === 'createStandalone' || factory === 'createOrAttach') session = await DaemonSessionClient[factory](client);
    else if (factory !== 'client') session = await DaemonSessionClient[factory](client, sid);
    const result = session ? session.prompt(question) : client.prompt(sid, question);
    void result.catch(() => {});
    await expect.poll(() => f.http.length).toBe(1);
    f.http[0]!.line(done); f.http[0]!.close();
    expect(await bounded(result, 'no-subscription HTTP prompt')).toMatchObject({ stopReason: 'end_turn' });
    expect(f.sse).toHaveLength(0);
    assertSingleHttp(f);
  },
);

it('decodes byte-fragmented UTF8 and never renders HTTP meta/frame/hb as transcript events', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  const records = [
    { type: 'meta', rid: '中文🌏', sessionId: sid, mock: false, startedAt: 1 },
    { type: 'frame', rid: '中文🌏', body: { Result: { text: 'HTTP文字不能重复渲染🌏' } } },
    { type: 'hb', t: 2 },
    { ...done, rid: '中文🌏' },
  ];
  const encoded = new TextEncoder().encode(records.map(value => JSON.stringify(value)).join('\r\n') + '\r\n');
  for (const byte of encoded) f.http[0]!.bytes(Uint8Array.of(byte));
  f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  expect(subscription.events.filter(event => event.type !== 'stream_open')).toHaveLength(1);
  expect(JSON.stringify(subscription.events)).not.toContain('HTTP文字');
  assertSingleHttp(f);
});

it.each([
  ['EOF', ''],
  ['partial-only EOF', `${JSON.stringify({ type: 'hb', t: 1 })}\n`],
  ['malformed JSON', '{broken}\n'],
  ['malformed then done', `{broken}\n${JSON.stringify(done)}\n`],
  ['unknown record', '{"type":"unexpected"}\n'],
  ['done without stopReason', '{"type":"done"}\n'],
  ['error', '{"type":"error","error":{"kind":"upstream","message":"fixture upstream failure"}}\n'],
])('rejects %s without success or re-execution', async (_name, body) => {
  const f = fixture({ http: () => new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { client } = f.browser();
  await bounded(expect(client.prompt(sid, question)).rejects.toThrow(), 'invalid HTTP terminal');
  assertSingleHttp(f);
});

it('publishes one local turn_error for malformed HTTP to public session.events', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.text('{invalid}\n'); f.http[0]!.close();
  const event = await terminal(subscription.events, accepted.promptId);
  assertOwn(event, accepted.promptId, 'turn_error');
  expect((event.data as { message: string }).message).toEqual(expect.any(String));
  expect(subscription.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it.each(['abort', 'unmount'] as const)('%s disconnects local HTTP reading without upstream Cancel', async action => {
  const f = fixture();
  const { session, restore } = await opened(f);
  const abort = new AbortController();
  const result = session.prompt(question, abort.signal);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  if (action === 'abort') abort.abort(); else restore();
  await bounded(expect(result).rejects.toThrow(), `${action} settles local prompt`);
  await expect.poll(() => f.http[0]!.aborted || f.http[0]!.cancelled).toBe(true);
  await tick();
  expect(f.cancels()).toHaveLength(0);
  assertSingleHttp(f);
});

it('explicit session.cancel sends exactly one Cancel even when the local prompt is subsequently aborted', async () => {
  const f = fixture();
  const { session } = await opened(f);
  const abort = new AbortController();
  const result = session.prompt(question, abort.signal);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  await session.cancel();
  abort.abort();
  await bounded(expect(result).rejects.toThrow(), 'local abort after explicit cancel');
  await tick();
  expect(f.cancels()).toHaveLength(1);
  assertSingleHttp(f);
});

it('accepts heartbeat 204 through public client and factory session wrappers', async () => {
  const f = fixture();
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  await expect(client.heartbeat(sid)).resolves.toBeDefined();
  await expect(session.heartbeat()).resolves.toBeDefined();
  expect(f.requests.filter(request => request.path.endsWith('/heartbeat'))).toHaveLength(2);
  expect(f.prompts()).toHaveLength(0);
});

it.each([
  { capabilityStatus: 503 },
  { capabilityError: new TypeError('fixture capability network failure') },
  { capabilityBody: { promptTransport: 'unknown' } },
  { capabilityBody: {} },
])('fails closed on unavailable/invalid transport capability: %j', async options => {
  const f = fixture(options);
  const { client } = f.browser();
  await bounded(expect(client.prompt(sid, question)).rejects.toThrow(), 'capability failure');
  expect(f.prompts()).toHaveLength(0);
  expect(f.requests.filter(request => request.path === '/d/openapi/session-options')).toHaveLength(1);
});

it('does not retry HTTP admission failure or fall back to daemon Prompt', async () => {
  const f = fixture({ http: () => Response.json({ error: 'admission failed' }, { status: 503 }) });
  const { client } = f.browser();
  await bounded(expect(client.prompt(sid, question)).rejects.toThrow(), 'failed POST');
  assertSingleHttp(f);
});

it('keeps MOCK on the original SDK daemon path', async () => {
  const f = fixture({ transport: 'daemon' });
  const { client } = f.browser();
  expect(await client.prompt(sid, question)).toMatchObject({ stopReason: 'end_turn' });
  expect(f.prompts()).toHaveLength(1);
  expect(f.prompts()[0]).toMatchObject({ path: `/d/session/${encodeURIComponent(sid)}/prompt`, body: question });
  expect(f.http).toHaveLength(0);
});

it('consumes HTTP independently of a stalled public Events consumer and replays the terminal on replacement', async () => {
  const f = fixture();
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  const abort = new AbortController();
  const events = session.events({ signal: abort.signal });
  cleanups.push(async () => { abort.abort(); await events.return(); });
  expect((await bounded(events.next(), 'slow consumer opens')).value?.type).toBe('stream_open');
  // Deliberately never call next() again on this subscription.
  const accepted = await session.submitPrompt(question);
  for (let i = 0; i < 4000; i++) f.http[0]!.line({ type: 'hb', t: i });
  // Keep the producer open: cancel() on an already closed stream has no underlying-source callback.
  f.http[0]!.line(done);
  await expect.poll(() => f.http[0]!.cancelled).toBe(true);
  abort.abort();
  await bounded(events.return(), 'release stalled consumer');
  const replacement = subscribe(session);
  await bounded(replacement.connected, 'slow consumer replacement');
  assertOwn(await terminal(replacement.events, accepted.promptId), accepted.promptId);
  expect(replacement.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it('delivers fast done after admission to the original public SDK waiter', async () => {
  const f = fixture({ http: () => new Response(`${JSON.stringify(done)}\n`, { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { session, subscription } = await opened(f, true);
  expect(await bounded(session.prompt(question), 'fast result reaches original SDK waiter')).toMatchObject({ stopReason: 'end_turn' });
  await expect.poll(() => subscription.events.filter(local).length).toBe(1);
  assertSingleHttp(f);
});

it('never publishes a local terminal before submitPrompt admission returns', async () => {
  const f = fixture({ http: () => new Response(`${JSON.stringify(done)}\n`, { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  const order: string[] = [];
  const subscription = subscribe(session, event => { if (local(event)) order.push('terminal'); });
  await bounded(subscription.connected, 'ordering SSE');
  const accepted = await session.submitPrompt(question).then(value => { order.push('admission'); return value; });
  await terminal(subscription.events, accepted.promptId);
  expect(order).toEqual(['admission', 'terminal']);
  assertSingleHttp(f);
});

it('bounds retained browser results while keeping the newest own terminal available', async () => {
  const f = fixture({ http: () => new Response(`${JSON.stringify(done)}\n`, { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  const admitted: string[] = [];
  // Observe eviction only through public APIs; the cache and its limit are implementation details.
  for (let i = 0; i < 256; i++) {
    admitted.push((await session.submitPrompt(question)).promptId);
    await tick();
  }
  const subscription = subscribe(session);
  await bounded(subscription.connected, 'retained results subscription');
  await terminal(subscription.events, admitted.at(-1)!);
  f.sse[0]!.close();
  await bounded(subscription.consume, 'drain bounded result replay');
  const retained = subscription.events.filter(local);
  expect(retained.length).toBeGreaterThan(0);
  expect(retained.length).toBeLessThan(admitted.length);
  expect(new Set(retained.map(event => (event.data as { promptId: string }).promptId)).size).toBe(retained.length);
  expect(f.prompts()).toHaveLength(admitted.length);
});

it('ignores an SSE terminal claiming the owned browser marker until its HTTP actually completes', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.sse[0]!.event({ v: 1, type: 'turn_complete', data: { sessionId: sid, promptId: accepted.promptId, stopReason: 'end_turn' },
    _meta: { source: 'workbench_prompt_result' } });
  f.sse[0]!.event({ v: 1, id: 20, type: 'stream_open', data: {} });
  await expect.poll(() => subscription.events.some(event => event.id === 20)).toBe(true);
  expect(subscription.events.filter(local)).toHaveLength(0);
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  expect(subscription.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it('does not retry or downgrade an ambiguous HTTP network failure', async () => {
  const f = fixture({ http: () => { throw new TypeError('fixture disconnected after POST'); } });
  const { client } = f.browser();
  await bounded(expect(client.prompt(sid, question)).rejects.toThrow('fixture disconnected'), 'ambiguous HTTP failure');
  assertSingleHttp(f);
});

it('rejects invalid UTF8 instead of silently replacing damaged bytes and accepting done', async () => {
  const f = fixture();
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  f.http[0]!.bytes(Uint8Array.from([0xff, 0xfe, 0x0a]));
  f.http[0]!.line(done); f.http[0]!.close();
  await bounded(expect(result).rejects.toThrow(), 'invalid UTF8');
  assertSingleHttp(f);
});

it('applies the 1 MiB limit per NDJSON line, not to a chunk containing many small valid records', async () => {
  const f = fixture();
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  const coalesced = `${JSON.stringify({ type: 'hb', t: 1 })}\n`.repeat(60_000);
  expect(new TextEncoder().encode(coalesced).length).toBeGreaterThan(1024 * 1024);
  f.http[0]!.text(coalesced);
  f.http[0]!.line(done); f.http[0]!.close();
  expect(await bounded(result, 'coalesced short records')).toMatchObject({ stopReason: 'end_turn' });
  assertSingleHttp(f);
});

it('rejects an oversized unfinished NDJSON line before it can grow without bound', async () => {
  const f = fixture();
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  f.http[0]!.text(`{"type":"frame","body":"${'x'.repeat(1024 * 1024)}`);
  await bounded(expect(result).rejects.toThrow(/上限|limit|large|size/i), 'oversized line');
  expect(f.http[0]!.cancelled).toBe(true);
  assertSingleHttp(f);
});

it('ends Events after EOF once an owned POST fails before response headers', async () => {
  const postStarted = deferred();
  const failBeforeHeaders = deferred();
  const f = fixture({ http: async () => {
    postStarted.resolve();
    await failBeforeHeaders.promise;
    throw new TypeError('fixture POST disconnected before response headers');
  } });
  cleanups.push(() => failBeforeHeaders.resolve());
  const { session, subscription } = await opened(f);
  const admission = session.submitPrompt(question);
  void admission.catch(() => {});
  await bounded(postStarted.promise, 'POST waiting for response headers');
  f.sse[0]!.close();
  // Let the real SDK reader consume EOF while the POST is still unresolved.
  await tick(); await tick();
  expect(subscription.ended).toBe(false);
  failBeforeHeaders.resolve();
  await bounded(expect(admission).rejects.toThrow('fixture POST disconnected before response headers'), 'failed admission');
  await bounded(subscription.consume.catch(() => {}), 'merged subscription exits after failed admission');
  expect(subscription.ended).toBe(true);
  expect(subscription.events.filter(local)).toHaveLength(0);
  assertSingleHttp(f);
});

it('delivers the same owned terminal to a slow subscription after a fast subscription has consumed it on the same client/session', async () => {
  const f = fixture();
  const { client, session, subscription: fast } = await opened(f);
  const slowSession = await DaemonSessionClient.loadStandalone(client, sid);
  const abortSlow = new AbortController();
  const slow = slowSession.events({ signal: abortSlow.signal });
  cleanups.push(async () => { abortSlow.abort(); await bounded(slow.return(), 'slow subscription cleanup'); });
  expect((await bounded(slow.next(), 'slow subscription connects')).value?.type).toBe('stream_open');
  // Leave the slow public iterator suspended at stream_open until the fast one has resumed past its terminal.
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(fast.events, accepted.promptId), accepted.promptId);
  f.sse[0]!.event({ v: 1, id: 30, type: 'stream_open', data: {} });
  await expect.poll(() => fast.events.some(event => event.id === 30)).toBe(true);
  const received = await bounded(slow.next(), 'slow subscription receives already consumed own terminal');
  expect(received.done).toBe(false);
  assertOwn(received.value!, accepted.promptId);
  expect(fast.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it('keeps admission cursor at 20 when old SSE generation 8 delivers late event 9 after the new generation reaches 20', async () => {
  const f = fixture();
  const { client } = f.browser();
  const oldAbort = new AbortController();
  const newAbort = new AbortController();
  const oldGeneration = client.subscribeEvents(sid, { signal: oldAbort.signal, lastEventId: 8 });
  const newGeneration = client.subscribeEvents(sid, { signal: newAbort.signal, lastEventId: 20 });
  cleanups.push(async () => {
    oldAbort.abort(); newAbort.abort();
    await bounded(Promise.all([oldGeneration.return(undefined), newGeneration.return(undefined)]), 'cursor generations cleanup');
  });
  await bounded(oldGeneration.next(), 'old SSE connects');
  f.sse[0]!.event({ v: 1, id: 8, type: 'stream_open', data: {} });
  expect((await bounded(oldGeneration.next(), 'old SSE cursor 8')).value?.id).toBe(8);
  await bounded(newGeneration.next(), 'new SSE connects');
  f.sse[1]!.event({ v: 1, id: 20, type: 'stream_open', data: {} });
  expect((await bounded(newGeneration.next(), 'new SSE cursor 20')).value?.id).toBe(20);
  f.sse[0]!.event({ v: 1, id: 9, type: 'stream_open', data: {} });
  expect((await bounded(oldGeneration.next(), 'late old SSE cursor 9')).value?.id).toBe(9);
  const accepted = await client.promptNonBlocking(sid, question);
  expect(accepted).toMatchObject({ promptId: expect.any(String), lastEventId: 20 });
  f.http[0]!.line(done); f.http[0]!.close();
  assertSingleHttp(f);
});

it('retains the own terminal for an owner replacement after an observer consumes it and the paused owner exits without consuming it', async () => {
  const f = fixture();
  const { client } = f.browser();
  const ownerSession = await DaemonSessionClient.createStandalone(client);
  const ownerAbort = new AbortController();
  const ownerEvents = ownerSession.events({ signal: ownerAbort.signal });
  cleanups.push(async () => { ownerAbort.abort(); await bounded(ownerEvents.return(), 'paused owner cleanup'); });
  expect((await bounded(ownerEvents.next(), 'owner subscribes')).value?.type).toBe('stream_open');
  // The owner remains suspended here: it never requests or consumes its terminal.
  const observerSession = await DaemonSessionClient.loadStandalone(client, sid);
  const observer = subscribe(observerSession);
  await bounded(observer.connected, 'observer subscribes alongside owner');
  const accepted = await ownerSession.submitPrompt(question);
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(observer.events, accepted.promptId), accepted.promptId);
  // A later remote event proves the observer resumed execution past the local terminal yield.
  f.sse[1]!.event({ v: 1, id: 31, type: 'stream_open', data: {} });
  await expect.poll(() => observer.events.some(event => event.id === 31)).toBe(true);
  expect(observer.events.filter(local)).toHaveLength(1);

  ownerAbort.abort();
  expect((await bounded(ownerEvents.return(), 'unconsumed owner unsubscribes')).done).toBe(true);
  const replacement = subscribe(ownerSession);
  await bounded(replacement.connected, 'owner replacement subscribes');
  assertOwn(await terminal(replacement.events, accepted.promptId), accepted.promptId);
  f.sse[2]!.event({ v: 1, id: 32, type: 'stream_open', data: {} });
  await expect.poll(() => replacement.events.some(event => event.id === 32)).toBe(true);
  expect(replacement.events.filter(local)).toHaveLength(1);
  expect(observer.events.filter(local)).toHaveLength(1);
  assertSingleHttp(f);
});

it.each([
  { error: { message: 'upstream denied', requestId: 'POP-http' } },
  { error: 'upstream denied', requestId: 'POP-http' },
])('retains requestId on HTTP admission failure: %j', async body => {
  const f = fixture({ http: () => Response.json({ ...body, token: 'hidden' }, { status: 502 }) });
  const { client } = f.browser();
  await expect(client.prompt(sid, question)).rejects.toThrow('upstream denied (requestId=POP-http)');
  assertSingleHttp(f);
});

it.each(['upstream denied', 'upstream denied (requestId=POP-stream)'])(
  'publishes the upstream requestId once in NDJSON errors: %s', async message => {
    const f = fixture();
    const { session, subscription } = await opened(f);
    const accepted = await session.submitPrompt(question);
    f.http[0]!.line({ type: 'error', rid: 'daemon-rpc', id: 123,
      error: { message, requestId: 'POP-stream', permissionRequestId: 'daemon-permission' } });
    const event = await terminal(subscription.events, accepted.promptId);
    expect(event.data).toMatchObject({ message: 'upstream denied (requestId=POP-stream)' });
    assertOwn(event, accepted.promptId, 'turn_error');
  },
);

it('does not label NDJSON daemon correlation IDs as POP requestId', async () => {
  const f = fixture();
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  const assertion = expect(result).rejects.toThrow(/^upstream denied$/);
  await expect.poll(() => f.http.length).toBe(1);
  f.http[0]!.line({ type: 'error', rid: 'rpc', id: 'event',
    error: { message: 'upstream denied', permissionRequestId: 'permission' } });
  await assertion;
});

it('uses a safe fallback for a non-JSON HTTP error body', async () => {
  const f = fixture({ http: () => new Response('<html>hidden-response-token</html>', { status: 502 }) });
  const { client } = f.browser();
  await expect(client.prompt(sid, question)).rejects.toThrow(/^OpenAPI 请求失败或未返回 NDJSON$/);
});


it('reconnects remote Events before HTTP finishes, resumes its applied cursor and never resends Prompt', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.sse[0]!.event({ v: 1, id: 18, type: 'session_update', data: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before' } } } });
  await expect.poll(() => subscription.events.some(event => event.id === 18)).toBe(true);
  f.sse[0]!.close();
  await expect.poll(() => f.sse.length, { timeout: 1500 }).toBe(2);
  expect(f.http[0]!.aborted).toBe(false);
  expect(f.requests.filter(request => request.path.endsWith('/events')).at(-1)?.headers.get('last-event-id')).toBe('18');
  expect(subscription.events.filter(local)).toHaveLength(0);
  f.sse[1]!.event({ v: 1, id: 19, type: 'session_update', data: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } } } });
  await expect.poll(() => subscription.events.some(event => event.id === 19)).toBe(true);
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  expect(f.cancels()).toHaveLength(0); assertSingleHttp(f);
});

it('pauses idle runtime subscriptions without Load or a false model error until the next Prompt', async () => {
  const recovery = vi.fn(); const f = fixture({ recovery });
  const first = await opened(f);
  f.sse[0]!.event({ v: 1, type: 'turn_error', data: { code: 'DAEMON_SESSION_NOT_FOUND', message: 'idle released' } });
  await expect.poll(() => f.sse[0]!.aborted).toBe(true);
  expect(recovery).not.toHaveBeenCalled();
  expect(first.subscription.events.some(event => event.type === 'turn_error')).toBe(false);
  expect(f.requests.filter(request => /\/(load|resume)$/.test(request.path))).toHaveLength(0);
  const accepted = await first.session.submitPrompt(question);
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(first.subscription.events, accepted.promptId), accepted.promptId);
  assertSingleHttp(f);
});

it('keeps foreign real turn_error visible and never Loads because an idle subscription disappears', async () => {
  const recovery = vi.fn(); const f = fixture({ recovery });
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.sse[0]!.event({ v: 1, type: 'turn_error', data: { promptId: 'real-native-turn', code: 'INSTANCE_NOT_FOUND', message: 'real business error' } });
  await expect.poll(() => subscription.events.some(event => event.type === 'turn_error')).toBe(true);
  expect(recovery).not.toHaveBeenCalled();
  f.sse[0]!.event({ v: 1, type: 'turn_error', data: { code: 'RUNTIME_NOT_READY' } });
  await tick(); expect(recovery).not.toHaveBeenCalled(); expect(f.http[0]!.aborted).toBe(false);
  f.http[0]!.line(done); f.http[0]!.close();
  await terminal(subscription.events, accepted.promptId);
  expect(recovery).not.toHaveBeenCalled();
  assertSingleHttp(f); expect(f.cancels()).toHaveLength(0);
});

function nativeFrame(id: number, text: string, epoch = 'native-epoch', promptId = 'native-prompt') {
  return { type: 'frame', rid: 'rpc-A', body: { Jsonrpc: '2.0', Method: 'session/update',
    Meta: { EventCursor: { SessionId: sid, PromptId: promptId, EventId: String(id), EventEpoch: epoch, EventType: 'session_update' } },
    Params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } } };
}

it.each([
  ['Prompt', 'agent_message_chunk'], ['Events', 'agent_message_chunk'],
  ['Prompt', 'agent_thought_chunk'], ['Events', 'agent_thought_chunk'],
] as const)('renders each native chunk once when %s arrives first for %s and Events omits promptId', async (first, kind) => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  const prompt = f.http[0]!;
  const chunk = (id: number, text: string) => {
    const frame = nativeFrame(id, text);
    frame.body.Params.update.sessionUpdate = kind;
    return frame;
  };
  prompt.line(chunk(10, 'start'));
  await expect.poll(() => f.sse.length).toBe(2);
  await expect.poll(() => subscription.events.some(event => event.id === 10)).toBe(true);
  const remote = (id: number, text: string) => f.sse[1]!.event({
    v: 1, type: 'session_update', id, data: chunk(id, text).body.Params,
  });

  if (first === 'Prompt') {
    prompt.line(chunk(12, 'repeat'));
    await expect.poll(() => subscription.events.some(event => event.id === 12)).toBe(true);
    remote(11, 'repeat'); // A higher ID was already rendered, but this ID has not been seen.
    remote(12, 'repeat');
  } else {
    remote(11, 'repeat');
    remote(12, 'repeat');
    await expect.poll(() => subscription.events.some(event => event.id === 12)).toBe(true);
    prompt.line(chunk(11, 'repeat'));
    prompt.line(chunk(12, 'repeat'));
  }
  prompt.line(done); prompt.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  remote(13, 'end');
  await expect.poll(() => subscription.events.some(event => event.id === 13)).toBe(true);

  const ids = subscription.events.filter(event => event.type === 'session_update').map(event => event.id);
  expect(ids).toEqual(first === 'Prompt' ? [10, 12, 11, 13] : [10, 11, 12, 13]);
  assertSingleHttp(f);
  expect(f.cancels()).toHaveLength(0);
});

it('delivers reused native IDs in a new epoch to each attached reader', async () => {
  const f = fixture();
  const { client, session, subscription } = await opened(f);
  const observer = subscribe(await DaemonSessionClient.loadStandalone(client, sid));
  await bounded(observer.connected, 'second reader');
  const readers = [subscription, observer];
  for (const epoch of ['first', 'second']) {
    const accepted = await session.submitPrompt(question);
    const prompt = f.http.at(-1)!;
    prompt.line(nativeFrame(7, epoch, epoch, `prompt-${epoch}`));
    prompt.line(done); prompt.close();
    await Promise.all(readers.map(reader => terminal(reader.events, accepted.promptId)));
  }
  for (const reader of readers) {
    const updates = reader.events.filter(event => event.type === 'session_update');
    expect(updates.map(event => [event.id, event._meta?.eventEpoch])).toEqual([[7, 'first'], [7, 'second']]);
  }
});

it('retries reading the same native Prompt after a dropped stream and a transient Events 503', async () => {
  const f = fixture({ events: attempt => attempt === 1 ? new Response(null, { status: 503 }) : undefined });
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  f.http[0]!.line(nativeFrame(7, '首段'));
  f.http[0]!.line(nativeFrame(9, '第二段'));
  f.http[0]!.line({ type: 'error', error: { kind: 'transport', message: 'Premature end of chunk coded message body' } });
  f.http[0]!.close();
  await expect.poll(() => f.sse.length).toBe(1);
  const connections = f.requests.filter(request => request.path.endsWith('/events'));
  expect(connections).toHaveLength(2);
  for (const get of connections) {
    expect(get.headers.get('last-event-id')).toBe('9');
    expect(get.headers.get('x-qwen-event-epoch')).toBe('native-epoch');
  }
  f.sse[0]!.event({ v: 1, id: 10, type: 'turn_complete',
    data: { sessionId: sid, promptId: 'other-prompt', stopReason: 'cancelled' } });
  f.sse[0]!.event({ v: 1, id: 11, type: 'turn_complete',
    data: { sessionId: sid, promptId: 'native-prompt', stopReason: 'end_turn' } });
  expect(await bounded(result, 'recover original prompt')).toEqual({ stopReason: 'end_turn' });
  assertSingleHttp(f);
});

it.each([
  { kind: 'rpc_error', upstreamStatus: 503, errorCode: 'ServiceUnavailable', message: 'NoHttpResponseException' },
  { kind: 'stream_break', message: 'stream ended after the heartbeat' },
])('reconnects Events before reloading history on an early POP interruption', async error => {
  const recovery = vi.fn(() => {
    expect(f.requests.some(request => request.path.endsWith('/events'))).toBe(true);
  });
  const f = fixture({ recovery, http: () => new Response(`${JSON.stringify({ type: 'error', error })}\n`,
    { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { client } = f.browser();
  await expect(client.prompt(sid, question)).rejects.toThrow('连接已中断，正在恢复会话。原提问可能已执行');
  expect(recovery).toHaveBeenCalledExactlyOnceWith(sid, true);
  expect(f.sse).toHaveLength(1);
  expect(f.requests.find(request => request.path.endsWith('/events'))?.headers.has('last-event-id')).toBe(false);
  assertSingleHttp(f);
});

it('reconnects Events after a pre-header gateway error and keeps the raw error out of the WebShell outcome', async () => {
  const recovery = vi.fn();
  const f = fixture({ recovery, http: () => Response.json({ error: 'NoHttpResponseException' }, { status: 503 }) });
  const { client } = f.browser();
  const result = await client.prompt(sid, question).catch((error: Error) => error);
  expect(result).toMatchObject({ message: '连接已中断，正在恢复会话。原提问可能已执行，请从会话历史核对结果。' });
  expect(f.sse).toHaveLength(1);
  expect(recovery).toHaveBeenCalledExactlyOnceWith(sid, true);
  assertSingleHttp(f);
});

it.each(['502', '503', '504', 'heartbeat EOF', 'partial EOF'])('never repeats a write after %s', async failure => {
  const recovery = vi.fn();
  const f = fixture({ recovery, http: () => Number(failure)
    ? Response.json({ error: 'ServiceUnavailable' }, { status: Number(failure) })
    : new Response(failure === 'partial EOF' ? '{"type":"fra' : '{"type":"hb"}\n',
      { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { client } = f.browser();
  await expect(client.prompt(sid, question)).rejects.toThrow('原提问可能已执行');
  assertSingleHttp(f);
  expect(f.sse).toHaveLength(1);
  expect(recovery).toHaveBeenCalledExactlyOnceWith(sid, true);
});

it('the Workbench skips resubmission when Events has already observed prompt activity', async () => {
  const recovery = vi.fn();
  const event = { v: 1, id: 7, type: 'session_update', promptId: 'running-prompt', data: { sessionId: sid } };
  const f = fixture({ recovery,
    http: () => Response.json({ error: 'ServiceUnavailable' }, { status: 503 }),
    events: () => new Response(`event: session_update\ndata: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) });
  const { client } = f.browser();
  await expect(client.prompt(sid, question)).rejects.toThrow('原提问可能已执行');
  expect(recovery).toHaveBeenCalledExactlyOnceWith(sid, true);
  assertSingleHttp(f);
});

it('does not resubmit a prompt after the user sends Cancel during the reconnect', async () => {
  const recovery = vi.fn();
  const f = fixture({ recovery, http: () => Response.json({ error: 'ServiceUnavailable' }, { status: 503 }) });
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  const rejected = expect(result).rejects.toThrow('原提问可能已执行');
  await expect.poll(() => f.sse.length).toBe(1);
  await client.cancel(sid);
  await rejected;
  expect(f.cancels()).toHaveLength(1);
  assertSingleHttp(f);
});

it('falls back to history if the original runtime epoch cannot be verified', async () => {
  const recovery = vi.fn();
  const f = fixture({ recovery, events: () => new Response('event: stream_open\ndata: {"v":1,"type":"stream_open","data":{}}\n\n',
    { headers: { 'content-type': 'text/event-stream', 'X-Qwen-Event-Epoch': 'different-epoch' } }) });
  const { client } = f.browser();
  const result = client.prompt(sid, question);
  void result.catch(() => {});
  await expect.poll(() => f.http.length).toBe(1);
  f.http[0]!.line(nativeFrame(7, '首段'));
  f.http[0]!.close();
  await expect(result).rejects.toThrow('原提问可能已执行');
  expect(recovery).toHaveBeenCalledExactlyOnceWith(sid, true);
  assertSingleHttp(f);
});

it('restores through one Prompt, waits for its native cursor and renders the first frame exactly once', async () => {
  const recovery = vi.fn();
  const f = fixture({ recovery, events: attempt => attempt === 1 ? Response.json({ code: 'DAEMON_SESSION_NOT_FOUND' }, { status: 502 }) : undefined });
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  const subscription = subscribe(session);
  await expect.poll(() => f.requests.filter(request => request.path.endsWith('/events')).length).toBe(1);
  const accepted = await session.submitPrompt(question);
  await tick();
  expect(f.requests.filter(request => request.path.endsWith('/events'))).toHaveLength(1);
  f.http[0]!.line(nativeFrame(7, '首段🌏'));
  await bounded(subscription.connected, 'native subscription after actual restoration');
  const get = f.requests.filter(request => request.path.endsWith('/events')).at(-1)!;
  expect(get.headers.get('last-event-id')).toBe('7');
  expect(get.headers.get('x-qwen-event-epoch')).toBe('native-epoch');
  f.sse[0]!.event({ v: 1, id: 7, type: 'session_update', promptId: 'native-prompt',
    data: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '首段🌏' } } } });
  f.http[0]!.line(nativeFrame(8, '后段'));
  f.http[0]!.line(nativeFrame(8, '后段')); // repeated replay must not append twice
  f.http[0]!.line(done); f.http[0]!.close();
  await terminal(subscription.events, accepted.promptId);
  const chunks = subscription.events.filter(event => event.type === 'session_update');
  expect(chunks.map(event => (event.data as { update: { content: { text: string } } }).update.content.text)).toEqual(['首段🌏', '后段']);
  expect(f.requests.filter(request => /\/(load|resume)$/.test(request.path))).toHaveLength(0);
  expect(recovery).not.toHaveBeenCalled();
  expect(f.cancels()).toHaveLength(0); assertSingleHttp(f);
});
it('keeps Prompt content and completion when strict Events cannot verify the native epoch', async () => {
  const f = fixture({ events: attempt => attempt > 1 ? Response.json({ error: 'native epoch missing' }, { status: 502 }) : undefined });
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(1, 'before'));
  await expect.poll(() => f.requests.filter(request => request.path.endsWith('/events')).length).toBe(2);
  await tick();
  expect(f.http[0]!.aborted).toBe(false);
  f.http[0]!.line(nativeFrame(2, 'after')); f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  expect(subscription.events.filter(event => event.type === 'session_update')).toHaveLength(2);
  expect(subscription.events.filter(event => event.type === 'turn_error')).toHaveLength(0);
  assertSingleHttp(f); expect(f.cancels()).toHaveLength(0);
});
it('renders old no-cursor Prompt frames without blocking or guessing a new subscription cursor', async () => {
  const f = fixture({ events: () => Response.json({ code: 'DAEMON_SESSION_NOT_FOUND' }, { status: 502 }) });
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  const subscription = subscribe(session);
  await tick();
  const accepted = await session.submitPrompt(question);
  const frame = nativeFrame(1, 'compatible');
  delete (frame.body as { Meta?: unknown }).Meta;
  f.http[0]!.line(frame); f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  expect(subscription.events.some(event => event.type === 'session_update')).toBe(true);
  expect(f.requests.filter(request => request.path.endsWith('/events'))).toHaveLength(1);
  assertSingleHttp(f);
});

it('resets the public SDK watermark when native epoch changes from old 100 to new 7', async () => {
  const f = fixture({ initialEpoch: 'epoch-A' });
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  session.setLastEventId(100);
  const first = subscribe(session); await bounded(first.connected, 'old generation');
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(7, 'new generation', 'epoch-B'));
  await expect.poll(() => first.events.some(event => event.id === 7)).toBe(true);
  await expect.poll(() => session.lastEventId).toBe(7);
  first.abort.abort(); await first.consume;
  const replacement = subscribe(session); await bounded(replacement.connected, 'replacement new generation');
  const request = f.requests.filter(request => request.path.endsWith('/events')).at(-1)!;
  expect(request.headers.get('last-event-id')).toBe('7');
  expect(request.headers.get('x-qwen-event-epoch')).toBe('epoch-B');
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(replacement.events, accepted.promptId), accepted.promptId);
  assertSingleHttp(f);
});
it('keeps a pending Prompt usable when an independent Events stream becomes malformed', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.sse[0]!.text('data: {not-json}\n\n');
  await tick(); await tick();
  expect(subscription.ended).toBe(false);
  expect(f.http[0]!.aborted).toBe(false);
  f.http[0]!.line(nativeFrame(3, 'still works')); f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  expect(subscription.events.some(event => event.type === 'session_update')).toBe(true);
  assertSingleHttp(f);
});

it('refuses capacity overflow instead of evicting a completed turn an attached reader has not consumed', async () => {
  const f = fixture({ http: () => new Response(`${JSON.stringify(done)}\n`, { headers: { 'content-type': 'application/x-ndjson' } }) });
  const { client } = f.browser();
  const session = await DaemonSessionClient.createStandalone(client);
  const abort = new AbortController();
  const stream = session.events({ signal: abort.signal });
  cleanups.push(async () => { abort.abort(); await bounded(stream.return(), 'capacity reader cleanup'); });
  await bounded(stream.next(), 'capacity reader initial connection');
  const accepted: string[] = [];
  for (let i = 0; i < 64; i++) { accepted.push((await session.submitPrompt(question)).promptId); await tick(); }
  await expect(session.submitPrompt(question)).rejects.toThrow('在途请求过多');
  expect(f.prompts()).toHaveLength(64);
  const first = await bounded(stream.next(), 'preserved oldest terminal');
  assertOwn(first.value!, accepted[0]!);
});

for (const first of ['prompt', 'events'] as const) it(`deduplicates native epoch and ID when ${first} wins and POP omits promptId`, async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(7, 'FIRST'));
  await expect.poll(() => f.requests.filter(request => request.path.endsWith('/events')).length).toBe(2);
  const remote = (id: number, text: string) => f.sse.at(-1)!.event({ v: 1, id, type: 'session_update',
    data: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  await expect.poll(() => subscription.events.filter(event => event.type === 'session_update').length).toBe(1);
  if (first === 'prompt') {
    f.http[0]!.line(nativeFrame(8, 'SAME'));
    await expect.poll(() => subscription.events.filter(event => event.type === 'session_update').length).toBe(2);
    remote(8, 'SAME');
  } else {
    remote(8, 'SAME');
    await expect.poll(() => subscription.events.filter(event => event.type === 'session_update').length).toBe(2);
    f.http[0]!.line(nativeFrame(8, 'SAME'));
  }
  // Equal content with a different native ID is legitimate content.
  f.http[0]!.line(nativeFrame(9, 'SAME'));
  remote(9, 'SAME');
  f.http[0]!.line(done); f.http[0]!.close();
  await terminal(subscription.events, accepted.promptId);
  await tick();
  expect(subscription.events.filter(event => event.type === 'session_update')
    .map(event => (event.data as { update: { content: { text: string } } }).update.content.text)).toEqual(['FIRST', 'SAME', 'SAME']);
  assertSingleHttp(f); expect(f.cancels()).toHaveLength(0);
});
it('keeps the same native ID when a later Prompt belongs to a different epoch', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const first = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(7, 'old epoch', 'epoch-A', 'prompt-A'));
  f.http[0]!.line(done); f.http[0]!.close();
  await terminal(subscription.events, first.promptId);
  const second = await session.submitPrompt(question);
  f.http[1]!.line(nativeFrame(7, 'new epoch', 'epoch-B', 'prompt-B'));
  f.http[1]!.line(done); f.http[1]!.close();
  await terminal(subscription.events, second.promptId);
  expect(subscription.events.filter(event => event.type === 'session_update')
    .map(event => (event.data as { update: { content: { text: string } } }).update.content.text)).toEqual(['old epoch', 'new epoch']);
  expect(f.cancels()).toHaveLength(0);
});


it.each(['session_closed', 'session_died'] as const)('recovers native %s without closing the persisted OpenAPI Session or resending Prompt', async type => {
  const recovery = vi.fn(); const f = fixture({ recovery });
  const { client } = f.browser();
  const session = await DaemonSessionClient.loadStandalone(client, sid);
  const observer = subscribe(session);
  await observer.connected;
  f.sse[0]!.event({ v: 1, type, data: { sessionId: sid, reason: 'client_close' } });
  await vi.waitFor(() => expect(recovery).toHaveBeenCalledWith(sid, true));
  expect(observer.events.some(event => event.type === type)).toBe(false);
  expect(observer.ended).toBe(false);
  expect(f.prompts()).toHaveLength(0);
  expect(f.cancels()).toHaveLength(0);
  expect(f.requests.some(request => request.method === 'DELETE')).toBe(false);
});

it('reopens a failed followup subscription after completion without replaying Prompt', async () => {
  const turns = new TurnOptions();
  turns.enabled = true;
  const f = fixture({ turns, events: n => n === 2 ? Response.json({ error: 'temporary' }, { status: 502 }) : undefined });
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(7, 'before'));
  const reads = () => f.requests.filter(r => r.path.endsWith('/events'));
  await expect.poll(() => reads().length).toBe(2);
  f.http[0]!.line(done); f.http[0]!.close();
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  await expect.poll(() => reads().length).toBe(3);
  expect(reads()[2]!.headers.get('last-event-id')).toBe('7');
  expect(reads()[2]!.headers.get('x-qwen-event-epoch')).toBe('native-epoch');
  assertSingleHttp(f);
});

it('correlates native WebShell followups with the owned prompt even when Events arrives first', async () => {
  const turns = new TurnOptions();
  turns.enabled = true;
  const f = fixture({ turns });
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(7, 'first'));
  await expect.poll(() => f.requests.filter(r => r.path.endsWith('/events')).length).toBe(2);
  const remote = f.sse.at(-1)!;
  remote.event({ v: 1, id: 8, type: 'session_update', data: { sessionId: sid,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } } });
  await tick();
  f.http[0]!.line(nativeFrame(8, 'answer'));
  f.http[0]!.line(done); f.http[0]!.close();
  await terminal(subscription.events, accepted.promptId);
  expect(subscription.events.filter(e => e.id === 8).map(e => e.promptId)).toEqual([accepted.promptId]);
  const data = { sessionId: sid, promptId: 'rpc', daemonPromptId: 'native-prompt', suggestion: 'A', suggestions: ['A', 'B', 'C'] };
  remote.event({ v: 1, type: 'followup_suggestion', data: { ...data, daemonPromptId: 'other' } });
  remote.event({ v: 1, type: 'followup_suggestion', data: { ...data, sessionId: 'other' } });
  remote.event({ v: 1, type: 'followup_suggestion', data });
  await expect.poll(() => subscription.events.filter(e => e.type === 'followup_suggestion').map(e => e.data))
    .toEqual([{ ...data, daemonPromptId: accepted.promptId }]);
  assertSingleHttp(f);
});

it('counts heartbeats as activity, resumes after silence without EOF and never posts twice', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture({ recovery: vi.fn() });
    const { client } = f.browser();
    const result = client.prompt(sid, question);
    await vi.advanceTimersByTimeAsync(1);
    f.http[0]!.line(nativeFrame(7, '首段'));
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      f.http[0]!.line({ type: 'hb' });
    }
    await vi.advanceTimersByTimeAsync(44_999);
    expect(f.sse).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(f.http[0]!.cancelled).toBe(true);
    expect(f.sse).toHaveLength(1);
    expect(f.requests.at(-1)?.headers.get('last-event-id')).toBe('7');
    f.sse[0]!.event({ v: 1, id: 8, type: 'turn_complete',
      data: { sessionId: sid, promptId: 'native-prompt', stopReason: 'end_turn' } });
    expect(await result).toEqual({ stopReason: 'end_turn' });
    assertSingleHttp(f);
  } finally { vi.useRealTimers(); }
});

it('reconciles a verified Events terminal if the HTTP proxy only supplies heartbeats', async () => {
  const f = fixture();
  const { session, subscription } = await opened(f);
  const accepted = await session.submitPrompt(question);
  f.http[0]!.line(nativeFrame(7, 'first'));
  await expect.poll(() => f.sse.length).toBe(2);
  const end = { v: 1, id: 9, type: 'turn_complete',
    data: { sessionId: sid, promptId: 'native-prompt', stopReason: 'end_turn' } } as const;
  vi.useFakeTimers();
  try {
    f.sse[1]!.event(end);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.http[0]!.cancelled).toBe(false);
    f.http[0]!.line({ type: 'hb' });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(f.sse).toHaveLength(3);
    expect(f.requests.at(-1)?.headers.get('last-event-id')).toBe('7');
    f.sse[2]!.event(end);
  } finally { vi.useRealTimers(); }
  assertOwn(await terminal(subscription.events, accepted.promptId), accepted.promptId);
  assertSingleHttp(f);
});
