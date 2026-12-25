// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSessionArtifacts } from '../../src/session-artifacts';

const item = { artifactName: '结果.csv', artifactPath: '/结果.csv', artifactType: 'csv', fileSize: 71 };
const response = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
const list = (items = [item]) => response({ ok: true, result: { artifacts: items } });
let fetcher: ReturnType<typeof vi.fn>;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
beforeEach(() => { fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher); });

afterEach(() => vi.useRealTimers());

it('projects metadata into the native list without a stale URL or invented turn', async () => {
  fetcher.mockImplementationOnce(() => list([{ ...item, artifactId: 'file1', downloadUrl: 'stale' } as typeof item]));
  const provider = createSessionArtifacts('');
  const result = await provider.listArtifacts({ sessionId: 'a' });
  expect(result.artifacts[0]).toMatchObject({ sessionId: 'a', storage: 'external_url',
    sizeBytes: 71, title: '结果.csv', role: 'deliverable' });
  const url = new URL(result.artifacts[0]!.url!);
  expect(url.pathname).toBe('/api/sessions/a/artifacts/download');
  expect(url.searchParams.get('path')).toBe('/结果.csv');
  expect(url.searchParams.get('redirect')).toBe('1');
  expect(JSON.stringify(result)).not.toContain('stale');
  expect(result.artifacts[0]).not.toHaveProperty('turnId');
  expect(await provider.listArtifacts({ sessionId: 'a', turnId: 'turn1' })).toEqual({ artifacts: [] });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('forwards abort and rejects a late response even if transport ignores cancellation', async () => {
  const controller = new AbortController();
  fetcher.mockImplementationOnce(() => list());
  const pending = createSessionArtifacts('').listArtifacts({ sessionId: 'a', signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetcher.mock.calls[0]![1].signal).toBe(controller.signal);
});

it('refreshes only subscribed sessions and cancels delayed reads on detach', () => {
  vi.useFakeTimers();
  const provider = createSessionArtifacts('');
  const a = vi.fn(), b = vi.fn();
  const unsubscribe = provider.subscribe!('a', a);
  provider.subscribe!('b', b);
  provider.refresh('a');
  expect(a).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1500);
  expect(a).toHaveBeenCalledTimes(2);
  unsubscribe();
  vi.runAllTimers();
  expect(a).toHaveBeenCalledTimes(2);
  expect(b).not.toHaveBeenCalled();
});

it('does not turn a list error into an empty result', async () => {
  fetcher.mockImplementationOnce(() => response({ ok: false, error: { message: '没有权限' } }, 403));
  await expect(createSessionArtifacts('').listArtifacts({ sessionId: 'a' })).rejects.toThrow('没有权限');
});

it('isolates identical file names and encodes reserved characters once', async () => {
  const path = '/测试 #1 +%.zip';
  fetcher.mockImplementation(() => list([{ ...item, artifactPath: path }]));
  const provider = createSessionArtifacts('https://api.example.test');
  const [a, b] = await Promise.all(['a', 'b'].map(async sessionId => {
    const { artifacts } = await provider.listArtifacts({ sessionId });
    return artifacts[0]!;
  }));
  expect(a!.id).not.toBe(b!.id);
  expect(new URL(a!.url!).searchParams.get('path')).toBe(path);
  expect(b!.url).toContain('https://api.example.test/api/sessions/b/artifacts/download?');
});

it.each([null, {}, { artifactName: 'bad', artifactPath: '' }])('rejects malformed rows', async bad => {
  fetcher.mockImplementationOnce(() => response({ ok: true, result: { artifacts: [bad] } }));
  await expect(createSessionArtifacts('').listArtifacts({ sessionId: 'a' })).rejects.toThrow('格式错误');
});
