import {
  h,
  Input,
  MenuSurface,
  StateDot,
  IconCloseFillRegular,
  IconCheckOutlineRegular,
  IconSettingsOutline16,
} from './primitives.js';
import { MEASURE_STYLE, isMacPlatform, parseModelDisplay, shouldShowModelSubId } from './utils.js';
import { renderOptionField, resolveOptionValue } from './option-control.js';
import { ProviderLogo, StarIcon } from './provider-icons.js';

export function buildModelSelection(catId, model, selected, current) {
  const defaultEffort = model.reasoning?.defaultEffort;
  if (defaultEffort === undefined) return { provider: catId, model: model.id };
  const reasoningEffort = selected ? current?.reasoningEffort ?? defaultEffort : defaultEffort;
  return { provider: catId, model: model.id, reasoningEffort };
}

function resolveRowCheckNode(selectingThis, selected) {
  if (selectingThis) return h(StateDot, { state: 'ongoing', size: 14 });
  if (selected) return h(IconCheckOutlineRegular);
  return null;
}

function resolveCurrentEffortLabel(selected, rowEfforts, current, model) {
  if (!selected || rowEfforts.length === 0) return null;
  const activeEffort = current?.reasoningEffort ?? model.reasoning?.defaultEffort;
  return rowEfforts.find((choice) => choice.effort === activeEffort)?.label ?? activeEffort;
}

function renderRowRouteBadge(parsed, model) {
  if (parsed.route) return h('span', { className: 'dsh-acp-ms-route-pill' }, parsed.route);
  if (shouldShowModelSubId(parsed.title, model.id)) {
    return h('span', { className: 'dsh-acp-ms-option-sub' }, model.id);
  }
  return null;
}

function renderRowIdleMeta(currentEffortLabel, idx, shortcutPrefix, checkNode) {
  let metaNode = null;
  if (currentEffortLabel) {
    metaNode = h('span', { className: 'dsh-acp-ms-row-effort dsh-acp-ms-row-idle-meta' }, currentEffortLabel);
  } else if (idx < 9) {
    metaNode = h('kbd', { className: 'dsh-acp-ms-kbd dsh-acp-ms-row-idle-meta', 'aria-hidden': true }, `${shortcutPrefix}${idx + 1}`);
  }
  return h(
    'span',
    { className: 'dsh-acp-ms-row-idle' },
    metaNode,
    h('span', { className: 'dsh-acp-ms-check', 'aria-hidden': true }, checkNode),
  );
}

function renderPickerModelRow({
  cat,
  model,
  idx,
  id,
  current,
  pending,
  activeModelIndex,
  stagedModel,
  busy,
  itemRefs,
  setHighlightedIndex,
  chooseModel,
  onToggleFavorite,
  computeEffortChoices,
  shortcutPrefix,
  t,
}) {
  const selected = current?.provider === cat.id && current?.model === model.id;
  const selectingThis = pending?.provider === cat.id && pending?.model === model.id;
  const isStaged = Boolean(stagedModel && stagedModel.provider === cat.id && stagedModel.model === model.id);
  const selection = buildModelSelection(cat.id, model, selected, current);
  const parsed = parseModelDisplay(model.name, model.id);
  const rowEfforts = computeEffortChoices(model.reasoning, t);
  const checkNode = resolveRowCheckNode(selectingThis, selected);
  const currentEffortLabel = resolveCurrentEffortLabel(selected, rowEfforts, current, model);
  const routeBadge = renderRowRouteBadge(parsed, model);
  const isFav = Boolean(model.favorite);

  return h(
    'div',
    {
      key: `${cat.id}/${model.id}`,
      className: 'dsh-acp-ms-option',
      'data-active': idx === activeModelIndex ? 'true' : undefined,
      'data-selected': selected ? 'true' : undefined,
      'data-staged': isStaged ? 'true' : undefined,
      'data-has-efforts': rowEfforts.length > 0 ? 'true' : undefined,
      onMouseMove:
        busy || stagedModel || idx === activeModelIndex
          ? undefined
          : () => setHighlightedIndex(idx),
    },
    h(
      'button',
      {
        ref: (node) => {
          itemRefs.current[idx] = node;
        },
        id: `${id}-model-${idx}`,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': selected,
        tabIndex: -1,
        disabled: busy,
        className: 'dsh-acp-ms-option-main',
        title: shouldShowModelSubId(parsed.full, model.id) ? `${parsed.full} (${model.id})` : parsed.full,
        onFocus: busy || stagedModel ? undefined : () => setHighlightedIndex(idx),
        onClick: () => void chooseModel(selection, cat, {
          hasEfforts: rowEfforts.length > 0,
          idx,
        }),
      },
      h(
        'span',
        { className: 'dsh-acp-ms-option-copy' },
        h(ProviderLogo, {
          providerId: cat.id,
          id: cat.acpAgentId,
          baseAgentId: cat.baseAgentId,
          registryAgentId: cat.registryAgentId,
          iconUrl: cat.icon,
          label: cat.name,
          instanceIndex: cat.instanceIndex,
          size: 14,
        }),
        h('span', { className: 'dsh-acp-ms-option-name' }, parsed.title),
        routeBadge,
      ),
      renderRowIdleMeta(currentEffortLabel, idx, shortcutPrefix, checkNode),
    ),
    h(
      'button',
      {
        type: 'button',
        tabIndex: -1,
        disabled: busy,
        className: 'dsh-acp-ms-fav-btn',
        'data-fav': isFav ? 'true' : undefined,
        'aria-label': isFav ? t('picker.unstarModel') : t('picker.starModel'),
        'aria-pressed': isFav,
        title: isFav ? t('picker.unstarModel') : t('picker.starModel'),
        onClick: (event) => {
          event.stopPropagation();
          onToggleFavorite?.(cat, model);
        },
      },
      h(StarIcon, { filled: isFav, size: 13 }),
    ),
  );
}

function renderPickerCategoryGroup({
  cat,
  startIdx,
  groupIndex,
  hasSidePanel,
  id,
  state,
  activeModelIndex,
  stagedModel,
  busy,
  itemRefs,
  setHighlightedIndex,
  chooseModel,
  onToggleFavorite,
  computeEffortChoices,
  shortcutPrefix,
  t,
}) {
  return h(
    'div',
    {
      key: cat.id,
      className: 'dsh-acp-ms-cat',
      'data-external': cat.isExternal ? 'true' : undefined,
    },
    h(
      'div',
      { className: 'dsh-acp-ms-cat-header' },
      h(
        'div',
        { className: 'dsh-acp-ms-cat-left' },
        h(ProviderLogo, {
          providerId: cat.id,
          id: cat.acpAgentId,
          baseAgentId: cat.baseAgentId,
          registryAgentId: cat.registryAgentId,
          iconUrl: cat.icon,
          label: cat.name,
          instanceIndex: cat.instanceIndex,
          size: 13,
        }),
        h(
          'span',
          { className: 'dsh-acp-ms-cat-kind', 'data-acp': cat.isExternal ? 'true' : undefined },
          cat.isExternal ? 'ACP' : 'API',
        ),
        h('span', { className: 'dsh-acp-ms-cat-title' }, cat.name),
        cat.vendor ? h('span', { className: 'dsh-acp-ms-cat-vendor' }, `· ${cat.vendor}`) : null,
      ),
      h(
        'div',
        { className: 'dsh-acp-ms-cat-right' },
        groupIndex === 0 && hasSidePanel
          ? h('span', { className: 'dsh-acp-ms-inline-hint' }, t('menu.inlineHint'))
          : null,
        h('span', { className: 'dsh-acp-ms-cat-count' }, String((cat.models || []).length)),
      ),
    ),
    (cat.models || []).map((model, offset) =>
      renderPickerModelRow({
        cat,
        model,
        idx: startIdx + offset,
        id,
        current: state?.current,
        pending: state?.pending,
        activeModelIndex,
        stagedModel,
        busy,
        itemRefs,
        setHighlightedIndex,
        chooseModel,
        onToggleFavorite,
        computeEffortChoices,
        shortcutPrefix,
        t,
      }),
    ),
  );
}

export function renderModelOptionsStrip({
  editableOptions,
  optionSelections,
  optionsReady,
  previewIsCurrent,
  sessionId,
  busy,
  savingOption,
  chooseOption,
  t,
}) {
  if (editableOptions.length === 0) return null;
  const controlDisabled = !sessionId || busy || savingOption !== null || !previewIsCurrent || !optionsReady;
  return h(
    'div',
    { className: 'dsh-acp-ms-model-options' },
    !sessionId ? h('div', { className: 'dsh-acp-ms-option-note' }, t('options.needsSession')) : null,
    sessionId && !previewIsCurrent
      ? h('div', { className: 'dsh-acp-ms-option-note' }, t('options.selectModelFirst'))
      : null,
    editableOptions.map((option) =>
      renderOptionField({
        option,
        value: resolveOptionValue(optionSelections, option),
        disabled: controlDisabled,
        onChange: chooseOption,
        t,
        className: `dsh-acp-ms-option-field${option.type === 'boolean' ? ' dsh-acp-ms-boolean-option' : ''}`,
        labelClassName: 'dsh-acp-ms-option-label',
      }),
    ),
  );
}

function renderProviderSidebar({
  filterTabs,
  effectiveActiveTab,
  setActiveTab,
  setStagedModel,
  setHighlightedIndex,
  searchRef,
  t,
}) {
  const switchTab = (tabId) => {
    setActiveTab(tabId);
    setStagedModel?.(null);
    setHighlightedIndex(0);
    searchRef.current?.focus();
  };

  return h(
    'div',
    {
      key: 'sidebar',
      'data-model-picker-sidebar': 'true',
      className: 'dsh-acp-ms-sidebar',
      role: 'tablist',
      'aria-orientation': 'vertical',
      'aria-label': t('menu.agent'),
    },
    h(
      'button',
      {
        key: 'favorites',
        type: 'button',
        role: 'tab',
        tabIndex: effectiveActiveTab === 'favorites' ? 0 : -1,
        'aria-selected': effectiveActiveTab === 'favorites',
        'aria-label': t('picker.favorites'),
        title: t('picker.favorites'),
        'data-tab-id': 'favorites',
        'data-active': effectiveActiveTab === 'favorites' ? 'true' : undefined,
        className: 'dsh-acp-ms-tab dsh-acp-ms-sidebar-btn dsh-acp-ms-sidebar-fav',
        onClick: () => switchTab('favorites'),
      },
      h(StarIcon, { filled: effectiveActiveTab === 'favorites', size: 15 }),
    ),
    filterTabs.length > 0 ? h('div', { className: 'dsh-acp-ms-sidebar-sep', 'aria-hidden': true }) : null,
    filterTabs.map((tab) =>
      h(
        'button',
        {
          key: tab.id,
          type: 'button',
          role: 'tab',
          tabIndex: effectiveActiveTab === tab.id ? 0 : -1,
          'aria-selected': effectiveActiveTab === tab.id,
          'aria-label': tab.label,
          title: tab.label,
          'data-tab-id': tab.id,
          'data-active': effectiveActiveTab === tab.id ? 'true' : undefined,
          className: 'dsh-acp-ms-tab dsh-acp-ms-sidebar-btn',
          onClick: () => switchTab(tab.id),
        },
        h(ProviderLogo, {
          providerId: tab.id,
          id: tab.acpAgentId,
          baseAgentId: tab.baseAgentId,
          registryAgentId: tab.registryAgentId,
          iconUrl: tab.icon,
          label: tab.label,
          instanceIndex: tab.instanceIndex,
          size: 18,
        }),
      ),
    ),
  );
}

function renderRightEffortAndOptionsPane({
  previewCategory,
  previewModel,
  previewEfforts,
  editableOptions,
  optionSelections,
  optionsReady,
  previewIsCurrent,
  sessionId,
  state,
  busy,
  savingOption,
  chooseOption,
  chooseModelWithEffort,
  t,
}) {
  const parsed = previewModel ? parseModelDisplay(previewModel.name, previewModel.id) : { title: '' };
  const isCurrentModel =
    previewCategory && previewModel && state?.current?.provider === previewCategory.id && state?.current?.model === previewModel.id;
  const activeEffort = isCurrentModel
    ? state?.current?.reasoningEffort ?? previewModel.reasoning?.defaultEffort
    : previewModel?.reasoning?.defaultEffort;

  return h(
    'div',
    {
      key: 'effort-pane',
      'data-model-picker-effort': 'true',
      className: 'dsh-acp-ms-effort-pane scrollable',
    },
    previewEfforts.length === 0 && editableOptions.length === 0
      ? [
          h('div', { key: 'head', className: 'dsh-acp-ms-side-head' }, t('picker.optionsTitle')),
          h('div', { key: 'empty', className: 'dsh-acp-ms-option-note' }, t('picker.noEffort')),
        ]
      : null,
    previewEfforts.length > 0
      ? [
          h('div', { key: 'head', className: 'dsh-acp-ms-side-head' }, t('menu.effort')),
          h(
            'div',
            { key: 'efforts', className: 'dsh-acp-ms-effort-list', role: 'group', 'aria-label': t('menu.effort') },
            previewEfforts.map((choice) => {
              const isActive = activeEffort === choice.effort;
              return h(
                'button',
                {
                  key: choice.key,
                  type: 'button',
                  role: 'menuitemradio',
                  'aria-checked': isActive,
                  disabled: busy,
                  'data-active': isActive ? 'true' : undefined,
                  className: 'dsh-acp-ms-effort-btn',
                  title: `${parsed.title} · ${choice.label}`,
                  'aria-label': `${parsed.title} ${choice.label}`,
                  onClick: (event) => {
                    event.stopPropagation();
                    void chooseModelWithEffort(previewCategory, previewModel, choice.effort);
                  },
                },
                h('span', { className: 'dsh-acp-ms-effort-btn-label' }, choice.label),
                isActive ? h('span', { className: 'dsh-acp-ms-check', 'aria-hidden': true }, h(IconCheckOutlineRegular, { size: 13 })) : null,
              );
            }),
          ),
        ]
      : null,
    editableOptions.length > 0
      ? [
          previewEfforts.length > 0 ? h('div', { key: 'sep', className: 'dsh-acp-ms-side-sep' }) : null,
          renderModelOptionsStrip({
            editableOptions,
            optionSelections,
            optionsReady,
            previewIsCurrent,
            sessionId,
            busy,
            savingOption,
            chooseOption,
            t,
          }),
        ]
      : null,
  );
}

function renderPickerDetailPane({ detailPane, locked, busy, close, triggerRef, reportHostOptionFailure, renderHostPane, exitDetail, t }) {
  return h(
    'div',
    { className: 'dsh-acp-ms-detail' },
    h(
      'div',
      { className: 'dsh-acp-ms-detail-head' },
      h(
        'button',
        {
          type: 'button',
          className: 'dsh-acp-ms-back-btn',
          onClick: exitDetail,
        },
        `← ${t('action.back')}`,
      ),
      h('span', { className: 'dsh-acp-ms-detail-title' }, detailPane.title || detailPane.key),
    ),
    h(
      'div',
      { className: 'dsh-acp-ms-detail-body scrollable' },
      renderHostPane?.(detailPane.key, {
        locked: locked || busy,
        dismiss: () => {
          close();
          triggerRef.current?.focus();
        },
        reportFailure: reportHostOptionFailure,
      }),
    ),
  );
}

export function renderPickerPopoverMenu(props) {
  const {
    menuRef,
    id,
    menuPos,
    state,
    busy,
    motionState,
    open,
    filterTabs,
    effectiveActiveTab,
    setActiveTab,
    setStagedModel,
    setHighlightedIndex,
    searchRef,
    query,
    setQuery,
    activeModelIndex,
    groupsRef,
    filteredCategories,
    allChoices,
    previewCategory,
    previewModel,
    editableOptions,
    computeEffortChoices,
    locked,
    close,
    triggerRef,
    renderHostOptions,
    onManageAgents,
    reportHostOptionFailure,
    detailPane,
    setDetailPane,
    t,
  } = props;

  const shortcutPrefix = isMacPlatform() ? '⌘' : 'Ctrl+';
  let nextIdx = 0;
  const groupsWithOffsets = filteredCategories.map((cat) => {
    const startIdx = nextIdx;
    nextIdx += (cat.models || []).length;
    return { cat, startIdx };
  });

  const previewEfforts = previewModel ? computeEffortChoices(previewModel.reasoning, t) : [];
  const hasSidePanel = previewEfforts.length > 0 || (editableOptions?.length || 0) > 0;
  const emptyKey =
    effectiveActiveTab === 'favorites' && !query.trim()
      ? 'picker.favoritesEmpty'
      : allChoices.length === 0
        ? 'empty.models'
        : 'search.empty';

  return h(
    MenuSurface,
    {
      ref: menuRef,
      id: `${id}-menu`,
      className: 'dsh-acp-ms-menu',
      'data-has-side-panel': hasSidePanel ? 'true' : undefined,
      style: menuPos ?? MEASURE_STYLE,
      role: 'dialog',
      'aria-label': t('menu.aria'),
      'aria-busy': state?.status === 'loading' || busy,
      'data-dsh-motion': 'popover',
      'data-state': motionState,
      'aria-hidden': open ? undefined : true,
    },
    detailPane
      ? renderPickerDetailPane(props)
      : [
          h(
            'div',
            { key: 'body', className: 'dsh-acp-ms-body' },
            renderProviderSidebar({
              filterTabs,
              effectiveActiveTab,
              setActiveTab,
              setStagedModel,
              setHighlightedIndex,
              searchRef,
              t,
            }),
            h(
              'div',
              { key: 'center', className: 'dsh-acp-ms-center' },
              h(
                'div',
                { key: 'search', className: 'dsh-acp-ms-search-row' },
                h(Input, {
                  ref: searchRef,
                  className: `dsh-acp-ms-search${query !== '' ? ' dsh-acp-ms-search-with-query' : ''}`,
                  type: 'text',
                  role: 'searchbox',
                  'aria-label': t('search.placeholder'),
                  'aria-controls': `${id}-models`,
                  'aria-activedescendant': activeModelIndex < 0 ? undefined : `${id}-model-${activeModelIndex}`,
                  placeholder: t('search.placeholder'),
                  value: query,
                  readOnly: busy,
                  onChange: (e) => {
                    setStagedModel?.(null);
                    setQuery(e.target.value);
                    setHighlightedIndex(0);
                  },
                }),
                query !== ''
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-acp-ms-search-clear',
                        'aria-label': t('search.clear'),
                        disabled: busy,
                        onClick: () => {
                          setStagedModel?.(null);
                          setQuery('');
                          setHighlightedIndex(0);
                          searchRef.current?.focus();
                        },
                      },
                      h(IconCloseFillRegular),
                    )
                  : null,
              ),
              h(
                'div',
                {
                  key: 'groups',
                  ref: groupsRef,
                  id: `${id}-models`,
                  className: 'dsh-acp-ms-groups scrollable',
                  role: 'menu',
                  'aria-label': t('menu.model'),
                  hidden: filteredCategories.length === 0,
                },
                groupsWithOffsets.map(({ cat, startIdx }, groupIndex) =>
                  renderPickerCategoryGroup({ ...props, cat, startIdx, groupIndex, hasSidePanel, shortcutPrefix }),
                ),
              ),
              filteredCategories.length === 0
                ? h(
                    'div',
                    { key: 'empty', className: 'dsh-acp-ms-empty', role: 'status' },
                    t(emptyKey),
                  )
                : null,
            ),
            renderRightEffortAndOptionsPane({
              ...props,
              previewEfforts,
            }),
          ),
          h(
            'div',
            { key: 'footer', className: 'dsh-acp-ms-footer' },
            h(
              'div',
              { className: 'dsh-acp-ms-session-options' },
              renderHostOptions({
                locked: locked || busy,
                dismiss: () => {
                  close();
                  triggerRef.current?.focus();
                },
                openPane: (pane) => setDetailPane(pane),
                reportFailure: reportHostOptionFailure,
              }),
            ),
            h(
              'button',
              { type: 'button', className: 'dsh-acp-ms-manage-btn', disabled: locked, onClick: onManageAgents },
              h(IconSettingsOutline16, { size: 13 }),
              h('span', null, t('menu.manageAgents')),
            ),
          ),
        ],
  );
}
