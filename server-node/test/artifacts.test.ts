import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import type { SdkClient } from '../src/sdk.js';
import { liveArtifacts, liveArtifactDownload, liveArtifactContent } from '../src/live.js';

const cfg = { mock: false, regionId: 'cn-beijing', agentName: 'test-agent' } as AppConfig;
const row = { ArtifactName: '结果.csv', ArtifactPath: '/结果.csv', DownloadUrl: 'https://files.example.test/signed', FileSize: 71, ArtifactId: 'id-1' };
function client(...results: unknown[]) {
  const callApi = vi.fn();
  for (const result of results) callApi.mockResolvedValueOnce({ body: { RequestId: 'request-1', JsonRpcResponse: { Result: result } } });
  return { callApi, context: { client: { callApi } as unknown as SdkClient, cfg } };
}

describe('artifact POP adaptation', () => {
  it('returns only metadata across all pages and forwards the exact cursor', async () => {
    const c = client({ Artifacts: [row], NextToken: 'next' }, { Artifacts: [{ ...row, ArtifactPath: '/second.csv' }] });
    const value = await liveArtifacts(c.context, 'session-a');
    expect(value).toMatchObject({ ok: true, result: { artifacts: [
      { artifactName: '结果.csv', artifactPath: '/结果.csv', fileSize: 71, artifactId: 'id-1' },
      { artifactPath: '/second.csv' },
    ] } });
    expect(JSON.stringify(value)).not.toContain('signed');
    expect(JSON.parse(c.callApi.mock.calls[1]![1].body.Params)).toEqual({ SessionId: 'session-a', MaxResults: 1000, NextToken: 'next' });
  });
  it('rejects a stalled pagination cursor', async () => {
    const c = client({ Artifacts: [], NextToken: 'repeat' }, { Artifacts: [], NextToken: 'repeat' });
    expect(await liveArtifacts(c.context, 'session-a')).toMatchObject({ ok: false, error: { message: expect.stringContaining('pagination') } });
    expect(c.callApi).toHaveBeenCalledTimes(2);
  });
  it('rejects malformed artifact results instead of inventing an empty success', async () => {
    const c = client({ Artifacts: null });
    expect(await liveArtifacts(c.context, 'session-a')).toMatchObject({ ok: false });
  });
  it('rejects a malformed cursor instead of silently truncating the list', async () => {
    const c = client({ Artifacts: [row], NextToken: 42 });
    expect(await liveArtifacts(c.context, 'session-a')).toMatchObject({ ok: false });
  });
  it('reads UTF-8 content with the correct artifact path', async () => {
    const c = client({ ArtifactContent: '编号,名称\n1,测试甲' });
    expect(await liveArtifactContent(c.context, 'session-a', '/结果.csv')).toMatchObject({ ok: true, result: { content: '编号,名称\n1,测试甲' } });
    expect(JSON.parse(c.callApi.mock.calls[0]![1].body.Params)).toEqual({ SessionId: 'session-a', ArtifactPath: '/结果.csv', IncludeContent: true, IncludeDownloadUrl: false });
  });
  it('requests only the signed download for the current session and fails closed if absent', async () => {
    const c = client({ DownloadUrl: row.DownloadUrl, DownloadUrlExpireTime: '2026-12-25T06:00:00Z', ArtifactContent: 'ignored' }, {});
    expect(await liveArtifactDownload(c.context, 'session-b', '/报告 #1.pdf')).toEqual({
      ok: true, result: { downloadUrl: row.DownloadUrl, downloadUrlExpireTime: '2026-12-25T06:00:00Z' },
    });
    expect(JSON.parse(c.callApi.mock.calls[0]![1].body.Params)).toEqual({
      SessionId: 'session-b', ArtifactPath: '/报告 #1.pdf', IncludeContent: false, IncludeDownloadUrl: true,
    });
    expect(await liveArtifactDownload(c.context, 'session-b', '/报告 #1.pdf')).toMatchObject({ ok: false });
  });
  it('does not replace absent content with an empty file', async () => {
    const c = client({});
    expect(await liveArtifactContent(c.context, 'session-a', '/结果.csv')).toMatchObject({ ok: false });
  });
});

it('signs a download only for the requested session and returns a non-cacheable response', async () => {
  const { default: fastify } = await import('fastify');
  const { registerRestRoutes } = await import('../src/routes/rest.js');
  const app = fastify();
  const c = client({ DownloadUrl: row.DownloadUrl, ArtifactContent: 'ignored' });
  try {
    await registerRestRoutes(app, cfg, c.context.client);
    const path = '/结果 #1+2.pdf';
    const response = await app.inject('/api/sessions/session-a/artifacts/download?path=' + encodeURIComponent(path));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ ok: true, result: { downloadUrl: row.DownloadUrl } });
    expect(c.callApi.mock.calls[0]![0].action).toBe('GetAgentSessionArtifactMeta');
    expect(JSON.parse(c.callApi.mock.calls[0]![1].body.Params)).toEqual({
      SessionId: 'session-a', ArtifactPath: path, IncludeDownloadUrl: true, IncludeContent: false,
    });
    expect((await app.inject('/api/sessions/session-a/artifacts/download?path=')).json().ok).toBe(false);
    expect(c.callApi).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});

it('redirects native links to a fresh OSS signature only, without forwarding file bytes', async () => {
  const { default: fastify } = await import('fastify');
  const { registerRestRoutes } = await import('../src/routes/rest.js');
  const app = fastify();
  const url = 'https://test.oss-cn-shanghai-finance-1.aliyuncs.com/a?signature=%2B%2F';
  const c = client({ DownloadUrl: url }, { DownloadUrl: url + '2' }, { DownloadUrl: 'https://unrelated.example/' });
  try {
    await registerRestRoutes(app, cfg, c.context.client);
    const path = '/api/sessions/a/artifacts/download?path=%2Fa&redirect=1';
    for (const expected of [url, url + '2']) {
      const response = await app.inject(path);
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe(expected);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect((await app.inject(path)).statusCode).toBe(502);
  } finally { await app.close(); }
});
