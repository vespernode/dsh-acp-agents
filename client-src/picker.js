import {
  h,
  createPortal,
  useState,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useCallback,
  useRef,
  useSyncExternalStore,
  Toast,
  rankByName,
  IconWarningOutlineRegular,
  StateDot,
  IconChevronDownOutlineRegular,
  FlipText,
  usePresence,
} from './primitives.js';
import { editableModelOptions } from './utils.js';
import {
  buildPickerCatalog,
  resolveCurrentCategory,
  filterPickerCategories,
  computeMenuPos,
  buildTriggerLabels,
  handlePickerKeyDown,
} from './picker-data.js';
import { buildModelSelection, renderPickerPopoverMenu } from './picker-aside.js';
import { ProviderLogo } from './provider-icons.js';

const BUILTIN_FAVORITES_STORAGE_KEY = 'dsh-acp-builtin-favorites';

function loadBuiltinFavorites() {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(BUILTIN_FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function saveBuiltinFavorites(next) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(BUILTIN_FAVORITES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota errors
  }
}

function usePickerEffects({ refs, state, actions, host }) {
  const { rootRef, menuRef, triggerRef, groupsRef, itemRefs, prevSessionIdRef, toastSeq } = refs;
  const { open, mounted, preview, effectiveActiveTab, detailPane, query } = state;
  const { previewCategory, previewModel, previewKey, editableOptions, activeModelIndex } = preview;
  const { setToast, setFailedAction, setOpen, setStagedModel, setOptionState, setMenuPos } = actions;
  const { available, directory, sessionId, rpc, loadRef, refreshAcpCatalog } = host;
  const editableOptionsCount = editableOptions.length;

  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setOpen(false);
      setStagedModel(null);
      setFailedAction(null);
      setToast(null);
    }
  }, [sessionId, setStagedModel]);

  useEffect(() => {
    if (available) {
      loadRef.current();
      refreshAcpCatalog();
    }
  }, [available, directory, refreshAcpCatalog]);

  useEffect(() => {
    let active = true;
    if (open && sessionId && previewCategory?.acpAgentId && editableOptionsCount > 0) {
      rpc('session/options', { sessionId, agentId: previewCategory.acpAgentId, model: previewModel.id })
        .then((result) => {
          if (active) setOptionState({ key: previewKey, selections: result?.selections || [] });
        })
        .catch((error) => {
          if (active) {
            toastSeq.current += 1;
            setToast({ seq: toastSeq.current, text: error?.message || String(error) });
          }
        });
    }
    return () => {
      active = false;
    };
  }, [open, sessionId, previewKey, editableOptionsCount, rpc]);

  useEffect(() => {
    if (!open) return undefined;
    const closeOutside = (event) => {
      if (event.target instanceof Element && event.target.closest('[data-dsh-toast]') !== null) return;
      if (rootRef.current?.contains(event.target) === true) return;
      if (menuRef.current?.contains(event.target) === true) return;
      setStagedModel(null);
      setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    return () => document.removeEventListener('mousedown', closeOutside);
  }, [open, setStagedModel]);

  useLayoutEffect(() => {
    if (menuRef.current && 'inert' in menuRef.current) {
      menuRef.current.inert = !open;
    }
  }, [mounted, open]);

  useLayoutEffect(() => {
    if (!open || activeModelIndex < 0) return;
    // scrollIntoView also scrolls ancestors outside this fixed portal.
    // Keyboard/highlight movement only owns the model list's scroll.
    const list = groupsRef.current;
    const item = itemRefs.current[activeModelIndex];
    if (!list || !item) return;
    const bounds = list.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
  }, [open, activeModelIndex, effectiveActiveTab, query]);

  useLayoutEffect(() => {
    if (!available || !mounted) {
      setMenuPos(null);
      return undefined;
    }
    if (!open) return undefined;
    const place = () => setMenuPos((current) => computeMenuPos(triggerRef.current, menuRef.current, current));
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    const menu = menuRef.current;
    const observer = typeof ResizeObserver !== 'undefined' && menu ? new ResizeObserver(place) : null;
    if (menu) observer?.observe(menu);
    return () => {
      observer?.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [available, mounted, open]);

  useLayoutEffect(() => {
    if (!available || !mounted || !open) return;
    setMenuPos((current) => computeMenuPos(triggerRef.current, menuRef.current, current));
  }, [available, mounted, open, effectiveActiveTab, detailPane]);
}

function buildLoadToastText(state, t) {
  return [
    ...(state.error === null || state.error === undefined ? [] : [t('error.action', { message: state.error })]),
    ...(state.failures || []).map((failure) =>
      t('warning.groupLoad', {
        name: failure.id === 'deepseek-account' ? t('provider.account') : failure.name,
        message: failure.message,
      }),
    ),
  ].join('\n');
}

export function computeEffortChoices(previewReasoning, t) {
  if (previewReasoning === undefined) return [];
  return [
    ...(previewReasoning.defaultEffort === undefined
      ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
      : []),
    ...previewReasoning.efforts.map((effort) => ({
      key: `effort:${effort.id}`,
      effort: effort.id,
      label: effort.name,
    })),
  ];
}

function resolveEffortLabel(reasoning, effectiveEffort, t) {
  if (reasoning === undefined) return undefined;
  if (effectiveEffort === undefined) return t('effort.providerDefault');
  return reasoning.efforts.find((level) => level.id === effectiveEffort)?.name ?? effectiveEffort;
}

function renderPickerTriggerButton({
  triggerRef,
  id,
  open,
  busy,
  waiting,
  selectionFocus,
  setSelectionFocus,
  locked,
  labels,
  currentCategory,
  state,
  effortLabel,
  reasoning,
  onToggle,
  t,
}) {
  return h(
    'button',
    {
      ref: triggerRef,
      type: 'button',
      className: 'dsh-acp-ms-trigger',
      'aria-label': labels.triggerAria,
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-controls': open ? `${id}-menu` : undefined,
      title: labels.triggerTitle,
      'aria-busy': busy || waiting,
      'data-selection-focus': selectionFocus ? '' : undefined,
      onBlur: () => setSelectionFocus(false),
      disabled: locked,
      onClick: onToggle,
    },
    state?.current || currentCategory
      ? h(ProviderLogo, {
          providerId: currentCategory?.id,
          id: currentCategory?.acpAgentId,
          baseAgentId: currentCategory?.baseAgentId,
          registryAgentId: currentCategory?.registryAgentId,
          iconUrl: currentCategory?.icon,
          label: labels.agentDisplayName,
          instanceIndex: currentCategory?.instanceIndex,
          size: 15,
        })
      : null,
    labels.isExternalAgent ? h('span', { className: 'dsh-acp-ms-trigger-agent' }, labels.agentDisplayName) : null,
    !state?.current
      ? h(
          'span',
          { className: 'dsh-acp-ms-trigger-label dsh-acp-ms-initial-label' },
          h('span', { className: 'dsh-acp-ms-initial-reserve', 'aria-hidden': true }, t('trigger.fallback')),
          h('span', { className: 'dsh-acp-ms-initial-reserve', 'aria-hidden': true }, t('trigger.loading')),
          h(FlipText, { className: 'dsh-acp-ms-initial-caption', text: labels.modelLabel }),
        )
      : h(FlipText, { className: 'dsh-acp-ms-trigger-label', text: labels.modelLabel }),
    effortLabel !== undefined
      ? h(
          'span',
          { className: 'dsh-acp-ms-trigger-effort' },
          [t('effort.providerDefault'), ...(reasoning?.efforts || []).map((level) => level.name)].map((label, index) =>
            h('span', { key: index, className: 'dsh-acp-ms-effort-reserve', 'aria-hidden': true }, label),
          ),
          h(FlipText, { className: 'dsh-acp-ms-effort-caption', text: effortLabel }),
        )
      : null,
    h(
      'span',
      { className: 'dsh-acp-ms-trigger-status', 'aria-hidden': true },
      busy || waiting
        ? h(StateDot, { state: 'ongoing', size: 16 })
        : h(IconChevronDownOutlineRegular, { className: `dsh-acp-ms-chevron${open ? ' dsh-acp-ms-chevron-open' : ''}` }),
    ),
  );
}

function buildToastActions(toast, failedAction, reload, retryFailed) {
  if (toast?.catalog === true) return [{ label: toast.reloadLabel, onClick: reload }];
  if (failedAction) return [{ label: toast.retryLabel, onClick: retryFailed }];
  return undefined;
}

function derivePickerPreview({
  state,
  allChoices,
  filteredCategories,
  highlightedIndex,
  stagedModel,
  sessionId,
  optionState,
}) {
  const visibleModels = filteredCategories.flatMap((cat) =>
    (cat.models || []).map((model) => {
      const selected = state?.current?.provider === cat.id && state?.current?.model === model.id;
      return {
        ...buildModelSelection(cat.id, model, selected, state?.current),
        category: cat,
      };
    }),
  );
  const currentVisibleIndex = visibleModels.findIndex(
    (m) => m.provider === state?.current?.provider && m.model === state?.current?.model,
  );
  const stagedVisibleIndex = stagedModel
    ? visibleModels.findIndex((m) => m.provider === stagedModel.provider && m.model === stagedModel.model)
    : -1;
  const activeModelIndex = Math.min(
    stagedVisibleIndex >= 0 ? stagedVisibleIndex : (highlightedIndex ?? Math.max(0, currentVisibleIndex)),
    Math.max(0, visibleModels.length - 1),
  );
  const candidate = visibleModels[activeModelIndex];
  const previewChoice =
    candidate && allChoices.find((choice) => choice.category.id === candidate.provider && choice.model.id === candidate.model);
  const previewCategory = previewChoice?.category;
  const previewModel = previewChoice?.model;
  const previewIsCurrent = Boolean(
    previewChoice && previewCategory.id === state?.current?.provider && previewModel.id === state?.current?.model,
  );
  const previewKey = JSON.stringify([sessionId, previewCategory?.id, previewModel?.id]);
  const editableOptions = editableModelOptions(previewModel);
  const optionsReady = optionState?.key === previewKey;
  const optionSelections = optionsReady ? optionState.selections : [];
  return {
    visibleModels,
    stagedModel: stagedVisibleIndex >= 0 ? stagedModel : null,
    activeModelIndex,
    previewChoice,
    previewCategory,
    previewModel,
    previewIsCurrent,
    previewKey,
    editableOptions,
    optionsReady,
    optionSelections,
  };
}

function createPickerActions({ refs, state, actions, host }) {
  const { lastActionRef, mountedRef, toastSeq, triggerRef, searchRef, rootRef, menuRef } = refs;
  const {
    directoryState,
    busy,
    savingOption,
    preview,
    currentProviderId,
    filterTabs,
    detailPane,
    stagedModel,
  } = state;
  const { previewChoice, previewCategory, previewModel, previewIsCurrent, previewKey, optionsReady } = preview;
  const {
    setDetailPane,
    setOpen,
    setQuery,
    setStagedModel,
    setHighlightedIndex,
    setSelectionFocus,
    setActiveTab,
    setToast,
    setFailedAction,
    setOptionState,
    setSavingOption,
  } = actions;
  const { rpc, load, select, sessionId, refreshAcpCatalog, t } = host;

  const reload = () => {
    lastActionRef.current = 'load';
    setToast((current) => (current?.catalog === true ? null : current));
    load();
    refreshAcpCatalog();
  };
  const close = (restoreFocus = false) => {
    setOpen(false);
    setDetailPane(null);
    setStagedModel(null);
    if (restoreFocus) {
      const focusTrigger = () => triggerRef.current?.focus();
      if (typeof queueMicrotask === 'function') queueMicrotask(focusTrigger);
      else setTimeout(focusTrigger, 0);
    }
  };
  const closeAfterSelection = () => {
    setSelectionFocus(true);
    close(true);
  };
  const show = () => {
    setSelectionFocus(false);
    triggerRef.current?.focus();
    setQuery('');
    setStagedModel(null);
    setHighlightedIndex(null);
    setDetailPane(null);
    setActiveTab(filterTabs.some((tab) => tab.id === currentProviderId) ? currentProviderId : filterTabs[0]?.id ?? 'builtin');
    setOpen(true);
    reload();
    queueMicrotask(() => searchRef.current?.focus());
  };
  const announceFailure = (error) => {
    if (!mountedRef.current) return;
    toastSeq.current += 1;
    const text =
      error?.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : t('error.action', { message: `${error?.code || 'error'}: ${error?.message || String(error)}` });
    setToast({ seq: toastSeq.current, text });
  };
  const submitSelection = (selection, category = null) => {
    if (busy) return;
    lastActionRef.current = 'select';
    setFailedAction(null);
    closeAfterSelection();
    void select(selection).then(
      (result) => {
        if (!mountedRef.current || !result || result.ok) return;
        setFailedAction({ selection, category });
        announceFailure(result.error);
      },
      (err) => {
        if (!mountedRef.current) return;
        setFailedAction({ selection, category });
        announceFailure(err);
      },
    );
  };
  const chooseModel = async (selection, category, opts = {}) => {
    const nextSel = category?.isExternal ? { provider: selection.provider, model: selection.model } : selection;
    const sameModel = directoryState?.current?.provider === nextSel.provider && directoryState?.current?.model === nextSel.model;
    const sameEffort =
      nextSel.reasoningEffort === undefined || directoryState?.current?.reasoningEffort === nextSel.reasoningEffort;
    const isStagedMatch = Boolean(
      stagedModel && stagedModel.provider === nextSel.provider && stagedModel.model === nextSel.model,
    );
    // First click on a non-current model that exposes reasoning levels *stages* it:
    // lock hover so moving horizontally toward the right effort pane keeps it selected.
    // A second click on the same staged row (or picking an effort / pressing Enter)
    // submits and closes immediately.
    if (opts.hasEfforts === true && !(sameModel && sameEffort) && typeof opts.idx === 'number' && !isStagedMatch) {
      setStagedModel({ provider: nextSel.provider, model: nextSel.model });
      setHighlightedIndex(opts.idx);
      return;
    }
    setStagedModel(null);
    if (sameModel && sameEffort) {
      closeAfterSelection();
      return;
    }
    submitSelection(nextSel, category);
  };
  const chooseModelWithEffort = (category, model, effort) => {
    if (!category || !model) return;
    const nextSel = {
      provider: category.id,
      model: model.id,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    };
    const modelDefault = model.reasoning?.defaultEffort;
    const currentEffective = directoryState?.current?.reasoningEffort ?? modelDefault;
    const sameModel = directoryState?.current?.provider === category.id && directoryState?.current?.model === model.id;
    const sameEffort = currentEffective === effort;
    setStagedModel(null);
    if (sameModel && sameEffort) {
      closeAfterSelection();
      return;
    }
    submitSelection(nextSel, category);
  };
  const retrySelection = (selection, category) => {
    if (!selection) return;
    submitSelection(selection, category);
  };
  const chooseOption = async (option, value) => {
    if (busy || !sessionId || savingOption || !previewIsCurrent || !optionsReady) return;
    setSavingOption(option.id);
    try {
      const result = await rpc('session/options', {
        sessionId,
        agentId: previewCategory.acpAgentId,
        model: previewModel.id,
        option: { id: option.id, value },
      });
      if (mountedRef.current) {
        setOptionState((current) =>
          current?.key === previewKey ? { key: previewKey, selections: result?.selections || [] } : current,
        );
      }
    } catch (error) {
      announceFailure(error);
    } finally {
      if (mountedRef.current) setSavingOption(null);
    }
  };
  const onRootBlur = (event) => {
    if (!event.relatedTarget && (savingOption !== null || busy || detailPane !== null) && menuRef.current?.contains(event.target)) return;
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-dsh-toast]') !== null) return;
    const inside = rootRef.current?.contains(event.relatedTarget) === true || menuRef.current?.contains(event.relatedTarget) === true;
    if (!event.relatedTarget || !inside) close();
  };
  return { reload, close, closeAfterSelection, show, chooseModel, chooseModelWithEffort, retrySelection, chooseOption, onRootBlur };
}

function deriveReasoningState({ state, currentChoice, t }) {
  const reasoning = currentChoice?.model?.reasoning;
  const effectiveEffort = reasoning === undefined ? undefined : state?.current?.reasoningEffort ?? reasoning.defaultEffort;
  const effortLabel = resolveEffortLabel(reasoning, effectiveEffort, t);
  return { reasoning, effortLabel };
}

function findCurrentChoice(state, allChoices) {
  if (!state?.current) return undefined;
  return allChoices.find((c) => c.selection.provider === state.current?.provider && c.selection.model === state.current?.model);
}

function buildToastElement({ toast, failedAction, setFailedAction, setToast, actions, rootRef, t }) {
  if (!toast) return null;
  const retryFailed = () => {
    const f = failedAction;
    setFailedAction(null);
    setToast(null);
    actions.retrySelection(f?.selection, f?.category);
  };
  return h(Toast, {
    key: toast.seq,
    text: toast.text,
    icon: IconWarningOutlineRegular ? h(IconWarningOutlineRegular) : undefined,
    holdMs: toast.catalog === true ? null : undefined,
    dismissLabel: t('modal.close'),
    actions: buildToastActions(
      { ...toast, reloadLabel: t('action.reload'), retryLabel: t('action.retry') },
      failedAction,
      actions.reload,
      retryFailed,
    ),
    anchor: rootRef.current?.closest?.('[data-composer-card]') ?? null,
    onDone: () => setToast(null),
  });
}

/**
 * ACP Composer Agent + Model + Effort Selector (`ProviderModelPicker`).
 * Shadows `conversation.input.model` at priority -10.
 */
export function AgentModelSelect(props) {
  const { locked, available, directory, load, select, rpc, openAgentSettings, t, sessionId, renderHostOptions, renderHostPane } = props;
  const state = useSyncExternalStore((fn) => directory.subscribe(fn), () => directory.getSnapshot());
  const [open, setOpen] = useState(false);
  const { mounted, state: motionState } = usePresence(open);
  const [activeTab, setActiveTab] = useState('builtin');
  const [acpCatalog, setAcpCatalog] = useState([]);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(null);
  const [stagedModel, setStagedModel] = useState(null);
  const [selectionFocus, setSelectionFocus] = useState(false);
  const lastActionRef = useRef('load');
  const mountedRef = useRef(true);
  const catalogSeqRef = useRef(0);
  const prevSessionIdRef = useRef(sessionId);
  const [toast, setToast] = useState(null);
  const toastSeq = useRef(0);
  const [failedAction, setFailedAction] = useState(null);
  const [optionState, setOptionState] = useState(null);
  const [savingOption, setSavingOption] = useState(null);

  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const searchRef = useRef(null);
  const menuRef = useRef(null);
  const groupsRef = useRef(null);
  const itemRefs = useRef([]);
  const [menuPos, setMenuPos] = useState(null);
  const [detailPane, setDetailPane] = useState(null);
  const [builtinFavorites, setBuiltinFavorites] = useState(loadBuiltinFavorites);
  const id = useId();
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshAcpCatalog = useCallback(() => {
    if (typeof rpc !== 'function') return;
    const seq = ++catalogSeqRef.current;
    rpc('catalog')
      .then((res) => {
        if (mountedRef.current && seq === catalogSeqRef.current && Array.isArray(res?.agents)) {
          setAcpCatalog(res.agents);
        }
      })
      .catch((error) => {
        console.warn('[dsh-acp-agents] background operation failed', error);
      });
  }, [rpc]);

  useEffect(() => {
    if (!open || lastActionRef.current !== 'load') return;
    const text = buildLoadToastText(state, t);
    if (text !== '') {
      toastSeq.current += 1;
      setToast({ seq: toastSeq.current, text, catalog: true });
    } else {
      setToast((current) => (current?.catalog === true ? null : current));
    }
  }, [open, state.error, state.failures, t]);

  const accountProviderName = t('provider.account');
  const { categories, filterTabs, allChoices } = useMemo(
    () => buildPickerCatalog({ groups: state?.groups, acpCatalog, accountProviderName, builtinFavorites, t }),
    [state?.groups, acpCatalog, accountProviderName, builtinFavorites, t],
  );
  const currentProviderId = state?.current?.provider || '';
  const currentCategory = resolveCurrentCategory(categories, currentProviderId, t);
  const currentChoice = useMemo(() => findCurrentChoice(state, allChoices), [allChoices, state?.current]);
  const effectiveActiveTab =
    activeTab === 'favorites' || filterTabs.some((tab) => tab.id === activeTab)
      ? activeTab
      : filterTabs[0]?.id ?? 'builtin';
  const filteredCategories = useMemo(
    () => filterPickerCategories(categories, effectiveActiveTab, query, rankByName),
    [categories, effectiveActiveTab, query],
  );
  const preview = useMemo(
    () => derivePickerPreview({
      state,
      allChoices,
      filteredCategories,
      highlightedIndex,
      stagedModel,
      sessionId,
      optionState,
    }),
    [state, allChoices, filteredCategories, highlightedIndex, stagedModel, sessionId, optionState],
  );

  const { reasoning, effortLabel } = deriveReasoningState({
    state, currentChoice, t,
  });

  const pickerRefs = {
    lastActionRef, mountedRef, toastSeq, rootRef, triggerRef, searchRef,
    menuRef, groupsRef, itemRefs, prevSessionIdRef, loadRef,
  };
  const pickerSetters = {
    setDetailPane, setOpen, setQuery, setStagedModel, setHighlightedIndex, setSelectionFocus,
    setActiveTab, setToast, setFailedAction, setOptionState, setSavingOption, setMenuPos,
  };

  usePickerEffects({
    refs: pickerRefs,
    state: { open, mounted, preview, effectiveActiveTab, detailPane, query },
    actions: pickerSetters,
    host: { available, directory, sessionId, rpc, loadRef, refreshAcpCatalog },
  });

  if (!available) return null;

  const busy = Boolean(locked || state?.pending);
  const actions = createPickerActions({
    refs: pickerRefs,
    state: {
      directoryState: state,
      busy,
      savingOption,
      preview,
      currentProviderId,
      filterTabs,
      detailPane,
      stagedModel,
    },
    actions: pickerSetters,
    host: { rpc, load, select, sessionId, refreshAcpCatalog, t },
  });
  const waiting = state?.current === null && state?.status === 'loading';
  const labels = buildTriggerLabels({ state, currentChoice, currentCategory, effortLabel, waiting, t });
  const pushToast = (text) => { setFailedAction(null); toastSeq.current += 1; setToast({ seq: toastSeq.current, text }); };
  const toggleFavorite = (cat, model) => {
    if (!cat || !model) return;
    if (!cat.isExternal || !cat.acpAgentId) {
      const favKey = `${cat.id}::${model.id}`;
      const list = Array.isArray(builtinFavorites) ? builtinFavorites : [];
      const exists = list.includes(favKey) || list.includes(model.id);
      const next = exists
        ? list.filter((item) => item !== favKey && item !== model.id)
        : [...list, favKey];
      setBuiltinFavorites(next);
      saveBuiltinFavorites(next);
      if (effectiveActiveTab === 'favorites' && exists && stagedModel?.provider === cat.id && stagedModel?.model === model.id) {
        setStagedModel(null);
      }
      return;
    }
    const target = (acpCatalog || []).find((a) => a.id === cat.acpAgentId);
    if (!target) return;
    const prevFavs = Array.isArray(target.favoriteModels) ? target.favoriteModels : [];
    const wasFav = prevFavs.includes(model.id);
    if (effectiveActiveTab === 'favorites' && wasFav && stagedModel?.provider === cat.id && stagedModel?.model === model.id) {
      setStagedModel(null);
    }
    const nextFavs = prevFavs.includes(model.id)
      ? prevFavs.filter((item) => item !== model.id)
      : [...prevFavs, model.id];
    setAcpCatalog((cur) =>
      (cur || []).map((a) => (a.id === target.id ? { ...a, favoriteModels: nextFavs } : a)),
    );
    if (typeof rpc === 'function') {
      void rpc('agent/save', { agent: { id: target.id, favoriteModels: nextFavs } })
        .then((res) => {
          if (mountedRef.current && Array.isArray(res?.agents)) setAcpCatalog(res.agents);
        })
        .catch(() => {
          if (mountedRef.current) setAcpCatalog((cur) => (cur || []).map((a) => (a.id === target.id ? { ...a, favoriteModels: prevFavs } : a)));
        });
    }
  };
  const exitDetail = () => {
    setDetailPane(null);
    setStagedModel(null);
    const focusSearch = () => searchRef.current?.focus();
    if (typeof queueMicrotask === 'function') queueMicrotask(focusSearch);
    else setTimeout(focusSearch, 0);
  };

  return h(
    'div',
    {
      ref: rootRef,
      className: 'dsh-acp-ms-root',
      onBlur: actions.onRootBlur,
      onKeyDown: (event) => handlePickerKeyDown(event, {
        open, close: actions.close, busy, visibleModels: preview.visibleModels, activeModelIndex: preview.activeModelIndex,
        setStagedModel, setHighlightedIndex, filterTabs, effectiveActiveTab, setActiveTab, chooseModel: actions.chooseModel,
        searchEl: searchRef.current, menuEl: menuRef.current, detailPane, exitDetail,
      }),
      onMouseDown: (event) => {
        if (event.target instanceof Element && event.target.closest('button') !== null) event.preventDefault();
      },
    },
    renderPickerTriggerButton({
      triggerRef, id, open, busy, waiting, selectionFocus, setSelectionFocus, locked, labels, currentCategory, state, effortLabel, reasoning,
      onToggle: () => { if (open) actions.close(true); else actions.show(); }, t,
    }),
    mounted
      ? createPortal(
          renderPickerPopoverMenu({
            menuRef, id, menuPos, state, busy, motionState, open, filterTabs, effectiveActiveTab, setActiveTab,
            stagedModel, setStagedModel, setHighlightedIndex, searchRef, query, setQuery, groupsRef,
            filteredCategories, allChoices,
            itemRefs, locked, close: actions.close, triggerRef, renderHostOptions, renderHostPane, detailPane,
            setDetailPane, exitDetail, computeEffortChoices, sessionId,
            ...preview, chooseModel: actions.chooseModel, chooseModelWithEffort: actions.chooseModelWithEffort,
            chooseOption: actions.chooseOption, onToggleFavorite: toggleFavorite,
            savingOption, t, reportHostOptionFailure: pushToast,
            onManageAgents: () => { actions.close(false); if (openAgentSettings?.() === false) pushToast(t('error.settingsNav')); },
          }),
          document.body,
        )
      : null,
    buildToastElement({ toast, failedAction, setFailedAction, setToast, actions, rootRef, t }),
  );
}
