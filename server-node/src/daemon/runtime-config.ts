import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SdkClient } from '../sdk.js';
import { randomUUID } from 'node:crypto';
import {
  ListAgentModelsRequest, GetAgentSessionConfigRequest, GetAgentSessionConfigRequestParams,
  SetAgentSessionConfigRequest, SetAgentSessionConfigRequestParams,
} from '@alicloud/dataworks-public20240518';
import { runtimeFor } from '../sdk.js';
import { configClient } from '../openapi.js';
import { readNonStreamBody, toApiError } from '../normalize.js';

export function parseRuntimeConfig(input: unknown, forPrompt = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length) return;
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (
      !['modelId', 'mode', 'reasoningEffort'].includes(key) ||
      typeof value !== 'string' ||
      !value.trim() ||
      value.length > 512 ||
      /\p{Cc}/u.test(value)
    )
      return;
    fields[forPrompt && key === 'modelId' ? 'Model' : key[0]!.toUpperCase() + key.slice(1)] = value.trim();
  }
  return fields;
}

function failure(reply: FastifyReply, error: unknown, action: string) {
  const detail = toApiError(error, action);
  const status = detail.upstreamStatus ?? (error as { statusCode?: number })?.statusCode;
  const missing =
    status === 404 &&
    /DAEMON_SESSION_NOT_FOUND/.test([detail.message, detail.errorCode, (error as Error)?.message].join(' '));
  return reply.code(status && status >= 400 && status < 600 ? status : 502).send({
    error: detail.message,
    code: missing ? 'DAEMON_SESSION_NOT_FOUND' : detail.errorCode,
    requestId: detail.requestId,
  });
}

export function registerRuntimeConfig(d: FastifyInstance, client: SdkClient) {
  d.get('/openapi/models', async (_, reply) => {
    reply.header('Cache-Control', 'no-store');
    const models = new Map<string, string>();
    const seen = new Set<string>();
    let token: string | undefined;
    try {
      do {
        const { body: page } = await client.listAgentModelsWithOptions(
          new ListAgentModelsRequest({ maxResults: 100, nextToken: token }), runtimeFor(),
        );
        if (!page?.models) throw new Error('未返回模型列表');
        for (const row of page.models) if (row.modelId) models.set(row.modelId, row.displayName || row.modelId);
        token = page.nextToken;
        if (token && (seen.has(token) || seen.size >= 49)) throw new Error('模型列表分页异常');
        if (token) seen.add(token);
      } while (token);
      return { models: Array.from(models, ([modelId, displayName]) => ({ modelId, displayName })) };
    } catch (error) {
      return failure(reply, error, 'ListAgentModels');
    }
  });
  for (const method of ['GET', 'POST'] as const) {
    d.route<{ Params: { id: string } }>({
      method,
      url: '/openapi/sessions/:id/config',
      async handler(req, reply) {
        reply.header('Cache-Control', 'no-store');
        const action = method === 'GET' ? 'GetAgentSessionConfig' : 'SetAgentSessionConfig';
        const patch = method === 'POST' ? parseRuntimeConfig(req.body) : undefined;
        if (method === 'POST' && !patch) return reply.code(400).send({ error: '无效的会话配置' });
        try {
          const sdk = configClient(client);
          const envelope = { id: randomUUID(), jsonrpc: '2.0' };
          const sessionId = req.params.id;
          const response = patch
            ? await sdk.setAgentSessionConfigWithOptions(new SetAgentSessionConfigRequest({
                ...envelope, params: new SetAgentSessionConfigRequestParams({
                  sessionId, modelId: patch.ModelId, mode: patch.Mode, reasoningEffort: patch.ReasoningEffort,
                }),
              }), runtimeFor())
            : await sdk.getAgentSessionConfigWithOptions(new GetAgentSessionConfigRequest({
                ...envelope, params: new GetAgentSessionConfigRequestParams({ sessionId }),
              }), runtimeFor());
          const { result } = readNonStreamBody(response);
          if (!result) throw new Error('未返回会话配置');
          return result;
        } catch (error) {
          return failure(reply, error, action);
        }
      },
    });
  }
}
