import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveAgentPatch } from '../client-src/settings-actions.js';
import { createAcpAgentsManager } from '../lib/index.js';
import { AcpSessionConnection } from '../lib/acp-session.js';
import { AcpTurnExecution, extractToolCallOutputText } from '../lib/acp-turn.js';
import { isRecoverableAcpHandshakeError, modelsFromConfigOptions, parseModelVariant, syncModelWithOptions } from '../lib/acp-config-options.js';
import { extractModelsFromProbe } from '../lib/catalog-models.js';
import { probeAcpAgent } from '../lib/acp-probe.js';
import { AgentAuthManager } from '../lib/agent-auth.js';
import { agentRuntimeIdentity, initAgentRuntime, runtimeBundle, configureRuntimeHost } from '../lib/agent-runtime.js';
import {
  buildAgentRuntimeEnv,
  createAgentConfigStore,
  normalizeModelList,
  resolveSessionStoreFile,
  saveAgentsConfig,
} from '../lib/presets.js';
import { createTaskStore } from '../lib/tasks.js';
import { createWhaleIsleMcp } from '../lib/mcp-server.js';
import { listDirectChildren, approvalPolicyOf } from '../lib/host-contract.js';
import { confirmDelegationAction } from '../lib/delegation-runner.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acp-reliability-'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const source = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
const suiteHome = temp();
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = suiteHome;
after(async () => {
  await runtimeBundle().disposeAgentRuntime();
  if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
  fs.rmSync(suiteHome, { recursive: true });
});

test('model handshake refreshes settings and reapplies values reset by a model change', async () => {
  const conn = new AcpSessionConnection({ agentConfig: { name: 'Generic ACP' } });
  conn.ensureReady = async () => {};
  let model = 'old';
  let format = 'text';
  const writes = [];
  conn.api = {
    getConfigOptions: async () => [
      { type: 'select', id: 'model', category: 'model', currentValue: model, options: [{ value: 'old' }, { value: 'new' }] },
      { type: 'select', id: 'format', currentValue: format, options: [{ value: 'text' }, { value: 'json' }] },
    ],
    setConfigOption: async (id, value) => {
      writes.push([id, value]);
      if (id === 'model') { model = value; format = 'text'; }
      else format = value;
    },
  };
  conn.configOptions = [];
  await syncModelWithOptions(conn, 'new', undefined, [{ id: 'format', value: 'json' }]);
  assert.deepEqual(writes, [['format', 'json'], ['model', 'new'], ['format', 'json']]);
  await syncModelWithOptions(conn, 'new', undefined, [{ id: 'format', value: 'json' }]);
  assert.equal(writes.length, 3);
});

test('model handshake skips the pre-switch catalog read when no options are configured', async () => {
  let reads = 0;
  const conn = {
    configOptions: [],
    api: { getConfigOptions: async () => { reads += 1; return []; } },
    syncModelAndEffort: async () => {},
  };
  await syncModelWithOptions(conn, 'model', undefined, []);
  assert.equal(reads, 0);
});

test('model handshake falls back to older model RPCs only when the method is unavailable', async () => {
  const conn = new AcpSessionConnection({ agentConfig: { name: 'Generic ACP' } });
  conn.ensureReady = async () => {};
  const calls = [];
  const unavailable = () => Promise.reject(Object.assign(new Error('method missing'), { code: -32601 }));
  conn.api = {
    getConfigOptions: async () => [{ type: 'select', id: 'model', category: 'model', options: [{ value: 'new' }] }],
    setConfigOption: unavailable,
    setSessionModel: unavailable,
    setModel: async value => calls.push(value),
  };
  await conn.syncModelAndEffort('new');
  assert.deepEqual(calls, ['new']);
  conn.currentModel = undefined;
  conn.api.setConfigOption = async () => { throw new Error('permission denied'); };
  await assert.rejects(conn.syncModelAndEffort('new'), /permission denied/);
  assert.deepEqual(calls, ['new']);
});

test('configuration handshake retries once when a rejected value remains valid in a changed catalog', async () => {
  const conn = new AcpSessionConnection({ agentConfig: { name: 'Generic ACP' } });
  let revision = 0;
  let writes = 0;
  conn.api = {
    getConfigOptions: async () => [{ type: 'select', id: 'format', currentValue: revision ? 'text' : 'old', options: [{ value: 'text' }, { value: 'json' }] }],
    setConfigOption: async () => {
      writes += 1;
      if (writes === 1) { revision = 1; throw Object.assign(new Error('stale settings'), { code: -32602 }); }
    },
  };
  await conn.syncOption('format', 'json');
  assert.equal(writes, 2);
  writes = 0;
  await assert.rejects(conn.syncOption('format', 'json'), /stale settings/);
  assert.equal(writes, 1);
});

test('only repeated stale catalog handshake errors are classified for connection recovery', async () => {
  const conn = new AcpSessionConnection({ agentConfig: { name: 'Generic ACP' } });
  let revision = 0;
  conn.api = {
    getConfigOptions: async () => [{ type: 'select', id: 'format', currentValue: revision ? 'text' : 'old', options: [{ value: 'text' }, { value: 'json' }] }],
    setConfigOption: async () => { revision = 1; throw Object.assign(new Error('stale settings'), { code: -32602 }); },
  };
  await assert.rejects(conn.syncOption('format', 'json'), error => {
    assert.equal(isRecoverableAcpHandshakeError(error), true);
    assert.equal(error.cause.code, -32602);
    return true;
  });
  assert.equal(isRecoverableAcpHandshakeError(Object.assign(new Error('model unavailable'), { code: -32602 })), false);
  assert.equal(isRecoverableAcpHandshakeError(Object.assign(new Error('timeout'), { code: 'ACP_RPC_TIMEOUT' })), false);
  assert.equal(isRecoverableAcpHandshakeError(Object.assign(new Error('aborted'), { name: 'AbortError' })), false);
});

test('empty model catalogs are classified for connection recovery instead of account unavailability', async () => {
  const conn = new AcpSessionConnection({ agentConfig: { name: 'Antigravity' } });
  conn.ensureReady = async () => {};
  conn.wiring = { isAntigravity: true };
  conn.api = { getConfigOptions: async () => [{ type: 'select', id: 'model', category: 'model', options: [] }] };
  await assert.rejects(conn.syncModelAndEffort('flash'), (error) => {
    assert.equal(error.code, 'ACP_EMPTY_MODEL_CATALOG');
    assert.doesNotMatch(error.message, /unavailable for this Google account/i);
    return true;
  });
});

test('final usage keeps cumulative cache buckets without inflated context pressure', () => {
  const withoutContext = new AcpTurnExecution({ connection: {} });
  withoutContext.usage = {
    inputTokens: 1000,
    outputTokens: 20,
    totalTokens: 1020,
    cacheReadTokens: 3000,
    cacheWriteTokens: 200,
  };
  assert.deepEqual(withoutContext.takeUsageForStep({ final: true }), {
    inputTokens: 1000,
    outputTokens: 20,
    totalTokens: 1020,
    cacheReadTokens: 3000,
    cacheWriteTokens: 200,
  });

  const withContext = new AcpTurnExecution({ connection: {} });
  withContext.contextUsage = { usedTokens: 800, maxTokens: 2000 };
  withContext.usage = {
    inputTokens: 500,
    outputTokens: 20,
    totalTokens: 820,
    cacheReadTokens: 300,
  };
  const final = withContext.takeUsageForStep({ final: true });
  assert.equal(final.inputTokens + final.cacheReadTokens, 800, 'final prompt side equals live context occupancy');
  assert.equal(final.cacheReadTokens, 300, 'cache buckets remain in the cumulative usage');
  assert.equal(final.totalTokens, 820);
});

test('context occupancy remains distinct from turn usage and ignores malformed updates', () => {
  const turn = new AcpTurnExecution({ connection: {} });
  turn.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 500, maxTokens: 2000 } });
  turn.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 30 }, rawPayload: { update: { sessionUpdate: 'state_update' } } });
  turn.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 'invalid' } });
  assert.deepEqual(turn.contextUsage, { usedTokens: 500, maxTokens: 2000 });
  turn.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 600 } });
  assert.deepEqual(turn.contextUsage, { usedTokens: 600, maxTokens: 2000 });
  turn.complete({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 20 } });
  assert.equal(turn.usage.totalTokens, 35);
  assert.equal(turn.contextUsage.usedTokens, 600);
});

test('unfinished native tools do not obstruct later text or settled tools; receipts retain nested failures', async () => {
  const activity = [];
  const conn = new AcpSessionConnection({ agentConfig: { id: 'background-regression' } });
  conn.onActivity = value => activity.push(value);
  const turn = new AcpTurnExecution({ connection: conn });
  const tool = (id, status, text) => turn.handleEvent({ _tag: 'ToolCallUpdated', toolCall: {
    toolCallId: id, kind: 'execute', title: id, status,
    data: { content: text ? [{ type: 'content', content: { type: 'text', text } }] : [] },
  } });
  tool('background', 'inProgress');
  assert.equal(turn.queue.items.length, 0, 'no synchronous Host wait for unfinished native work');
  turn.handleEvent({ _tag: 'ContentDelta', text: 'Still making progress' });
  tool('later', 'completed', 'Later tool output');
  assert.equal((await turn.queue.next()).value.text, 'Still making progress');
  const later = (await turn.queue.next()).value.entry;
  assert.equal(later.toolCallId, 'later');
  assert.equal(later.outputText, 'Later tool output');
  tool('background', 'failed', 'This MCP connection no longer owns the selected agent.');
  const failed = (await turn.queue.next()).value.entry;
  assert.equal(failed.status, 'failed');
  assert.match(failed.outputText, /no longer owns/);
  tool('background', 'failed', 'This MCP connection no longer owns the selected agent.');
  assert.equal(turn.queue.items.length, 0, 'one receipt despite repeated status updates');
  assert.equal(activity[0].activeTools[0].id, 'background');
  assert.equal(activity.at(-1).activeTools.length, 0);
  assert.equal(turn.usage, null, 'unfinished usage is unknown, not measured zero');
});

test('terminal callbacks racing cancellation retain their service and cannot create new work', async () => {
  await initAgentRuntime();
  const conn = new AcpSessionConnection({ cwd: suiteHome, agentConfig: { permissionPolicy: 'auto-allow' } });
  const { effect } = runtimeBundle();
  let handlers, creates = 0;
  conn.api = { assignHandlers: async value => { handlers = value; } };
  conn.terminals = {
    create: () => { creates++; return effect.Effect.succeed({ terminalId: 'late' }); },
    output: () => effect.Effect.fail(new Error('terminal already disposed')),
  };
  await conn._wireHandlers();
  conn.closed = true; conn.terminals = null;
  await assert.rejects(handlers.handleTerminalOutput({ terminalId: 'late' }), /terminal already disposed/);
  await assert.rejects(handlers.handleCreateTerminal({ command: 'must not run' }), /connection closed/);
  assert.equal(creates, 0);
});

test('Agent-first picker uses the shared directory and ACP visibility is projected from current config', async () => {
  assert.match(source, /name:\s*['"]conversation\.input\.model['"],/);
  assert.match(source, /name:\s*['"]conversation\.input\.model\.options['"],/);
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'new-agent', enabled: true, hiddenModels: ['old-hidden'], models: [{ id: 'new-visible' }, { id: 'old-hidden' }] }], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  try {
    assert.deepEqual((await manager.adapter.listModels('acp:new-agent')).map(model => ({ id: model.id, reasoning: model.reasoning })), [{ id: 'new-visible', reasoning: undefined }]);
    await manager.handleRpc('agent/save', { id: 'new-agent', hiddenModels: ['new-visible'] });
    assert.deepEqual((await manager.adapter.listModels('acp:new-agent')).map(model => model.id), ['old-hidden']);
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('agent stores keep independent session generations and do not clear earlier stores', () => {
  const root = temp();
  const storeFile = path.join(root, 'agents.json');
  try {
    const first = createAgentConfigStore(storeFile);
    first.updateSession('conversation-a::agent-a', {
      sessionId: 'native-a',
      cwd: root,
    });

    const second = createAgentConfigStore(storeFile);
    assert.deepEqual(second.getSessions(), {});
    assert.equal(first.getSessions()['conversation-a::agent-a'].sessionId, 'native-a');

    first.updateSession('conversation-a::agent-a', { updatedAt: 42 });
    assert.equal(first.getSessions()['conversation-a::agent-a'].updatedAt, 42);
    assert.deepEqual(second.getSessions(), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing resumed ACP session is discarded and retried once with a fresh session', async (t) => {
  const root = temp();
  const storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{
    id: 'resume-agent',
    name: 'Resume Agent',
    enabled: true,
    command: process.execPath,
    models: [{ id: 'default' }],
  }], storeFile);
  const host = {
    id: 'resume-conversation',
    options: { provider: 'acp:resume-agent' },
    session: {
      id: 'resume-conversation',
      header: { cwd: root },
      snapshotEvents: () => [],
      append() {},
    },
  };
  const manager = createAcpAgentsManager({ agents: { get: id => (id === host.id ? host : null) } }, { storeFile });
  const attempts = [];
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    attempts.push(this.resumeSessionId);
    if (this.resumeSessionId) {
      throw new Error(
        `Could not restore ACP session "${this.resumeSessionId}": Session not found. The saved session has been retained.`,
      );
    }
    this.protocolVersion = 1;
    this.acpSessionId = attempts.length === 1 ? 'native-old' : 'native-fresh';
    this.api = {
      getConfigOptions: async () => [],
      setSessionModel: async () => {},
      setMode: async () => {},
    };
  });
  let beginPrompts = 0;
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    beginPrompts += 1;
    this.complete({ stopReason: 'end_turn' });
  });
  const call = () => manager.adapter.stream({
    provider: 'acp:resume-agent',
    model: 'default',
    sessionId: host.id,
    signal: new AbortController().signal,
    messages: [{ id: `u-${attempts.length}`, role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  });

  try {
    for await (const _chunk of call()) { /* establish native-old */ }
    await manager.closeAllConnections();
    for await (const _chunk of call()) { /* discard old id and establish native-fresh */ }

    // Adapter startup and syncModelAndEffort each check readiness for a turn.
    // Across two foreground turns, exactly one attempt uses the stale resumed id.
    assert.deepEqual(attempts, [null, null, 'native-old', null, null]);
    assert.equal(beginPrompts, 2, 'only the original prompts run; session recovery does not replay them');
    const persisted = JSON.parse(fs.readFileSync(resolveSessionStoreFile(storeFile), 'utf8'));
    const entry = Object.values(persisted.sessions)[0];
    assert.equal(entry.sessionId, 'native-fresh');
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approval policies retain override, default and never semantics on both shipped host APIs', () => {
  const session = {};
  assert.equal(approvalPolicyOf({ effectivePolicy: value => { assert.equal(value, session); return 'ask'; } }, session), 'ask');
  assert.equal(approvalPolicyOf({ effectivePolicy: () => { throw new Error('unreadable'); }, policyOf: () => 'never' }, session), 'ask');
  assert.equal(approvalPolicyOf({ policyOf: value => { assert.equal(value, session); return 'never'; } }, session), 'never');
  assert.equal(approvalPolicyOf({ overrideOf: () => 'never', config: { policy: 'ask' } }, session), 'never');
  assert.equal(approvalPolicyOf({ overrideOf: () => 'ask', config: { policy: 'never' } }, session), 'ask');
  assert.equal(approvalPolicyOf({ overrideOf: () => undefined, config: { policy: 'never' } }, session), 'never');
  assert.equal(approvalPolicyOf({ overrideOf: () => undefined, config: {} }, session), 'ask');
  assert.equal(approvalPolicyOf(undefined, session), 'never');
});

test('delegation approval accepts both one-shot and always-allow outcomes', async () => {
  const parent = { id: 'parent', session: {} };
  const request = { tool: 'acp_delegate', summary: 'delegate', details: 'details' };
  for (const outcome of ['allowed-once', 'allowed-always', true]) {
    assert.equal(await confirmDelegationAction({
      ctx: {
        approval: { request: async () => outcome },
        sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      },
      parent,
      signal: new AbortController().signal,
      request,
    }), true);
  }
  assert.equal(await confirmDelegationAction({
    ctx: {
      approval: { request: async () => 'rejected' },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    },
    parent,
    signal: new AbortController().signal,
    request,
  }), false);
});

test('provider terminal error, cancellation and token limit keep their distinct meanings', async () => {
  for (const reason of ['end_turn', 'error', 'cancelled', 'max_tokens']) {
    const turn = new AcpTurnExecution({ connection: { api: { makeDeferred: async () => ({}), prompt: async () => ({ stopReason: reason, error: { message: 'provider detail', code: 42 } }) } } });
    await turn.beginPrompt();
    const items = turn.queue.items;
    if (reason === 'error') { assert.equal(items[0].type, 'prompt-error'); assert.equal(items[0].error.message, 'provider detail'); assert.equal(items[0].error.code, 42); }
    else { assert.equal(items[0].type, 'prompt-done'); assert.equal(items[0].stopReason, reason); }
  }
});

test('parallel root conversations may reuse native tool IDs without sharing results or owners', async (t) => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'unknown-agent', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const hosts = ['A', 'B'].map(id => ({ id, options: { provider: 'acp:unknown-agent' }, session: { header: { cwd: root }, snapshotEvents: () => [], append() {} } }));
  const manager = createAcpAgentsManager({ agents: { get: id => hosts.find(host => host.id === id) } }, { storeFile });
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () { this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} }; });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    this.registerToolCall({ toolCallId: 'tool_1', kind: 'read', status: 'completed', outputText: `Private ${this.hostAgent.id}` });
    this.complete({ stopReason: 'end_turn' });
  });
  try {
    const outputs = await Promise.all(hosts.map(async host => {
      const chunks = [];
      for await (const chunk of manager.adapter.stream({ provider: 'acp:unknown-agent', model: 'default', sessionId: host.id, signal: new AbortController().signal, messages: [{ id: 'user', role: 'user', content: 'read' }] })) chunks.push(chunk);
      return chunks.find(chunk => chunk.block?.type === 'tool-call').block;
    }));
    assert.notEqual(outputs[0].id, outputs[1].id);
    assert.equal(await manager.executeTrackedToolCall({ callId: outputs[1].id, agent: hosts[0] }), null);
    for (let i = 0; i < 2; i++) {
      const result = await manager.executeTrackedToolCall({ callId: outputs[i].id, name: outputs[i].name, agent: hosts[i] });
      assert.equal(result.value.text, `Private ${hosts[i].id}`);
    }
    assert.equal(manager.pendingToolExecutions.size, 0);
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('termination and repeated close share one awaited resource finalizer', async () => {
  let plans = 0, tokens = 0;
  const release = configureRuntimeHost({});
  const root = temp();
  try {
    await initAgentRuntime();
    const conn = new AcpSessionConnection({ cwd: root, agentConfig: { id: 'termination-fixture', name: 'Unknown agent', command: process.execPath, args: [fileURLToPath(new URL('./agent-fixture.cjs', import.meta.url))] }, mcpInjection: { release: () => { tokens++; } } });
    await conn.ensureReady();
    const handle = conn.handle;
    conn._agyPlan = { cleanup: async () => { plans++; } };
    conn._handleTermination(new Error('process exited'));
    await Promise.all([conn.close(), conn.close()]);
    await tick();
    assert.deepEqual({ plans, tokens }, { plans: 1, tokens: 1 });
    assert.equal(conn.handle, null); assert.equal(conn._agyPlan, null);
    const { effect } = runtimeBundle();
    await effect.run(effect.Fiber.await(handle.eventsFiber));
  } finally {
    await release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failed load and resume preserve the original native mapping and useful errors', async () => {
  const root = temp(), release = configureRuntimeHost({});
  try {
    for (const mode of ['load', 'fallback', 'failed']) {
      const log = path.join(root, `${mode}.jsonl`);
      const conn = new AcpSessionConnection({ cwd: root, resumeSessionId: 'saved-native',
        agentConfig: { id: `restore-${mode}`, name: 'Restore', command: process.execPath,
          args: [fileURLToPath(new URL('./agent-fixture.cjs', import.meta.url))], env: { ACP_TEST_LOG: log,
            ACP_TEST_RESUME: '1', ...(mode !== 'load' ? { ACP_TEST_LOAD_FAIL: '1' } : {}), ...(mode === 'failed' ? { ACP_TEST_RESUME_FAIL: '1' } : {}) } } });
      try {
        if (mode === 'failed') await assert.rejects(conn.ensureReady(), /saved-native.*load unavailable.*resume temporarily unavailable.*retained/);
        else { await conn.ensureReady(); assert.equal(conn.acpSessionId, 'saved-native'); }
        const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).map(row => row.method).filter(method => method.startsWith('session/'));
        assert.deepEqual(calls, mode === 'load' ? ['session/load'] : ['session/load', 'session/resume']);
        assert.equal(conn.resumeSessionId, 'saved-native');
      } finally { await conn.close(); }
    }
  } finally { await release(); fs.rmSync(root, { recursive: true }); }
});

test('reasoning uses the same empty-value codec and live current values as other options', async () => {
  let options = [
    { id: 'model', type: 'select', category: 'model', currentValue: 'm', options: [{ value: 'm', name: 'M' }, { value: 'n', name: 'N' }] },
    { id: 'budget', type: 'select', category: 'thought_level', currentValue: '', options: [{ value: '', name: 'Automatic' }, { value: 'high', name: 'High' }, { value: 'low', name: 'Low' }] },
  ];
  const writes = [], conn = new AcpSessionConnection({ agentConfig: { name: 'Unknown' } });
  conn.ensureReady = async () => {};
  conn.api = { getConfigOptions: async () => options, setConfigOption: async (id, value) => { writes.push([id, value]); options.find(option => option.id === id).currentValue = value; } };
  await conn.syncModelAndEffort('m', 'high', undefined, true);
  await conn.syncModelAndEffort('m', '_t3/empty', undefined, true);
  assert.deepEqual(writes, [['budget', 'high'], ['budget', '']]);
  assert.equal(modelsFromConfigOptions(options)[0].defaultEffort, '_t3/empty');
  options = options.map(option => ({ ...option, currentValue: option.id === 'model' ? 'n' : 'low' }));
  conn._onRuntimeEvent({ _tag: 'ConfigOptionsUpdated', configOptions: options });
  await conn.syncModelAndEffort('m', 'high', undefined, true);
  assert.deepEqual(writes.slice(-2), [['model', 'm'], ['budget', 'high']]);
  assert.equal(conn.currentModel, 'm'); assert.equal(conn.currentEffort, 'high');
});

test('host child listing preserves direct ownership on both shipped interfaces and reports diagnostics', async () => {
  const old = { listChildren: async id => [{ id: 'direct', parentId: id }] };
  assert.equal((await listDirectChildren(old, 'parent'))[0].id, 'direct');
  const current = { listDescendants: async () => [
    { id: 'direct', kind: 'child', parentId: 'parent', depth: 1 },
    { id: 'grandchild', kind: 'child', parentId: 'direct', depth: 2 },
  ] };
  assert.deepEqual((await listDirectChildren(current, 'parent')).map(row => row.id), ['direct']);
  await assert.rejects(listDirectChildren({ listDescendants: async () => [{ id: 'broken', kind: 'diagnostic', parentId: 'parent', depth: 1, reason: 'corrupt' }] }, 'parent'), /broken.*corrupt/);
});

test('MCP accepts the fixed current execution route and refuses the previous provider after a switch', async () => {
  const agent = { id: 'parent', options: { provider: 'acp:alpha' }, session: { id: 'parent', requestHeader: () => ({ config: { provider: 'acp:beta' } }) } };
  const mcp = createWhaleIsleMcp({ ctx: { agents: new Map([[agent.id, agent]]) }, listAgents: () => [{ id: 'configured' }] });
  const message = { id: 1, method: 'tools/call', params: { name: 'acp_agents' } };
  const current = await mcp.dispatch(message, { dshSession: agent.session, providerId: 'acp:beta' });
  assert.equal(current.body.result.structuredContent.agents[0].id, 'configured');
  const stale = await mcp.dispatch(message, { dshSession: agent.session, providerId: 'acp:alpha' });
  assert.equal(stale.body.result.isError, true);
});

test('failure detail lookup cannot prevent durable task settlement and delivery', async () => {
  const root = temp(), events = [], notices = [];
  const parent = { id: 'parent', status: 'idle', session: { snapshotEvents: () => events, append: (type, data) => events.push({ type, data }) }, followup: message => notices.push(message) };
  const ctx = { get: name => ctx[name], agents: new Map(), logger: { warn() {} }, sessionQuery: { observeSession: async () => { throw new Error('temporary read failure'); } } };
  try {
    const storeFile = path.join(root, 'agents.json'), store = createTaskStore(ctx, storeFile);
    const task = store.begin(parent, { childId: 'child', agentName: 'Unknown', delivery: 'caller' });
    await store.attach(parent, task, { childId: 'child', result: Promise.resolve({ stopReason: 'error', output: [] }) }).result;
    assert.equal(task.status, 'failed'); assert.ok(task.endedAt); assert.equal(notices.length, 1);
    assert.match(task.diagnostic, /temporary read failure/);
    const restored = createTaskStore(ctx, storeFile).get(parent.id, task.taskId);
    assert.equal(restored.status, 'failed'); assert.equal(restored.deliveryState, 'delivered');
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('unknown v2 API-key methods retain protocol fields through auth flow and catalog projection', async () => {
  const root = temp(), release = configureRuntimeHost({}), manager = new AgentAuthManager({});
  const agent = { id: 'generic-key-agent', baseAgentId: 'custom', name: 'Generic', enabled: true, command: process.execPath,
    args: [fileURLToPath(new URL('./agent-fixture.cjs', import.meta.url))], env: { ACP_TEST_API_METHOD: '1' }, registrySource: 'local' };
  try {
    const entry = await manager._entry(agent); await entry.api.refreshMethods();
    const status = await manager.getAgentAccountStatus(agent, { forceRefresh: true });
    assert.deepEqual(status.availableMethods[0].fields, [{ key: 'GENERIC_SERVICE_TOKEN', label: 'GENERIC_SERVICE_TOKEN', secret: true }]);
    assert.equal(entry.lastState.methods[0].link, 'https://example.com/keys');
  } finally { await manager.dispose(); await release(); fs.rmSync(root, { recursive: true }); }
});

test('CLI synchronization consumes normalized registry descriptors without treating them as raw ACP choices', async () => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'option-probe', baseAgentId: 'custom', name: 'Options', registrySource: 'local', enabled: true,
    command: process.execPath, args: [fileURLToPath(new URL('./agent-fixture.cjs', import.meta.url))], env: { ACP_TEST_MODEL_OPTIONS: '1' } }], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  try {
    const result = await manager.handleRpc('agent/test', { id: 'option-probe' });
    assert.equal(result.ok, true, result.error);
    const model = result.catalog.agents.find(agent => agent.id === 'option-probe').models.find(model => model.id === 'adjustable');
    assert.equal(model.defaultEffort, 'max');
    assert.ok(model.options.some(option => option.id === 'format' && option.options.some(choice => choice.id === '_t3/empty')));
    assert.ok(model.options.some(option => option.id === 'fast' && option.type === 'boolean'));
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('dynamic select, boolean, empty values and nonstandard reasoning IDs survive discovery and application', async () => {
  const options = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'm', options: [{ value: 'm', name: 'Model' }] },
    { id: 'budget', category: 'thought_level', type: 'select', name: 'Thinking', description: 'Agent budget', currentValue: 'max', options: [{ value: 'high', name: 'High' }, { value: 'max', name: 'Maximum' }] },
    { id: 'context', category: 'model_config', type: 'select', name: 'Context', currentValue: '256k', options: [{ value: '128k', name: '128K' }, { value: '256k', name: '256K' }] },
    { id: 'fast', type: 'boolean', name: 'Fast', currentValue: true },
    { id: 'format', type: 'select', name: 'Format', currentValue: '', options: [{ value: '', name: 'Automatic' }, { value: 'json', name: 'JSON' }] },
  ];
  const [model] = modelsFromConfigOptions(options);
  assert.equal(model.defaultEffort, 'max');
  assert.equal(model.options.find(option => option.id === 'budget').role, 'reasoning');
  assert.equal(model.options.find(option => option.id === 'budget').description, 'Agent budget');
  assert.equal(model.options.find(option => option.id === 'context').category, 'model_config');
  assert.deepEqual(model.options.find(option => option.id === 'fast'), { id: 'fast', label: 'Fast', type: 'boolean', currentValue: true, name: 'Fast', category: undefined });
  assert.equal(normalizeModelList([model])[0].defaultEffort, 'max');
  const conn = new AcpSessionConnection({ agentConfig: {} });
  const applied = [];
  conn.api = { getConfigOptions: async () => options, setConfigOption: async (...args) => applied.push(args) };
  await conn.syncOption('fast', false);
  await conn.syncOption('format', '_t3/empty');
  await conn.syncOption('context', '128k');
  assert.deepEqual(applied, [['fast', false], ['format', ''], ['context', '128k']]);
  await assert.rejects(conn.syncOption('fast', 'false'), /not available/);
});

test('model descriptors stay attached to the active model only', () => {
  const options = [
    { id: 'model', category: 'model', type: 'select', currentValue: 'alpha', options: [{ value: 'alpha' }, { value: 'beta' }] },
    { id: 'effort', category: 'reasoning_effort', type: 'select', currentValue: 'high', options: [{ value: 'high' }] },
  ];
  const models = modelsFromConfigOptions(options);
  assert.deepEqual(models.map((model) => model.id), ['alpha', 'beta']);
  assert.equal(models[0].defaultEffort, 'high');
  assert.equal(models[1].options, undefined);

  const probed = extractModelsFromProbe({
    configOptionsFormat: 'descriptors',
    currentModelId: 'alpha',
    models: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }],
    configOptions: [{ id: 'effort', type: 'select', category: 'reasoning_effort', currentValue: 'high', options: [{ id: 'high', label: 'High' }] }],
  });
  assert.equal(probed[0].defaultEffort, 'high');
  assert.equal(probed[1].options, undefined);
});

test('legacy model variants select the base model and synchronize option values', () => {
  const parsed = parseModelVariant('grok-4.7[context=256k,reasoning_effort=high,fast=true]');
  assert.equal(parsed.modelId, 'grok-4.7');
  assert.deepEqual([...parsed.options], [['context', '256k'], ['reasoning_effort', 'high'], ['fast', 'true']]);
});

test('generic schema elicitation uses the existing question surface and returns typed answers', async () => {
  const root = temp();
  const conn = new AcpSessionConnection({ cwd: root, agentConfig: { permissionPolicy: 'ask' }, requestUserInput: async (_, question) => ({ answers: [{ id: question.id, selected: question.id === 'confirm' ? ['false'] : [], ...(question.id === 'count' ? { custom: '12' } : {}) }] }) });
  let handlers;
  conn.api = { assignHandlers: async value => { handlers = value; } };
  conn.activeTurn = new AcpTurnExecution({ connection: conn });
  try {
    await conn._wireHandlers();
    const response = await handlers.handleElicitation({ mode: 'form', message: 'Configure task', requestedSchema: { type: 'object', required: ['confirm', 'count'], properties: { confirm: { type: 'boolean' }, count: { type: 'integer' } } } });
    assert.deepEqual(response, { action: 'accept', content: { confirm: false, count: 12 } });
    await assert.rejects(handlers.handleElicitation({ mode: 'form', requestedSchema: { type: 'object', properties: { nested: { type: 'object' } } } }), /cannot present/);
  } finally { await conn.close(); fs.rmSync(root, { recursive: true }); }
});

test('invalidated pending authentication cannot republish or delete a newer creation', async (t) => {
  const manager = new AgentAuthManager({});
  const old = deferred(), fresh = deferred(), disposed = [];
  t.mock.method(manager, '_createEntry', async agent => {
    await (agent.profileDir === 'old' ? old : fresh).promise;
    return { fingerprint: agentRuntimeIdentity(agent, ''), profile: agent.profileDir, api: { refreshMethods: async () => {}, invalidate: async () => {}, dispose: async () => { disposed.push(agent.profileDir); } } };
  });
  const before = manager._entry({ id: 'same', profileDir: 'old' });
  const rejected = assert.rejects(before, /configuration changed/);
  await tick(); await manager.invalidate('same');
  const after = manager._entry({ id: 'same', profileDir: 'new' });
  old.resolve(); await rejected;
  assert.ok(manager.inflightEntries.has('same'), 'old finally cannot remove the new reservation');
  fresh.resolve(); assert.equal((await after).profile, 'new');
  assert.deepEqual(disposed, ['old']);
  await manager.dispose();
  assert.deepEqual(disposed, ['old', 'new']);
});

test('provider logout rejection is visible and does not publish a false signed-out marker', async (t) => {
  const manager = new AgentAuthManager({}); let writes = 0;
  t.mock.method(manager, '_entry', async () => ({ api: { logout: async () => { throw new Error('logout unsupported'); } }, authState: { set: async () => { writes++; } } }));
  await assert.rejects(manager.logoutAgent({ id: 'new-agent' }), /logout unsupported/);
  assert.equal(writes, 0); await manager.dispose();
});

test('pre-admission receipts compare request identity before any task exists', async () => {
  const root = temp(), held = deferred(); let starts = 0;
  const tasks = createTaskStore({}, path.join(root, 'agents.json'));
  try {
    const first = tasks.once({ id: 'parent' }, 'stable', { prompt: 'one' }, async () => { starts++; await held.promise; return { taskId: 'first' }; });
    const same = tasks.once({ id: 'parent' }, 'stable', { prompt: 'one' }, () => assert.fail('duplicate preparation'));
    await assert.rejects(tasks.once({ id: 'parent' }, 'stable', { prompt: 'two' }, () => assert.fail('different preparation')), /different task arguments/);
    held.resolve(); assert.deepEqual(await first, await same); assert.equal(starts, 1);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('client patch saves cannot reenable an agent disabled by another settings client', async () => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'custom', name: 'Custom', command: 'not-an-installed-agent', enabled: true, models: [{ id: 'm' }] }], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  try {
    const selectedAgent = (await manager.buildCatalog()).agents.find(agent => agent.id === 'custom');
    await manager.handleRpc('agent/save', { agent: { id: 'custom', enabled: false } });
    const noop = () => {};
    assert.equal(await saveAgentPatch({
      selectedAgent,
      patch: { favoriteModels: ['m'] },
      rpc: (method, input) => manager.handleRpc(method, input),
      setBusyAction: noop,
      setBanner: noop,
      setCatalog: noop,
      setSavedFlash: noop,
      t: key => key,
    }), true);
    const current = (await manager.buildCatalog()).agents.find(agent => agent.id === 'custom');
    assert.equal(current.enabled, false); assert.deepEqual(current.favoriteModels, ['m']);
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('native v2 background work wakes once, retains multiple cycles, and does not dispatch another prompt', async () => {
  const conn = new AcpSessionConnection({ agentConfig: {}, cwd: os.tmpdir() });
  conn.protocolVersion = 2; conn.acpSessionId = 'root'; let wakes = 0;
  conn.onBackgroundWork = () => { wakes++; };
  const state = update => conn._onRuntimeEvent({ _tag: 'UnknownUpdate', updateType: 'state_update', rawPayload: { sessionId: 'root', update: { sessionUpdate: 'state_update', ...update } } });
  state({ state: 'running' });
  conn._onRuntimeEvent({ _tag: 'ContentDelta', text: 'first native output', rawPayload: { sessionId: 'root' } });
  state({ state: 'idle', stopReason: 'end_turn' });
  const first = conn.activeTurn;
  state({ state: 'running' });
  conn._onRuntimeEvent({ _tag: 'ContentDelta', text: 'second native output', rawPayload: { sessionId: 'root' } });
  state({ state: 'idle', stopReason: 'end_turn' });
  assert.equal(first.promptPromise, null); assert.equal(conn.activeTurn.promptPromise, null);
  assert.equal(conn.pendingBackgroundTurns[0], first);
  assert.ok(first.queue.items.some(item => item.text === 'first native output'));
  assert.ok(conn.activeTurn.queue.items.some(item => item.text === 'second native output'));
  assert.equal(wakes, 2, 'connection offers each cycle; host bridge deduplicates pending wake delivery');
  await conn.close();
});

test('local API credential removal works when native logout is unsupported and reports partial completion', async t => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'local-key', command: 'missing-fixture-executable', env: { CUSTOM_API_KEY: 'fixture-test-key', KEEP_CONFIG: 'yes' }, acpAuthedAt: 123 }], storeFile);
  const manager = createAcpAgentsManager({}, { storeFile });
  t.mock.method(AgentAuthManager.prototype, 'logoutAgent', async () => { throw new Error('Native logout unavailable'); });
  try {
    await assert.rejects(manager.handleRpc('agent/logout', { id: 'local-key' }), /Native logout unavailable/);
    const result = await manager.handleRpc('agent/logout', { id: 'local-key', clearApiKeys: true });
    assert.equal(result.logoutWarning, 'Native logout unavailable');
    const stored = JSON.parse(fs.readFileSync(storeFile, 'utf8')).agents.find(agent => agent.id === 'local-key');
    assert.deepEqual(stored.env, { KEEP_CONFIG: 'yes' });
    assert.equal(stored.acpAuthedAt, 123, 'failed provider logout must not erase the independent ACP marker');
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('explicit probe URL authentication publishes consent and resumes only after the matching acceptance', async () => {
  const root = temp();
  const release = configureRuntimeHost({});
  const agent = { id: 'unknown-url', name: 'Unknown URL agent', enabled: true, command: process.execPath, args: [fileURLToPath(new URL('./agent-fixture.cjs', import.meta.url))], env: { ACP_TEST_URL_AUTH: '1' } };
  const probe = probeAcpAgent({}, agent, root, { liveSession: true });
  try {
    await initAgentRuntime();
    const actions = runtimeBundle().registryAuthAction;
    let action;
    const end = Date.now() + 5000;
    while (!action && Date.now() < end) { action = await actions.get('dsh-unknown-url'); if (!action) await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.equal(action?.elicitationId, 'fixture-consent');
    assert.equal(await actions.accept('dsh-unknown-url', 'wrong-consent'), false);
    assert.equal(await actions.accept('dsh-unknown-url', 'fixture-consent'), true);
    assert.equal((await probe).ok, true);
    assert.equal(await actions.get('dsh-unknown-url'), null);
  } finally { await probe; await release(); fs.rmSync(root, { recursive: true }); }
});

test('Antigravity plans preserve a parallel session directory and release only their own run', async () => {
  const root = temp(), previous = process.env.DSH_HOME;
  const release = configureRuntimeHost({});
  process.env.DSH_HOME = root;
  try {
    await initAgentRuntime();
    const requestedProfile = path.join(root, 'requested-profile');
    const input = { stateDir: root, instanceId: 'dsh:test-plans', profileDirectory: requestedProfile, cwd: root, userHome: root, baseEnv: { ...process.env }, auth: { authMethod: 'oauth-personal' }, executablePath: path.join(root, 'agy_acp_server.exe') };
    const first = await runtimeBundle().antigravitySessionPlan(input);
    assert.equal(first.profileDirectory, requestedProfile);
    assert.equal(first.spawn.env.GEMINI_HOME, requestedProfile);
    assert.equal((await runtimeBundle().antigravityInstanceDirs(root, input.instanceId, requestedProfile)).tokenPath, path.join(requestedProfile, 'antigravity-acp', 'acp_token.json'));
    fs.writeFileSync(path.join(first.runtimeTempDirectory, 'still-owned'), 'first');
    const second = await runtimeBundle().antigravitySessionPlan(input);
    assert.ok(fs.existsSync(path.join(first.runtimeTempDirectory, 'still-owned')));
    assert.notEqual(first.runtimeTempDirectory, second.runtimeTempDirectory);
    await second.cleanup(); assert.ok(fs.existsSync(first.runtimeTempDirectory));
    await Promise.all([first.cleanup(), first.cleanup()]); assert.equal(fs.existsSync(first.runtimeTempDirectory), false);
  } finally { await release(); if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; fs.rmSync(root, { recursive: true }); }
});

test('an explicit profile is authoritative over inherited or conflicting home variables', () => {
  const root = temp(), inherited = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, 'inherited');
  try {
    const requested = path.join(root, 'chosen');
    assert.equal(buildAgentRuntimeEnv({ baseAgentId: 'codex', profileDir: requested, env: { CODEX_HOME: 'conflicting' } }).CODEX_HOME, requested);
    assert.equal(buildAgentRuntimeEnv({ baseAgentId: 'claude-code', profileDir: requested }).CLAUDE_CONFIG_DIR, requested);
  } finally { if (inherited === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = inherited; fs.rmSync(root, { recursive: true }); }
});

test('syncRuntimeMode maps full-access to Codex agent-full-access and Claude bypassPermissions without elevating sandboxed sessions', async () => {
  const { acpRuntimePolicy } = await import('../lib/host-contract.js');
  const codexSet = [];
  const codexConn = new AcpSessionConnection({
    agentConfig: { id: 'codex', name: 'Codex' },
    cwd: suiteHome,
    getRuntimePolicy: () => acpRuntimePolicy({ cwd: suiteHome, readOnly: false, sandboxMode: 'danger-full-access', ask: false }),
  });
  codexConn.configOptions = [{
    id: 'mode', category: 'mode', type: 'select', currentValue: 'agent',
    options: [
      { value: 'read-only', name: 'Read Only' },
      { value: 'workspace-write', name: 'Workspace Write' },
      { value: 'agent', name: 'Agent' },
      { value: 'agent-full-access', name: 'Full Access' },
    ],
  }];
  codexConn.api = { setConfigOption: async (id, val) => { codexSet.push([id, val]); } };
  await codexConn.syncRuntimeMode('default');
  assert.deepEqual(codexSet, [['mode', 'agent-full-access']]);

  codexSet.length = 0;
  codexConn.getRuntimePolicy = () => acpRuntimePolicy({ cwd: suiteHome, readOnly: false, sandboxMode: 'workspace-write', ask: false });
  await codexConn.syncRuntimeMode('default');
  assert.deepEqual(codexSet, [['mode', 'workspace-write']]);

  const claudeModes = [];
  const claudeConn = new AcpSessionConnection({
    agentConfig: { id: 'claude-code', name: 'Claude Code' },
    cwd: suiteHome,
    getRuntimePolicy: () => acpRuntimePolicy({ cwd: suiteHome, readOnly: false, sandboxMode: 'danger-full-access', ask: false }),
  });
  claudeConn.availableModes = [
    { id: 'default', name: 'Manual' },
    { id: 'acceptEdits', name: 'Accept edits' },
    { id: 'plan', name: 'Plan' },
    { id: 'bypassPermissions', name: 'Bypass permissions' },
  ];
  claudeConn.currentModeId = 'default';
  claudeConn.api = { setMode: async (m) => { claudeModes.push(m); } };
  await claudeConn.syncRuntimeMode('default');
  assert.deepEqual(claudeModes, ['bypassPermissions']);
});

test('foreground handshake reconnects once after a classified stale catalog failure', async (t) => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'generic', enabled: true, command: process.execPath, models: [{ id: 'new' }] }], storeFile);
  const host = { id: 'handshake-recovery', options: { provider: 'acp:generic' }, session: { header: { cwd: root }, snapshotEvents: () => [], append() {} } };
  const manager = createAcpAgentsManager({ agents: { get: () => host } }, { storeFile });
  let connections = 0;
  let prompts = 0;
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    if (this.api) return;
    connections += 1;
    const connectionNumber = connections;
    let revision = 0;
    let currentModel = 'old';
    this.api = {
      getConfigOptions: async () => [{ id: 'model', category: 'model', type: 'select', currentValue: currentModel, name: String(revision), options: [{ value: 'old' }, { value: 'new' }] }],
      setConfigOption: async (_id, value) => {
        if (connectionNumber === 1) { revision = 1; throw Object.assign(new Error('stale settings'), { code: -32602 }); }
        currentModel = value;
      },
    };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    prompts += 1;
    this.complete({ stopReason: 'end_turn' });
  });
  try {
    const chunks = [];
    for await (const chunk of manager.adapter.stream({
      provider: 'acp:generic', model: 'new', sessionId: host.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(chunk);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.equal(connections, 2);
    assert.equal(prompts, 1);
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('ACP prompt usage is split across tool-call steps and the final reply', async (t) => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'codex', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const host = { id: 'usage-steps', options: { provider: 'acp:codex' }, session: { header: { cwd: root }, snapshotEvents: () => [], append() {} } };
  const manager = createAcpAgentsManager({ agents: { get: () => host } }, { storeFile });
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    // Each internal model request reports its prompt-side context before the
    // tool call it produced; the cumulative prompt usage arrives at the end.
    this.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 500, maxTokens: 2000 } });
    this.registerToolCall({ toolCallId: 'first', kind: 'read', status: 'completed' });
    setTimeout(() => {
      this.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 700, maxTokens: 2000 } });
      this.registerToolCall({ toolCallId: 'second', kind: 'read', status: 'completed' });
      setTimeout(() => {
        this.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 800, maxTokens: 2000 } });
        this.complete({ stopReason: 'end_turn', usage: { inputTokens: 2000, outputTokens: 40, totalTokens: 2040 } });
      }, 5);
    }, 5);
  });
  try {
    const call = () => manager.adapter.stream({
      provider: 'acp:codex', model: 'default', sessionId: host.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    });
    const steps = [];
    for (let step = 0; step < 3; step += 1) {
      const chunks = [];
      for await (const chunk of call()) chunks.push(chunk);
      steps.push(chunks);
    }
    assert.deepEqual(steps.map(chunks => chunks.at(-1).reason.kind), ['tool-calls', 'tool-calls', 'stop']);
    const usages = steps.map(chunks => chunks.find(chunk => chunk.type === 'usage')?.usage);
    assert.deepEqual(usages.map(usage => usage?.inputTokens), [500, 700, 800]);
    assert.equal(usages.reduce((total, usage) => total + (usage?.totalTokens || 0), 0), 2040, 'all steps sum to the cumulative usage');
    assert.equal(usages.at(-1).outputTokens, 40);
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('single-step ACP prompt reports context pressure and cumulative usage once', async (t) => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'codex', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const host = { id: 'usage-single', options: { provider: 'acp:codex' }, session: { header: { cwd: root }, snapshotEvents: () => [], append() {} } };
  const manager = createAcpAgentsManager({ agents: { get: () => host } }, { storeFile });
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    this.handleEvent({ _tag: 'ContentDelta', text: 'done' });
    this.handleEvent({ _tag: 'UsageUpdated', usage: { usedTokens: 800, maxTokens: 2000 } });
    this.complete({ stopReason: 'end_turn', usage: { inputTokens: 800, outputTokens: 20, totalTokens: 820 } });
  });
  try {
    const chunks = [];
    for await (const chunk of manager.adapter.stream({
      provider: 'acp:codex', model: 'default', sessionId: host.id,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(chunk);
    const usages = chunks.filter(chunk => chunk.type === 'usage').map(chunk => chunk.usage);
    assert.deepEqual(usages, [{ inputTokens: 800, outputTokens: 20, totalTokens: 820 }]);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('mid-turn model switch does not deadlock an active prompt and syncModelAndEffort honors AbortSignal', async (t) => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'codex', enabled: true, command: process.execPath, models: [{ id: 'model-a' }, { id: 'model-b' }] }], storeFile);
  const host = { id: 'session-model-switch', options: { provider: 'acp:codex' }, session: { header: { cwd: root }, snapshotEvents: () => [], append() {} } };
  const manager = createAcpAgentsManager({ agents: { get: () => host } }, { storeFile });
  const setCalls = [];
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = {
      getConfigOptions: async () => [{ id: 'model', category: 'model', type: 'select', currentValue: this.currentModel || 'model-a', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] }],
      setConfigOption: async (id, val) => { setCalls.push([id, val]); this.currentModel = val; },
      setMode: async () => {},
      cancel: async () => {},
    };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    this.registerToolCall({ toolCallId: 'tc-1', kind: 'read', status: 'completed', outputText: 'ok' });
    setTimeout(() => {
      this.handleEvent({ _tag: 'ContentDelta', text: 'done' });
      this.complete({ stopReason: 'end_turn' });
    }, 10);
  });
  try {
    const msgs = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }];
    const step1 = [];
    for await (const c of manager.adapter.stream({ provider: 'acp:codex', model: 'model-a', sessionId: host.id, messages: msgs })) step1.push(c);
    assert.equal(step1.at(-1)?.reason?.kind, 'tool-calls');
    assert.equal(setCalls.length, 0);
    const step2 = [];
    for await (const c of manager.adapter.stream({ provider: 'acp:codex', model: 'model-b', sessionId: host.id, messages: msgs })) step2.push(c);
    assert.equal(step2.at(-1)?.reason?.kind, 'stop');
    assert.equal(setCalls.length, 0, 'must not call setConfigOption while a prompt is in flight');
    const stuckConn = new AcpSessionConnection({ agentConfig: { id: 'codex', name: 'Codex' }, cwd: root });
    stuckConn.ensureReady = async () => {};
    stuckConn.currentModel = 'model-a';
    stuckConn.api = {
      getConfigOptions: async () => [{ id: 'model', category: 'model', type: 'select', currentValue: 'model-a', options: [{ value: 'model-a' }, { value: 'model-b' }] }],
      setConfigOption: () => new Promise(() => {}),
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(stuckConn.syncModelAndEffort('model-b', undefined, ac.signal), { name: 'AbortError' });
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('mid-turn user steering cancels the active ACP prompt and dispatches the steering message immediately', async (t) => {
  const root = temp(), storeFile = path.join(root, 'agents.json');
  saveAgentsConfig([{ id: 'codex', enabled: true, command: process.execPath, models: [{ id: 'model-a' }] }], storeFile);
  const host = { id: 'session-steer', options: { provider: 'acp:codex' }, session: { header: { cwd: root }, snapshotEvents: () => [], append() {} } };
  const manager = createAcpAgentsManager({ agents: { get: () => host } }, { storeFile });
  let cancelCount = 0;
  const prompts = [];
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = {
      getConfigOptions: async () => [],
      setSessionModel: async () => {},
      setMode: async () => {},
      cancel: async () => { cancelCount += 1; },
    };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    prompts.push(this.promptBlocks.map((b) => b.text || '').join('\n'));
    if (prompts.length === 1) {
      this.registerToolCall({ toolCallId: 'tc-1', kind: 'read', status: 'completed', outputText: 'step 1' });
    } else {
      this.handleEvent({ _tag: 'ContentDelta', text: 'steered reply' });
      this.complete({ stopReason: 'end_turn' });
    }
  });
  try {
    const msgs1 = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'first question' }], source: { kind: 'user' } }];
    const step1 = [];
    for await (const c of manager.adapter.stream({ provider: 'acp:codex', model: 'model-a', sessionId: host.id, messages: msgs1 })) step1.push(c);
    assert.equal(step1.at(-1)?.reason?.kind, 'tool-calls');
    assert.equal(prompts.length, 1);

    const msgs2 = [
      ...msgs1,
      { id: 'u2', role: 'user', content: [{ type: 'text', text: '那就是skill存在问题？' }], source: { kind: 'user' } },
    ];
    const step2 = [];
    for await (const c of manager.adapter.stream({ provider: 'acp:codex', model: 'model-a', sessionId: host.id, messages: msgs2 })) step2.push(c);
    assert.equal(cancelCount, 1, 'should cancel the in-flight ACP prompt on steering');
    assert.equal(prompts.length, 2, 'should dispatch a new prompt for the steering message');
    assert.match(prompts[1], /那就是skill存在问题？/);
    assert.ok(step2.some((c) => c.type === 'text-delta' && c.text === 'steered reply'));
    assert.equal(step2.at(-1)?.reason?.kind, 'stop');
  } finally { await manager.dispose(); fs.rmSync(root, { recursive: true }); }
});

test('tool presentation generates concise semantic titles and folds transient 502 retries into live activity', async () => {
  const { presentAcpToolCall, extractThoughtFocus } = await import('../lib/tool-presentation.js');

  const readCard = presentAcpToolCall('acp_read', { _kind: 'read', absolute_path: 'D:\\AI\\dsh-acp-agents\\lib\\acp-session.js', StartLine: 10, EndLine: 80 });
  assert.equal(readCard.card, 'generic');
  assert.equal(readCard.title, '读取 lib/acp-session.js #L10-80');

  const execCard = presentAcpToolCall('acp_execute', { _kind: 'execute', command: 'git log -n 5 --oneline; Get-ChildItem ...', cwd: 'D:\\AI' });
  assert.equal(execCard.card, 'terminal');
  assert.equal(execCard.title, '运行 git log');
  assert.equal(execCard.cwd, 'D:\\AI');

  const searchCard = presentAcpToolCall('acp_search', { _kind: 'search', pattern: 'syncRuntimeMode', path: 'D:\\AI\\dsh-acp-agents\\lib' });
  assert.equal(searchCard.title, '搜索 "syncRuntimeMode" · dsh-acp-agents/lib');

  assert.equal(extractThoughtFocus('Some text\n\n**Inspecting current app UI state**\nmore'), 'Inspecting current app UI state');

  const activities = [];
  const conn = new AcpSessionConnection({ agentConfig: { id: 'antigravity', name: 'Antigravity' } });
  conn.onActivity = (a) => activities.push(a);
  const turn = new AcpTurnExecution({ connection: conn });

  turn.handleEvent({ _tag: 'ThoughtDelta', text: '\n\n**Checking session logs**\n' });
  assert.equal(activities.at(-1).focus, 'Checking session logs');

  // Transient 502 retryable errors must NOT queue noisy failed tool calls
  turn.handleEvent({
    _tag: 'ToolCallUpdated',
    toolCall: {
      toolCallId: 'retry-1',
      kind: 'other',
      title: 'Encountered retryable error from model provider: Agent execution terminated due to error. ("Error 502, Message: Bad Gateway")',
      status: 'failed',
    },
  });
  turn.handleEvent({
    _tag: 'ToolCallUpdated',
    toolCall: {
      toolCallId: 'retry-2',
      kind: 'other',
      title: 'Encountered retryable error from model provider: Agent execution terminated due to error. ("Error 502, Message: Bad Gateway")',
      status: 'failed',
    },
  });
  assert.equal(turn.queue.items.filter((i) => i.type === 'tool-call').length, 0, 'retryable 502 must not emit tool-call rows');
  assert.equal(activities.at(-1).phase, 'retrying');
  assert.equal(activities.at(-1).retry.count, 2);
});


test('extractToolCallOutputText surfaces MCP errors, structured failure messages, and command outputs', () => {
  assert.equal(
    extractToolCallOutputText({
      data: { rawOutput: { content: [{ type: 'text', text: 'timeout_ms must be from 0 to 20000.' }], isError: true } },
    }),
    'timeout_ms must be from 0 to 20000.',
  );
  assert.equal(
    extractToolCallOutputText({
      data: { rawOutput: { structuredContent: { status: 'rejected', failure: { message: 'Permission settings rejected' } } } },
    }),
    'Permission settings rejected',
  );
  assert.equal(
    extractToolCallOutputText({
      data: { rawOutput: { combined_output: 'ok output', exit_code: 0 } },
    }),
    'ok output',
  );
  assert.equal(
    extractToolCallOutputText({
      data: { rawOutput: { stdout: 'out line', stderr: 'err line' } },
    }),
    'out line\nerr line',
  );
  assert.equal(
    extractToolCallOutputText({
      data: { item: { aggregatedOutput: 'normalized command output' } },
    }),
    'normalized command output',
  );
});

test('ACP turn idle watchdog cancels a hung turn instead of waiting forever', async () => {
  let cancelled = false;
  let closed = false;
  let failed = null;
  const connection = {
    agentConfig: { name: 'HungAgent', turnIdleTimeoutMs: 120 },
    api: {
      // Never resolves: simulates an agent that stops responding.
      makeDeferred: () => new Promise(() => {}),
      prompt: () => new Promise(() => {}),
      cancel: () => { cancelled = true; return Promise.resolve(); },
    },
    protocolVersion: 1,
    onTurnFailed: (_turn, error) => { failed = error; },
    onActivity: () => {},
    close: async () => { closed = true; },
  };
  const turn = new AcpTurnExecution({ connection, promptBlocks: [] });
  const promise = turn.beginPrompt();
  // Give the watchdog a couple of ticks beyond its 120ms idle window.
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(turn.promptDone, true, 'hung turn must be marked done by the watchdog');
  assert.equal(cancelled, true, 'watchdog must ask the remote agent to cancel');
  assert.ok(failed, 'watchdog must report the failure to the connection');
  assert.equal(failed.code, 'ACP_TURN_UNRESPONSIVE');
  assert.equal(connection.workQuarantined, true, 'watchdog must quarantine late provider events');
  assert.equal(closed, true, 'watchdog must close the unusable transport for restart');
  // The prompt promise itself never resolves here; do not await it.
  void promise.catch(() => {});
});

test('ACP foreground turns dispatch the prompt instead of waiting forever before output', async () => {
  let promptCalled = false;
  const connection = {
    agentConfig: { name: 'DispatchAgent', turnIdleTimeoutMs: 10_000 },
    api: {
      makeDeferred: async () => ({ dispatched: true }),
      prompt: async () => {
        promptCalled = true;
        return { stopReason: 'end_turn' };
      },
      cancel: async () => {},
    },
    protocolVersion: 1,
    onActivity: () => {},
    close: async () => {},
  };
  const turn = new AcpTurnExecution({ connection, promptBlocks: [{ type: 'text', text: 'hello' }] });
  await turn.beginPrompt();
  assert.equal(promptCalled, true, 'beginPrompt must call api.prompt');
  assert.equal(turn.promptDone, true);
});

test('ACP turn idle watchdog does not fire while the turn keeps reporting activity', async () => {
  let failed = null;
  const connection = {
    agentConfig: { name: 'BusyAgent', turnIdleTimeoutMs: 150 },
    api: {
      makeDeferred: () => new Promise(() => {}),
      prompt: () => new Promise(() => {}),
      cancel: () => Promise.resolve(),
    },
    protocolVersion: 1,
    onTurnFailed: (_turn, error) => { failed = error; },
    onActivity: () => {},
  };
  const turn = new AcpTurnExecution({ connection, promptBlocks: [] });
  void turn.beginPrompt();
  // Keep reporting progress faster than the idle timeout.
  const keepAlive = setInterval(() => turn.reportActivity(), 40);
  await new Promise((resolve) => setTimeout(resolve, 350));
  clearInterval(keepAlive);
  assert.equal(turn.promptDone, false, 'an active turn must not be cancelled by the watchdog');
  assert.equal(failed, null);
  turn.fail(new Error('test cleanup'));
});

test('ACP turn idle watchdog pauses while a native tool request remains pending', async () => {
  let failed = null;
  let closed = false;
  const connection = {
    agentConfig: { name: 'ToolAgent', turnIdleTimeoutMs: 120 },
    api: {
      makeDeferred: async () => ({}),
      prompt: () => new Promise(() => {}),
      cancel: () => Promise.resolve(),
    },
    protocolVersion: 1,
    onTurnFailed: (_turn, error) => { failed = error; },
    onActivity: () => {},
    close: async () => { closed = true; },
  };
  const turn = new AcpTurnExecution({ connection, promptBlocks: [] });
  turn.registerToolCall({
    toolCallId: 'native-tool',
    kind: 'execute',
    title: 'Long native command',
    status: 'in_progress',
  });
  void turn.beginPrompt();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(turn.promptDone, false, 'pending native work owns the inactivity window');
  assert.equal(failed, null);
  assert.equal(closed, false);
  turn.fail(new Error('test cleanup'));
});

test('ACP turn idle watchdog gives a permanently silent native tool finite recovery time', async () => {
  let failed = null;
  let closed = false;
  const connection = {
    agentConfig: { name: 'StuckToolAgent', turnIdleTimeoutMs: 80 },
    api: {
      makeDeferred: async () => ({}),
      prompt: () => new Promise(() => {}),
      cancel: () => Promise.resolve(),
    },
    protocolVersion: 1,
    onTurnFailed: (_turn, error) => { failed = error; },
    onActivity: () => {},
    close: async () => { closed = true; },
  };
  const turn = new AcpTurnExecution({ connection, promptBlocks: [] });
  turn.registerToolCall({
    toolCallId: 'stuck-tool',
    kind: 'execute',
    title: 'Stuck command',
    status: 'in_progress',
  });
  void turn.beginPrompt();
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(turn.promptDone, true);
  assert.equal(failed?.code, 'ACP_TURN_UNRESPONSIVE');
  assert.match(failed?.message || '', /native tool work/);
  assert.equal(connection.workQuarantined, true);
  assert.equal(closed, true);
});
