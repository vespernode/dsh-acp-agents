import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_AGENT_PRESETS, inferBaseAgentId, normalizeAgentRecord, normalizeModelList } from '../lib/presets.js';

// Regression: every built-in ACP agent must declare a contextWindow so the host
// llm adapter can report it and compaction-basic can size the model. Without it,
// switching a session to an ACP model throws MODEL_SWITCH_COMPACTION_FAILED
// ("no context capacity ... configure contextWindow on that adapter model").

test('built-in presets declare a positive contextWindow', () => {
  for (const preset of BUILTIN_AGENT_PRESETS) {
    assert.ok(
      Number(preset.contextWindow) > 0,
      `${preset.id} preset must declare a positive contextWindow`,
    );
  }
});

test('normalizeAgentRecord carries the preset contextWindow and honors an explicit override', () => {
  const antigravity = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'antigravity');
  assert.ok(antigravity, 'antigravity preset must exist');

  const normalized = normalizeAgentRecord({ enabled: true }, antigravity);
  assert.equal(normalized.contextWindow, antigravity.contextWindow);

  const overridden = normalizeAgentRecord({ enabled: true, contextWindow: 333000 }, antigravity);
  assert.equal(overridden.contextWindow, 333000);
});

test('normalizeAgentRecord without a preset and without an explicit value yields null', () => {
  const normalized = normalizeAgentRecord({ id: 'custom-x', command: 'foo' }, null);
  assert.equal(normalized.contextWindow, null);
});

test('Cursor agents infer their base and receive a safe context fallback', () => {
  assert.equal(inferBaseAgentId({ id: 'cursor-account' }), 'cursor');
  assert.equal(inferBaseAgentId({ registryAgentId: 'cursor', id: 'custom-account' }), 'cursor');
  assert.equal(inferBaseAgentId({ command: 'cursor-agent.exe', id: 'custom-account' }), 'cursor');
  assert.equal(normalizeAgentRecord({ id: 'cursor-account', command: 'cursor-agent' }, null).contextWindow, 200000);
  assert.deepEqual(
    normalizeModelList([{ id: 'cursor-model', options: [{ id: 'mode', type: 'select' }, { id: 'context', type: 'select' }] }])[0].options.map((option) => option.id),
    ['context'],
  );
});

test('normalizeAgentRecord preserves a valid per-agent turn idle timeout', () => {
  const normalized = normalizeAgentRecord({
    id: 'custom-timeout',
    command: 'foo',
    turnIdleTimeoutMs: 900_000.9,
  }, null);
  assert.equal(normalized.turnIdleTimeoutMs, 900_000);

  for (const invalid of [0, -1, Number.NaN, 2_147_483_648]) {
    const record = normalizeAgentRecord({
      id: 'custom-timeout',
      command: 'foo',
      turnIdleTimeoutMs: invalid,
    }, null);
    assert.equal(record.turnIdleTimeoutMs, null);
  }
});
