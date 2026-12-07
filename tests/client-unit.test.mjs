import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  sanitizeAgentId,
  deriveUniqueAgentId,
  resolveProviderIconKey,
  safeHttpsIconUrl,
  copyTextToClipboard,
  parseModelDisplay,
  shortEffortLabel,
  shouldShowModelSubId,
  acpModelReasoning,
  editableModelOptions,
} from '../client-src/utils.js';
import {
  buildPickerCatalog,
  handlePickerKeyDown,
  computeMenuPos,
  resolveOverlayTopMargin,
  isOptionControlTarget,
} from '../client-src/picker-data.js';
import { PICKER_CSS } from '../client-src/styles-picker.js';
import { SETTINGS_CSS } from '../client-src/styles-settings.js';
import { DELEGATION_CSS } from '../client-src/styles-delegation.js';
import { injectCss } from '../client-src/styles.js';

const bundleSource = fs.readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

function mountClientBundle({ states = [], effects = [] } = {}) {
  let loaded;
  let stateCursor = 0;
  const h = (type, props, ...children) => {
    const resolved = children.length > 0
      ? children
      : props?.children !== undefined
        ? (Array.isArray(props.children) ? props.children : [props.children])
        : [];
    return {
      type,
      props: resolved.length > 0 ? { ...(props || {}), children: resolved } : (props || {}),
      children: resolved,
    };
  };
  const react = {
    createElement: h,
    Fragment: 'Fragment',
    useState(initial) {
      const idx = stateCursor++;
      const val = idx < states.length ? states[idx] : (typeof initial === 'function' ? initial() : initial);
      return [val, (next) => { states[idx] = typeof next === 'function' ? next(states[idx]) : next; }];
    },
    useEffect(fn) { effects.push(fn); },
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
    useId: () => 'unit-id',
    useSyncExternalStore: (_sub, snap) => snap(),
  };
  const primitives = {
    Button: 'HostButton',
    Input: 'HostInput',
    MenuSurface: 'MenuSurface',
    Toast: 'Toast',
    Modal: 'Modal',
    StateDot: 'StateDot',
    Switch: 'HostSwitch',
    IconCloseFillRegular: 'IconClose',
    IconWarningOutlineRegular: 'IconWarn',
    IconCheckOutlineRegular: 'IconCheck',
    IconChevronDownOutlineRegular: 'IconDown',
    IconChevronRightOutlineRegular: 'IconRight',
    IconAgentPresetOutlineRegular: 'IconAgent',
    IconSettingsOutlineRegular: 'IconSettings',
    IconPlusOutlineRegular: 'IconPlus',
    IconRefreshOutlineRegular: 'IconRefresh',
    IconTrashOutlineRegular: 'IconTrash',
  };
  const styleNodes = [];
  const doc = {
    getElementById: (id) => styleNodes.find((n) => n.id === id) || null,
    createElement: (tag) => {
      const node = { tag, id: '', textContent: '', remove() { const i = styleNodes.indexOf(node); if (i >= 0) styleNodes.splice(i, 1); } };
      return node;
    },
    head: { appendChild: (n) => styleNodes.push(n) },
    body: {},
  };
  vm.runInNewContext(bundleSource, {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loaded = factory((name) => {
            if (name === 'react') return react;
            if (name === 'react-dom') return { createPortal: (tree) => tree };
            if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
            throw new Error(`Unexpected require ${name}`);
          });
        },
      },
    },
    document: doc,
    setTimeout,
    clearTimeout,
    console,
  });

  const registered = new Map();
  const effectCleanups = [];
  const ctx = {
    effect: (fn) => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c); },
    locale: { register: () => () => {}, bind: () => (key) => key },
    connection: { rpc: { call: async () => ({}) } },
    slots: {
      inject: (_name, fn) => fn(),
      entriesOfSlot: () => [],
      getVersion: () => 0,
      subscribe: () => () => {},
      register: (spec, component) => {
        registered.set(spec.name, { spec, component });
        return () => registered.delete(spec.name);
      },
    },
    modelDirectories: { directoryFor: () => ({ store: {}, load: async () => {}, select: async () => ({}) }) },
    sessions: { subagentAddress: () => undefined },
    uiConversation: { events: { register() {} } },
    uiWorkspace: { openSession() {} },
    inject: (_deps, fn) => fn({ ...ctx }),
  };
  loaded.apply(ctx);
  return {
    registered,
    styleNodes,
    effectCleanups,
    resetCursor() { stateCursor = 0; },
  };
}

function collectNodes(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(collectNodes);
  return [tree, ...collectNodes(tree.children)];
}

function expandTree(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expandTree);
  if (typeof node.type === 'function') return expandTree(node.type(node.props));
  return { ...node, children: expandTree(node.children) };
}

test('sanitizeAgentId and deriveUniqueAgentId handle pure Chinese names, duplicates, and 48-char cap', () => {
  assert.equal(sanitizeAgentId('我的智能体'), '');
  assert.equal(sanitizeAgentId('---Claude Code---'), 'claude-code');
  assert.equal(sanitizeAgentId('a'.repeat(80)).length, 48);

  const existing = new Set(['claude-code', 'claude-code-2']);
  assert.equal(deriveUniqueAgentId('Claude Code', existing), 'claude-code-3');
  const cnId = deriveUniqueAgentId('我的智能体', existing, 'custom');
  assert.match(cnId, /^custom-\d+$/);
  assert.ok(!existing.has(cnId));
});

test('safeHttpsIconUrl allows only https URLs and copyTextToClipboard throws when clipboard APIs are unavailable', async () => {
  assert.equal(safeHttpsIconUrl('https://cdn.example.com/icon.svg'), 'https://cdn.example.com/icon.svg');
  for (const bad of ['', 'http://example.com/a.svg', 'javascript:alert(1)', 'file:///etc/passwd', 'data:image/svg+xml,<svg/>']) {
    assert.equal(safeHttpsIconUrl(bad), null, `must reject ${bad}`);
  }
  await assert.rejects(copyTextToClipboard('https://example.com/auth'), /Clipboard|unavailable/i);
  await assert.rejects(copyTextToClipboard(''), /Nothing to copy/i);
});

test('parseModelDisplay and shortEffortLabel simplify route prefixes and long effort names cleanly', () => {
  assert.deepEqual(parseModelDisplay('https-gogo-aiqingxiang-xyz-v1/gpt-6.2-sol'), {
    title: 'gpt-6.2-sol',
    route: 'gogo-v1',
    full: 'https-gogo-aiqingxiang-xyz-v1/gpt-6.2-sol',
  });
  assert.deepEqual(parseModelDisplay('ai-apizn-com/gpt-6.2-sol'), {
    title: 'gpt-6.2-sol',
    route: 'apizn',
    full: 'ai-apizn-com/gpt-6.2-sol',
  });
  assert.deepEqual(parseModelDisplay('devin/swe-2-1'), {
    title: 'swe-2-1',
    route: 'devin',
    full: 'devin/swe-2-1',
  });
  assert.deepEqual(parseModelDisplay('claude-sonnet-4-6'), {
    title: 'claude-sonnet-4-6',
    route: null,
    full: 'claude-sonnet-4-6',
  });

  assert.equal(shortEffortLabel({ effort: undefined, label: '默认' }, '默', 6), '默');
  assert.equal(shortEffortLabel({ effort: 'low', label: 'Low' }, '默', 6), 'L');
  assert.equal(shortEffortLabel({ effort: 'medium', label: 'Medium' }, '默', 6), 'M');
  assert.equal(shortEffortLabel({ effort: 'high', label: 'High' }, '默', 6), 'H');
  assert.equal(shortEffortLabel({ effort: 'xhigh', label: 'Extra High' }, '默', 6), 'xH');
  assert.equal(shortEffortLabel({ effort: 'max', label: 'Max' }, '默', 6), 'Max');
  assert.equal(shortEffortLabel({ effort: 'on', label: 'On (default)' }, '默', 1), 'On (default)');
});

test('handlePickerKeyDown lets ArrowLeft/Home/End edit non-empty search text and routes empty/pos-0 ArrowLeft, Shift+Tab, and Escape detail back', () => {
  let tabFocused = 0;
  let searchFocused = 0;
  let highlighted = 2;
  let closed = 0;
  let exitedDetail = 0;
  const tabBtn = { focus: () => { tabFocused += 1; }, click() {}, closest: (sel) => (sel === '.dsh-acp-ms-tab' ? tabBtn : null) };
  const tabBtn2 = { focus: () => { tabFocused += 1; }, click() {}, closest: (sel) => (sel === '.dsh-acp-ms-tab' ? tabBtn2 : null) };
  const searchEl = {
    value: 'claude',
    selectionStart: 3,
    selectionEnd: 3,
    closest: () => null,
    focus() { searchFocused += 1; },
  };
  const menuEl = {
    querySelectorAll: (sel) => (sel === '.dsh-acp-ms-tab' ? [tabBtn, tabBtn2] : []),
    querySelector: (sel) => (sel.includes('.dsh-acp-ms-tab') ? tabBtn : null),
  };
  const makeEvent = (key, extra = {}) => {
    let prevented = false;
    return {
      key,
      target: searchEl,
      nativeEvent: { isComposing: false },
      preventDefault: () => { prevented = true; },
      get prevented() { return prevented; },
      ...extra,
    };
  };
  const deps = {
    open: true,
    close() { closed += 1; },
    detailPane: null,
    exitDetail() { exitedDetail += 1; },
    searchEl,
    menuEl,
    busy: false,
    visibleModels: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    activeModelIndex: 1,
    setHighlightedIndex: (v) => { highlighted = v; },
    chooseModel() {},
    filterTabs: [],
    effectiveActiveTab: 'builtin',
    setActiveTab() {},
  };

  // Caret in middle of search query: ArrowLeft/Home/End must NOT be intercepted
  for (const key of ['ArrowLeft', 'Home', 'End']) {
    const ev = makeEvent(key);
    handlePickerKeyDown(ev, deps);
    assert.equal(ev.prevented, false, `${key} inside non-empty search must not be hijacked`);
  }
  assert.equal(tabFocused, 0);
  assert.equal(highlighted, 2);

  // Caret at 0 with Shift+Tab or empty search with ArrowLeft jumps focus to horizontal Agent tab
  searchEl.value = '';
  searchEl.selectionStart = 0;
  searchEl.selectionEnd = 0;
  const leftEmpty = makeEvent('ArrowLeft');
  handlePickerKeyDown(leftEmpty, deps);
  assert.equal(leftEmpty.prevented, true);
  assert.equal(tabFocused, 1);

  searchEl.value = 'claude';
  searchEl.selectionStart = 3;
  searchEl.selectionEnd = 3;
  const shiftTab = makeEvent('Tab', { shiftKey: true });
  handlePickerKeyDown(shiftTab, deps);
  assert.equal(shiftTab.prevented, true);
  assert.equal(tabFocused, 2);

  // ArrowRight on vertical sidebar tab returns focus to search box, and ArrowDown cycles tabs
  const rightFromTab = makeEvent('ArrowRight', { target: tabBtn });
  handlePickerKeyDown(rightFromTab, deps);
  assert.equal(rightFromTab.prevented, true);
  assert.equal(searchFocused, 1);

  const downFromTab = makeEvent('ArrowDown', { target: tabBtn });
  handlePickerKeyDown(downFromTab, deps);
  assert.equal(downFromTab.prevented, true);
  assert.equal(tabFocused, 3);

  // Escape leaves detailPane before closing picker
  const escDetail = makeEvent('Escape');
  handlePickerKeyDown(escDetail, { ...deps, detailPane: { key: 'agent-team', title: 'Team' } });
  assert.equal(escDetail.prevented, true);
  assert.equal(exitedDetail, 1);
  assert.equal(closed, 0);
});

test('computeMenuPos anchors upward with dynamic maxHeight above trigger and falls back below when needed', () => {
  const prevWin = globalThis.window;
  globalThis.window = { innerWidth: 320, innerHeight: 400 };
  try {
    const pos = computeMenuPos(
      { getBoundingClientRect: () => ({ left: 20, right: 120, top: 30, bottom: 60 }) },
      { offsetWidth: 640, offsetHeight: 500 },
    );
    assert.ok(pos.left >= 0, `left must not be negative: ${pos.left}`);
    assert.equal(pos.top, 68, 'narrow viewport near top flips below trigger');
    assert.equal(pos.bottom, undefined);
    assert.equal(pos.maxHeight, 320);

    const posAboveSmall = computeMenuPos(
      { getBoundingClientRect: () => ({ left: 20, right: 120, top: 320, bottom: 350 }) },
      { offsetWidth: 280, offsetHeight: 200 },
    );
    assert.equal(posAboveSmall.bottom, 88);
    assert.equal(posAboveSmall.top, undefined);
    assert.equal(posAboveSmall.maxHeight, 300);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('computeMenuPos and PICKER_CSS respect --dsh-frame-overlay-top and never extend down over mid-viewport triggers', () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  let cssVars = { '--dsh-frame-overlay-top': '68px', '--dsh-frame-top-clearance': '48px' };
  let fullscreen = false;
  globalThis.window = { innerWidth: 1441, innerHeight: 912 };
  globalThis.document = {
    documentElement: {
      hasAttribute: (attr) => attr === 'data-fullscreen' && fullscreen,
    },
  };
  globalThis.getComputedStyle = () => ({
    getPropertyValue: (name) => cssVars[name] ?? '',
  });
  try {
    // Mid-viewport trigger (e.g. New Session welcome screen): available above is 460 - 8 - 68 = 384px.
    // Anchoring via bottom + maxHeight prevents a tall tab switch (e.g. Antigravity) from extending
    // downward over the trigger button.
    const pos = computeMenuPos(
      { getBoundingClientRect: () => ({ left: 809, right: 980, top: 460, bottom: 488 }) },
      { offsetWidth: 448, offsetHeight: 480 },
    );
    assert.equal(pos.left, 809);
    assert.equal(pos.top, undefined);
    assert.equal(pos.bottom, 460); // innerHeight (912) - rect.top (460) + 8 = 460 -> menu bottom = 452
    assert.equal(pos.maxHeight, 384); // keeps top >= 68px and bottom === rect.top - 8

    // When trigger sits lower, full 480px height fits cleanly above trigger.
    const posLower = computeMenuPos(
      { getBoundingClientRect: () => ({ left: 809, right: 980, top: 820, bottom: 848 }) },
      { offsetWidth: 448, offsetHeight: 480 },
    );
    assert.equal(posLower.bottom, 100);
    assert.equal(posLower.maxHeight, 480);

    // Fallback when --dsh-frame-overlay-top is an unresolved calc() and --dsh-frame-top-clearance is 48px.
    cssVars = { '--dsh-frame-overlay-top': '', '--dsh-frame-top-clearance': '48px' };
    assert.equal(resolveOverlayTopMargin(12), 68);
    const posFallback = computeMenuPos(
      { getBoundingClientRect: () => ({ left: 640, right: 800, top: 500, bottom: 528 }) },
      { offsetWidth: 448, offsetHeight: 480 },
    );
    assert.equal(posFallback.bottom, 420);
    assert.equal(posFallback.maxHeight, 424);

    // Fullscreen collapses titlebar clearance to 20px inset.
    fullscreen = true;
    cssVars = { '--dsh-frame-overlay-top': '20px', '--dsh-frame-top-clearance': '48px' };
    assert.equal(resolveOverlayTopMargin(12), 20);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = prevGetComputedStyle;
  }

  assert.match(
    PICKER_CSS,
    /max-height:\s*min\(480px,\s*calc\(100vh - 12px - max\(12px, var\(--dsh-frame-overlay-top, 12px\)\)\)\);/,
  );
  assert.match(
    PICKER_CSS,
    /max-height:\s*min\(480px,\s*calc\(100dvh - 12px - max\(12px, var\(--dsh-frame-overlay-top, 12px\)\)\)\);/,
  );
  assert.match(
    PICKER_CSS,
    /height:\s*min\(620px,\s*calc\(100vh - 12px - max\(12px, var\(--dsh-frame-overlay-top, 12px\)\)\)\);/,
  );
  assert.match(
    PICKER_CSS,
    /height:\s*min\(620px,\s*calc\(100dvh - 12px - max\(12px, var\(--dsh-frame-overlay-top, 12px\)\)\)\);/,
  );
  assert.doesNotMatch(PICKER_CSS, /calc\(100vh - 24px\)/);
});

test('injectCss reference-counts and removes injected <style> node on final dispose', () => {
  const prevDoc = globalThis.document;
  const nodes = [];
  globalThis.document = {
    getElementById: (id) => nodes.find((n) => n.id === id) || null,
    createElement: () => {
      const n = { id: '', textContent: '', remove() { const i = nodes.indexOf(n); if (i >= 0) nodes.splice(i, 1); } };
      return n;
    },
    head: { appendChild: (n) => nodes.push(n) },
  };
  try {
    const d1 = injectCss();
    const d2 = injectCss();
    assert.equal(nodes.length, 1);
    d1();
    assert.equal(nodes.length, 1, 'style stays mounted while second holder is active');
    d2();
    assert.equal(nodes.length, 0, 'style is removed once last holder disposes');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('DelegationRow handles missing fields without throwing and AgentSessionOptions skips RPC when sessionId is empty', async () => {
  const effects = [];
  const mounted = mountClientBundle({ effects });
  assert.equal(mounted.styleNodes.length, 1);

  // DelegationRow null-safety for legacy/partial event payloads
  const DelegationRow = mounted.registered.get('conversation.chat.node').component;
  mounted.resetCursor();
  const row = DelegationRow({
    node: { data: { childId: 'c1', runId: 'r1', pendingInteraction: { kind: 'custom_unknown' } } },
    openChild() {},
    t: (k) => k,
  });
  assert.equal(row.props['data-status'], 'running');
  assert.doesNotMatch(JSON.stringify(row), /NaN/);

  // AgentSessionOptions skips session/options RPC when sessionId is empty (pre-first-message)
  const AgentSessionOptions = mounted.registered.get('conversation.input.model.options').component;
  const rpcCalls = [];
  const failures = [];
  effects.length = 0;
  mounted.resetCursor();
  AgentSessionOptions({
    sessionId: '',
    directory: { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'acp:codex', model: 'gpt-5' } }) },
    rpc: async (m, p) => { rpcCalls.push([m, p]); return {}; },
    t: (k) => k,
    locked: false,
    dismiss() {},
    openAgentSettings: () => true,
    reportFailure: (msg) => failures.push(msg),
  });
  for (const eff of effects.splice(0)) eff();
  assert.equal(rpcCalls.length, 0, 'empty sessionId must not call session/options');
  assert.equal(failures.length, 0);

  // Dispose removes injected styles cleanly
  for (const cleanup of mounted.effectCleanups.reverse()) cleanup();
  assert.equal(mounted.styleNodes.length, 0);
});

test('AgentModelSelect retry preserves reasoningEffort on same-model effort failure', async () => {
  const submitted = [];
  const current = { provider: 'acp:codex', model: 'gpt-5', reasoningEffort: 'low' };
  const dir = { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', current, groups: [], failures: [], pending: null }) };
  // Verify the inner component preserves Toast retry action when failedAction has reasoningEffort
  const states = [
    false, // open
    'builtin', // activeTab
    [], // acpCatalog
    '', // query
    null, // highlightedIndex
    null, // stagedModel
    false, // selectionFocus
    { seq: 1, text: 'failed', catalog: false }, // toast
    { selection: { provider: 'acp:codex', model: 'gpt-5', reasoningEffort: 'high' }, category: { id: 'acp:codex', isExternal: true, enabled: true } }, // failedAction
  ];
  const mounted = mountClientBundle({ states });
  const wrapped = mounted.registered.get('conversation.input.model').component({
    sessionId: 's1',
    available: true,
    directory: dir,
    load: async () => {},
    select: async (sel) => { submitted.push(sel); return { ok: true }; },
    rpc: async () => ({ agents: [] }),
    openAgentSettings: () => true,
    t: (k) => k,
    renderHostOptions: () => [],
  });
  mounted.resetCursor();
  const tree = wrapped.type(wrapped.props);
  const toastNode = collectNodes(tree).find((n) => n.type === 'Toast');
  assert.ok(toastNode, 'Toast should render when toast state is set');
  const retryBtn = toastNode.props.actions.find((a) => a.label === 'action.retry');
  assert.ok(retryBtn, 'Toast should expose retry action');
  await retryBtn.onClick();
  assert.equal(submitted.length, 1, 'retrying same-model reasoning effort must not early-return');
  assert.deepEqual(submitted[0], { provider: 'acp:codex', model: 'gpt-5', reasoningEffort: 'high' });
});

test('AgentsSettingsSection gates allowAsSubagent toggle on enabled and persists via agent/save', async () => {
  const rpcCalls = [];
  const catalog = {
    agents: [
      { id: 'codex', name: 'Codex', enabled: false, allowAsSubagent: false, binaryFound: true, models: [], account: {} },
      { id: 'claude-code', name: 'Claude Code', enabled: true, allowAsSubagent: true, binaryFound: true, models: [], account: {} },
    ],
  };
  const statesDisabled = [catalog, 'codex', false];
  const mountedDisabled = mountClientBundle({ states: statesDisabled });
  const settingsSlot = mountedDisabled.registered.get('settings.section');
  const treeDisabled = expandTree(settingsSlot.component({
    rpc: async (m, p) => { rpcCalls.push([m, p]); return catalog; },
    t: (k) => k,
  }));
  const nodesDisabled = collectNodes(treeDisabled);
  const subagentSwitchDisabled = nodesDisabled.find((n) => n.type === 'HostSwitch' && n.props['aria-label'] === 'subagent.label');
  assert.ok(subagentSwitchDisabled, 'overview card must render subagent switch');
  assert.equal(subagentSwitchDisabled.props.disabled, true);
  assert.equal(subagentSwitchDisabled.props.checked, false);

  const statesEnabled = [
    {
      agents: [
        { id: 'codex', name: 'Codex', enabled: true, allowAsSubagent: false, binaryFound: true, models: [], account: {} },
        { id: 'claude-code', name: 'Claude Code', enabled: true, allowAsSubagent: true, binaryFound: true, models: [], account: {} },
      ],
    },
    'codex',
    false,
  ];
  const mountedEnabled = mountClientBundle({ states: statesEnabled });
  const treeEnabled = expandTree(mountedEnabled.registered.get('settings.section').component({
    rpc: async (m, p) => { rpcCalls.push([m, p]); return statesEnabled[0]; },
    t: (k) => k,
  }));
  const nodesEnabled = collectNodes(treeEnabled);
  assert.ok(
    nodesEnabled.some((n) => n.props?.className === 'dsh-acp-rail-sub' && JSON.stringify(n.children).includes('subagent.badge')),
    'enabled subagent must display subagent badge in rail summary',
  );
  const subagentSwitchEnabled = nodesEnabled.find((n) => n.type === 'HostSwitch' && n.props['aria-label'] === 'subagent.label');
  assert.equal(subagentSwitchEnabled.props.disabled, false);
  assert.equal(subagentSwitchEnabled.props.checked, false);
  await subagentSwitchEnabled.props.onChange(true);
  assert.deepEqual(JSON.parse(JSON.stringify(rpcCalls)), [['agent/save', { agent: { id: 'codex', allowAsSubagent: true } }]]);
});

test('AgentModelSelect stages a model with reasoning efforts (keeps menu open to pick a level), submits on effort pick, and closes immediately for re-select/keyboard', async () => {
  const dir = {
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: 'ready',
      current: { provider: 'builtin', model: 'auto/gpt-6.2-sol', reasoningEffort: 'high' },
      groups: [
        {
          id: 'builtin',
          name: 'magpie',
          models: [
            {
              id: 'auto/gpt-6.2-sol',
              name: 'auto/gpt-6.2-sol',
              reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
            },
            {
              id: 'devin/swe-2-1',
              name: 'devin/swe-2-1',
              reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
            },
          ],
        },
      ],
      failures: [],
      pending: null,
    }),
  };

  function makeOpenHarness(highlightedIndex = null) {
    const submitted = [];
    const states = [
      true, // 0: open
      'builtin', // 1: activeTab
      [], // 2: acpCatalog
      '', // 3: query
      highlightedIndex, // 4: highlightedIndex
      null, // 5: stagedModel
      false, // 6: selectionFocus
      null, // 7: toast
      null, // 8: failedAction
      null, // 9: optionState
      null, // 10: savingOption
      null, // 11: menuPos
      null, // 12: detailPane
    ];
    const mounted = mountClientBundle({ states });
    const selector = mounted.registered.get('conversation.input.model').component;
    const wrapped = selector({
      sessionId: 's1',
      available: true,
      directory: dir,
      load: async () => {},
      select: async (sel) => { submitted.push(sel); return { ok: true }; },
      rpc: async () => ({ agents: [] }),
      openAgentSettings: () => true,
      t: (k) => k,
      renderHostOptions: () => [],
    });
    mounted.resetCursor();
    const tree = wrapped.type(wrapped.props);
    const rerender = () => {
      mounted.resetCursor();
      return wrapped.type(wrapped.props);
    };
    return { tree, states, submitted, rerender };
  }

  // 1. Mouse-clicking another model that has reasoning efforts STAGES it:
  //    the menu stays open and highlights that model so its efforts appear in
  //    the right panel, without submitting yet.
  {
    const { tree, states, submitted } = makeOpenHarness();
    const devinBtn = collectNodes(tree).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'devin/swe-2-1');
    assert.ok(devinBtn);
    await devinBtn.props.onClick();
    assert.equal(submitted.length, 0, 'clicking a model with efforts must not submit immediately');
    assert.equal(states[0], true, 'clicking a model with efforts must keep the menu open');
    assert.equal(states[4], 1, 'staging must highlight the clicked model');
  }

  // 1b. After staging, picking a reasoning level submits model+effort and closes.
  {
    const { tree, states, submitted, rerender } = makeOpenHarness();
    const devinBtn = collectNodes(tree).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'devin/swe-2-1');
    await devinBtn.props.onClick();
    const tree2 = rerender();
    const maxBtn = collectNodes(tree2).find((n) => n.props?.className === 'dsh-acp-ms-effort-btn' && n.props?.['aria-label'] === 'swe-2-1 Max');
    assert.ok(maxBtn, 'right-side effort button must render for the staged model');
    await maxBtn.props.onClick({ stopPropagation() {} });
    assert.equal(submitted.length, 1);
    assert.deepEqual({ ...submitted[0] }, { provider: 'builtin', model: 'devin/swe-2-1', reasoningEffort: 'max' });
    assert.equal(states[0], false, 'picking a reasoning level must auto-close');
  }

  // 2. Clicking current model still auto-closes without re-submitting
  {
    const { tree, states, submitted } = makeOpenHarness();
    const autoBtn = collectNodes(tree).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'auto/gpt-6.2-sol');
    await autoBtn.props.onClick();
    assert.equal(submitted.length, 0);
    assert.equal(states[0], false, 'clicking already-selected model must auto-close');
  }

  // 3. Clicking a side effort option on a highlighted model sets both model + effort & closes
  {
    const { tree, states, submitted } = makeOpenHarness(1);
    const maxBtn = collectNodes(tree).find((n) => n.props?.className === 'dsh-acp-ms-effort-btn' && n.props?.['aria-label'] === 'swe-2-1 Max');
    assert.ok(maxBtn, 'right-side effort button must be rendered for highlighted model with reasoning');
    await maxBtn.props.onClick({ stopPropagation() {} });
    assert.equal(submitted.length, 1);
    assert.deepEqual({ ...submitted[0] }, { provider: 'builtin', model: 'devin/swe-2-1', reasoningEffort: 'max' });
    assert.equal(states[0], false, 'clicking side effort button must auto-close');
  }

  // 1c. Second click on the already-staged model submits and closes immediately
  {
    const { tree, states, submitted, rerender } = makeOpenHarness();
    const devinBtn = collectNodes(tree).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'devin/swe-2-1');
    await devinBtn.props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(states[5])), { provider: 'builtin', model: 'devin/swe-2-1' });
    const tree2 = rerender();
    const devinBtn2 = collectNodes(tree2).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'devin/swe-2-1');
    await devinBtn2.props.onClick();
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].model, 'devin/swe-2-1');
    assert.equal(states[5], null);
    assert.equal(states[0], false);
  }

  // 1d. ArrowDown/ArrowUp/Home/End after staging clears stagedModel and moves highlight
  {
    const { tree, states, rerender } = makeOpenHarness();
    const devinBtn = collectNodes(tree).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'devin/swe-2-1');
    await devinBtn.props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(states[5])), { provider: 'builtin', model: 'devin/swe-2-1' });
    const tree2 = rerender();
    let prevented = false;
    tree2.props.onKeyDown({
      key: 'ArrowDown',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      target: { closest: () => null },
      preventDefault: () => { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(states[5], null, 'ArrowDown must clear stagedModel');
    assert.equal(states[4], 0, 'ArrowDown from staged index 1 wraps to index 0');
    const tree3 = rerender();
    const rows = collectNodes(tree3).filter((n) => n.props?.className === 'dsh-acp-ms-option');
    assert.equal(rows[0].props['data-active'], 'true');
    assert.equal(rows[1].props['data-staged'], undefined);
  }

  // 1e. Toggling favorite on a staged model re-sorts rows without shifting the staged selection
  {
    const { tree, states, rerender } = makeOpenHarness();
    const devinBtn = collectNodes(tree).find((n) => n.props?.role === 'menuitemradio' && n.props?.title === 'devin/swe-2-1');
    await devinBtn.props.onClick();
    const tree2 = rerender();
    const rowsBefore = collectNodes(tree2).filter((n) => n.props?.className === 'dsh-acp-ms-option');
    assert.equal(rowsBefore[1].props['data-staged'], 'true');
    const devinFavBtn = collectNodes(rowsBefore[1]).find((n) => n.props?.className === 'dsh-acp-ms-fav-btn');
    devinFavBtn.props.onClick({ stopPropagation() {} });
    const tree3 = rerender();
    const rowsAfter = collectNodes(tree3).filter((n) => n.props?.className === 'dsh-acp-ms-option');
    assert.equal(rowsAfter[0].props['data-staged'], 'true', 'stagedModel must follow devin/swe-2-1 after favorite re-sort to index 0');
    assert.equal(rowsAfter[0].props['data-active'], 'true');
    assert.equal(rowsAfter[1].props['data-staged'], undefined);
    const effortBtn = collectNodes(tree3).find((n) => n.props?.className === 'dsh-acp-ms-effort-btn' && n.props?.['aria-label'] === 'swe-2-1 Max');
    assert.ok(effortBtn, 'right-side effort panel must still show devin/swe-2-1 after re-sort');
  }

  // 4. Keyboard Ctrl+2 / Enter submits & closes
  {
    const { tree, states, submitted } = makeOpenHarness();
    let prevented = false;
    tree.props.onKeyDown({
      key: '2',
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      target: { closest: () => null },
      preventDefault: () => { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(submitted.length, 1);
    assert.equal(states[0], false, 'Ctrl+digit shortcut must auto-close');
  }
});

test('AgentModelSelect ignores a staged model that no longer exists after catalog filtering', () => {
  const states = [
    true, // open
    'builtin', // activeTab
    [], // acpCatalog
    '', // query
    null, // highlightedIndex
    { provider: 'builtin', model: 'missing-model' }, // stale stagedModel
    false, // selectionFocus
    null, // toast
    null, // failedAction
    null, // optionState
    null, // savingOption
    null, // menuPos
    null, // detailPane
  ];
  const mounted = mountClientBundle({ states });
  const selector = mounted.registered.get('conversation.input.model').component;
  const wrapped = selector({
    sessionId: 's1',
    available: true,
    directory: {
      subscribe: () => () => {},
      getSnapshot: () => ({
        status: 'ready',
        current: { provider: 'builtin', model: 'first' },
        groups: [{
          id: 'builtin',
          name: 'Builtin',
          models: [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
        }],
        failures: [],
        pending: null,
      }),
    },
    load: async () => {},
    select: async () => ({ ok: true }),
    rpc: async () => ({ agents: [] }),
    openAgentSettings: () => true,
    t: (key) => key,
    renderHostOptions: () => [],
  });
  mounted.resetCursor();
  const tree = expandTree(wrapped.type(wrapped.props));
  const secondRow = collectNodes(tree).find(
    (node) => node.props?.className === 'dsh-acp-ms-option' && JSON.stringify(node).includes('Second'),
  );
  assert.ok(secondRow, 'second model row must render');
  assert.equal(typeof secondRow.props.onMouseMove, 'function', 'stale pin must not freeze hover preview');
});

test('shouldShowModelSubId suppresses slugified duplicate IDs in picker rows while keeping distinct aliases/ids', () => {
  assert.equal(shouldShowModelSubId('Gemini 4 Argon (High)', 'gemini-4-argon-high'), false);
  assert.equal(shouldShowModelSubId('Gemini 3.8 Flash (High)', 'gemini-3.8-flash-high'), false);
  assert.equal(shouldShowModelSubId('Claude Sonnet 4.6', 'claude-sonnet-4-6'), false);
  assert.equal(shouldShowModelSubId('SWE-1.6', 'swe-1-6'), false);
  assert.equal(shouldShowModelSubId('o3', 'o3'), false);

  assert.equal(shouldShowModelSubId('GPT-5.4', 'gpt-5-4-none'), true);
  assert.equal(shouldShowModelSubId('DeepSeek V4 Pro', 'deepseek-v4-pro-high'), true);
  assert.equal(shouldShowModelSubId('主力编码模型', 'claude-opus-4-6'), true);

  const states = [
    true, // open
    'acp:antigravity', // activeTab
    [
      {
        id: 'antigravity',
        name: 'Antigravity',
        badge: 'Google DeepMind',
        enabled: true,
        models: [
          { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
          { id: 'gpt-5-4-none', name: 'GPT-5.4' },
        ],
      },
    ],
    '',
    null,
    null,
    false,
    null,
    null,
    null,
    null,
    null,
    null,
  ];
  const mounted = mountClientBundle({ states });
  const selector = mounted.registered.get('conversation.input.model').component;
  const wrapped = selector({
    sessionId: 's1',
    available: true,
    directory: { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', groups: [], failures: [], pending: null }) },
    load: async () => {},
    select: async () => ({ ok: true }),
    rpc: async () => ({ agents: [] }),
    openAgentSettings: () => true,
    t: (k) => k,
    renderHostOptions: () => [],
  });
  mounted.resetCursor();
  const tree = wrapped.type(wrapped.props);
  const subBadges = collectNodes(tree)
    .filter((n) => n.props?.className === 'dsh-acp-ms-option-sub')
    .flatMap((n) => n.children);
  assert.deepEqual(subBadges, ['gpt-5-4-none']);
});

test('acpModelReasoning does not fabricate defaultEffort before or after directory.load()', () => {
  const efforts = [{ id: 'on', name: 'On (default)' }];
  const preLoad = acpModelReasoning({ id: 'hy4', name: 'Hy4', defaultEffort: 'on', efforts });
  assert.deepEqual(preLoad, { efforts });
  assert.equal(Object.hasOwn(preLoad, 'defaultEffort'), false);

  const postLoad = acpModelReasoning({ id: 'hy4', name: 'Hy4', reasoning: { efforts } }, { id: 'hy4', defaultEffort: 'on', efforts });
  assert.deepEqual(postLoad, { efforts });
  assert.equal(Object.hasOwn(postLoad, 'defaultEffort'), false);

  const acpCatalog = [{ id: 'buddy', name: 'CodeBuddy', enabled: true, models: [{ id: 'hy4', name: 'Hy4', defaultEffort: 'on', efforts }] }];
  const preCat = buildPickerCatalog({ groups: [], acpCatalog, accountProviderName: 'DSH', t: (k) => k });
  const postCat = buildPickerCatalog({
    groups: [{ id: 'acp:buddy', name: 'CodeBuddy', models: [{ id: 'hy4', name: 'Hy4', reasoning: { efforts } }] }],
    acpCatalog,
    accountProviderName: 'DSH',
    t: (k) => k,
  });
  assert.deepEqual(preCat.categories[0].models[0].reasoning, postCat.categories[0].models[0].reasoning);
  assert.equal(preCat.categories[0].models[0].reasoning.defaultEffort, undefined);

  const renderPills = (groups) => {
    const mounted = mountClientBundle({ states: [true, 'acp:buddy', acpCatalog] });
    const selector = mounted.registered.get('conversation.input.model').component;
    const wrapped = selector({
      sessionId: 's1',
      available: true,
      directory: { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', current: null, groups, failures: [], statusText: '' }) },
      load: async () => {},
      select: async () => ({ ok: true }),
      rpc: async () => ({ agents: [] }),
      openAgentSettings: () => true,
      t: (k) => k,
      renderHostOptions: () => [],
    });
    mounted.resetCursor();
    const tree = wrapped.type(wrapped.props);
    return collectNodes(tree)
      .filter((n) => n.props?.className === 'dsh-acp-ms-effort-btn')
      .map((n) => n.props['aria-label']);
  };
  const pillsBefore = renderPills([]);
  const pillsAfter = renderPills([{ id: 'acp:buddy', name: 'CodeBuddy', models: [{ id: 'hy4', name: 'Hy4', reasoning: { efforts } }] }]);
  assert.deepEqual(pillsBefore, ['Hy4 effort.providerDefault', 'Hy4 On (default)']);
  assert.deepEqual(pillsAfter, pillsBefore);
});

test('editableModelOptions blocks all 6 newly forbidden security/approval keywords alongside reasoning and legacy filters', () => {
  const options = [
    { id: 'trust_level', type: 'select' },
    { id: 'yolo', type: 'boolean' },
    { id: 'auto_approve', type: 'boolean' },
    { id: 'auto-approve', type: 'select' },
    { id: 'bypass_checks', type: 'boolean' },
    { id: 'danger_exec', type: 'select' },
    { id: 'safe_name', category: 'trust', type: 'boolean' },
    { id: 'mode', type: 'select' },
    { id: 'permission', type: 'select' },
    { id: 'approval', type: 'select' },
    { id: 'sandbox', type: 'select' },
    { id: 'thinking_level', type: 'select' },
    { id: 'fast', type: 'boolean' },
    { id: 'format', type: 'select' },
  ];
  assert.deepEqual(editableModelOptions({ options }).map((o) => o.id), ['fast', 'format']);
});

function makeSettingsStates(catalog, { savedFlash = null, credDraft = {}, runtimeDraft, confirmDelete = false } = {}) {
  return [
    catalog, // 0: catalog
    'claude-code', // 1: selectedId
    false, // 2: loading
    '', // 3: busyAction
    null, // 4: banner
    null, // 5: probeAuthAction
    savedFlash, // 6: savedFlash
    false, // 7: revealEmail
    false, // 8: copiedUrl
    'api-key', // 9: activeAuthMethod
    credDraft, // 10: credDraft
    { key: '', values: {} }, // 11: flowCredState
    { key: '', value: '' }, // 12: callbackState
    '', // 13: modelQuery
    '', // 14: newModelInput
    runtimeDraft || {
      name: 'Claude Code',
      badge: 'ACP',
      command: undefined,
      argsText: '--acp',
      profileDir: '',
      permissionPolicy: 'ask',
      envRows: [],
    }, // 15: runtimeDraft
    '', // 16: terminalDraft
    confirmDelete, // 17: confirmDelete
    null, // 18: addModal
    null, // 19: registryAgents
  ];
}

test('settings-config-cards renders password inputs for PASSWD/CREDENTIALS/credential-URLs and text inputs for HOTKEY/MONKEY', () => {
  const catalog = {
    agents: [{ id: 'claude-code', name: 'Claude Code', enabled: true, command: 'claude', models: [], account: {} }],
  };
  const states = makeSettingsStates(catalog, {
    runtimeDraft: {
      name: 'Claude Code',
      badge: 'ACP',
      command: undefined,
      argsText: '',
      profileDir: '',
      permissionPolicy: 'ask',
      envRows: [
        { _rowId: 'r1', key: 'PASSWD', value: 'p1' },
        { _rowId: 'r2', key: 'DB_PASSWD', value: 'p2' },
        { _rowId: 'r3', key: 'CREDENTIALS', value: 'c1' },
        { _rowId: 'r4', key: 'HOTKEY', value: 'Ctrl+K' },
        { _rowId: 'r5', key: 'MONKEY', value: 'banana' },
        { _rowId: 'r6', key: 'HTTPS_PROXY', value: 'https://user:secret@proxy.local:8443' },
        { _rowId: 'r7', key: 'PUBLIC_PROXY', value: 'https://proxy.local:8443' },
      ],
    },
  });
  const mounted = mountClientBundle({ states });
  const SettingsSection = mounted.registered.get('settings.section').component;
  mounted.resetCursor();
  const tree = expandTree(SettingsSection({ rpc: async () => catalog, t: (k) => k }));
  const rows = collectNodes(tree).filter((n) => n.props?.className === 'dsh-acp-env-row');
  const typesByKey = Object.fromEntries(
    rows.map((row) => [row.children[0].props.value, row.children[1].props.type]),
  );
  assert.deepEqual(typesByKey, {
    PASSWD: 'password',
    DB_PASSWD: 'password',
    CREDENTIALS: 'password',
    HOTKEY: 'text',
    MONKEY: 'text',
    HTTPS_PROXY: 'password',
    PUBLIC_PROXY: 'text',
  });
});

test('AgentsSettingsSection reports an update failure that occurs during the checking phase', () => {
  const agent = {
    id: 'claude-code',
    name: 'Claude Code',
    enabled: true,
    models: [],
    account: {},
    cliUpdate: { phase: 'checking' },
  };
  const catalog = { agents: [agent] };
  const states = makeSettingsStates(catalog);
  const effects = [];
  const mounted = mountClientBundle({ states, effects });
  const SettingsSection = mounted.registered.get('settings.section').component;
  mounted.resetCursor();
  SettingsSection({
    rpc: async () => catalog,
    t: (key, vars) => vars?.message === undefined ? key : `${key}:${vars.message}`,
  });
  const updatePhaseEffect = effects.find((effect) => effect.toString().includes('cli.updateFailed'));
  assert.ok(updatePhaseEffect, 'settings must register the update phase watcher');

  updatePhaseEffect();
  agent.cliUpdate = { phase: 'failed', error: 'manifest unavailable' };
  updatePhaseEffect();

  assert.deepEqual(JSON.parse(JSON.stringify(states[4])), {
    error: true,
    text: 'cli.updateFailed:manifest unavailable',
  });
});

test('AgentsSettingsSection syncs drafts and clears plaintext secrets after builtin reset, saveApiKeyCredentials, and logoutAgent', async () => {
  const flushAsync = () => new Promise((resolve) => setImmediate(resolve));
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const apiMethod = {
    id: 'api-key',
    label: 'API Key',
    fields: [{ key: 'ANTHROPIC_API_KEY', label: 'API Key', secret: true }],
  };
  const makeAgent = (overrides = {}) => ({
    id: 'claude-code',
    name: 'Claude Code',
    badge: 'ACP',
    builtin: true,
    enabled: true,
    binaryFound: true,
    command: 'claude',
    args: ['--acp'],
    profileDir: '',
    permissionPolicy: 'ask',
    env: {},
    models: [],
    account: { authenticated: false, authMethod: 'api-key', availableMethods: [apiMethod] },
    ...overrides,
  });

  // 1. Builtin reset clears custom runtimeDraft, envRows, confirmDelete, and residual credDraft
  {
    const initialCatalog = {
      agents: [makeAgent({ command: '/custom/claude', args: ['--custom'], permissionPolicy: 'auto-allow', env: { ANTHROPIC_API_KEY: '••••••••', EXTRA_VAR: 'stale' } })],
    };
    const resetCatalog = { agents: [makeAgent()] };
    const states = makeSettingsStates(initialCatalog, {
      credDraft: { ANTHROPIC_API_KEY: 'sk-ant-unsaved-plain' },
      confirmDelete: true,
      runtimeDraft: {
        name: 'Custom Name',
        badge: 'X',
        command: '/custom/claude',
        argsText: '--custom',
        profileDir: '/tmp/custom',
        permissionPolicy: 'auto-allow',
        envRows: [{ _rowId: 'r1', key: 'EXTRA_VAR', value: 'stale' }],
      },
    });

    const mounted = mountClientBundle({ states });
    const SettingsSection = mounted.registered.get('settings.section').component;
    const rpc = async (endpoint) => {
      assert.equal(endpoint, 'agent/delete');
      return resetCatalog;
    };
    mounted.resetCursor();
    const tree = expandTree(SettingsSection({ rpc, t: (k) => k }));
    const modal = collectNodes(tree).find((n) => n.type === 'Modal');
    assert.ok(modal, 'confirm delete/reset Modal must render when confirmDelete is true');
    const resetBtn = collectNodes(expandTree(modal.props.footer)).find(
      (n) => n.type === 'HostButton' && n.children.includes('action.reset'),
    );
    assert.ok(resetBtn);
    resetBtn.props.onClick();
    await flushAsync();

    assert.deepEqual(plain(states[10]), { ANTHROPIC_API_KEY: '' });
    assert.equal(states[15].command, undefined);
    assert.equal(states[15].argsText, '--acp');
    assert.equal(states[15].permissionPolicy, 'ask');
    assert.deepEqual(plain(states[15].envRows), []);
    assert.equal(states[17], false);
    mounted.resetCursor();
    const rerendered = expandTree(SettingsSection({ rpc, t: (k) => k }));
    assert.equal(JSON.stringify(rerendered).includes('sk-ant-unsaved-plain'), false);
    assert.equal(JSON.stringify(rerendered).includes('EXTRA_VAR'), false);
  }

  // 2. saveApiKeyCredentials replaces plaintext credDraft and refreshes envRows from redacted catalog
  {
    const initialCatalog = { agents: [makeAgent()] };
    const savedCatalog = {
      agents: [makeAgent({ env: { ANTHROPIC_API_KEY: '••••••••' }, account: { authenticated: true, authMethod: 'api-key', availableMethods: [apiMethod] } })],
    };
    const states = makeSettingsStates(initialCatalog, {
      credDraft: { ANTHROPIC_API_KEY: 'sk-ant-plaintext-secret' },
    });

    const mounted = mountClientBundle({ states });
    const SettingsSection = mounted.registered.get('settings.section').component;
    const rpc = async (endpoint, payload) => {
      assert.equal(endpoint, 'agent/login');
      assert.equal(payload.onlySaveCredentials, true);
      return { flow: null, catalog: savedCatalog };
    };
    mounted.resetCursor();
    const tree = expandTree(SettingsSection({ rpc, t: (k) => k }));
    const saveCredsBtn = collectNodes(tree).find((n) => n.type === 'HostButton' && n.children.includes('action.saveCredentials'));
    assert.ok(saveCredsBtn);
    saveCredsBtn.props.onClick();
    await flushAsync();

    assert.deepEqual(plain(states[10]), { ANTHROPIC_API_KEY: '••••••••' });
    assert.equal(states[15].envRows.length, 1);
    assert.equal(states[15].envRows[0].key, 'ANTHROPIC_API_KEY');
    assert.equal(states[15].envRows[0].value, '••••••••');
    assert.equal(states[6], 'save-creds');
    mounted.resetCursor();
    const rerendered = expandTree(SettingsSection({ rpc, t: (k) => k }));
    const credInput = collectNodes(rerendered).find((n) => n.type === 'HostInput' && n.props.id === 'unit-id-cred-ANTHROPIC_API_KEY');
    assert.equal(credInput.props.value, '••••••••');
    assert.equal(JSON.stringify(rerendered).includes('sk-ant-plaintext-secret'), false);
  }

  // 3. logoutAgent clears residual plaintext/masked keys and deleted envRows
  {
    const authedCatalog = {
      agents: [makeAgent({ env: { ANTHROPIC_API_KEY: '••••••••', KEEP_VAR: 'keep' }, account: { authenticated: true, authMethod: 'api-key', availableMethods: [apiMethod] } })],
    };
    const loggedOutCatalog = {
      agents: [makeAgent({ env: { KEEP_VAR: 'keep' }, account: { authenticated: false, authMethod: 'api-key', availableMethods: [apiMethod] } })],
    };
    const states = makeSettingsStates(authedCatalog, {
      savedFlash: 'save-creds',
      credDraft: { ANTHROPIC_API_KEY: 'sk-ant-stale-secret' },
      runtimeDraft: {
        name: 'Claude Code',
        badge: 'ACP',
        command: undefined,
        argsText: '--acp',
        profileDir: '',
        permissionPolicy: 'ask',
        envRows: [
          { _rowId: 'r1', key: 'ANTHROPIC_API_KEY', value: '••••••••' },
          { _rowId: 'r2', key: 'KEEP_VAR', value: 'keep' },
        ],
      },
    });

    const mounted = mountClientBundle({ states });
    const SettingsSection = mounted.registered.get('settings.section').component;
    const rpc = async (endpoint, payload) => {
      assert.equal(endpoint, 'agent/logout');
      assert.equal(payload.clearApiKeys, true);
      return loggedOutCatalog;
    };
    mounted.resetCursor();
    const tree = expandTree(SettingsSection({ rpc, t: (k) => k }));
    const logoutBtn = collectNodes(tree).find((n) => n.type === 'HostButton' && n.children.includes('action.logout'));
    assert.ok(logoutBtn);
    logoutBtn.props.onClick();
    await flushAsync();

    assert.deepEqual(plain(states[10]), { ANTHROPIC_API_KEY: '' });
    assert.deepEqual(plain(states[15].envRows.map((r) => ({ key: r.key, value: r.value }))), [{ key: 'KEEP_VAR', value: 'keep' }]);
    assert.equal(states[6], null);
    mounted.resetCursor();
    const rerendered = expandTree(SettingsSection({ rpc, t: (k) => k }));
    const credInput = collectNodes(rerendered).find((n) => n.type === 'HostInput' && n.props.id === 'unit-id-cred-ANTHROPIC_API_KEY');
    assert.equal(credInput.props.value, '');
    assert.equal(JSON.stringify(rerendered).includes('sk-ant-stale-secret'), false);
  }
});

test('renderModelOptionsStrip excludes dsh-acp-ms-session-options and isOptionControlTarget matches .dsh-acp-ms-model-options', () => {
  const states = [
    true, // open
    'acp:buddy', // activeTab
    [
      {
        id: 'buddy',
        name: 'CodeBuddy',
        enabled: true,
        models: [
          {
            id: 'hy4',
            name: 'Hy4',
            options: [{ id: 'fast', name: 'Fast', type: 'boolean', currentValue: false }],
          },
        ],
      },
    ],
    '', // query
    null, // highlightedIndex
    null, // stagedModel
  ];
  const mountedPicker = mountClientBundle({ states });
  const selector = mountedPicker.registered.get('conversation.input.model').component;
  const wrapped = selector({
    sessionId: 's1',
    available: true,
    directory: { subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', current: null, groups: [], failures: [], pending: null }) },
    load: async () => {},
    select: async () => ({ ok: true }),
    rpc: async () => ({ agents: [] }),
    openAgentSettings: () => true,
    t: (k) => k,
    renderHostOptions: () => [],
  });
  mountedPicker.resetCursor();
  const pickerTree = wrapped.type(wrapped.props);
  const strip = collectNodes(pickerTree).find((n) => String(n.props?.className || '').includes('dsh-acp-ms-model-options'));
  assert.ok(strip, 'renderModelOptionsStrip must render when editable options exist');
  assert.equal(strip.props.className, 'dsh-acp-ms-model-options');
  assert.equal(strip.props.className.includes('dsh-acp-ms-session-options'), false);

  const searchEl = { closest: () => null };
  const optionContainerChild = {
    closest: (sel) => (sel.split(',').map((s) => s.trim()).includes('.dsh-acp-ms-model-options') ? {} : null),
  };
  assert.equal(isOptionControlTarget({ target: optionContainerChild }, searchEl), true);
  assert.equal(isOptionControlTarget({ target: searchEl }, searchEl), false);

  let highlighted = 0;
  let prevented = false;
  handlePickerKeyDown(
    {
      key: 'ArrowDown',
      target: optionContainerChild,
      nativeEvent: { isComposing: false },
      preventDefault: () => { prevented = true; },
    },
    {
      open: true,
      close() {},
      searchEl,
      menuEl: null,
      detailPane: null,
      busy: false,
      visibleModels: [{ id: 'a' }, { id: 'b' }],
      activeModelIndex: 0,
      setHighlightedIndex: (v) => { highlighted = v; },
      chooseModel() {},
      filterTabs: [],
      effectiveActiveTab: 'builtin',
      setActiveTab() {},
    },
  );
  assert.equal(prevented, false);
  assert.equal(highlighted, 0);

  // Also verify session-options note class, settings note CSS rule, and DELEGATION_CSS module extraction
  const mounted = mountClientBundle();
  const AgentSessionOptions = mounted.registered.get('conversation.input.model.options').component;
  mounted.resetCursor();
  const optsTree = AgentSessionOptions({
    sessionId: '',
    directory: { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'acp:codex', model: 'gpt-5' } }) },
    rpc: async () => ({}),
    t: (k) => k,
    locked: false,
    dismiss() {},
    openAgentSettings: () => true,
    reportFailure() {},
  });
  assert.ok(collectNodes(optsTree).some((n) => n.props?.className === 'dsh-acp-ms-option-note'));
  assert.equal(collectNodes(optsTree).some((n) => n.props?.className === 'dsh-acp-ms-aside-meta'), false);
  assert.match(SETTINGS_CSS, /\.dsh-acp-session-options\s+\.dsh-acp-ms-option-note\b/);
  assert.match(DELEGATION_CSS, /\.dsh-acp-child\b/);
});

test('picker preserves non-default reasoningEffort on Enter/Ctrl+1, marks data-has-efforts only when efforts exist, and uses auto height on narrow viewports', () => {
  const dir = {
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: 'ready',
      current: { provider: 'builtin', model: 'auto/gpt-6.2-sol', reasoningEffort: 'high' },
      groups: [
        {
          id: 'builtin',
          name: 'magpie',
          models: [
            {
              id: 'auto/gpt-6.2-sol',
              name: 'auto/gpt-6.2-sol',
              reasoning: {
                defaultEffort: 'medium',
                efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
              },
            },
            {
              id: 'fixed-model',
              name: 'Fixed Model',
            },
          ],
        },
      ],
      failures: [],
      pending: null,
    }),
  };

  for (const key of ['Enter', '1']) {
    const submitted = [];
    const states = [true, 'builtin', [], '', 0];
    const mounted = mountClientBundle({ states });
    const selector = mounted.registered.get('conversation.input.model').component;
    const wrapped = selector({
      sessionId: 's1',
      available: true,
      directory: dir,
      load: async () => {},
      select: async (sel) => { submitted.push(sel); return { ok: true }; },
      rpc: async () => ({ agents: [] }),
      openAgentSettings: () => true,
      t: (k) => k,
      renderHostOptions: () => [],
    });
    mounted.resetCursor();
    const tree = wrapped.type(wrapped.props);
    const rows = collectNodes(tree).filter((n) => n.props?.className === 'dsh-acp-ms-option');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].props['data-has-efforts'], 'true');
    assert.equal(rows[1].props['data-has-efforts'], undefined);

    let prevented = false;
    tree.props.onKeyDown({
      key,
      ctrlKey: key === '1',
      altKey: false,
      shiftKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      target: { closest: () => null },
      preventDefault: () => { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(submitted.length, 0, `${key} on active model with non-default effort must not reset effort`);
    assert.equal(states[0], false, `${key} on active model must still close the picker`);
  }

  assert.match(PICKER_CSS, /\.dsh-acp-ms-menu\[data-has-side-panel="true"\]/);
  assert.match(PICKER_CSS, /\.dsh-acp-ms-sidebar\b/);
  assert.match(PICKER_CSS, /\.dsh-acp-ms-effort-pane\b/);
  assert.match(PICKER_CSS, /@media \(max-width: 560px\)[\s\S]*?\bheight:\s*auto;/);
  assert.doesNotMatch(PICKER_CSS, /@media \(max-width: 560px\)[\s\S]*?(?<!-)\bheight:\s*min\(620px/);
});

test('side-panel picker renders provider logo sidebar, favorites tab/stars, instance badges, and Settings UI supports built-in delete & CLI update progress', async () => {
  const flushAsync = () => new Promise((resolve) => setImmediate(resolve));
  const rpcCalls = [];
  const acpCatalog = [
    {
      id: 'codex',
      baseAgentId: 'codex',
      name: 'Codex',
      enabled: true,
      binaryFound: true,
      favoriteModels: ['gpt-6.1-sol'],
      models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: [{ id: 'high', name: 'High' }] }],
    },
    {
      id: 'codex-2',
      baseAgentId: 'codex',
      name: 'Codex #2',
      enabled: true,
      binaryFound: true,
      models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' }],
    },
    {
      id: 'antigravity',
      baseAgentId: 'antigravity',
      registryAgentId: 'antigravity-acp',
      name: 'Antigravity',
      enabled: true,
      binaryFound: true,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    },
  ];
  const dir = {
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: 'ready',
      current: { provider: 'acp:codex-2', model: 'gpt-6.1-sol' },
      groups: [],
      failures: [],
      pending: null,
    }),
  };

  // Favorites sidebar tab lists starred models across providers and star toggle persists via agent/save
  const statesFav = [true, 'favorites', acpCatalog, '', 0];
  const mounted = mountClientBundle({ states: statesFav });
  const selector = mounted.registered.get('conversation.input.model').component;
  const wrapped = selector({
    sessionId: 's1',
    available: true,
    directory: dir,
    load: async () => {},
    select: async () => ({ ok: true }),
    rpc: async (m, p) => { rpcCalls.push([m, p]); return { agents: acpCatalog }; },
    openAgentSettings: () => true,
    t: (k) => k,
    renderHostOptions: () => [],
  });
  mounted.resetCursor();
  const tree = expandTree(wrapped.type(wrapped.props));
  const allNodes = collectNodes(tree);
  assert.ok(allNodes.some((n) => n.props?.['data-model-picker-sidebar'] === 'true'));
  assert.ok(allNodes.some((n) => n.props?.['data-tab-id'] === 'favorites'));
  assert.ok(allNodes.some((n) => n.props?.className === 'dsh-acp-logo-badge' && n.children.includes('2')));
  assert.ok(allNodes.some((n) => n.props?.['data-provider-icon'] === 'antigravity'));
  const visibleRows = allNodes.filter((n) => n.props?.className === 'dsh-acp-ms-option');
  assert.equal(visibleRows.length, 1, 'favorites tab shows only starred models');
  const starBtn = allNodes.find((n) => n.props?.className === 'dsh-acp-ms-fav-btn');
  starBtn.props.onClick({ stopPropagation() {} });
  await flushAsync();
  assert.deepEqual(JSON.parse(JSON.stringify(rpcCalls[0])), ['agent/save', { agent: { id: 'codex', favoriteModels: [] } }]);

  // Settings UI renders BOTH reset and delete for builtins + CLI update button/progress bar
  const settingsCalls = [];
  const catalog = {
    agents: [
      {
        id: 'claude-code',
        baseAgentId: 'claude-code',
        name: 'Claude Code',
        builtin: true,
        enabled: true,
        binaryFound: true,
        models: [],
        account: { authenticated: false },
        cliUpdate: {
          supported: true,
          phase: 'downloading',
          progress: 64,
          currentVersion: '1.3.0',
          latestVersion: '1.5.22',
          updateAvailable: true,
        },
      },
    ],
  };
  const mountedSettings = mountClientBundle({ states: makeSettingsStates(catalog, { confirmDelete: 'delete' }) });
  const SettingsSection = mountedSettings.registered.get('settings.section').component;
  mountedSettings.resetCursor();
  const sTree = expandTree(SettingsSection({
    rpc: async (m, p) => { settingsCalls.push([m, p]); return { agents: [] }; },
    t: (k, vars) => (vars?.percent !== undefined ? `${k}:${vars.percent}` : k),
  }));
  const sNodes = collectNodes(sTree);
  assert.ok(sNodes.some((n) => n.props?.className === 'dsh-acp-cli-progress'));
  assert.ok(JSON.stringify(sTree).includes('cli.downloading:64'));
  assert.ok(sNodes.some((n) => n.type === 'HostButton' && n.children.includes('action.reset')));
  assert.ok(sNodes.some((n) => n.type === 'HostButton' && n.children.includes('action.delete')));
  const modal = sNodes.find((n) => n.type === 'Modal');
  assert.ok(modal);
  const confirmDelBtn = collectNodes(expandTree(modal.props.footer)).find(
    (n) => n.type === 'HostButton' && n.children.includes('action.delete'),
  );
  assert.ok(confirmDelBtn);
  confirmDelBtn.props.onClick();
  await flushAsync();
  assert.deepEqual(JSON.parse(JSON.stringify(settingsCalls)), [['agent/delete', { id: 'claude-code', mode: 'delete' }]]);
});

test('provider logos map Cursor, Grok, and DSH whale accurately without colliding instance badges', () => {
  assert.equal(
    resolveProviderIconKey({ id: 'cursor', baseAgentId: 'custom', registryAgentId: 'cursor', providerId: 'acp:cursor' }),
    'cursor',
  );
  assert.equal(
    resolveProviderIconKey({ id: 'grok-build', baseAgentId: 'custom', registryAgentId: 'grok-build' }),
    'grok-build',
  );
  assert.equal(resolveProviderIconKey({ providerId: 'builtin', baseAgentId: 'builtin' }), 'builtin');
  assert.equal(resolveProviderIconKey({ providerId: 'deepseek-account', baseAgentId: 'builtin' }), 'deepseek');
  assert.equal(resolveProviderIconKey({ providerId: 'magpie', baseAgentId: 'builtin' }), 'magpie');
  assert.equal(resolveProviderIconKey({ id: 'my-bot', baseAgentId: 'codex' }), 'codex');

  const acpCatalog = [
    {
      id: 'cursor',
      baseAgentId: 'custom',
      registryAgentId: 'cursor',
      name: 'Cursor',
      enabled: true,
      binaryFound: true,
      models: [{ id: 'auto', name: 'Auto' }],
    },
    {
      id: 'grok-build',
      baseAgentId: 'custom',
      registryAgentId: 'grok-build',
      name: 'Grok Build',
      enabled: true,
      binaryFound: true,
      models: [{ id: 'grok-4', name: 'Grok 4' }],
    },
  ];
  const { categories } = buildPickerCatalog({
    groups: [
      { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-chat', name: 'DeepSeek' }] },
      { id: 'magpie', name: 'Magpie', models: [{ id: 'm1', name: 'M1' }] },
    ],
    acpCatalog,
    accountProviderName: 'DeepSeek Account',
    t: (k) => k,
  });
  const extCats = categories.filter((c) => c.isExternal);
  assert.equal(extCats.length, 2);
  assert.equal(extCats[0].instanceIndex, null, 'Cursor and Grok must not collide under custom instance badges');
  assert.equal(extCats[1].instanceIndex, null);

  const states = [true, 'builtin', acpCatalog, '', 0];
  const mounted = mountClientBundle({ states });
  const selector = mounted.registered.get('conversation.input.model').component;
  const wrapped = selector({
    sessionId: 's1',
    available: true,
    directory: {
      subscribe: () => () => {},
      getSnapshot: () => ({
        status: 'ready',
        current: { provider: 'acp:cursor', model: 'auto' },
        groups: [
          { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-chat', name: 'DeepSeek' }] },
          { id: 'magpie', name: 'Magpie', models: [{ id: 'm1', name: 'M1' }] },
        ],
        failures: [],
        pending: null,
      }),
    },
    load: async () => {},
    select: async () => ({ ok: true }),
    rpc: async () => ({ agents: acpCatalog }),
    openAgentSettings: () => true,
    t: (k) => k,
    renderHostOptions: () => [],
  });
  mounted.resetCursor();
  const tree = expandTree(wrapped.type(wrapped.props));
  const nodes = collectNodes(tree);

  const cursorLogos = nodes.filter((n) => n.props?.['data-provider-icon'] === 'cursor');
  assert.ok(cursorLogos.length > 0, 'Cursor must render dedicated cursor icon');
  assert.ok(cursorLogos.every((logo) => collectNodes(logo).some((c) => c.type === 'svg')));
  assert.equal(cursorLogos.some((logo) => collectNodes(logo).some((c) => c.props?.className === 'dsh-acp-logo-letter')), false);

  const builtinTabLogo = nodes.find((n) => n.props?.['data-tab-id'] === 'builtin' && collectNodes(n).some((c) => c.type === 'svg' && c.props?.viewBox === '0 0 50 50'));
  assert.ok(builtinTabLogo, 'builtin tab must render official DeepSeek whale 50x50 SVG');

  const deepseekCatLogo = nodes.find((n) => n.props?.['data-provider-icon'] === 'deepseek');
  assert.ok(deepseekCatLogo && collectNodes(deepseekCatLogo).some((c) => c.type === 'svg' && c.props?.viewBox === '0 0 50 50'));

  const magpieLogo = nodes.find((n) => n.props?.['data-provider-icon'] === 'magpie');
  assert.ok(magpieLogo && collectNodes(magpieLogo).some((c) => c.props?.className === 'dsh-acp-logo-letter' && c.children.includes('M')));

  const DelegationRow = mounted.registered.get('conversation.chat.node').component;
  mounted.resetCursor();
  const delRow = expandTree(DelegationRow({
    node: { data: { childId: 'c1', runId: 'r1', agentId: 'cursor', agentName: 'Cursor', model: 'auto' } },
    openChild() {},
    t: (k) => k,
  }));
  const delImg = collectNodes(delRow).find((n) => n.type === 'img');
  assert.ok(delImg);
  assert.equal(delImg.props.src, 'https://cdn.agentclientprotocol.com/registry/v1/latest/cursor.svg');
});
