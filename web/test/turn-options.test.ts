import { expect, it } from 'vitest';
import { TurnOptions } from '../src/turn-options';

it('keeps only explicit session overrides in memory, clearing old model effort', () => {
  const turns = new TurnOptions();
  turns.select('a', 'reasoningEffort', 'high');
  turns.select('a', 'mode', 'plan');
  turns.select('a', 'modelId', 'm');
  expect(turns.config('a')).toEqual({ modelId: 'm', mode: 'plan' });
  expect(turns.config('b')).toBeUndefined();
  expect(new TurnOptions().config('a')).toBeUndefined();
});

it('ignores stale completions and refreshes config only on success', () => {
  const turns = new TurnOptions();
  turns.enabled = true;
  expect(turns.begin('s', 'old')).toBe(true);
  turns.begin('s', 'new');
  turns.finish('old', true);
  expect(turns.snapshot('s')).toEqual({ busy: true, revision: 0 });
  turns.finish('new', false);
  expect(turns.snapshot('s')).toEqual({ busy: false, revision: 0 });
  turns.begin('s', 'latest');
  turns.finish('latest', true);
  expect(turns.snapshot('s')).toEqual({ busy: false, revision: 1 });
});

it('tracks simultaneous workspaces independently when switching sessions', () => {
  const turns = new TurnOptions();
  turns.begin('a', 'one');
  turns.begin('b', 'two');
  expect(turns.snapshot('a').busy).toBe(true);
  turns.finish('one', true);
  expect(turns.snapshot('a')).toEqual({ busy: false, revision: 1 });
  expect(turns.snapshot('b').busy).toBe(true);
  turns.finish('two', false);
  expect(turns.snapshot('b')).toEqual({ busy: false, revision: 0 });
});
