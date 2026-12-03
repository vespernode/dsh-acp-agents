import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_AGENT_PRESETS, inferBaseAgentId, normalizeAgentRecord, normalizeModelList, saveAgentsConfig } from '../lib/presets.js';
import { createAcpAgentsManager } from '../lib/index.js';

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
  assert.equal(inferBaseAgentId({ id: 'cursor', baseAgentId: 'custom', registryAgentId: 'cursor' }), 'cursor');
  assert.equal(inferBaseAgentId({ command: 'cursor-agent.exe', id: 'custom-account' }), 'cursor');
  assert.equal(normalizeAgentRecord({ id: 'cursor-account', command: 'cursor-agent' }, null).contextWindow, 200000);
  assert.equal(normalizeAgentRecord({ id: 'cursor', baseAgentId: 'custom', registryAgentId: 'cursor', contextWindow: null }, null).contextWindow, 200000);
  assert.deepEqual(
    normalizeModelList([{ id: 'cursor-model', options: [{ id: 'mode', type: 'select' }, { id: 'context', type: 'select' }] }])[0].options.map((option) => option.id),
    ['context'],
  );
});

test('adapter resolveModel derives contextWindow from model context option and saved cursor fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-ctx-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([
    {
      id: 'cursor',
      baseAgentId: 'custom',
      registryAgentId: 'cursor',
      name: 'Cursor',
      enabled: true,
      contextWindow: null,
      models: [
        { id: 'grok-4.7', options: [{ id: 'context', type: 'select', currentValue: '256k', options: [{ id: '256k' }, { id: '500k' }] }] },
        { id: 'plain-cursor-model' },
      ],
    },
    {
      id: 'custom-registry',
      name: 'Custom Registry',
      enabled: true,
      command: process.execPath,
      models: [
        { id: 'grok-4.7', options: [{ id: 'context', type: 'select', currentValue: '256k', options: [{ id: '256k' }, { id: '500k' }] }] },
        { id: 'plain-model' },
      ],
    },
  ], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  try {
    const cursorPlain = await manager.adapter.resolveModel('acp:cursor', 'plain-cursor-model');
    assert.equal(cursorPlain.context?.contextWindow, 200000);
    const withOption = await manager.adapter.resolveModel('acp:custom-registry', 'grok-4.7');
    assert.equal(withOption.context?.contextWindow, 256000);
    const plain = await manager.adapter.resolveModel('acp:custom-registry', 'plain-model');
    assert.equal(plain.context, undefined);
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
