import { type DaemonClient, type DaemonEvent, type DaemonSessionClient, type PromptResult } from '@qwen-code/sdk/daemon';
import { STOP_REASONS } from '@das/shared';
import { apiHttpError, formatApiError } from './api-error';
import { decodePromptEvent, type NativePromptCursor } from './prompt-event-frame';

export type PromptTransport = 'http-stream' | 'daemon';
type Outcome = { result: PromptResult; error?: never } | { error: Error; result?: never };
interface RequestState {
  sessionId: string;
  promptId: string;
  controller: AbortController;
  ready: boolean;
  publish: boolean;
  delivered: Set<symbol>;
  outcome?: Outcome;
  finished: Promise<Outcome>;
  cleanup: () => void;
  cursor?: NativePromptCursor;
  lastPromptEventId?: number;
  frames: Array<{ sequence: number; event: DaemonEvent; bytes: number }>;
  frameSequence: number;
  frameBytes: number;
  readers: Map<symbol, number>;
  cancelRequested: boolean;
  checkTerminal?: () => void;
}
interface SessionState { cursor?: number; epoch?: string; listeners: Set<() => void>; subscribers: Set<symbol>; recoveries: number; generation: number }
const MAX_REQUESTS = 64;
const MAX_LINE = 1024 * 1024;
const MAX_PENDING_FRAME_BYTES = 4 * 1024 * 1024;
const SUBSCRIPTION_RECOVERY_CODES = new Set(['INSTANCE_NOT_FOUND', 'RUNTIME_NOT_READY', 'DAEMON_STREAM_CONTRACT_INVALID']);
const MAX_EVENT_RECONNECTS = 8;
// All three HTTP proxies emit a heartbeat every 15s. Silence is not a terminal.
const PROMPT_IDLE_MS = 45_000;
const PROMPT_RECOVERY_TIMEOUT = 45_000;
const SESSION_RECONNECT_TIMEOUT = 12_000;
const PROMPT_RECOVERY_ATTEMPTS = 3;
const GATEWAY_FAILURES = new Set([502, 503, 504]);

class PromptStreamInterrupted extends Error {}
class RecoveredPromptFailure extends Error {}

function recoverablePromptError(value: { error?: unknown }, message: string): Error {
  const detail = value.error as { kind?: unknown; upstreamStatus?: unknown; errorCode?: unknown } | undefined;
  const recoverable = detail?.kind === 'stream_break' || detail?.kind === 'prompt_not_dispatched'
    || (typeof detail?.upstreamStatus === 'number' && GATEWAY_FAILURES.has(detail.upstreamStatus))
    || detail?.errorCode === 'ServiceUnavailable'
    || (detail?.kind === 'transport' && /NoHttpResponseException|Premature end of chunk|premature close|ECONNRESET|EPIPE|socket hang up|terminated|unexpected EOF/i.test(message));
  return recoverable ? new PromptStreamInterrupted(message) : new Error(message);
}

type EventIdRange = { first: number; last: number };

/** Prompt and Events can deliver the same reply chunk, including Events frames without a promptId. */
function firstReplyChunk(event: DaemonEvent, epoch: string | undefined, delivered: Map<string, EventIdRange[]>): boolean {
  const id = event.id;
  if (epoch === undefined || id === undefined || event.type !== 'session_update') return true;
  const { update } = event.data as { update?: { sessionUpdate?: string } };
  if (update?.sessionUpdate !== 'agent_message_chunk' && update?.sessionUpdate !== 'agent_thought_chunk') return true;

  const ranges = delivered.get(epoch);
  if (!ranges) {
    delivered.set(epoch, [{ first: id, last: id }]);
    return true;
  }
  // Store consecutive IDs as a single range. Either stream can arrive first or fill a gap later.
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (ranges[mid]!.last < id) low = mid + 1;
    else high = mid;
  }
  const next = ranges[low];
  if (next && next.first <= id) return false;
  const previous = ranges[low - 1];
  if (previous && previous.last === id - 1) {
    previous.last = id;
    if (next && next.first === id + 1) {
      previous.last = next.last;
      ranges.splice(low, 1);
    }
  } else if (next && next.first === id + 1) {
    next.first = id;
  } else {
    ranges.splice(low, 0, { first: id, last: id });
  }
  return true;
}

/** Interruptible bounded reconnect delay; never delays or retries the owned Prompt. */
function reconnectDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}


/** Consume this request's result independently of the Events subscriber; never render its content twice. */
async function consume(record: RequestState, body: ReadableStream<Uint8Array>, onFrame: (body: unknown) => void): Promise<PromptResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  const expire = () => { void reader.cancel().catch(() => {}); };
  let idle = setTimeout(expire, PROMPT_IDLE_MS);
  // A matching Events terminal is a hint only. Resume from our own cursor
  // if HTTP keeps sending heartbeats but never delivers the final bytes.
  let grace: ReturnType<typeof setTimeout> | undefined;
  record.checkTerminal = () => {
    grace ??= setTimeout(() => { if (!record.cancelRequested) expire(); }, 15_000);
  };
  try {
    for (;;) {
      const chunk = await reader.read().catch(error => {
        throw new PromptStreamInterrupted(error instanceof Error ? error.message : '请求流读取中断', { cause: error });
      });
      if (chunk.done) throw new PromptStreamInterrupted('请求流未收到终态');
      if (!chunk.value.byteLength) continue;
      clearTimeout(idle);
      idle = setTimeout(expire, PROMPT_IDLE_MS);
      pending += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        if (newline > MAX_LINE) throw new Error('请求流超出单帧上限');
        const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1);
        if (!line) continue;
        const value: unknown = JSON.parse(line);
        if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('无效的请求流事件');
        const event = value as { type: unknown; stopReason?: unknown; error?: unknown };
        if (event.type === 'frame') onFrame((value as { body?: unknown }).body);
        if (event.type === 'error') throw recoverablePromptError(event, formatApiError(value, 'OpenAPI 请求失败'));
        if (event.type === 'done') {
          if (typeof event.stopReason !== 'string' || !(STOP_REASONS as readonly string[]).includes(event.stopReason)) throw new Error('请求流缺少有效终态');
          return { stopReason: event.stopReason };
        }
        if (!['meta', 'frame', 'hb'].includes(String(event.type))) throw new Error('未知的请求流事件');
      }
      if (pending.length > MAX_LINE) throw new Error('请求流超出单帧上限');
    }
  } finally {
    clearTimeout(idle);
    clearTimeout(grace);
    delete record.checkTerminal;
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Browser-local request ownership. No receipt lookup or session state is stored on the proxy. */
export function installHttpPromptTransport(client: DaemonClient, baseUrl: string, transport: () => Promise<PromptTransport>,
  onRecoveryRequired?: (sessionId: string, automatic: boolean) => void, fetcher: typeof fetch = (...args) => fetch(...args), turns?: import("./turn-options").TurnOptions) {
  const originals = { prompt: client.prompt, promptNonBlocking: client.promptNonBlocking,
    subscribeEvents: client.subscribeEvents, heartbeat: client.heartbeat, cancel: client.cancel };
  const requests = new Map<string, RequestState>();
  const sessions = new Map<string, SessionState>();
  const disposal = new AbortController();
  let disposed = false;
  const stateFor = (id: string) => {
    let state = sessions.get(id);
    if (!state) {
      if (sessions.size >= MAX_REQUESTS) {
        for (const [key, saved] of sessions) {
          if (!saved.listeners.size && ![...requests.values()].some(record => record.sessionId === key && !record.outcome)) {
            sessions.delete(key); break;
          }
        }
        if (sessions.size >= MAX_REQUESTS) throw new Error('当前浏览器在途会话过多');
      }
      state = { listeners: new Set(), subscribers: new Set(), recoveries: 0, generation: 0 }; sessions.set(id, state);
    }
    return state;
  };
  const notify = (id: string) => { for (const listener of sessions.get(id)?.listeners ?? []) listener(); };
  const forgetSession = (id: string) => {
    if (!sessions.get(id)?.listeners.size && !sessions.get(id)?.recoveries && ![...requests.values()].some(record => record.sessionId === id)) sessions.delete(id);
  };
  const apiBase = new URL(baseUrl, globalThis.location?.href ?? 'http://localhost/');
  if (!apiBase.pathname.replace(/\/$/, '').endsWith('/d')) throw new Error('OpenAPI daemon baseURL 必须以 /d 结尾');
  apiBase.pathname = apiBase.pathname.replace(/\/d\/?$/, '/api');
  apiBase.search = ''; apiBase.hash = '';

  async function resumePrompt(record: RequestState, signal: AbortSignal, onEvent: (event: DaemonEvent) => void): Promise<PromptResult | undefined> {
    const cursor = record.cursor;
    // A heartbeat or 503 supplies no native prompt identity. Reconnect the session,
    // then reload history without assigning its uncorrelated events to this POST.
    if (record.cancelRequested || (!cursor && !onRecoveryRequired)) return;
    const budget = AbortSignal.any([signal, AbortSignal.timeout(cursor ? PROMPT_RECOVERY_TIMEOUT : SESSION_RECONNECT_TIMEOUT)]);
    const state = sessions.get(record.sessionId);
    const epoch = cursor?.eventEpoch ?? state?.epoch;
    let lastEventId = cursor ? record.lastPromptEventId ?? cursor.eventId : epoch ? state?.cursor : undefined;
    for (let attempt = 0; attempt < PROMPT_RECOVERY_ATTEMPTS && !budget.aborted && !record.cancelRequested; attempt++) {
      if (attempt) await reconnectDelay(250 * 2 ** (attempt - 1), budget);
      if (budget.aborted || record.cancelRequested) break;
      const connection = new AbortController();
      let epochVerified = false;
      try {
        for await (const event of originals.subscribeEvents.call(client, record.sessionId, {
          signal: AbortSignal.any([budget, connection.signal]), lastEventId, epoch,
          connectTimeoutMs: 5_000,
          onEpoch: received => { epochVerified = received === epoch; },
        })) {
          if (!cursor) return;
          const data = event.data as { sessionId?: string; promptId?: string; stopReason?: string; message?: string };
          if (!epochVerified || event.type === 'session_closed' || event.type === 'session_died') return;
          if (event.type === 'stream_open') continue;
          if (event.id === undefined || (lastEventId !== undefined && event.id <= lastEventId)
            || (data.sessionId !== undefined && data.sessionId !== record.sessionId)
            || (event.promptId ?? data.promptId) !== cursor.promptId
            || (data.promptId !== undefined && data.promptId !== cursor.promptId)) continue;
          if (event.type === 'turn_complete' && data.stopReason
            && (STOP_REASONS as readonly string[]).includes(data.stopReason)) return { stopReason: data.stopReason };
          if (event.type === 'turn_error') throw new RecoveredPromptFailure(data.message || '原提问执行失败');
          if (['session_update', 'permission_request', 'permission_resolved'].includes(event.type)) {
            lastEventId = event.id;
            onEvent({ ...event, promptId: record.promptId, _meta: { ...event._meta,
              source: 'workbench_prompt_frame', nativePromptId: cursor.promptId, eventEpoch: cursor.eventEpoch } });
          }
        }
      } catch (error) {
        if (budget.aborted) return;
        if (error instanceof RecoveredPromptFailure) throw error;
        const status = (error as { status?: number })?.status;
        if (status !== undefined && !GATEWAY_FAILURES.has(status)) return;
        if (status === undefined && !(error instanceof TypeError)
          && !(error instanceof DOMException && error.name === 'TimeoutError')) return;
      } finally { connection.abort(); }
    }
  }

  const recoverHistory = (sessionId: string, error: Error) => {
    if (!onRecoveryRequired) return error.cause instanceof Error ? error.cause : error;
    onRecoveryRequired(sessionId, true);
    return new Error('连接已中断，正在恢复会话。原提问可能已执行，请从会话历史核对结果。', { cause: error });
  };

  const begin = async (sessionId: string, req: Parameters<DaemonClient['prompt']>[1], signal: AbortSignal | undefined,
    publish: boolean, clientId?: string): Promise<RequestState> => {
    signal?.throwIfAborted();
    if (disposed) throw new Error('OpenAPI client 已关闭');
    stateFor(sessionId).recoveries = 0;
    if (!Array.isArray(req.prompt) || !req.prompt.length || req.prompt.some(block => block.type !== 'text' || typeof block.text !== 'string')) throw new Error('OpenAPI 仅支持文本 prompt');
    const text = req.prompt.map(block => (block as { text: string }).text).join('').trim();
    if (!text) throw new Error('prompt 不能为空');
    for (const [key, record] of requests) {
      if (requests.size < MAX_REQUESTS) break;
      const readers = sessions.get(record.sessionId)?.subscribers ?? [];
      if (record.outcome && record.ready && !record.frames.length
        && [...readers].every(reader => !record.publish || record.delivered.has(reader))) {
        requests.delete(key); forgetSession(record.sessionId);
      }
    }
    if (requests.size >= MAX_REQUESTS) throw new Error('当前浏览器在途请求过多');
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const record: RequestState = { sessionId, promptId: crypto.randomUUID(), controller, ready: false,
      publish, delivered: new Set(), frames: [], frameSequence: 0, frameBytes: 0, readers: new Map(),
      cancelRequested: false,
      finished: Promise.resolve({ error: new Error('请求尚未开始') }),
      cleanup: () => signal?.removeEventListener('abort', abort) };
    const sessionConfig = turns?.config(sessionId);
    const enableFollowupSuggestions = turns?.begin(sessionId, record.promptId);
    requests.set(record.promptId, record);
    notify(sessionId);
    const readSignal = AbortSignal.any([controller.signal, disposal.signal]);
    const url = `${apiBase.href.replace(/\/$/, '')}/sessions/${encodeURIComponent(sessionId)}/prompt`;
    const openPrompt = async () => {
      const admission = new AbortController();
      const timer = setTimeout(() => admission.abort(), PROMPT_IDLE_MS);
      try {
        const response = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, enableFollowupSuggestions, sessionConfig }), signal: AbortSignal.any([readSignal, admission.signal]) }).catch(error => {
          if ((admission.signal.aborted || error instanceof TypeError) && !readSignal.aborted) throw new PromptStreamInterrupted(error.message, { cause: error });
          throw error;
        });
        if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/x-ndjson')) {
          const value: unknown = await response.json().catch(() => ({}));
          const error = apiHttpError(response.status, value, 'OpenAPI 请求失败或未返回 NDJSON');
          if (GATEWAY_FAILURES.has(response.status)) throw new PromptStreamInterrupted(error.message, { cause: error });
          throw error;
        }
        if (!response.body) throw new Error('OpenAPI 请求没有响应流');
        return response.body;
      } finally { clearTimeout(timer); }
    };
    // No idempotency key. Even an empty response can follow an accepted write.
    try {
      const firstBody = await openPrompt();
      const finish = (outcome: Outcome, localAbort = false): Outcome => {
        turns?.finish(record.promptId, !localAbort && outcome.result?.stopReason === "end_turn");
        record.cleanup();
        // A local read abort says nothing about the remote task's terminal state.
        // WebShell already settles its local waiter on abort; do not render/replay a turn_error.
        if (localAbort) requests.delete(record.promptId); else record.outcome = outcome;
        if (publish && !disposed) notify(sessionId);
        if (localAbort) forgetSession(sessionId);
        return outcome;
      };
      const enqueue = (event: DaemonEvent) => {
        if (publish || stateFor(sessionId).subscribers.size > 0) {
          const data = event.data as { update?: { sessionUpdate?: string } };
          if (clientId && data.update?.sessionUpdate === 'user_message_chunk') event.originatorClientId = clientId;
          const bytes = JSON.stringify(event).length * 2;
          if (record.frameBytes + bytes > MAX_PENDING_FRAME_BYTES) throw new Error('未消费的会话内容超过缓存上限，请读取历史核对；原问题没有重发。');
          record.frames.push({ sequence: record.frameSequence++, event, bytes });
          record.frameBytes += bytes;
        }
        if (!disposed) notify(sessionId);
      };
      const onFrame = (body: unknown) => {
        const decoded = decodePromptEvent(body, sessionId, record.promptId);
        if (decoded.cursor) {
          if (record.cursor && (record.cursor.eventEpoch !== decoded.cursor.eventEpoch || record.cursor.promptId !== decoded.cursor.promptId))
            throw new Error('本轮原生事件身份发生变化；请核对历史，不要重复发送。');
          if (record.lastPromptEventId !== undefined && decoded.cursor.eventId <= record.lastPromptEventId) return;
          record.lastPromptEventId = decoded.cursor.eventId;
          record.cursor ??= decoded.cursor;
        }
        if (decoded.event) enqueue(decoded.event);
        else if (!disposed) notify(sessionId);
      };
      const readPrompt = async (body: ReadableStream<Uint8Array>): Promise<PromptResult> => {
        try {
          return await consume(record, body, onFrame);
        } catch (error) {
          if (!(error instanceof PromptStreamInterrupted) || readSignal.aborted) throw error;
          const result = await resumePrompt(record, readSignal, enqueue);
          if (result) return result;
          readSignal.throwIfAborted();
          throw error;
        }
      };
      record.finished = readPrompt(firstBody).then(result => finish({ result }), error => {
        const localAbort = controller.signal.aborted || disposal.signal.aborted;
        return finish({ error: localAbort ? new DOMException('Aborted', 'AbortError')
          : error instanceof PromptStreamInterrupted ? recoverHistory(sessionId, error)
          : error instanceof Error ? error : new Error(String(error)) }, localAbort);
      });
      return record;
    } catch (error) {
      if (error instanceof PromptStreamInterrupted && !readSignal.aborted) {
        await resumePrompt(record, readSignal, () => {});
      }
      const localAbort = controller.signal.aborted || disposal.signal.aborted;
      turns?.finish(record.promptId, false);
      record.cleanup(); controller.abort(); requests.delete(record.promptId); notify(sessionId); forgetSession(sessionId);
      throw localAbort ? new DOMException('Aborted', 'AbortError')
        : error instanceof PromptStreamInterrupted ? recoverHistory(sessionId, error) : error;
    }
  };

  {
    client.cancel = (...args: Parameters<DaemonClient['cancel']>) => {
      const [sessionId] = args;
      for (const record of requests.values()) {
        if (record.sessionId === sessionId && !record.outcome) record.cancelRequested = true;
      }
      return originals.cancel.apply(client, args);
    };
  }

  client.prompt = async (sessionId, req, signal, clientId) => {
    if (await transport() === 'daemon') return originals.prompt.call(client, sessionId, req, signal, clientId);
    const record = await begin(sessionId, req, signal, false, clientId);
    try { const outcome = await record.finished; if (outcome.error) throw outcome.error; return outcome.result; }
    finally {
      record.ready = true;
      if (!record.frames.length) requests.delete(record.promptId);
      notify(sessionId); forgetSession(sessionId);
    }
  };
  client.promptNonBlocking = async (sessionId, req, signal, clientId) => {
    if (await transport() === 'daemon') return originals.promptNonBlocking.call(client, sessionId, req, signal, clientId);
    const record = await begin(sessionId, req, signal, true, clientId);
    // Keep early HTTP results until admission has returned AND a subscription consumes them.
    // A subscription restart does not remove this browser-owned request.
    setTimeout(() => { if (!disposed && requests.has(record.promptId)) { record.ready = true; notify(sessionId); } }, 0);
    // SDK accepts an absent cursor at runtime, despite its admission type requiring number.
    // Do not manufacture 0 or a watermark from an unrelated request.
    const state = stateFor(sessionId);
    return { promptId: record.promptId, lastEventId: state.cursor, ...(state.epoch ? { eventEpoch: state.epoch } : {}) } as Awaited<ReturnType<typeof originals.promptNonBlocking>>;
  };
  client.heartbeat = async (sessionId, clientId) => {
    if (await transport() === 'daemon') return originals.heartbeat.call(client, sessionId, clientId);
    const response = await fetcher(`${baseUrl}/session/${encodeURIComponent(sessionId)}/heartbeat`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.any([disposal.signal, AbortSignal.timeout(10_000)]) });
    if (!response.ok) throw apiHttpError(response.status, await response.json().catch(() => undefined), 'heartbeat 失败');
    // Adapter acknowledgement time, not proof of remote task liveness.
    return response.status === 204 ? { sessionId, clientId, lastSeenAt: Date.now() } : await response.json();
  };
  client.subscribeEvents = async function* (sessionId, options) {
    if (await transport() === 'daemon') { yield* originals.subscribeEvents.call(client, sessionId, options); return; }
    const state = stateFor(sessionId);
    const epoch = options?.epoch;
    if (epoch !== undefined && state.epoch !== undefined && epoch !== state.epoch) state.cursor = undefined;
    if (epoch !== undefined) state.epoch = epoch;
    if (options?.lastEventId === undefined) state.cursor = undefined;
    else state.cursor = Math.max(state.cursor ?? 0, options.lastEventId);
    const subscriber = Symbol('Events subscriber');
    // POP Events may omit promptId. The native epoch + event ID still identifies
    // the same frame on both streams, whichever arrives first.
    const delivered = new Map<string, EventIdRange[]>();
    const firstNativeDelivery = (event: DaemonEvent, epoch: string | undefined) => firstReplyChunk(event, epoch, delivered);
    state.subscribers.add(subscriber);
    const closing = new AbortController();
    const signal = AbortSignal.any([closing.signal, disposal.signal, ...(options?.signal ? [options.signal] : [])]);
    let connection = new AbortController();
    let promptGeneration: RequestState | undefined;
    let strictGeneration: RequestState | undefined;
    let verifiedEpoch: string | undefined;
    const open = () => {
      verifiedEpoch = undefined;
      const streamConnection = connection;
      const generation = state.generation;
      const expectedEpoch = state.epoch;
      return originals.subscribeEvents.call(client, sessionId, { ...options, connectTimeoutMs: 10_000,
        signal: AbortSignal.any([streamConnection.signal, signal]), lastEventId: state.cursor, epoch: state.epoch,
        onEpoch: value => {
          if (streamConnection.signal.aborted || generation !== state.generation) return;
          if (expectedEpoch !== undefined && value !== expectedEpoch) throw new Error('Events 返回了其他运行代次，原问题没有重发。');
          verifiedEpoch = value;
          state.epoch = value; options?.onEpoch?.(value);
        } });
    };
    let upstream: ReturnType<typeof originals.subscribeEvents> | undefined = open();
    let wake!: () => void;
    let awakened: Promise<{ kind: 'wake' }>;
    const reset = () => { awakened = new Promise(resolve => { wake = () => resolve({ kind: 'wake' }); }); };
    reset();
    const listener = () => wake(); state.listeners.add(listener);
    const aborted = new Promise<{ kind: 'abort' }>(resolve => signal.addEventListener('abort', () => resolve({ kind: 'abort' }), { once: true }));
    const read = () => { const generation = state.generation; return upstream!.next().then(value => ({ kind: 'remote' as const, value, generation }), error => ({ kind: 'error' as const, error, generation })); };
    let next: ReturnType<typeof read> | undefined = read();
    let retry: Promise<{ kind: 'retry' }> | undefined;
    let failures = 0;
    let followupRetries = 0;
    let recoveryNeeded = false;
    let recoveryNotified = false;
    const scheduleReconnect = () => {
      if (++failures > MAX_EVENT_RECONNECTS) { next = undefined; retry = undefined; connection.abort(); return; }
      retry = reconnectDelay(Math.min(250 * 2 ** (failures - 1), 2000), signal).then(() => ({ kind: 'retry' as const }));
    };
    try {
      while (!signal.aborted) {
        reset();
        const owned = [...requests.values()].filter(record => record.sessionId === sessionId);
        const latest = owned.at(-1);
        // Keep an already healthy observer stream; a paused/failed subscription
        // waits for the new Prompt's proven native position before opening another GET.
        if (latest && latest !== promptGeneration) {
          promptGeneration = latest;
        }
        if (latest?.cursor && !latest.outcome && strictGeneration !== latest) {
          connection.abort(); await upstream?.return(undefined).catch(() => {});
          strictGeneration = latest;
          retry = undefined;
          followupRetries = 0;
          if (state.epoch !== latest.cursor.eventEpoch) state.generation++;
          state.cursor = latest.cursor.eventId; state.epoch = latest.cursor.eventEpoch;
          connection = new AbortController(); upstream = open(); next = read();
          failures = 0;
        }
        const queued = owned.find(record => record.frames.some(frame => frame.sequence >= (record.readers.get(subscriber) ?? 0)));
        if (queued) {
          const frame = queued.frames.find(frame => frame.sequence >= (queued.readers.get(subscriber) ?? 0))!;
          if (queued.cursor) {
            if (queued.cursor.eventEpoch !== state.epoch) {
              state.generation++; state.cursor = undefined; state.epoch = queued.cursor.eventEpoch;
            }
            options?.onEpoch?.(queued.cursor.eventEpoch);
          }
          if (firstNativeDelivery(frame.event, queued.cursor?.eventEpoch)) yield frame.event;
          queued.readers.set(subscriber, frame.sequence + 1);
          // Retain only data not yet applied by a currently attached reader.
          const readers = [...state.subscribers].map(reader => queued.readers.get(reader) ?? 0);
          const applied = Math.min(...readers);
          while (queued.frames[0] && queued.frames[0].sequence < applied) queued.frameBytes -= queued.frames.shift()!.bytes;
          continue;
        }
        const completion = [...requests.values()].find(record => record.publish && record.sessionId === sessionId && record.ready && record.outcome && !record.delivered.has(subscriber));
        if (completion) {
          const outcome = completion.outcome!;
          const event: DaemonEvent = { v: 1, type: outcome.error ? 'turn_error' : 'turn_complete', promptId: completion.promptId,
            data: { sessionId, promptId: completion.promptId, ...(outcome.error
              ? { message: outcome.error.message, code: 'openapi_request_failed' } : { stopReason: outcome.result.stopReason }) },
            _meta: { source: 'workbench_prompt_result' } };
          yield event;
          // Delivery to an observer is not an acknowledgement by another logical consumer.
          // Retain bounded completed results for replacement generations; only admission evicts old results.
          completion.delivered.add(subscriber);
          continue;
        }
        const pending = [...requests.values()].some(record => record.sessionId === sessionId && (!record.outcome || (record.publish && !record.delivered.has(subscriber))));
        if (recoveryNeeded && !pending && !recoveryNotified) {
          if (!onRecoveryRequired) throw new Error('会话运行实例已变化，请重新加载历史后继续；原问题没有重发。');
          recoveryNotified = true;
          const automatic = state.recoveries++ < 1;
          onRecoveryRequired(sessionId, automatic);
        }
        if (retry && !pending && !followupRetries) return;
        const incoming = await Promise.race([...(next ? [next] : []), ...(retry ? [retry] : []), awakened!, aborted]);
        if (incoming.kind === 'abort') return;
        if (incoming.kind === 'wake') continue;
        if (incoming.kind === 'retry') {
          retry = undefined;
          connection.abort();
          await upstream?.return(undefined).catch(() => {});
          if (signal.aborted) return;
          connection = new AbortController(); upstream = open(); next = read();
          continue;
        }
        if (incoming.generation !== state.generation) {
          connection.abort(); await upstream?.return(undefined).catch(() => {});
          connection = new AbortController(); upstream = open(); next = read();
          continue;
        }
        if (incoming.kind === 'error' || incoming.value.done) {
          // A followup can arrive after end_turn. Retry only the read-only subscription,
          // retaining its native epoch and cursor. Never submit the prompt again.
          if (turns?.enabled && strictGeneration?.cursor && strictGeneration === promptGeneration &&
              (incoming.kind === 'remote' || incoming.error instanceof TypeError || GATEWAY_FAILURES.has((incoming.error as { status?: number })?.status ?? 0)) &&
              followupRetries < 2 && !signal.aborted) {
            followupRetries++;
            next = undefined;
            scheduleReconnect();
            continue;
          }
          // A POST can be admitted while this await was reading the remote stream.
          const stillPending = [...requests.values()].some(record => record.sessionId === sessionId && (!record.outcome || (record.publish && !record.delivered.has(subscriber))));
          if (!stillPending) {
            const error = incoming.kind === 'error' ? incoming.error : undefined;
            const status = (error as { status?: number } | undefined)?.status;
            if (error && (status === 502 || /DAEMON_SESSION_NOT_FOUND|INSTANCE_NOT_FOUND|RUNTIME_NOT_READY/.test(String(error)))) {
              connection.abort(); await upstream?.return(undefined).catch(() => {});
              upstream = undefined; next = undefined;
              continue;
            }
            if (error) throw error;
            return;
          }
          next = undefined;
          if (incoming.kind === 'error' || (strictGeneration === promptGeneration && promptGeneration?.cursor)) {
            connection.abort(); await upstream?.return(undefined).catch(() => {});
            upstream = undefined;
            continue;
          }
          scheduleReconnect();
          continue;
        }
        next = read();
        const event = incoming.value.value;
        // A native runtime can close while the persisted OpenAPI Session and its OSS artifacts remain.
        // Do not let web-shell treat that lifecycle event as deletion of the business Session.
        if (event.type === 'session_closed' || event.type === 'session_died') {
          recoveryNeeded = true; next = undefined; connection.abort();
          await upstream?.return(undefined).catch(() => {});
          continue;
        }
        // These idless, promptless errors describe the subscription, never a failed model turn.
        const data = event.data as Record<string, unknown>;
        if (event.type === 'followup_suggestion') {
          if (event.id !== undefined) state.cursor = Math.max(state.cursor ?? 0, event.id);
          // The daemon identifies the remote turn, WebShell settles the local HTTP prompt.
          // Keep the original suggestion payload and translate only the correlation key.
          const active = promptGeneration;
          if (turns?.enabled && active?.cursor && requests.has(active.promptId) && active.cursor.promptId === data.daemonPromptId &&
              active.cursor.eventEpoch === state.epoch && (data.sessionId === undefined || data.sessionId === sessionId) &&
              !active.cancelRequested && (!active.outcome || active.outcome.result?.stopReason === 'end_turn')) {
            yield { ...event, promptId: active.promptId, data: { ...data, sessionId, daemonPromptId: active.promptId } };
          }
          continue;
        }
        const nativePromptId = event.promptId ?? data.promptId;
        const owner = typeof nativePromptId === 'string' ? owned.find(record => record.cursor?.promptId === nativePromptId) : undefined;
        if (owner?.cursor && owner === strictGeneration && verifiedEpoch === owner.cursor.eventEpoch
          && data.sessionId === sessionId && (data.promptId === undefined || data.promptId === nativePromptId)
          && event.id !== undefined && event.id > (owner.lastPromptEventId ?? owner.cursor.eventId)
          && (event.type === 'turn_error' || event.type === 'turn_complete')) owner.checkTerminal?.();
        // A proven native prompt UUID lets Prompt retain sole ownership. POP Events
        // without that UUID instead shares epoch/event-ID dedup with Prompt below.
        if (owner && ['session_update', 'permission_request', 'permission_resolved', 'turn_complete', 'turn_error'].includes(event.type)) continue;
        if (!owner && owned.some(record => !record.outcome && !record.cursor && record.frameSequence > 0)
          && ['session_update', 'permission_request', 'permission_resolved'].includes(event.type)) continue;
        if (['turn_error', 'stream_error'].includes(event.type) && event.id === undefined && !event.promptId && !data.promptId
          && ['DAEMON_SESSION_NOT_FOUND', 'INSTANCE_NOT_FOUND', 'RUNTIME_NOT_READY'].includes(String(data.code))) {
          connection.abort(); await upstream?.return(undefined).catch(() => {});
          upstream = undefined; next = undefined;
          continue;
        }
        if (event.type === 'turn_error' && event.id === undefined && !event.promptId && !data.promptId
          && SUBSCRIPTION_RECOVERY_CODES.has(String(data.code))) {
          recoveryNeeded = true; next = undefined; connection.abort();
          await upstream?.return(undefined).catch(() => {});
          continue;
        }
        if (event.id !== undefined) failures = 0;
        // Proxy-owned receipt markers from an older server are not this browser's HTTP result.
        if (event._meta?.source === 'workbench_prompt_result') continue;
        if (event.id !== undefined) state.cursor = Math.max(state.cursor ?? 0, event.id);
        if (!firstNativeDelivery(event, state.epoch)) continue;
        // POP Events sometimes beats the corresponding Prompt chunk and omits promptId.
        // WebShell needs the stamped chunk for native followups. Wait only for the
        // matching epoch + event ID, never assign another client's chunk by proximity.
        const update = data.update as { sessionUpdate?: string } | undefined;
        const active = promptGeneration;
        if (turns?.enabled && active?.cursor && active.cursor.eventEpoch === state.epoch &&
            event.type === 'session_update' && update?.sessionUpdate === 'agent_message_chunk' &&
            !nativePromptId && event.id !== undefined && event.id >= active.cursor.eventId) {
          if (!active.outcome && (active.lastPromptEventId ?? -1) < event.id) {
            const timer = new AbortController();
            const deadline = reconnectDelay(500, timer.signal);
            try {
              while (!active.outcome && (active.lastPromptEventId ?? -1) < event.id) {
                reset();
                const reason = await Promise.race([awakened!, aborted, deadline]);
                if (reason?.kind !== 'wake' || !requests.has(active.promptId)) break;
              }
            } finally { timer.abort(); }
            if (signal.aborted) return;
          }
          const match = active.frames.find(frame => frame.event.id === event.id);
          if (match) { yield match.event; continue; }
        }
        yield event;
      }
    } finally {
      closing.abort(); state.listeners.delete(listener); state.subscribers.delete(subscriber);
      for (const record of requests.values()) if (record.sessionId === sessionId) { record.delivered.delete(subscriber); record.readers.delete(subscriber); }
      forgetSession(sessionId);
      await upstream?.return(undefined).catch(() => {});
    }
  };
  return {
    decorate(session: DaemonSessionClient) {
      const originalEvents = session.events;
      let observedEpoch = session.eventEpoch;
      session.events = async function* (options) {
        for await (const event of originalEvents.call(session, options)) {
          const epoch = typeof event._meta?.eventEpoch === 'string' ? event._meta.eventEpoch : session.eventEpoch;
          if (epoch !== undefined && epoch !== observedEpoch) {
            session.setLastEventId(undefined);
            observedEpoch = epoch;
          }
          yield event;
        }
      };
      const original = session.prompt;
      session.prompt = async (req, signal) => {
        if (await transport() === 'daemon') return original.call(session, req, signal);
        // The SDK's default prompt abort invokes Cancel. Local view disposal must only close this HTTP read.
        return client.prompt(session.sessionId, req, signal, session.clientId);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true; disposal.abort();
      for (const record of requests.values()) { record.cleanup(); record.controller.abort(); }
      for (const id of sessions.keys()) notify(id);
      requests.clear(); sessions.clear();
      client.prompt = originals.prompt; client.promptNonBlocking = originals.promptNonBlocking;
      client.subscribeEvents = originals.subscribeEvents; client.heartbeat = originals.heartbeat;
      client.cancel = originals.cancel;
    },
  };
}
