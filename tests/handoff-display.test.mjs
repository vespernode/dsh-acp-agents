import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { prepareConversationPrompt, recentConversationHandoff } from '../lib/prompt-context.js';
import { createAcpAgentsManager } from '../lib/index.js';
import { AcpSessionConnection } from '../lib/acp-session.js';
import { AcpTurnExecution } from '../lib/acp-turn.js';
import { saveAgentsConfig } from '../lib/presets.js';

function mountClient() {
  const source = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const slots = new Map();
  const definitions = new Map();
  const opened = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
    useId: () => 'handoff',
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  let loaded;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load({ factory }) {
      loaded = factory((name) => {
        if (name === 'react') return react;
        if (name === 'react-dom') return { createPortal: (tree) => tree };
        if (name === '@deepseek-ai/dsh-client-ui-primitives') {
          return { IconAgentPresetOutlineRegular: 'AgentIcon', StateDot: 'StateDot', IconChevronRightOutlineRegular: 'Chevron' };
        }
        throw new Error(name);
      });
    } } },
    document: { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} }, body: {} },
    setTimeout, clearTimeout, console,
  });
  const ctx = {
    effect() {},
    locale: { register: () => () => {}, bind: () => (key) => key },
    connection: { rpc: { call: async () => ({}) } },
    slots: {
      inject: (_name, fn) => fn(),
      entriesOfSlot: () => [],
      subscribe: () => () => {},
      register: (spec, component) => { slots.set(spec.key || spec.name, { spec, component }); return () => {}; },
    },
    uiConversation: { events: { register: (definition) => definitions.set(definition.kind, definition) } },
    uiWorkspace: { openSession: (input) => opened.push(input) },
    inject: (deps, fn) => { if (deps.includes('uiConversation')) fn(ctx); },
  };
  loaded.apply(ctx);
  return { slots, definitions, opened };
}

test('cross-agent handoff metadata matches the bounded prompt and identifies the last source', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'initial goal' },
    { id: 'a1', role: 'assistant', provider: 'acp:alpha', content: 'alpha result' },
    { id: 'u2', role: 'user', content: 'continue' },
  ];
  const prepared = prepareConversationPrompt(messages, {}, { providerId: 'acp:beta', maxContextChars: 100 });
  assert.equal(prepared.handoff.sourceProvider, 'acp:alpha');
  assert.equal(prepared.handoff.targetProvider, 'acp:beta');
  assert.ok(prepared.handoff.summary.length <= 100);
  assert.equal(prepared.prompt[0].text.split('\n\n').slice(1).join('\n\n'), prepared.handoff.summary);
  assert.equal(prepareConversationPrompt(messages, {}, { providerId: 'acp:alpha' }).handoff, undefined);
  assert.equal(prepareConversationPrompt(messages, {}, {}).handoff, undefined);
  const sourceOnly = [
    { id: 'u1', role: 'user', content: 'initial goal' },
    { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'acp:alpha' }, content: 'alpha result' },
    { id: 'u2', role: 'user', content: 'continue' },
  ];
  assert.equal(prepareConversationPrompt(sourceOnly, {}, { providerId: 'acp:beta' }).handoff.sourceProvider, 'acp:alpha');
  assert.equal(
    prepareConversationPrompt(messages, {}, { providerId: 'acp:beta', sourceProvider: 'deepseek' }).handoff.sourceProvider,
    'acp:alpha',
  );
  assert.equal(prepareConversationPrompt([{ id: 'u3', role: 'user', content: '/compact' }], {}, { providerId: 'acp:beta' }).handoff, undefined);
});

test('handoff events render source, target and summary', () => {
  const { slots, definitions } = mountClient();
  const definition = definitions.get('acp-context-handoff');
  const event = { type: 'acp-context-handoff', seq: 7, data: { sourceProvider: 'acp:alpha', targetProvider: 'acp:beta', summary: 'earlier work' } };
  const match = definition.match(event);
  assert.equal(match.id, '7');
  const state = definition.start({}, { event });
  const node = definition.buildViewNode({ key: 'k', id: match.id, state, start: { event, location: {} } });
  const row = slots.get('acp-context-handoff').component({ node, t: (key) => key });
  assert.equal(row.type, 'details');
  assert.deepEqual(Array.from(row.children[0].children), ['handoff.switch', ' · ', 'acp:alpha', ' → ', 'acp:beta']);
  assert.equal(row.children[1].children[0], 'earlier work');
});

test('delegation opens the intended child and renders recent context separately', () => {
  const { slots, opened } = mountClient();
  const slot = slots.get('acp-delegation');
  const injected = slot.spec.inject('parent-id');
  const render = (data) => slot.component({ node: { data }, ...injected, t: (key) => key });
  const row = render({ runId: 'run', childId: 'child', handoffContext: 'recent', handoffSummary: 'actual handoff', handoffSource: 'Source Agent', handoffTarget: 'Target Agent' });
  assert.equal(row.children[0].type, 'button');
  assert.ok(row.children[0].children.some((child) => child?.children?.includes('delegate.open')));
  row.children[0].props.onClick();
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ parentSessionId: 'parent-id', childSessionId: 'child', mode: 'continuable' }]);
  assert.equal(row.children[1].type, 'details');
  assert.deepEqual(Array.from(row.children[1].children[0].children), ['handoff.recent', ' · ', 'Source Agent', ' → ', 'Target Agent']);
  assert.equal(row.children[1].children[1].children[0], 'actual handoff');
  assert.equal(render({ runId: 'old', childId: 'child' }).children.length, 1);
  assert.equal(render({ runId: 'empty', childId: 'child', handoffContext: 'recent', handoffSummary: '' }).children[1].children[1].children[0], 'handoff.empty');
  assert.equal(render({ runId: 'partial', childId: 'child', handoffContext: 'recent' }).children[1].children[1].children[0], 'handoff.unavailable');
  assert.equal(render({ runId: 'missing-child' }).children[0].props.disabled, true);
});

test('foreground switch emits the actual prompt handoff from session history', async (t) => {
  const dir = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), '.handoff-switch-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([{ id: 'beta', name: 'Beta', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const events = [
    { type: 'user/message', data: { source: { kind: 'model-change', provider: 'acp:alpha' } } },
    { type: 'assistant/message', data: { message: { id: 'a1' } } },
    { type: 'user/message', data: { source: { kind: 'model-change', provider: 'acp:beta' } } },
  ];
  const agent = { id: 'session', options: { provider: 'acp:beta' }, session: {
    id: 'session', header: { cwd: dir }, snapshotEvents: () => events,
    append: (type, data, options) => events.push({ type, data, options }),
  } };
  const manager = createAcpAgentsManager({ agents: new Map([[agent.id, agent]]) }, { storeFile });
  let sentPrompt;
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    sentPrompt = this.promptBlocks;
    this.complete({ stopReason: 'end_turn' });
  });
  try {
    for await (const _chunk of manager.adapter.stream({
      provider: 'acp:beta', model: 'default', sessionId: agent.id,
      messages: [
        { id: 'u1', role: 'user', content: 'goal' },
        { id: 'a1', role: 'assistant', content: 'alpha work' },
        { id: 'u2', role: 'user', content: 'continue' },
      ],
      signal: new AbortController().signal,
    })) { }
    const handoffs = events.filter((event) => event.type === 'acp-context-handoff');
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].data.sourceProvider, 'acp:alpha');
    assert.equal(handoffs[0].data.targetProvider, 'acp:beta');
    assert.ok(sentPrompt.some((block) => block.text?.endsWith(handoffs[0].data.summary)));
    assert.equal(handoffs[0].options.ignorable, true);
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('foreground switch falls back to the previous assistant provider without a model-change event', async (t) => {
  const dir = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), '.handoff-fallback-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([{ id: 'beta', name: 'Beta', enabled: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const events = [
    { type: 'assistant/message', data: { message: { id: 'a1', source: { kind: 'model', provider: 'deepseek' } } } },
  ];
  const agent = { id: 'session', options: { provider: 'acp:beta' }, session: {
    id: 'session', header: { cwd: dir }, snapshotEvents: () => events,
    append: (type, data, options) => events.push({ type, data, options }),
  } };
  const manager = createAcpAgentsManager({ agents: new Map([[agent.id, agent]]) }, { storeFile });
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  t.mock.method(AcpTurnExecution.prototype, 'beginPrompt', function () {
    this.complete({ stopReason: 'end_turn' });
  });
  try {
    for await (const _chunk of manager.adapter.stream({
      provider: 'acp:beta', model: 'default', sessionId: agent.id,
      messages: [
        { id: 'u1', role: 'user', content: 'goal' },
        { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'deepseek' }, content: 'earlier work' },
        { id: 'u2', role: 'user', content: 'continue' },
      ],
      signal: new AbortController().signal,
    })) { }
    const handoffs = events.filter((event) => event.type === 'acp-context-handoff');
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].data.sourceProvider, 'deepseek');
    assert.equal(handoffs[0].data.targetProvider, 'acp:beta');
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recent delegation reuses its recorded handoff through the event and child prompt', async (t) => {
  const dir = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), '.handoff-delegation-'));
  const storeFile = path.join(dir, 'agents.json');
  saveAgentsConfig([{ id: 'reviewer', name: 'Reviewer', enabled: true, allowAsSubagent: true, command: process.execPath, models: [{ id: 'default' }] }], storeFile);
  const events = [{ type: 'user/message', data: { message: { role: 'user', content: 'earlier request' } } }];
  const parent = { id: 'parent', options: { provider: 'acp:alpha' }, status: 'idle', followup() {}, session: {
    header: { cwd: dir }, snapshotEvents: () => events,
    append: (type, data) => events.push({ type, data, seq: events.length }),
  } };
  const expected = recentConversationHandoff(parent.session);
  let request;
  const subagents = {
    getProvider: () => ({}), resolveMaxDepth: () => 2,
    startActivation: async (input) => { request = input; return { childId: input.childId, result: Promise.resolve({ output: [], stopReason: 'completed' }) }; },
  };
  const manager = createAcpAgentsManager({ subagents }, { storeFile });
  t.mock.method(AcpSessionConnection.prototype, 'ensureReady', async function () {
    this.api = { getConfigOptions: async () => [], setSessionModel: async () => {} };
  });
  try {
    const child = await manager.delegate({ agent: 'reviewer', prompt: 'review', handoff_context: 'recent' }, parent, new AbortController().signal);
    await child.result;
    const start = events.find((event) => event.type === 'acp-delegation/start');
    const end = events.find((event) => event.type === 'acp-delegation/end');
    assert.equal(start.data.handoffContext, 'recent');
    assert.equal(start.data.handoffSummary, expected);
    assert.equal(start.data.handoffSource, 'acp:alpha');
    assert.equal(start.data.handoffTarget, 'Reviewer');
    assert.equal(end.data.handoffSummary, expected);
    assert.equal(request.prompt[0].text, expected + "\n\nTask:\nreview");
    const recovered = await manager.handleRpc('delegation-status', { parentSessionId: 'parent', childId: start.data.childId, runId: start.data.runId });
    assert.equal(recovered.handoffSummary, expected);
    assert.equal(recovered.handoffSource, 'acp:alpha');
    assert.equal(recovered.handoffTarget, 'Reviewer');
    const { slots, definitions } = mountClient();
    const definition = definitions.get('acp-delegation');
    const state = definition.start({}, { event: start });
    const updated = definition.update({ state }, { event: end });
    const node = definition.buildViewNode({ key: 'k', id: start.data.runId, state: updated, start: { event: start, location: {} } });
    const row = slots.get('acp-delegation').component({ node, openChild() {}, t: (key) => key });
    assert.equal(row.children[1].children[1].children[0], expected);
    assert.deepEqual(Array.from(row.children[1].children[0].children).slice(2), ['acp:alpha', ' → ', 'Reviewer']);
  } finally {
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
