import { runtimeBundle } from './agent-runtime.js';
import { isForbiddenModelOption } from './shared-patterns.js';
import {
  CONFIG_RPC_TIMEOUT_MS,
  abortSignalError,
  raceWithSignalAndTimeout,
} from './acp-session-utils.js';

/**
 * Raw session configOptions → normalized [{id, name}] model list. The model
 * select is identified by `category: 'model'` or `id: 'model'`; options may be
 * flat {value,name} entries or grouped {options:[…]} categories.
 */
export function isReasoningOption(option) {
  return option?.type === 'select' && (option.role === 'reasoning'
    || ['thought_level', 'reasoning_effort'].includes(option.category)
    || /effort|thought|thinking/i.test(option.id));
}

export function optionChoiceId(value) {
  return value === '' ? runtimeBundle().providers.AcpSessionConfig.ACP_EMPTY_OPTION_VALUE : value;
}

export function configOptionDescriptors(configOptions) {
  const rawOptions = (configOptions || [])
    .filter((option) => option.id !== 'model' && option.category !== 'model' && !isForbiddenModelOption(option))
    .map((option) => option.type === 'select' && option.currentValue === undefined ? { ...option, currentValue: '' } : option);
  return runtimeBundle().modelOptionDescriptors({ configOptions: rawOptions, modeState: undefined })
    .filter((option) => !isForbiddenModelOption(option))
    .map((option) => {
      const raw = rawOptions.find((entry) => entry.id === option.id);
      return { ...option, name: option.label, category: raw?.category,
        ...(isReasoningOption({ ...option, category: raw?.category }) ? { role: 'reasoning' } : {}),
        ...(option.type === 'select' ? { options: option.options.map((choice) => ({ ...choice, name: choice.label })) } : {}) };
    });
}

export function modelsFromConfigOptions(configOptions, modelState) {
  const found = [];
  const descriptors = configOptionDescriptors(configOptions);
  const modelOption = (configOptions || []).find(
    (option) => option?.type === 'select' && (option.category === 'model' || option.id === 'model'),
  );
  const currentModelId = modelOption?.currentValue !== undefined
    ? String(modelOption.currentValue)
    : (modelState?.currentModelId ? String(modelState.currentModelId) : '');
  for (const opt of configOptions || []) {
    if (opt?.type === 'select' && (opt.category === 'model' || opt.id === 'model')) {
      for (const item of opt.options || []) {
        if (Array.isArray(item?.options)) {
          for (const sub of item.options) {
            if (sub?.value) found.push({ id: String(sub.value), name: String(sub.name || sub.value) });
          }
        } else if (item?.value) {
          found.push({ id: String(item.value), name: String(item.name || item.value) });
        }
      }
    }
  }
  if (found.length === 0 && modelState?.availableModels) {
    for (const model of modelState.availableModels) found.push({ id: model.modelId, name: model.name || model.modelId });
  }
  const metadata = modelOptionMetadata(descriptors);
  return found.map((model) => (
    found.length === 1 || (currentModelId && model.id === currentModelId)
      ? { ...model, ...metadata }
      : model
  ));
}

export function parseModelVariant(modelId) {
  const text = String(modelId || '').trim();
  const bracket = text.indexOf('[');
  if (bracket <= 0 || !text.endsWith(']')) return { modelId: text, options: new Map() };
  const suffix = text.slice(bracket + 1, -1);
  const options = new Map();
  for (const part of suffix.split(',')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const id = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (id && value) options.set(id, value);
  }
  if (suffix.trim() && options.size === 0) return { modelId: text, options };
  return { modelId: text.slice(0, bracket), options };
}

async function syncVariantOptions(conn, variantOptions, options, signal) {
  if (!variantOptions?.size) return;
  const descriptors = configOptionDescriptors(options);
  for (const [id, rawValue] of variantOptions) {
    const option = descriptors.find((item) => item.id === id);
    if (!option) continue;
    const value = option.type === 'boolean' ? rawValue === 'true' : rawValue;
    if (option.type === 'select' && !option.options.some((choice) => choice.id === value)) continue;
    if (option.currentValue === value) continue;
    await conn.syncOption(id, value, signal);
  }
}

export function modelOptionMetadata(descriptors = []) {
  const options = descriptors.map((option) => ({ ...option, name: option.name || option.label || option.id,
    ...(option.type === 'select' ? { options: (option.options || []).map((choice) => ({ ...choice, name: choice.name || choice.label || choice.id })) } : {}) }));
  const effort = options.find(isReasoningOption);
  return { options, efforts: effort?.options || [], ...(effort?.currentValue !== undefined ? { defaultEffort: effort.currentValue } : {}) };
}

export function isRecoverableAcpHandshakeError(error, stage) {
  if (!error || error.name === 'AbortError') return false;
  // A timeout is not a stale-handshake signal: retrying would simply double
  // the wait on a provider that is already unreachable or wedged.
  if (error.code === 'ACP_RPC_TIMEOUT' || error.code === 'ETIMEDOUT') return false;
  return stage === 'ensureReady' || ['ACP_CONFIG_CATALOG_CHANGED', 'ACP_CONFIG_READ_FAILED', 'ACP_EMPTY_MODEL_CATALOG', 'ACP_SESSION_START_FAILED'].includes(error.code);
}

async function getConnectionConfigOptions(conn, signal) {
  try {
    return await raceWithSignalAndTimeout(conn.api.getConfigOptions(), signal, CONFIG_RPC_TIMEOUT_MS, 'ACP getConfigOptions');
  } catch (error) {
    if (signal?.aborted || !isRecoverableAcpHandshakeError(error, 'ensureReady')) throw error;
    const readError = new Error(error?.message || String(error), { cause: error });
    readError.code = 'ACP_CONFIG_READ_FAILED';
    throw readError;
  }
}

async function setConfigOptionWithRecovery(conn, id, value, signal, label) {
  const originalOptions = JSON.stringify(conn.configOptions || []);
  try {
    return await raceWithSignalAndTimeout(conn.api.setConfigOption(id, value), signal, CONFIG_RPC_TIMEOUT_MS, label);
  } catch (error) {
    if (error?.code !== -32602 || signal?.aborted) throw error;
    const updated = await getConnectionConfigOptions(conn, signal);
    if (!Array.isArray(updated) || JSON.stringify(updated) === originalOptions) throw error;
    conn._setConfigOptions(updated);
    conn._publishDiscoveredModels();
    const option = updated.find((entry) => entry.id === id);
    const choices = (option?.options || []).flatMap((entry) => entry?.options || [entry]);
    const valid = option?.type === 'boolean' ? typeof value === 'boolean' : option?.type === 'select' && choices.some((entry) => entry?.value === value);
    if (!valid) throw error;
    if (option.currentValue === value) return;
    try {
      return await raceWithSignalAndTimeout(conn.api.setConfigOption(id, value), signal, CONFIG_RPC_TIMEOUT_MS, label);
    } catch (retryError) {
      if (retryError?.code !== -32602 || signal?.aborted) throw retryError;
      const handshakeError = new Error(retryError.message, { cause: retryError });
      handshakeError.code = 'ACP_CONFIG_CATALOG_CHANGED';
      throw handshakeError;
    }
  }
}

export async function syncConnectionModelAndEffort(conn, modelId, reasoningEffort, signal, explicitEffort = false) {
  if (signal?.aborted) throw abortSignalError();
  const selected = parseModelVariant(modelId);
  const selectedModelId = selected.modelId;
  try {
    await conn.ensureReady(signal);
  } catch (error) {
    if (signal?.aborted || !isRecoverableAcpHandshakeError(error, 'ensureReady')) throw error;
    const startupError = new Error(error?.message || String(error), { cause: error });
    startupError.code = 'ACP_SESSION_START_FAILED';
    throw startupError;
  }
  // The connected account's current settings, not a saved/configured union,
  // determine whether a requested model can be selected.
  const currentOptions = await getConnectionConfigOptions(conn, signal);
  if (Array.isArray(currentOptions)) {
    conn._setConfigOptions(currentOptions);
    conn._publishDiscoveredModels();
  }
  let options = Array.isArray(conn.configOptions) ? conn.configOptions : [];
  const modelOption = options.find((option) => option?.type === 'select' && (option.category === 'model' || option.id === 'model'));
  if (((modelOption && Array.isArray(modelOption.options))
    || (!modelOption && Array.isArray(conn.modelState?.availableModels))
    || conn.wiring?.isAntigravity)
    && modelsFromConfigOptions(options, conn.modelState).length === 0) {
    const error = new Error(`ACP agent ${conn.agentConfig?.name} returned an empty model list.`);
    error.code = 'ACP_EMPTY_MODEL_CATALOG';
    throw error;
  }
  // 'default' is the synthetic composer entry for "agent's own default" —
  // it is never a valid ACP-side id, so it must not reach session/set_model.
  if (selectedModelId && selectedModelId !== 'default' && selectedModelId !== conn.currentModel) {
    try {
      if (conn.wiring?.isAntigravity && conn.handle?.service) {
        // ACP runtime AntigravityAdapterV2.applyModelSelection: never replaces a saved
        // selection with the default returned by a cold resume; rejects
        // models the account does not offer. Failures propagate (AC-007).
        const { providers, effect } = runtimeBundle();
        const applied = await raceWithSignalAndTimeout(
          effect.runCatch(
            providers.AntigravityAcpSupport.applyAntigravityAcpModelSelection({
              runtime: conn.handle.service,
            model: selectedModelId === 'antigravity-default' ? undefined : selectedModelId,
              defaultModel: undefined,
              mapError: (cause) => cause,
            }),
          ),
          signal,
          CONFIG_RPC_TIMEOUT_MS,
          `Antigravity model switch (${modelId})`,
        );
        conn.currentModel = applied || selectedModelId;
        conn._refreshSeq += 1;
      } else {
        const modelOpt = options.find(
          (opt) => opt?.type === 'select' && (opt.category === 'model' || opt.id === 'model'),
        );
        if (modelOpt?.id) {
          // Reject ids the agent never advertised (the runtime's own
          // allowed-values check would too, but only when customModels was
          // passed — validate here so the error names the model).
          const known = new Set(modelsFromConfigOptions(options).map((m) => m.id));
          for (const id of conn._customModels || []) known.add(id);
          if (known.size > 0 && !known.has(selectedModelId) && !known.has(modelId)) {
            throw new Error(`ACP agent "${conn.agentConfig?.name}" has no model "${modelId}".`);
          }
          await raceWithSignalAndTimeout(
            setConfigOptionWithRecovery(conn, modelOpt.id, selectedModelId, signal, `ACP model switch (${modelId})`).catch((error) => {
              if (error?.code !== -32601) throw error;
              return conn.api.setSessionModel(selectedModelId).catch((fallbackError) => {
                if (fallbackError?.code !== -32601) throw fallbackError;
                return conn.api.setModel(selectedModelId);
              });
            }),
            signal,
            CONFIG_RPC_TIMEOUT_MS,
            `ACP model switch (${modelId})`,
          );
        } else {
          await raceWithSignalAndTimeout(
            conn.api.setSessionModel(selectedModelId).catch((error) => {
              if (error.code !== -32601) throw error;
              return conn.api.setModel(selectedModelId);
            }),
            signal,
            CONFIG_RPC_TIMEOUT_MS,
            `ACP model switch (${modelId})`,
          );
        }
        conn.currentModel = selectedModelId;
        conn._refreshSeq += 1;
      }
    } catch (err) {
      if (err?.code === 'ACP_RPC_TIMEOUT') {
        void conn.close().catch(() => {});
      }
      throw err;
    }
    // Model changes can replace the effort/option catalog. Validate the
    // selected model's settings, not the previous model's advertised values.
    conn.currentEffort = undefined;
    const selectedOptions = await getConnectionConfigOptions(conn, signal);
    if (Array.isArray(selectedOptions)) {
      conn._setConfigOptions(selectedOptions);
      options = selectedOptions;
      conn._publishDiscoveredModels();
    }
  }

  await syncVariantOptions(conn, selected.options, options, signal);

  if (reasoningEffort && reasoningEffort !== conn.currentEffort) {
    const effortOpt = configOptionDescriptors(options).find(isReasoningOption);
    if (effortOpt?.id) {
      const values = effortOpt.options.map((item) => item.id);
      if (!values.includes(reasoningEffort)) throw new Error(`Unsupported reasoning effort "${reasoningEffort}". Available: ${values.join(', ')}.`);
      await conn.syncOption(effortOpt.id, reasoningEffort, signal);
    } else if (reasoningEffort !== 'medium' || explicitEffort) {
      // Medium was the legacy composer's implicit default. Preserve that
      // caller contract; new explicit settings are checked before spawning.
      throw new Error(`ACP agent "${conn.agentConfig.name}" does not advertise reasoning effort settings.`);
    }
  }
}

function selectRuntimeModeId(conn, interactionMode, policy, candidateIds) {
  const findMatch = (pattern) => candidateIds.find((id) => pattern.test(id));
  if (interactionMode === 'plan') {
    return findMatch(/^plan$/i) || findMatch(/^read[-_ ]?only$/i);
  }
  if (policy?.sandboxPolicy?.type === 'readOnly') {
    return findMatch(/^read[-_ ]?only$/i) || findMatch(/^plan$/i);
  }
  if (conn.wiring?.isAntigravity && policy) {
    const agySupport = runtimeBundle().providers.AntigravityAcpSupport;
    const rawTarget = agySupport.antigravityPermissionMode(policy.runtimeMode);
    if (!rawTarget) return undefined;
    const modeState = { availableModes: candidateIds.map((id) => ({ id })) };
    return agySupport.antigravitySessionMode(rawTarget, modeState);
  }
  if (policy?.runtimeMode === 'full-access') {
    return findMatch(/^(agent[-_ ]?full[-_ ]?access|bypassPermissions|bypass[-_ ]?permissions|full[-_ ]?access|yolo)$/i);
  }
  if (policy?.runtimeMode === 'auto-accept-edits') {
    return findMatch(/^(acceptEdits|auto[-_ ]?edit)$/i);
  }
  if (policy?.sandboxPolicy?.type === 'workspaceWrite') {
    return findMatch(/^workspace[-_ ]?write$/i) || findMatch(/^(default|code|agent)$/i);
  }
  return findMatch(/^(default|code|agent)$/i);
}

export async function syncConnectionRuntimeMode(conn, interactionMode, signal) {
  signal?.throwIfAborted();
  const policy = conn.getRuntimePolicy?.(conn);
  const availableIds = (conn.availableModes || []).map((entry) => entry.id).filter(Boolean);
  const modeOpt = (conn.configOptions || []).find(
    (opt) => opt?.type === 'select' && (opt.category === 'mode' || opt.id === 'mode'),
  );
  const configModeIds = (modeOpt?.options || [])
    .flatMap((entry) => entry?.options || [entry])
    .map((entry) => (typeof entry?.value === 'string' ? entry.value : ''))
    .filter(Boolean);
  const allIds = [...new Set([...availableIds, ...configModeIds])];
  const mode = selectRuntimeModeId(conn, interactionMode, policy, allIds);
  const currentMode = modeOpt?.currentValue !== undefined ? String(modeOpt.currentValue) : conn.currentModeId;
  if (!mode || mode === currentMode) return;
  const inAvailable = availableIds.includes(mode) || (availableIds.length === 0 && !modeOpt);
  const inConfig = Boolean(modeOpt?.id && configModeIds.includes(mode));
  if (inAvailable && typeof conn.api?.setMode === 'function') {
    try {
      await raceWithSignalAndTimeout(
        conn.api.setMode(mode),
        signal,
        CONFIG_RPC_TIMEOUT_MS,
        `ACP setMode(${mode})`,
      );
    } catch (err) {
      if (err?.code === -32601 && inConfig && typeof conn.api?.setConfigOption === 'function') {
        await raceWithSignalAndTimeout(
          conn.api.setConfigOption(modeOpt.id, mode),
          signal,
          CONFIG_RPC_TIMEOUT_MS,
          `ACP setConfigOption(mode=${mode})`,
        );
      } else {
        throw err;
      }
    }
  } else if (inConfig && typeof conn.api?.setConfigOption === 'function') {
    await raceWithSignalAndTimeout(
      conn.api.setConfigOption(modeOpt.id, mode),
      signal,
      CONFIG_RPC_TIMEOUT_MS,
      `ACP setConfigOption(mode=${mode})`,
    );
  } else {
    return;
  }
  conn.currentModeId = mode;
  if (modeOpt) modeOpt.currentValue = mode;
  conn._refreshSeq += 1;
}

export async function syncConnectionOption(conn, id, value, signal) {
  const currentOptions = await getConnectionConfigOptions(conn, signal);
  if (Array.isArray(currentOptions)) conn._setConfigOptions(currentOptions);
  const option = conn.configOptions.find((entry) => entry.id === id);
  if (id === 'model' || option?.category === 'model') throw new Error('Select models with model, not options.');
  if (isForbiddenModelOption({ id, category: option?.category })) throw new Error('Permission and interaction settings must use runtime_mode and interaction_mode; model options cannot raise permissions.');
  const wireValue = value === runtimeBundle().providers.AcpSessionConfig.ACP_EMPTY_OPTION_VALUE ? '' : value;
  const choices = (option?.options || []).flatMap((entry) => entry.options || [entry]);
  const valid = option?.type === 'boolean' ? typeof wireValue === 'boolean' : option?.type === 'select' && choices.some((entry) => entry.value === wireValue);
  if (!valid) throw new Error(`ACP option ${id}=${value} is not available in this session.`);
  await raceWithSignalAndTimeout(
    setConfigOptionWithRecovery(conn, id, wireValue, signal, `ACP setConfigOption(${id})`),
    signal,
    CONFIG_RPC_TIMEOUT_MS,
    `ACP setConfigOption(${id})`,
  );
  conn._refreshSeq += 1;
  const updated = await getConnectionConfigOptions(conn, signal);
  if (Array.isArray(updated)) { conn._setConfigOptions(updated); conn._publishDiscoveredModels(); }
}

function optionIsAdvertisedAndValid(configOptions, setting) {
  if (!setting || typeof setting.id !== 'string') return false;
  const option = (configOptions || []).find((entry) => entry?.id === setting.id);
  if (!option || option.id === 'model' || option.category === 'model' || isForbiddenModelOption(option)) return false;
  if (option.type === 'boolean') return typeof setting.value === 'boolean';
  if (option.type !== 'select') return false;
  const value = setting.value === runtimeBundle().providers.AcpSessionConfig.ACP_EMPTY_OPTION_VALUE ? '' : setting.value;
  const choices = (option.options || []).flatMap((entry) => entry?.options || [entry]);
  return choices.some((entry) => entry?.value === value);
}

/** Apply model options before and after a model switch as their catalogs allow. */
export async function syncModelWithOptions(
  conn,
  modelId,
  reasoningEffort,
  modelOptions = [],
  signal,
  explicitEffort = false,
) {
  const settings = Array.isArray(modelOptions) ? modelOptions : [];
  if (settings.length > 0 && typeof conn.api?.getConfigOptions === 'function') {
    const currentOptions = await getConnectionConfigOptions(conn, signal);
    if (Array.isArray(currentOptions)) conn._setConfigOptions(currentOptions);
  }
  const preModel = settings.filter((setting) => optionIsAdvertisedAndValid(conn.configOptions, setting));
  for (const setting of preModel) {
    const option = conn.configOptions.find((entry) => entry.id === setting.id);
    const value = setting.value === runtimeBundle().providers.AcpSessionConfig.ACP_EMPTY_OPTION_VALUE ? '' : setting.value;
    if (option.currentValue !== value) await conn.syncOption(setting.id, setting.value, signal);
  }
  await conn.syncModelAndEffort(modelId, reasoningEffort, signal, explicitEffort);
  for (const setting of settings) {
    const option = conn.configOptions.find((entry) => entry.id === setting.id);
    const value = setting.value === runtimeBundle().providers.AcpSessionConfig.ACP_EMPTY_OPTION_VALUE ? '' : setting.value;
    if (!preModel.includes(setting) || (option?.currentValue !== undefined && option.currentValue !== value)) {
      await conn.syncOption(setting.id, setting.value, signal);
    }
  }
}
