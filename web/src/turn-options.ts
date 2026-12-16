// One instance per mounted workspace. Never put transient suggestions in history.
export class TurnOptions {
  enabled: boolean | undefined;
  // Only explicit selections in this page. Never copy Agent defaults or another session's choices.
  private selections = new Map<string, Record<string, string>>();
  select(sid: string, key: 'modelId' | 'mode' | 'reasoningEffort', value: string) {
    const next = { ...this.selections.get(sid), [key]: value };
    if (key === 'modelId') delete next.reasoningEffort;
    this.selections.set(sid, next);
  }
  config(sid: string) {
    return this.selections.get(sid);
  }
  private active = new Map<string, string>();
  private listeners = new Set<() => void>();
  private idle = { busy: false, revision: 0 };
  private states = new Map<string, typeof this.idle>();
  snapshot = (sid: string) => this.states.get(sid) ?? this.idle;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  begin(sid: string, local: string) {
    this.active.set(sid, local);
    this.states.set(sid, { busy: true, revision: this.snapshot(sid).revision });
    this.listeners.forEach(fn => fn());
    return this.enabled;
  }
  finish(local: string, success: boolean) {
    for (const [sid, current] of this.active) {
      if (current !== local) continue;
      this.active.delete(sid);
      this.states.set(sid, { busy: false, revision: this.snapshot(sid).revision + Number(success) });
      this.listeners.forEach(fn => fn());
      return;
    }
  }
}
