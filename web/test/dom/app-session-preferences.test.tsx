// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonSessionClient, createDaemonTranscriptStore, type DaemonTranscriptStore } from '@qwen-code/sdk/daemon';
import type { SessionDefaults } from '../../src/session-client';

const harness = vi.hoisted(() => ({
  workspace: {} as { client: DaemonClient; baseUrl: string },
  actions: { clearSession: vi.fn(async () => {}), createSession: vi.fn(), attachSession: vi.fn<() => Promise<void>>(), sendPrompt: vi.fn(), submitPrompt: vi.fn() },
  shell: vi.fn(),
  addTags: vi.fn(),
  store: null as DaemonTranscriptStore | null,
  connection: {} as { sessionId?: string },
}));
vi.mock('@qwen-code/web-shell', () => ({
  useWorkspace: () => harness.workspace,
  useActions: () => harness.actions,
  useConnection: () => harness.connection,
  useTranscriptStore: () => harness.store,
  DaemonWorkspaceProvider: ({ children }: { children: ReactNode }) => children,
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  WebShell: (props: { sidebar?: { footer?: { render?: () => ReactNode } };
    renderComposerToolbarStart?: (info: { disabled: boolean }) => ReactNode;
    composerRef?: { current: { addTags: typeof harness.addTags } | null } }) => {
    harness.shell(props);
    if (props.composerRef) props.composerRef.current = { addTags: harness.addTags };
    return <><div>Shell</div><div contentEditable aria-label="消息输入框" />{props.sidebar?.footer?.render?.()}{props.renderComposerToolbarStart?.({ disabled: false })}</>;
  },
}));
import App, { OpenApiSessionCreation, OpenApiToolbarDefaults } from '../../src/App';
import { clearPreferences, readPreferences, savePreferences, saveSelectedAgent, readSelectedAgent } from '../../src/session-preferences';
import { SessionSettingsButton, SessionConfiguration, CurrentSessionConfiguration, SessionCreateError } from '../../src/session-settings';
import { readSessionConfiguration, clearSessionConfigurations, saveSessionConfiguration } from '../../src/session-configuration';

const base = 'http://preferences.test/d';
let environment: SessionDefaults;
let creates: Record<string, unknown>[];
const session = { sessionId: 'server-id', clientId: 'c', workspaceCwd: '/data-agent', attached: false,
  sourceType: 'standalone', context: { kind: 'standalone' }, projectlessOutputDirectory: '/out/server-id', workingDirectory: { state: 'ready' } };

beforeEach(() => {
  harness.store = createDaemonTranscriptStore();
  harness.connection = {};
  environment = { agentName: 'a', model: 'env-model', approvalMode: 'plan', reasoningEffort: 'high', models: ['env-model'] };
  creates = [];
  saveSelectedAgent(base, 'a');
  harness.workspace = { client: new DaemonClient({ baseUrl: base, fetch: (input, init) => globalThis.fetch(input, init) }), baseUrl: base };
  harness.actions.createSession = vi.fn(options => DaemonSessionClient.createStandalone(harness.workspace.client, options).then(client => client.session));
  harness.actions.attachSession.mockReset().mockResolvedValue(undefined);
  harness.shell.mockClear();
  harness.addTags.mockClear();
  harness.actions.clearSession.mockClear();
  window.history.replaceState({}, '', '/');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/capabilities')) return Response.json({ v: 1, mode: 'standalone',
      features: ['standalone_sessions_v1', 'standalone_session_options_v1'], modelServices: ['data-agent'], workspaces: [], policy: {} });
    if (url.endsWith('/openapi/session-options')) return Response.json(environment);
    if (url.endsWith('/standalone/session-options')) return Response.json({ v: 1, initialized: true, approvalMode: environment.approvalMode,
      providers: [{ kind: 'model_provider', status: 'ok', authType: 'none', current: true,
        models: [{ modelId: 'env-model', baseModelId: 'env-model', name: 'Environment', isCurrent: true, isRuntime: false }] }], errors: [] });
    if (url.endsWith('/standalone/sessions')) { creates.push(JSON.parse(init!.body as string)); return Response.json(session); }
    if (url.endsWith('/openapi/sessions/server-id/attachments')) {
      const file = init!.body as File;
      const id = 'a'.repeat(32);
      return Response.json({ id, name: file.name, relativePath: `upload/server-id_${id}.csv`, size: file.size }, { status: 201 });
    }
    if (url.endsWith('/api/health')) return Response.json({ result: { mock: false } });
    throw new Error(`Unexpected test request ${url}`);
  }));
});
afterEach(() => {
  cleanup();
  harness.workspace.client.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearPreferences(base, 'a');
  clearSessionConfigurations(base, 'a');
  localStorage.clear();
  saveSelectedAgent(base, 'dataworks_data_agent');
});

async function mount() {
  render(<StrictMode><OpenApiSessionCreation><OpenApiToolbarDefaults><SessionSettingsButton /><SessionCreateError /><SessionConfiguration sessionId="server-id" /><div>Ready</div></OpenApiToolbarDefaults></OpenApiSessionCreation></StrictMode>);
  await screen.findByText('Ready');
  fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
  await screen.findByLabelText('新会话模型');
}

describe('App new-session settings', () => {
  it('offers artifacts for an existing session even when attachments are disabled', async () => {
    harness.connection = { sessionId: 'existing' };
    render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: '上传文件' })).toBeNull();
    const props = harness.shell.mock.calls.at(-1)![0];
    expect(props.header.items).toContain('artifacts');
    expect(props.artifactsProvider.listArtifacts).toBeTypeOf('function');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const url = new URL('/api/sessions/existing/artifacts/download?path=%2Fx&redirect=1', window.location.origin).href;
    expect(props.artifact.onClick({ url }, { sourceSessionId: 'other' })).toBe(true);
    props.artifact.onClick({ url: 'https://unrelated.example/' }, { sourceSessionId: 'existing' });
    expect(open).not.toHaveBeenCalled();
    props.artifact.onClick({ url }, { sourceSessionId: 'existing' });
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
    open.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    expect(screen.queryByRole('button', { name: '会话产物' })).toBeNull();
  });

  it('limits workbench chrome to sessions, chat, host settings and supported creation controls', async () => {
    environment.approvalMode = 'yolo';
    render(<App />);
    await screen.findByRole('button', { name: '会话设置' });
    const props = harness.shell.mock.calls.at(-1)![0];
    expect(props.sidebar).toMatchObject({ primaryNav: { items: ['newTask'] }, hideProjectHeader: true,
      showSessionSourceSwitch: false, footer: { items: ['collapse'] } });
    expect(props.composerToolbarActions).toEqual(['model', 'approvalMode']);
    expect(props.hiddenSlashCommands).toEqual(expect.arrayContaining(['auth', 'tasks', 'fork', 'context', 'rewind']));
  });

  it('changes the theme in host settings and restores it without creating a session', async () => {
    const first = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '会话设置' }));
    fireEvent.change(await screen.findByLabelText('界面主题'), { target: { value: 'light' } });
    expect(screen.getByRole('dialog', { name: '会话设置' }).getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem('das.theme.v1')).toBe('light');
    expect(harness.shell.mock.calls.at(-1)![0].theme).toBe('light');
    expect(creates).toHaveLength(0);
    first.unmount();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '会话设置' }));
    expect((await screen.findByLabelText<HTMLSelectElement>('界面主题')).value).toBe('light');
    fireEvent.change(screen.getByLabelText('界面主题'), { target: { value: 'dark' } });
    expect(localStorage.getItem('das.theme.v1')).toBe('dark');
    expect(creates).toHaveLength(0);
  });

  it('adds uploaded files from the picker and drop to the composer and rejects oversize files', async () => {
    environment.attachmentMaxBytes = 8;
    harness.connection = { sessionId: 'server-id' };
    const { container } = render(<App />);
    const button = await screen.findByRole('button', { name: '上传文件' });
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
    const openPicker = vi.spyOn(input, 'click');
    fireEvent.click(button);
    expect(openPicker).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { files: [new File(['a'], '选取.csv')] } });
    await waitFor(() => expect(harness.addTags).toHaveBeenCalledOnce());
    expect(harness.addTags).toHaveBeenLastCalledWith([expect.objectContaining({ label: '选取.csv', value: '选取.csv', kind: 'file',
      serialized: `@upload/server-id_${'a'.repeat(32)}.csv` })], { placement: 'inline', position: 'end' });

    fireEvent.drop(screen.getByLabelText('消息输入框'), {
      dataTransfer: { types: ['Files'], files: [new File(['b'], '拖入.csv')] },
    });
    await waitFor(() => expect(harness.addTags).toHaveBeenCalledTimes(2));
    expect(harness.addTags).toHaveBeenLastCalledWith([expect.objectContaining({ label: '拖入.csv' })], expect.anything());

    fireEvent.change(input, { target: { files: [new File(['123456789'], '超限.csv')] } });
    expect((await screen.findByRole('alert')).textContent).toContain('超过单文件上限');
    expect(harness.addTags).toHaveBeenCalledTimes(2);
  });

  it('attaches a session created by the file picker before uploading or adding the file tag', async () => {
    environment.attachmentMaxBytes = 8;
    let finishAttaching!: () => void;
    const attaching = new Promise<void>(resolve => { finishAttaching = resolve; });
    harness.actions.attachSession.mockReturnValue(attaching);

    const { container } = render(<App />);
    await screen.findByRole('button', { name: '上传文件' });
    fireEvent.change(container.querySelector<HTMLInputElement>('input[type=file]')!, {
      target: { files: [new File(['a'], '首个附件.csv')] },
    });

    await waitFor(() => expect(harness.actions.attachSession).toHaveBeenCalledOnce());
    expect(creates).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/attachments'))).toBe(false);
    expect(harness.addTags).not.toHaveBeenCalled();

    await act(async () => finishAttaching());
    await waitFor(() => expect(harness.addTags).toHaveBeenCalledOnce());
    expect(window.location.pathname).toBe('/session/server-id');
  });

  it('preserves native model and mode selections with settings reasoning at creation', async () => {
    await mount();
    await act(() => harness.workspace.client.getStandaloneSessionOptions());
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'settings-model' } });
    fireEvent.change(screen.getByLabelText('新会话审批模式'), { target: { value: 'auto' } });
    fireEvent.change(screen.getByLabelText('新会话思考深度'), { target: { value: 'none' } });
    await act(() => harness.actions.createSession({ sessionContext: { kind: 'standalone' }, modelServiceId: 'native-model', approvalMode: 'yolo' }));
    expect(creates).toEqual([{ agentName: 'a', modelServiceId: 'native-model', approvalMode: 'yolo', reasoningEffort: 'none' }]);
    expect(readPreferences(base, 'a')).toEqual({ modelServiceId: 'settings-model', approvalMode: 'auto', reasoningEffort: 'none' });
  });

  it('preserves all explicit SDK arguments even when equal to advertised defaults', async () => {
    await mount();
    await act(() => harness.workspace.client.getStandaloneSessionOptions());
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'cached-model' } });
    fireEvent.change(screen.getByLabelText('新会话审批模式'), { target: { value: 'yolo' } });
    await act(() => harness.workspace.client.createStandaloneSession({ modelServiceId: 'env-model', approvalMode: 'default', reasoningEffort: 'none' } as never));
    expect(creates).toEqual([{ agentName: 'a', modelServiceId: 'env-model', approvalMode: 'default', reasoningEffort: 'none' }]);
    expect(readPreferences(base, 'a')).toEqual({ modelServiceId: 'cached-model', approvalMode: 'yolo' });
  });

  it('keeps native Plan disabled while applying Plan through creation only', async () => {
    await mount();
    let advertisedMode: string | undefined;
    await act(async () => { advertisedMode = (await harness.workspace.client.getStandaloneSessionOptions()).approvalMode; });
    expect(advertisedMode).toBe('default');
    await act(() => harness.actions.createSession({ modelServiceId: 'env-model', approvalMode: advertisedMode }));
    expect(creates).toEqual([{ agentName: 'a', modelServiceId: 'env-model', approvalMode: 'plan', reasoningEffort: 'high' }]);
    expect(readPreferences(base, 'a')).toEqual({});
  });

  it('restore and successful creates continue inheriting changing ENV without repopulating the cache', async () => {
    savePreferences(base, 'a', { modelServiceId: 'cached', approvalMode: 'yolo', reasoningEffort: 'none' });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '恢复环境默认值' }));
    expect((screen.getByLabelText('新会话模型') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('新会话审批模式') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('新会话思考深度') as HTMLSelectElement).value).toBe('');
    environment = { ...environment, model: 'new-env', approvalMode: 'auto', reasoningEffort: 'low' };
    await act(() => harness.actions.createSession());
    expect(creates[0]).toEqual({ agentName: 'dataworks_data_agent', modelServiceId: 'new-env', approvalMode: 'auto', reasoningEffort: 'low' });
    expect(readPreferences(base, 'a')).toEqual({});
    environment = { ...environment, model: 'next-env', approvalMode: 'default', reasoningEffort: 'medium' };
    await act(() => harness.actions.createSession());
    expect(creates[1]).toEqual({ agentName: 'dataworks_data_agent', modelServiceId: 'next-env', approvalMode: 'default', reasoningEffort: 'medium' });
    expect(readPreferences(base, 'a')).toEqual({});
  });

  it('clearing individual fields removes only those user overrides', async () => {
    savePreferences(base, 'a', { modelServiceId: 'cached', approvalMode: 'yolo', reasoningEffort: 'none' });
    await mount();
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: '' } });
    expect((screen.getByLabelText('新会话模型') as HTMLInputElement).value).toBe('');
    expect(readPreferences(base, 'a')).toEqual({ approvalMode: 'yolo', reasoningEffort: 'none' });
    fireEvent.change(screen.getByLabelText('新会话审批模式'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('新会话思考深度'), { target: { value: '' } });
    await act(() => harness.actions.createSession());
    expect(creates[0]).toEqual({ agentName: 'a', modelServiceId: 'env-model', approvalMode: 'plan', reasoningEffort: 'high' });
    expect(readPreferences(base, 'a')).toEqual({});
  });

  it('keeps selections usable in memory and accurately reports unavailable storage', async () => {
    await mount();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('disabled'); });
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'memory-choice' } });
    expect((screen.getByLabelText('新会话模型') as HTMLInputElement).value).toBe('memory-choice');
    expect(screen.getByText(/浏览器存储不可用，设置仅在当前页面保留/)).toBeTruthy();
    await act(() => harness.actions.createSession());
    expect(creates[0]).toMatchObject({ modelServiceId: 'memory-choice' });
  });

  it('uses native welcome model and approval controls without a custom toolbar row', async () => {
    const view = render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    const props = harness.shell.mock.calls.at(-1)![0] as { composerToolbarActions: string[]; cycleModeOnTab: boolean };
    expect(props.composerToolbarActions).toContain('model');
    // Plan is handled only in settings, never with a native post-create mutation.
    expect(props.composerToolbarActions).not.toContain('approvalMode');
    expect(props.composerToolbarActions).not.toContain('plan');
    expect(props.cycleModeOnTab).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(view.container.querySelector('details')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    await screen.findByRole('dialog', { name: '会话设置' });
    expect(screen.getByLabelText('新会话模型')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('records final options only after successful creation and keeps old session display when defaults change', async () => {
    environment = { ...environment, cu: '4' };
    await mount();
    expect(screen.getByLabelText('新会话 CU').textContent).toContain('4 CU');
    fireEvent.change(screen.getByLabelText('新会话 CU'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'created-model' } });
    fireEvent.change(screen.getByLabelText('新会话审批模式'), { target: { value: 'yolo' } });
    fireEvent.change(screen.getByLabelText('新会话思考深度'), { target: { value: 'none' } });
    await act(() => harness.actions.createSession());
    expect(readSessionConfiguration(base, 'a', 'server-id')).toEqual({ agentName: 'a', modelServiceId: 'created-model', approvalMode: 'yolo', reasoningEffort: 'none', cu: '8' });
    expect(creates[0]).toMatchObject({ cu: '8' });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.getByLabelText('当前会话配置').textContent).toContain('created-model');
    expect(screen.getByLabelText('当前会话配置').textContent).toContain('关闭');
    expect(screen.getByLabelText('当前会话配置').textContent).toContain('8 CU');
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'future-model' } });
    fireEvent.change(screen.getByLabelText('新会话思考深度'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.getByLabelText('当前会话配置').textContent).toContain('created-model');
    expect(screen.getByLabelText('当前会话配置').textContent).not.toContain('future-model');
  });

  it('never represents environment or default preferences as the unknown historic session configuration', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    const status = screen.getByLabelText('当前会话配置');
    expect(status.textContent).toContain('会话配置未记录');
    expect(status.textContent).not.toContain('env-model');
  });

  it('failed creation does not save a session configuration', async () => {
    await mount();
    const previous = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((input, init) => String(input).endsWith('/standalone/sessions')
      ? Promise.resolve(Response.json({ error: 'denied', requestId: 'POP-create-ui', token: 'hidden-response-token' }, { status: 403 })) : previous(input, init)));
    await act(async () => { await expect(harness.actions.createSession()).rejects.toThrow(); });
    expect(readSessionConfiguration(base, 'a', 'server-id')).toBeUndefined();
    expect(screen.getByRole('alert').textContent).toContain('denied');
    expect(screen.getByRole('alert').textContent?.match(/requestId=POP-create-ui/g)).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).not.toContain('hidden-response-token');
  });

  it('uses the pane connection SID for split-view configuration, never another pane or defaults', async () => {
    saveSessionConfiguration(base, 'a', 'pane-a', { modelServiceId: 'model-a', approvalMode: 'yolo' });
    saveSessionConfiguration(base, 'a', 'pane-b', { modelServiceId: 'model-b', approvalMode: 'plan' });
    harness.connection = { sessionId: 'pane-a' };
    const tree = () => <OpenApiSessionCreation><CurrentSessionConfiguration /></OpenApiSessionCreation>;
    const view = render(tree());
    await waitFor(() => expect(screen.getByLabelText('当前会话配置').textContent).toContain('model-a'));
    harness.connection = { sessionId: 'pane-b' }; view.rerender(tree());
    expect(screen.getByLabelText('当前会话配置').textContent).toContain('model-b');
    expect(screen.getByLabelText('当前会话配置').textContent).not.toContain('model-a');
    harness.connection = { sessionId: 'unknown' }; view.rerender(tree());
    expect(screen.getByLabelText('当前会话配置').textContent).toContain('未记录');
    expect(screen.getByLabelText('当前会话配置').textContent).not.toContain('env-model');
  });

  it('opens host settings through public slash interception without dispatching a prompt', async () => {
    render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    const props = harness.shell.mock.calls.at(-1)![0] as unknown as {
      onSlashCommand: (command: { command: string; input: string; args: string }) => boolean | void;
    };
    await act(() => expect(props.onSlashCommand({ command: 'settings', input: '/settings', args: '' })).toBe(true));
    expect(await screen.findByRole('dialog', { name: '会话设置' })).toBeTruthy();
    expect(creates).toHaveLength(0);
  });

  it('Ctrl/Command comma opens settings and Escape closes without changing defaults', async () => {
    const view = render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    fireEvent.keyDown(view.container.querySelector('.openapi-shell')!, { key: ',', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: '会话设置' });
    fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(readPreferences(base, 'a')).toEqual({});
    expect(creates).toHaveLength(0);
  });

  it('keeps upstream Data Agent branding together with the host session settings entry', async () => {
    render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    const props = harness.shell.mock.calls.at(-1)![0] as unknown as {
      brand: { name: string; logo: ReactNode }; sidebar: { branding: { render: () => ReactNode }; footer: { render: () => ReactNode } };
    };
    expect(props.brand.name).toBe('Data Agent');
    expect(props.brand.logo).toBeTruthy();
    const logo = render(<>{props.sidebar.branding.render()}</>);
    expect(logo.getByLabelText('Data Agent powered by DataWorks')).toBeTruthy();
    expect(logo.getByText('Powered by DataWorks')).toBeTruthy();
    expect(screen.getByRole('button', { name: '会话设置' })).toBeTruthy();
  });

  it('advertises saved defaults and shows native approval for execution modes', async () => {
    savePreferences(base, 'a', { modelServiceId: 'cached-model', approvalMode: 'yolo', reasoningEffort: 'none' });
    render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    const props = harness.shell.mock.calls.at(-1)![0];
    expect(props.composerToolbarActions).toEqual(expect.arrayContaining(['model', 'approvalMode']));
    expect(props.renderComposerToolbarStart).toBeUndefined();
    const options = await harness.workspace.client.getStandaloneSessionOptions();
    expect(options.approvalMode).toBe('yolo');
    expect(options.providers[0]?.models.find(model => model.isCurrent)?.modelId).toBe('cached-model');
    await act(() => harness.actions.createSession({ modelServiceId: 'cached-model', approvalMode: 'yolo' }));
    expect(creates[0]).toEqual({ agentName: 'a', modelServiceId: 'cached-model', approvalMode: 'yolo', reasoningEffort: 'none' });
  });

  it('hides native mutators on attached sessions and leaves their connection alone', async () => {
    harness.connection = { sessionId: 'existing' };
    render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    const props = harness.shell.mock.calls.at(-1)![0];
    expect(props.composerToolbarActions).not.toContain('model');
    expect(props.composerToolbarActions).not.toContain('approvalMode');
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'future' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(harness.actions.clearSession).not.toHaveBeenCalled();
    expect(creates).toHaveLength(0);
  });

  it('refreshes native welcome options after closing changed settings without remounting the shell', async () => {
    render(<App />);
    await waitFor(() => expect(harness.shell).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('新会话审批模式'), { target: { value: 'yolo' } });
    expect(harness.actions.clearSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await waitFor(() => expect(harness.actions.clearSession).toHaveBeenCalledTimes(1));
    const options = await harness.workspace.client.getStandaloneSessionOptions();
    expect(options.approvalMode).toBe('yolo');
  });

  it('refreshes deferred settings after an in-flight create fails', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    let fail!: (value: Response) => void;
    const previous = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((input, init) => String(input).endsWith('/standalone/sessions')
      ? new Promise<Response>(resolve => { fail = resolve; }) : previous(input, init)));
    let creation!: Promise<unknown>;
    await act(async () => { creation = harness.actions.createSession(); });
    await waitFor(() => expect(fail).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'newer' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(harness.actions.clearSession).not.toHaveBeenCalled();
    await act(async () => {
      fail(Response.json({ error: 'failed' }, { status: 502 }));
      await expect(creation).rejects.toThrow();
    });
    await waitFor(() => expect(harness.actions.clearSession).toHaveBeenCalledTimes(1));
    expect(readPreferences(base, 'a').modelServiceId).toBe('newer');
  });

  it('does not overwrite newer settings when an older native create succeeds', async () => {
    environment = { ...environment, approvalMode: 'yolo' };
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    let finish!: (value: Response) => void;
    const previous = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((input, init) => String(input).endsWith('/standalone/sessions')
      ? new Promise<Response>(resolve => { finish = resolve; }) : previous(input, init)));
    let creation!: Promise<unknown>;
    await act(async () => { creation = harness.actions.createSession({ modelServiceId: 'native-choice', approvalMode: 'auto' }); });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('新会话模型'), { target: { value: 'newer-choice' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await act(async () => { finish(Response.json(session)); await creation; });
    expect(readPreferences(base, 'a')).toEqual({ modelServiceId: 'newer-choice' });
    expect(readSessionConfiguration(base, 'a', 'server-id')?.modelServiceId).toBe('native-choice');
  });

  it('keeps native draft overrides separate from the saved defaults', async () => {
    environment = { ...environment, approvalMode: 'auto' };
    await mount();
    fireEvent.change(screen.getByLabelText('新会话审批模式'), { target: { value: 'yolo' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await act(() => harness.actions.createSession({ modelServiceId: 'draft-model', approvalMode: 'default' }));
    expect(creates[0]).toMatchObject({ modelServiceId: 'draft-model', approvalMode: 'default' });
    expect(readPreferences(base, 'a')).toEqual({ approvalMode: 'yolo' });
    expect(readSessionConfiguration(base, 'a', 'server-id')).toMatchObject({ modelServiceId: 'draft-model', approvalMode: 'default' });
  });

  it('switches Agent for new creation and isolates its saved model preferences', async () => {
    savePreferences(base, 'custom-agent', { modelServiceId: 'custom-model', reasoningEffort: 'none' });
    await mount();
    fireEvent.change(screen.getByLabelText('Agent 名称'), { target: { value: 'custom-agent' } });
    fireEvent.blur(screen.getByLabelText('Agent 名称'));
    expect((screen.getByLabelText('新会话模型') as HTMLInputElement).value).toBe('custom-model');
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await act(() => harness.actions.createSession());
    expect(creates[0]).toMatchObject({ agentName: 'custom-agent', modelServiceId: 'custom-model', reasoningEffort: 'none' });
    expect(readSessionConfiguration(base, 'custom-agent', 'server-id')?.agentName).toBe('custom-agent');
  });

  it('rejects an empty Agent and defaults back to dataworks_data_agent on reset', async () => {
    await mount();
    fireEvent.change(screen.getByLabelText('Agent 名称'), { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.getByRole('alert').textContent).toContain('Agent 名称');
    expect(screen.getByRole('dialog', { name: '会话设置' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复环境默认值' }));
    expect((screen.getByLabelText('Agent 名称') as HTMLInputElement).value).toBe('dataworks_data_agent');
  });

  it('pins Agent before asynchronous creation preflight while later settings affect only later creates', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    let release!: (response: Response) => void;
    const previous = globalThis.fetch;
    let once = true;
    vi.stubGlobal('fetch', vi.fn((url, init) => {
      if (String(url).endsWith('/openapi/session-options') && once) {
        once = false; return new Promise<Response>(resolve => { release = resolve; });
      }
      return previous(url, init);
    }));
    let creation!: Promise<unknown>;
    await act(async () => { creation = harness.actions.createSession(); });
    await waitFor(() => expect(release).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: '会话设置' }));
    fireEvent.change(screen.getByLabelText('Agent 名称'), { target: { value: 'agent-next' } });
    fireEvent.blur(screen.getByLabelText('Agent 名称'));
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await act(async () => { release(Response.json(environment)); await creation; });
    expect(creates[0]?.agentName).toBe('a');
    await act(() => harness.actions.createSession());
    expect(creates[1]?.agentName).toBe('agent-next');
  });

  it('does not revive the mistakenly cached data_agent built-in default', () => {
    const scope = 'http://old-default.test/d';
    localStorage.setItem(`workbench.selected-agent.v1:${scope}`, 'data_agent');
    expect(readSelectedAgent(scope)).toBe('dataworks_data_agent');
  });

  it('preserves a custom Agent selected before the default-name correction', () => {
    const scope = 'http://old-custom.test/d';
    localStorage.setItem(`workbench.selected-agent.v1:${scope}`, 'published-custom');
    expect(readSelectedAgent(scope)).toBe('published-custom');
  });

});

it('uses the active session for model changes without writing new-session preferences', async () => {
  const writes: unknown[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/openapi/session-options')) return Response.json({ ...environment, runtimeConfig: true });
    if (url.endsWith('/openapi/models')) return Response.json({ models: [{ modelId: 'next' }] });
    if (url.endsWith('/openapi/sessions/existing/config')) {
      if (init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
        return Response.json({ modelId: 'next(openai)' });
      }
      return Response.json({ modelId: 'old' });
    }
    throw new Error('unexpected path');
  });
  render(<OpenApiSessionCreation sessionId="existing" fetcher={fetcher}><SessionSettingsButton /></OpenApiSessionCreation>);
  fireEvent.click(await screen.findByRole('button', { name: '会话设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '当前会话' }));
  const model = await screen.findByLabelText<HTMLSelectElement>('当前模型');
  expect(model.value).toBe('old');
  expect(screen.queryByRole('button', { name: '恢复环境默认值' })).toBeNull();
  fireEvent.change(model, { target: { value: 'next' } });
  await waitFor(() => expect(model.value).toBe('next'));
  expect(writes).toEqual([{ modelId: 'next' }]);
  expect(creates).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '会话默认值' }));
  expect(screen.getByLabelText<HTMLInputElement>('新会话模型').value).not.toBe('next');
});

it('keeps denied session changes visible without retrying or modifying defaults', async () => {
  let writes = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/openapi/session-options')) return Response.json({ ...environment, runtimeConfig: true });
    if (url.endsWith('/openapi/models')) return Response.json({ models: [] });
    if (init?.method === 'POST') {
      writes++;
      return Response.json({ error: 'NoPermission', requestId: 'test' }, { status: 403 });
    }
    return Response.json({ mode: 'default' });
  };
  render(<OpenApiSessionCreation sessionId="existing" fetcher={fetcher}><SessionSettingsButton /></OpenApiSessionCreation>);
  fireEvent.click(await screen.findByRole('button', { name: '会话设置' }));
  fireEvent.click(await screen.findByRole('button', { name: '当前会话' }));
  const mode = await screen.findByLabelText<HTMLSelectElement>('当前审批模式');
  fireEvent.change(mode, { target: { value: 'plan' } });
  await screen.findByText(/dataworks:SetAgentSessionConfig/);
  expect(writes).toBe(1);
  expect(mode.value).toBe('default');
  expect(creates).toHaveLength(0);
});
