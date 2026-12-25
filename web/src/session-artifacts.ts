import type { WebShellArtifactsProvider, WebShellSessionArtifact } from '@qwen-code/web-shell';
interface SessionArtifact {
  artifactName: string;
  artifactPath: string;
  artifactType?: string;
  artifactId?: string;
  fileSize?: number;
}

async function listSessionArtifacts(base: string, sessionId: string, signal?: AbortSignal): Promise<SessionArtifact[]> {
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/artifacts`, { ...(signal && { signal }), cache: 'no-store' });
  const body = await response.json();
  if (!response.ok || !body?.ok) throw new Error(body?.error?.message || '读取产物列表失败');
  if (!Array.isArray(body.result?.artifacts)) throw new Error('产物列表格式错误');
  return body.result.artifacts.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('artifactName' in item) || typeof item.artifactName !== 'string' ||
      !('artifactPath' in item) || typeof item.artifactPath !== 'string' || !item.artifactPath.trim()) throw new Error('产物信息格式错误');
    const { artifactName, artifactPath, artifactType, artifactId, fileSize } = item as SessionArtifact;
    return { artifactName, artifactPath, artifactType, artifactId, fileSize };
  });
}

type Provider = WebShellArtifactsProvider & { refresh(sessionId: string): void };

// WebShell follows this stable URL only when the user opens the native link.
// Never cache a short-lived OSS signature in the session or its restored tabs.
function toArtifact(base: string, item: SessionArtifact, sessionId: string): WebShellSessionArtifact {
  const path = encodeURIComponent(item.artifactPath);
  const url = new URL(`${base}/api/sessions/${encodeURIComponent(sessionId)}/artifacts/download?path=${path}&redirect=1`, window.location.origin);
  return {
    id: JSON.stringify([sessionId, item.artifactId || item.artifactPath]),
    sessionId, title: item.artifactName, url: url.href,
    storage: 'external_url', kind: 'file', role: 'deliverable',
    source: 'tool', status: 'available', retention: 'session', clientRetained: false,
    ...(typeof item.fileSize === 'number' && { sizeBytes: item.fileSize }),
    // OpenAPI has no turn attribution or timestamp. Do not invent either.
    createdAt: '', updatedAt: '',
  };
}

export function createSessionArtifacts(base: string): Provider {
  const listeners = new Map<string, Set<() => void>>();
  const timers = new Map<string, number[]>();
  function clear(sessionId: string) {
    timers.get(sessionId)?.forEach(id => window.clearTimeout(id));
    timers.delete(sessionId);
  }
  return {
    async listArtifacts({ sessionId, signal, turnId, turnIds }) {
      if (!sessionId || turnId || turnIds?.length) return { artifacts: [] };
      const items = await listSessionArtifacts(base, sessionId, signal);
      signal?.throwIfAborted();
      return { artifacts: items.map(item => toArtifact(base, item, sessionId)) };
    },
    subscribe(sessionId, listener) {
      const group = listeners.get(sessionId) ?? new Set();
      listeners.set(sessionId, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) { listeners.delete(sessionId); clear(sessionId); }
      };
    },
    refresh(sessionId) {
      if (!listeners.has(sessionId)) return;
      clear(sessionId);
      const notify = () => listeners.get(sessionId)?.forEach(listener => listener());
      // The upload may complete after the assistant turn.
      timers.set(sessionId, [1500, 6000].map(delay => window.setTimeout(notify, delay)));
      notify();
    },
  };
}
