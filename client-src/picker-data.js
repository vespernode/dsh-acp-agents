import { ACP_PREFIX, acpModelReasoning, parseModelDisplay, resolveProviderIconKey } from './utils.js';

function mapConfiguredAcpAgent(agent, liveGroup, externalBadge) {
  const providerId = agent.providerId || `${ACP_PREFIX}${agent.id}`;
  // The plugin catalog owns visibility and current discovered models.
  // Host directory entries contribute metadata, never resurrect hidden IDs.
  const hiddenIds = new Set(agent.hiddenModels || []);
  const liveModels = liveGroup?.models || [];
  const rawModels = (agent.models || [])
    .filter((m) => !m.hidden && !hiddenIds.has(m.id))
    .map((m) => ({ ...liveModels.find((entry) => entry.id === m.id), ...m }));
  // liveGroup models come from the host model directory which strips `favorite`
  // — re-derive it from the agent's persisted favoriteModels so star pinning
  // does not depend on server annotation.
  const favoriteIds = new Set(Array.isArray(agent.favoriteModels) ? agent.favoriteModels : []);
  const mappedModels = rawModels.map((m) => ({
    id: m.id,
    name: m.name || m.id,
    favorite: Boolean(m.favorite) || favoriteIds.has(m.id),
    options: m.options || [],
    reasoning: acpModelReasoning(m, agent.models?.find((item) => item.id === m.id)),
  }));
  // Pin favorites to the top of the provider list.
  mappedModels.sort((a, b) => (a.favorite === b.favorite ? 0 : a.favorite ? -1 : 1));
  return {
    id: providerId,
    tabId: providerId,
    acpAgentId: agent.id,
    baseAgentId: agent.baseAgentId || agent.id,
    registryAgentId: agent.registryAgentId || undefined,
    icon: agent.icon || null,
    authenticated: Boolean(agent.account?.authenticated || agent.acpAuthedAt),
    binaryFound: agent.binaryFound !== false,
    name: agent.name || liveGroup?.name || providerId,
    vendor: agent.badge || externalBadge,
    isExternal: true,
    enabled: true,
    models: mappedModels,
  };
}

function assignProviderInstanceIndices(categories) {
  const totals = new Map();
  for (const cat of categories) {
    const key = resolveProviderIconKey({
      providerId: cat.id,
      id: cat.acpAgentId || cat.id,
      baseAgentId: cat.baseAgentId,
      registryAgentId: cat.registryAgentId,
    });
    totals.set(key, (totals.get(key) || 0) + 1);
  }
  const seen = new Map();
  for (const cat of categories) {
    const key = resolveProviderIconKey({
      providerId: cat.id,
      id: cat.acpAgentId || cat.id,
      baseAgentId: cat.baseAgentId,
      registryAgentId: cat.registryAgentId,
    });
    const nextIdx = (seen.get(key) || 0) + 1;
    seen.set(key, nextIdx);
    cat.instanceIndex = (totals.get(key) || 0) > 1 ? nextIdx : null;
  }
}

export function buildPickerCatalog({ groups, acpCatalog, accountProviderName, builtinFavorites, t }) {
  const stateGroupMap = new Map();
  const builtinCategories = [];
  const defaultBadge = t('agent.defaultBadge');
  const externalBadge = t('agent.externalBadge');
  const favSet = builtinFavorites instanceof Set ? builtinFavorites : new Set(Array.isArray(builtinFavorites) ? builtinFavorites : []);

  for (const group of groups || []) {
    if (typeof group.id === 'string' && group.id.startsWith(ACP_PREFIX)) {
      stateGroupMap.set(group.id, group);
      continue;
    }
    const models = (group.models || []).map((m) => ({
      ...m,
      reasoning: m.reasoning,
      favorite: Boolean(m.favorite) || favSet.has(`${group.id}::${m.id}`) || favSet.has(m.id),
    }));
    models.sort((a, b) => (a.favorite === b.favorite ? 0 : a.favorite ? -1 : 1));
    builtinCategories.push({
      id: group.id,
      tabId: 'builtin',
      acpAgentId: null,
      baseAgentId: 'builtin',
      icon: null,
      authenticated: true,
      binaryFound: true,
      name: group.id === 'deepseek-account' ? accountProviderName : group.name,
      vendor: defaultBadge,
      isExternal: false,
      enabled: true,
      models,
    });
  }

  const acpCategories = [];
  const seenProviders = new Set();
  for (const agent of acpCatalog || []) {
    const providerId = agent.providerId || `${ACP_PREFIX}${agent.id}`;
    seenProviders.add(providerId);
    // Configuration owns availability; stale directory models must not
    // bring a disabled agent back into the picker or its search results.
    if (!agent.enabled) continue;
    acpCategories.push(mapConfiguredAcpAgent(agent, stateGroupMap.get(providerId), externalBadge));
  }

  for (const [providerId, liveGroup] of stateGroupMap.entries()) {
    if (seenProviders.has(providerId)) continue;
    const acpAgentId = providerId.slice(ACP_PREFIX.length);
    acpCategories.push({
      id: providerId,
      tabId: providerId,
      acpAgentId,
      baseAgentId: acpAgentId,
      icon: null,
      authenticated: true,
      binaryFound: true,
      name: liveGroup.name || providerId,
      vendor: externalBadge,
      isExternal: true,
      enabled: true,
      models: (liveGroup.models || []).map((m) => ({ ...m, reasoning: acpModelReasoning(m) })),
    });
  }

  assignProviderInstanceIndices(acpCategories);

  const categories = [...builtinCategories, ...acpCategories];
  const filterTabs = [
    ...(builtinCategories.length > 0
      ? [{
          id: 'builtin',
          label: t('agent.defaultName'),
          baseAgentId: 'builtin',
          isExternal: false,
          enabled: true,
          authenticated: true,
          binaryFound: true,
        }]
      : []),
    ...acpCategories.map((cat) => ({
      id: cat.id,
      acpAgentId: cat.acpAgentId,
      baseAgentId: cat.baseAgentId,
      registryAgentId: cat.registryAgentId,
      icon: cat.icon,
      instanceIndex: cat.instanceIndex,
      authenticated: cat.authenticated,
      binaryFound: cat.binaryFound,
      label: cat.name,
      vendor: cat.vendor,
      isExternal: true,
      enabled: true,
    })),
  ];

  const allChoices = categories.flatMap((cat) =>
    (cat.models || []).map((model) => ({
      category: cat,
      model,
      selection: {
        provider: cat.id,
        model: model.id,
        ...(cat.isExternal || model.reasoning?.defaultEffort === undefined
          ? {}
          : { reasoningEffort: model.reasoning.defaultEffort }),
      },
    })),
  );
  return { categories, filterTabs, allChoices };
}

export function resolveCurrentCategory(categories, currentProviderId, t) {
  const found = categories.find((c) => c.id === currentProviderId);
  if (found) return found;
  if (currentProviderId.startsWith(ACP_PREFIX)) {
    const id = currentProviderId.slice(ACP_PREFIX.length);
    return {
      id: currentProviderId,
      acpAgentId: id,
      baseAgentId: id,
      name: id,
      vendor: 'ACP',
      isExternal: true,
      enabled: true,
    };
  }
  return {
    id: currentProviderId,
    baseAgentId: 'builtin',
    name: t('agent.defaultName'),
    vendor: t('agent.defaultBadge'),
    isExternal: false,
    enabled: true,
  };
}

export function filterPickerCategories(categories, effectiveActiveTab, query, rankByName) {
  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();
  if (trimmed) {
    return categories
      .map((cat) => {
        const catMatch =
          cat.name.toLowerCase().includes(needle)
          || (cat.vendor && cat.vendor.toLowerCase().includes(needle));
        const matchedModels = catMatch ? cat.models || [] : rankByName(cat.models || [], trimmed);
        return { ...cat, models: matchedModels };
      })
      .filter((cat) => (cat.models || []).length > 0);
  }
  if (effectiveActiveTab === 'favorites') {
    return categories
      .map((cat) => ({ ...cat, models: (cat.models || []).filter((m) => m.favorite) }))
      .filter((cat) => (cat.models || []).length > 0);
  }
  return categories
    .filter((cat) => (effectiveActiveTab === 'builtin' ? !cat.isExternal : cat.id === effectiveActiveTab))
    .filter((cat) => (cat.models || []).length > 0);
}

export function resolveOverlayTopMargin(min = 12) {
  if (typeof document === 'undefined' || !document.documentElement || typeof getComputedStyle !== 'function') {
    return min;
  }
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const overlayTop = Number.parseFloat(style?.getPropertyValue?.('--dsh-frame-overlay-top'));
  if (Number.isFinite(overlayTop)) return Math.max(min, overlayTop);
  const clearance = Number.parseFloat(style?.getPropertyValue?.('--dsh-frame-top-clearance'));
  if (Number.isFinite(clearance)) {
    return Math.max(min, (root.hasAttribute?.('data-fullscreen') ? 0 : clearance) + 20);
  }
  return min;
}

export function computeMenuPos(triggerEl, menuEl, current) {
  const rect = triggerEl?.getBoundingClientRect();
  if (!rect) return current;
  const MARGIN = 12;
  const GAP = 8;
  const MAX_HEIGHT = 480;
  const MIN_ABOVE_HEIGHT = 220;
  const topMargin = resolveOverlayTopMargin(MARGIN);
  const lw = menuEl?.offsetWidth ?? 0;
  let x = rect.left;
  if (lw > 0) x = Math.max(MARGIN, Math.min(x, window.innerWidth - lw - MARGIN));
  x = Math.max(0, Math.round(x));

  const availableAbove = Math.floor(rect.top - GAP - topMargin);
  const availableBelow = Math.floor(window.innerHeight - rect.bottom - GAP - MARGIN);
  const placeBelow = availableAbove < MIN_ABOVE_HEIGHT && availableBelow > availableAbove;

  let next;
  if (placeBelow) {
    const top = Math.max(topMargin, Math.round(rect.bottom + GAP));
    const maxHeight = Math.max(0, Math.min(MAX_HEIGHT, window.innerHeight - top - MARGIN));
    next = { left: x, top, maxHeight };
  } else {
    const bottom = Math.max(MARGIN, Math.round(window.innerHeight - rect.top + GAP));
    const maxHeight = Math.max(0, Math.min(MAX_HEIGHT, window.innerHeight - bottom - topMargin));
    next = { left: x, bottom, maxHeight };
  }

  return current?.left === next.left
    && current?.top === next.top
    && current?.bottom === next.bottom
    && current?.maxHeight === next.maxHeight
    ? current
    : next;
}

function buildTriggerAria({ waiting, current, isExternalAgent, agentDisplayName, rawModelLabel, effortLabel, t }) {
  if (waiting) return t('trigger.loading');
  if (!current) return t('trigger.selectAria');
  if (isExternalAgent) {
    return effortLabel === undefined
      ? t('trigger.ariaAgent', { agent: agentDisplayName, model: rawModelLabel })
      : t('trigger.ariaAgentEffort', { agent: agentDisplayName, model: rawModelLabel, effort: effortLabel });
  }
  return effortLabel === undefined
    ? t('trigger.aria', { model: rawModelLabel })
    : t('trigger.ariaEffort', { model: rawModelLabel, effort: effortLabel });
}

export function buildTriggerLabels({ state, currentChoice, currentCategory, effortLabel, waiting, t }) {
  const rawModelLabel = waiting
    ? t('trigger.loading')
    : currentChoice?.model?.name
      ?? (state?.current === null || state?.current === undefined ? t('trigger.fallback') : state.current.model);
  const modelLabel = !waiting && state?.current ? parseModelDisplay(rawModelLabel).title : rawModelLabel;
  const isExternalAgent = Boolean(currentCategory?.isExternal);
  const agentDisplayName = currentCategory?.name || t('agent.defaultName');
  const effortSuffix = effortLabel ? ` · ${effortLabel}` : '';
  const triggerTitle = isExternalAgent
    ? `${agentDisplayName} · ${rawModelLabel}${effortSuffix}`
    : `${rawModelLabel}${effortSuffix}`;
  const triggerAria = buildTriggerAria({
    waiting,
    current: state?.current,
    isExternalAgent,
    agentDisplayName,
    rawModelLabel,
    effortLabel,
    t,
  });
  return { modelLabel, isExternalAgent, agentDisplayName, triggerTitle, triggerAria };
}

function focusActiveTabButton(menuEl) {
  const btns = Array.from(menuEl?.querySelectorAll('.dsh-acp-ms-tab') || []);
  if (btns.length === 0) return false;
  const active = menuEl?.querySelector('.dsh-acp-ms-tab[data-active="true"]') || btns[0];
  active?.focus();
  return true;
}

function isSearchCursorAtStart(searchEl) {
  if (!searchEl) return true;
  if (!searchEl.value) return true;
  return searchEl.selectionStart === 0 && searchEl.selectionEnd === 0;
}

function isSearchCursorAtEnd(searchEl) {
  if (!searchEl) return true;
  if (!searchEl.value) return true;
  return searchEl.selectionStart === searchEl.value.length && searchEl.selectionEnd === searchEl.value.length;
}

function handleFocusedTabKey(event, tabBtn, menuEl, searchEl) {
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    searchEl?.focus();
    return;
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  const btns = Array.from(menuEl?.querySelectorAll('.dsh-acp-ms-tab') || []);
  const idx = btns.indexOf(tabBtn);
  if (idx < 0 || btns.length === 0) return;
  const dir = event.key === 'ArrowDown' ? 1 : -1;
  const next = btns[(idx + dir + btns.length) % btns.length];
  next?.focus();
  next?.click();
}

function handleFocusedEffortKey(event, effortBtn, menuEl, searchEl) {
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    searchEl?.focus();
    return;
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  const btns = Array.from(menuEl?.querySelectorAll('.dsh-acp-ms-effort-btn') || []);
  const idx = btns.indexOf(effortBtn);
  if (idx < 0 || btns.length === 0) return;
  const dir = event.key === 'ArrowDown' ? 1 : -1;
  const next = btns[(idx + dir + btns.length) % btns.length];
  next?.focus();
}

function focusEffortPaneButton(menuEl) {
  const btns = Array.from(menuEl?.querySelectorAll('.dsh-acp-ms-effort-btn') || []);
  if (btns.length === 0) return false;
  const active = menuEl?.querySelector('.dsh-acp-ms-effort-btn[data-active="true"]') || btns[0];
  active?.focus();
  return true;
}

function handleTabHorizontalKey(event, tabBtn, effortBtn, menuEl, searchEl) {
  if (tabBtn) {
    handleFocusedTabKey(event, tabBtn, menuEl, searchEl);
    return;
  }
  if (effortBtn) {
    handleFocusedEffortKey(event, effortBtn, menuEl, searchEl);
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === 'ArrowLeft') {
    if (event.target === searchEl && !isSearchCursorAtStart(searchEl)) return;
    const btns = Array.from(menuEl?.querySelectorAll('.dsh-acp-ms-tab') || []);
    if (btns.length > 0) {
      event.preventDefault();
      focusActiveTabButton(menuEl);
    }
    return;
  }
  if (event.key === 'ArrowRight') {
    if (event.target === searchEl && !isSearchCursorAtEnd(searchEl)) return;
    if (focusEffortPaneButton(menuEl)) {
      event.preventDefault();
    }
  }
}

function cycleProviderTab(event, {
  filterTabs,
  effectiveActiveTab,
  setActiveTab,
  setStagedModel,
  setHighlightedIndex,
}) {
  event.preventDefault();
  if (filterTabs.length <= 1) return;
  const idx = Math.max(0, filterTabs.findIndex((tab) => tab.id === effectiveActiveTab));
  const dir = event.key === 'ArrowDown' ? 1 : -1;
  const next = filterTabs[(idx + dir + filterTabs.length) % filterTabs.length];
  if (next) {
    setActiveTab(next.id);
    setStagedModel?.(null);
    setHighlightedIndex(0);
  }
}

function selectionPayloadFor(choice) {
  return {
    provider: choice.provider,
    model: choice.model,
    ...(choice.reasoningEffort === undefined ? {} : { reasoningEffort: choice.reasoningEffort }),
  };
}

function isElement(node) {
  return typeof Element !== 'undefined' ? node instanceof Element : typeof node?.closest === 'function';
}

function routePrintableToSearch(event, searchEl) {
  const isEditable =
    isElement(event.target) && event.target.closest('input, textarea, [contenteditable="true"]');
  if (
    event.key.length === 1
    && !event.ctrlKey
    && !event.metaKey
    && !event.altKey
    && searchEl
    && event.target !== searchEl
    && !isEditable
  ) {
    searchEl.focus();
  }
}

function handleDigitShortcut(event, { busy, visibleModels, chooseModel }) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false;
  const digit = Number(event.key);
  if (!(digit >= 1 && digit <= 9)) return false;
  const target = visibleModels[digit - 1];
  if (!busy && target) {
    event.preventDefault();
    void chooseModel(selectionPayloadFor(target), target.category);
  }
  return true;
}

function handleShortcutOrRouteKey(event, deps) {
  const { tabBtn, effortBtn, busy, visibleModels, activeModelIndex, chooseModel, searchEl } = deps;
  if (handleDigitShortcut(event, deps)) return;
  if (event.key === 'Enter') {
    if (tabBtn || effortBtn) return;
    const highlighted = visibleModels[activeModelIndex];
    if (!busy && highlighted) {
      event.preventDefault();
      void chooseModel(selectionPayloadFor(highlighted), highlighted.category);
    }
    return;
  }
  routePrintableToSearch(event, searchEl);
}

export function isOptionControlTarget(event, searchEl) {
  return (
    isElement(event.target)
    && event.target !== searchEl
    && Boolean(event.target.closest('input, select, textarea, .dsh-acp-ms-session-options, .dsh-acp-ms-model-options'))
  );
}

function handleListMoveKey(event, { busy, visibleModels, activeModelIndex, setHighlightedIndex, setStagedModel, searchEl }) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!busy && visibleModels.length > 0) {
      const dir = event.key === 'ArrowDown' ? 1 : -1;
      setStagedModel?.(null);
      setHighlightedIndex((activeModelIndex + dir + visibleModels.length) % visibleModels.length);
    }
    return true;
  }
  if (event.key === 'Home' || event.key === 'End') {
    if (event.target === searchEl && searchEl?.value?.length > 0) return false;
    event.preventDefault();
    if (!busy && visibleModels.length > 0) {
      setStagedModel?.(null);
      setHighlightedIndex(event.key === 'Home' ? 0 : visibleModels.length - 1);
    }
    return true;
  }
  return false;
}

function isShiftTabFromSearch(event, searchEl) {
  return (
    event.target === searchEl
    && event.key === 'Tab'
    && event.shiftKey
    && !event.altKey
    && !event.ctrlKey
    && !event.metaKey
  );
}

function isProviderTabCycleKey(event) {
  return (
    (event.ctrlKey || event.metaKey)
    && event.shiftKey
    && !event.altKey
    && (event.key === 'ArrowDown' || event.key === 'ArrowUp')
  );
}

export function handlePickerKeyDown(event, deps) {
  const { open, close, searchEl, menuEl, detailPane, exitDetail } = deps;
  if (event.nativeEvent?.isComposing) return;
  if (event.key === 'Escape' && open) {
    event.preventDefault();
    if (detailPane) exitDetail?.();
    else close(true);
    return;
  }
  if (!open || detailPane || isOptionControlTarget(event, searchEl)) return;
  if (isShiftTabFromSearch(event, searchEl) && focusActiveTabButton(menuEl)) {
    event.preventDefault();
    return;
  }
  const tabBtn = isElement(event.target) ? event.target.closest('.dsh-acp-ms-tab') : null;
  const effortBtn = isElement(event.target) ? event.target.closest('.dsh-acp-ms-effort-btn') : null;
  if (
    event.key === 'ArrowLeft'
    || event.key === 'ArrowRight'
    || ((tabBtn || effortBtn) && (event.key === 'ArrowDown' || event.key === 'ArrowUp'))
  ) {
    handleTabHorizontalKey(event, tabBtn, effortBtn, menuEl, searchEl);
    return;
  }
  if (isProviderTabCycleKey(event)) {
    cycleProviderTab(event, deps);
    return;
  }
  if (handleListMoveKey(event, deps)) return;
  handleShortcutOrRouteKey(event, { ...deps, tabBtn, effortBtn });
}
