import { useContext, useEffect, useState, useSyncExternalStore } from 'react';

import { SessionSettingsContext, approvalLabels } from './session-settings';
import type { TurnOptions } from './turn-options';

type Key = 'modelId' | 'mode' | 'reasoningEffort';
type Config = Partial<Record<Key, string>> & {
  configOptions?: Array<{ id: string; options: { name: string; value: string }[] }>;
};
type Props = { turns: TurnOptions; sessionId?: string; base: string; disabled: boolean; fetcher: typeof fetch };
const names = { modelId: '模型', mode: '审批模式', reasoningEffort: '思考深度' };
const effortLabels: Record<string, string> = {
  none: '关闭',
  default: '默认',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};
const fallback = {
  mode: ['default', 'plan', 'auto-edit', 'auto', 'yolo'],
  reasoningEffort: ['none', 'default', 'low', 'medium', 'high', 'xhigh', 'max'],
};

export function RuntimeSettings({ base, turns, sessionId, disabled, fetcher }: Props) {
  const settings = useContext(SessionSettingsContext);
  const state = useSyncExternalStore(turns.subscribe, () => turns.snapshot(sessionId ?? ''));
  const [config, setConfig] = useState<Config>();
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const url = sessionId && `${base}/openapi/sessions/${encodeURIComponent(sessionId)}/config`;
  const busy = disabled || saving || state.busy;
  async function request(signal?: AbortSignal, patch?: Config) {
    const deadline = AbortSignal.timeout(15_000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let r = await fetcher(url!, {
      signal,
      ...(patch
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }
        : {}),
    });
    // The read immediately after end_turn can race runtime cleanup. Never repeat a write.
    if (!patch && r.status === 502 && !signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      signal?.throwIfAborted();
      r = await fetcher(url!, { signal });
    }
    const body = await r.json();
    if (r.status === 403 && /NoPermission|not authorized/i.test(String(body.error))) {
      const action = patch ? 'SetAgentSessionConfig' : 'GetAgentSessionConfig';
      throw new Error(`当前账号缺少 dataworks:${action} 权限。${body.requestId ? '请求 ID ' + body.requestId : ''}`);
    }
    if (!r.ok)
      throw new Error(
        body.code === 'DAEMON_SESSION_NOT_FOUND'
          ? '尚未连接运行时。新会话请先发送一条消息，历史会话请检查是否可用。'
          : body.error || '无法读取会话配置',
      );
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !Object.keys(names).some(key => typeof body[key] === 'string' && body[key].length) ||
        Object.keys(names).some(key => body[key] != null && typeof body[key] !== 'string')) {
      throw new Error('会话配置格式无效');
    }
    if (body.configOptions != null) {
      if (!Array.isArray(body.configOptions)) throw new Error('配置选项格式无效');
      for (const option of body.configOptions) {
        if (!option || typeof option.id !== 'string') throw new Error('配置选项格式无效');
        if (!['mode', 'reasoningEffort'].includes(option.id)) continue;
        if (!Array.isArray(option.options) || option.options.some((v: unknown) =>
          !v || typeof v !== 'object' || !('value' in v) || typeof v.value !== 'string' ||
          ('name' in v && typeof v.name !== 'string'))) throw new Error('配置选项格式无效');
      }
    }
    return body as Config;
  }
  useEffect(() => {
    if (!url || state.busy) return;
    const controller = new AbortController();
    setConfig(undefined);
    setMessage('正在读取…');
    void request(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setConfig(data);
          setMessage('');
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setConfig(undefined);
          setMessage(error.message);
        }
      });
    return () => controller.abort();
  }, [url, retry, state.revision, state.busy]);
  async function change(key: Key, value: string) {
    if (!value || value === config?.[key] || busy) return;
    setSaving(true);
    setMessage('正在应用…');
    try {
      const result = await request(undefined, { [key]: value });
      if (sessionId && (result[key] === value || (key === 'modelId' && result.modelId === value + '(openai)'))) {
        turns.select(sessionId, key, value);
      }
      setConfig(result);
      setMessage(result[key] === value ? '已更新' : '已按运行时实际配置刷新');
    } catch (error) {
      setMessage((error as Error).message + ' 请刷新核对，不会自动重试。');
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <p>仅影响当前会话的后续消息。刷新页面后以服务端配置为准。</p>
      {config &&
        (Object.keys(names) as Key[]).map((key) => {
          const options =
            key === 'modelId' ? undefined : config.configOptions?.find((c) => c.id === key)?.options;
          const values =
            key === 'modelId'
              ? (settings?.defaults?.models ?? [])
              : (options?.map((o) => o.value) ?? fallback[key]);
          const raw = config[key] ?? '';
          const current =
            key === 'modelId' && values.includes(raw.replace(/\(openai\)$/, ''))
              ? raw.replace(/\(openai\)$/, '')
              : raw;
          return (
            <label key={key}>
              {names[key]}
              <select
                aria-label={'当前' + names[key]}
                disabled={busy || message === '正在读取…'}
                value={current}
                onChange={(e) => void change(key, e.target.value)}
              >
                {!current && (
                  <option disabled value="">
                    默认
                  </option>
                )}
                {[...new Set([current, ...values])].filter(Boolean).map((v) => (
                  <option key={v} value={v}>
                    {(key === 'mode'
                      ? approvalLabels[v]
                      : key === 'reasoningEffort'
                        ? effortLabels[v]
                        : undefined) ||
                      options?.find((o) => o.value === v)?.name ||
                      v}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      <div className="runtime-feedback">
        <button type="button" disabled={busy || message === '正在读取…'} onClick={() => setRetry((n) => n + 1)}>
          刷新配置
        </button>
        <p role="status">{busy && !saving ? '请在当前任务结束后修改配置。' : message}</p>
      </div>
    </>
  );
}
