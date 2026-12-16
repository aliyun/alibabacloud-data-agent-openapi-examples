import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { createSdkClient } from '../src/sdk.js';
import type { AppConfig } from '../src/config.js';
import { registerRuntimeConfig, parseRuntimeConfig } from '../src/daemon/runtime-config.js';
import { remoteEvent } from '../src/daemon/remote-events.js';

function testClient(callApi: ReturnType<typeof vi.fn>) {
  const client = createSdkClient({ accessKeyId: 'test', accessKeySecret: 'test', regionId: 'cn-hangzhou' } as AppConfig);
  return Object.assign(client, { callApi });
}

it('uses flat catalog pagination and de-duplicates models', async () => {
  const app = Fastify();
  const callApi = vi
    .fn()
    .mockResolvedValueOnce({ body: { Models: [{ ModelId: 'm' }], NextToken: 'more' } })
    .mockResolvedValueOnce({ body: { Models: [{ ModelId: 'm' }, { ModelId: 'n' }] } });
  registerRuntimeConfig(app, testClient(callApi));
  const r = await app.inject('/openapi/models');
  expect(r.json().models.map((m: { modelId: string }) => m.modelId)).toEqual(['m', 'n']);
  expect(callApi.mock.calls[1]![1].body).toEqual({ MaxResults: 100, NextToken: 'more' });
  await app.close();
});
it('rejects invalid patches locally and sends only changed fields to the requested session', async () => {
  const app = Fastify();
  const callApi = vi
    .fn()
    .mockResolvedValue({ body: { JsonRpcResponse: { Result: { Mode: 'plan', ConfigOptions: [] } } } });
  registerRuntimeConfig(app, testClient(callApi));
  const url = '/openapi/sessions/s/config';
  for (const payload of [{}, { sessionId: 'x' }, { mode: ' ' }, { reasoningEffort: 42 }, { modelId: 'x\ny' }])
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(400);
  expect(callApi).not.toHaveBeenCalled();
  const r = await app.inject({ method: 'POST', url, payload: { mode: 'plan' } });
  expect(r.json()).toEqual({ mode: 'plan', configOptions: [] });
  expect(callApi.mock.calls[0]![0].action).toBe('SetAgentSessionConfig');
  expect(JSON.parse(callApi.mock.calls[0]![1].body.Params)).toEqual({ SessionId: 's', Mode: 'plan' });
  await app.inject(url);
  expect(callApi.mock.calls[1]![0].action).toBe('GetAgentSessionConfig');
  await app.close();
});
it('keeps all choices and rejects events from another session', () => {
  const frame = {
    data: JSON.stringify({
      type: 'followup_suggestion',
      data: { sessionId: 's', suggestion: '', suggestions: ['a', 'b'] },
    }),
  };
  expect(remoteEvent(frame, 's')?.data).toMatchObject({ suggestions: ['a', 'b'] });
  expect(() => remoteEvent(frame, 'other')).toThrow();
});

it('uses Model for Prompt and ModelId for Set, rejecting extra keys', () => {
  const input = { modelId: 'm', reasoningEffort: 'high', mode: 'plan' };
  expect(parseRuntimeConfig(input, true)).toEqual({ Model: 'm', ReasoningEffort: 'high', Mode: 'plan' });
  expect(parseRuntimeConfig(input)).toEqual({ ModelId: 'm', ReasoningEffort: 'high', Mode: 'plan' });
  expect(parseRuntimeConfig({ ...input, sessionId: 'other' }, true)).toBeUndefined();
});

it('rejects conflicting session envelopes and non-scalar event cursors', () => {
  const event = { type: 'followup_suggestion', data: { sessionId: 's' } };
  for (const payload of [
    { Event: event, SessionId: 'other' },
    { ...event, data: { sessionId: 's', SessionId: 'other' } },
    { ...event, id: [7] },
  ]) expect(() => remoteEvent({ data: JSON.stringify(payload) }, 's')).toThrow();
});
