import {
  BUILTIN_AGENT_PRESETS,
  isSecretEnvKey,
  resolveCommandBinary,
  resolveProfilesBaseDir,
} from './presets.js';
import {
  modelsFromConfigOptions,
  modelOptionMetadata,
  parseModelVariant,
} from './acp-config-options.js';
import { listStoreIssues } from './store-file.js';

const LEGACY_ANTIGRAVITY_PRESET_IDS = [
  'gemini-4-argon-high',
  'gemini-4-argon-medium',
  'gemini-4-argon-low',
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-low',
  'gemini-3.5-pro-high',
  'gemini-3.5-pro-low',
  'gemini-3.5-flash',
];

// Secret-shaped env vars: catalog payloads must never broadcast their values to
// the renderer, so they are masked. A mask coming back on save means
// "keep the stored secret" and is never persisted itself (AC-033).
export const ENV_SECRET_MASK = '__DSH_ACP_MASKED_SECRET__';

export function maskEnvSecrets(env) {
  if (!env || typeof env !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    out[key] = isSecretEnvKey(key, value) ? ENV_SECRET_MASK : value;
  }
  return out;
}

export function restoreMaskedEnv(env, existing) {
  if (!env || typeof env !== 'object') return env;
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === ENV_SECRET_MASK) {
      const kept = existing?.[key];
      if (typeof kept === 'string' && kept !== ENV_SECRET_MASK) out[key] = kept;
      continue;
    }
    out[key] = value;
  }
  return out;
}

// sessionConnections keys are `${dshSessionId}::${agentId}`. agentId always
// comes from sanitizeId ([a-z0-9_-] — it can never contain ':'), so
// splitting at the LAST '::' is unambiguous even for session ids that
// themselves contain '::' (AC-038). The on-disk session-store key format is
// unchanged, so no migration is needed.
export function encodeConnKey(sessionId, agentId) {
  return `${String(sessionId)}::${String(agentId)}`;
}

export function decodeConnKey(key) {
  const text = String(key);
  const idx = text.lastIndexOf('::');
  if (idx === -1) return [text, ''];
  return [text.slice(0, idx), text.slice(idx + 2)];
}

/**
 * Everything a probe learned about models, in one deduped list. The registry
 * probe normalizes models into `probe.models` (its `configOptions` are
 * ProviderOptionDescriptors with model choices deliberately stripped); the
 * live-session probe returns raw session configOptions that
 * `modelsFromConfigOptions` reads instead.
 */
export function extractModelsFromProbe(probe) {
  const found = [];
  const seen = new Set();
  const push = (id, name, metadata = {}) => {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    found.push({ ...metadata, id: clean, name: String(name || clean) });
  };
  const descriptors = probe?.configOptionsFormat === 'descriptors';
  const metadata = descriptors ? modelOptionMetadata(probe.configOptions) : {};
  const currentModelId = String(probe?.currentModelId || '').trim();
  const modelCount = Array.isArray(probe?.models) ? probe.models.length : 0;
  for (const m of probe?.models || []) {
    const id = m?.id ?? m?.modelId ?? m?.value;
    const attachMetadata = modelCount === 1 || (currentModelId && String(id) === currentModelId);
    push(id, m?.name ?? m?.label, { ...(attachMetadata ? metadata : {}), ...m });
  }
  for (const m of descriptors ? [] : modelsFromConfigOptions(probe?.configOptions)) {
    push(m.id, m.name, m);
  }
  return found;
}

function modelBaseId(id) {
  return parseModelVariant(id).modelId;
}

function mergeModelOptions(baseOptions, variantOptions) {
  const merged = new Map();
  for (const option of [...(Array.isArray(baseOptions) ? baseOptions : []), ...(Array.isArray(variantOptions) ? variantOptions : [])]) {
    const id = String(option?.id || '').trim();
    if (!id) continue;
    merged.set(id, option);
  }
  return [...merged.values()];
}

function inheritVariantModelMetadata(model, metadataById) {
  const baseId = modelBaseId(model?.id);
  if (!baseId || baseId === model.id) return model;
  const base = metadataById.get(baseId);
  if (!base) return model;
  const efforts = Array.isArray(model.efforts) && model.efforts.length > 0
    ? model.efforts
    : base.efforts;
  const options = mergeModelOptions(base.options, model.options);
  return {
    ...base,
    ...model,
    ...(Array.isArray(efforts) && efforts.length > 0 ? { efforts } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(!model.defaultEffort && base.defaultEffort ? { defaultEffort: base.defaultEffort } : {}),
    ...(!model.inputModalities && base.inputModalities ? { inputModalities: base.inputModalities } : {}),
    ...(!model.context && base.context ? { context: base.context } : {}),
  };
}

export function createConnectionRegistry({ liveModelIds, revokeMcpToken } = {}) {
  const connections = new Map();
  const pendingTools = new Map();

  function releaseToken(conn) {
    const token = conn?.mcpToken;
    if (conn) conn.mcpToken = null;
    if (token) revokeMcpToken?.(token);
  }

  function purgeToolsForConn(conn) {
    if (!conn) return;
    for (const [id, tracked] of pendingTools) {
      if (tracked.conn === conn) pendingTools.delete(id);
    }
  }

  function purgeToolsForTurn(turn) {
    if (!turn) return;
    for (const [id, tracked] of pendingTools) {
      if (tracked.turn === turn && !tracked.entry?.projected) {
        pendingTools.delete(id);
      }
    }
  }

  async function closeConnection(key, conn = connections.get(key), onError = null) {
    if (key !== undefined && connections.get(key) === conn) {
      connections.delete(key);
    }
    if (!conn) return;
    purgeToolsForConn(conn);
    releaseToken(conn);
    await conn.close().catch((err) => {
      onError?.(err);
    });
  }

  async function closeMatching(predicate) {
    const closing = [];
    for (const [key, conn] of connections.entries()) {
      if (predicate(key, conn)) closing.push(closeConnection(key, conn));
    }
    await Promise.all(closing);
  }

  async function closeByAgentId(agentId) {
    liveModelIds?.delete(agentId);
    await closeMatching((key) => decodeConnKey(key)[1] === agentId);
    for (const [id, tracked] of pendingTools) {
      if (tracked.conn?.agentConfig?.id === agentId) pendingTools.delete(id);
    }
  }

  async function closeByHostAgent(agent) {
    if (!agent?.id) return;
    await closeMatching((key) => decodeConnKey(key)[0] === agent.id);
  }

  async function closeAll() {
    await closeMatching(() => true);
  }

  function ownForHostAgent(agent) {
    if (!agent || typeof agent.ctx?.effect !== 'function') return;
    for (const [key, conn] of connections) {
      if (decodeConnKey(key)[0] !== agent.id || conn.ownerBound) continue;
      conn.ownerBound = true;
      agent.ctx.effect(function* () { yield () => closeConnection(key, conn); });
    }
  }

  return {
    connections,
    pendingTools,
    get: (key) => connections.get(key),
    set: (key, conn) => connections.set(key, conn),
    entries: () => connections.entries(),
    values: () => connections.values(),
    releaseToken,
    purgeToolsForConn,
    purgeToolsForTurn,
    closeConnection,
    closeByAgentId,
    closeByHostAgent,
    closeAll,
    ownForHostAgent,
  };
}

export function createCatalogManager({
  storeFile,
  ownedStoreFiles,
  discoveredModels,
  liveModelIds,
  registry,
  authManager,
  agentStore,
  syncAdapterRoutes,
  appendAcpErrorLog,
  getCliUpdateState,
}) {
  /**
   * Returns all known models for an agent (configured + discovered), annotated with
   * `favorite` and `hidden`.
   */
  function getAllModelsForAgent(agent) {
    const base = Array.isArray(agent?.models) ? [...agent.models] : [];
    const extra = discoveredModels.get(agent?.id) || [];
    const favSet = new Set(Array.isArray(agent?.favoriteModels) ? agent.favoriteModels : []);
    const hiddenSet = new Set(Array.isArray(agent?.hiddenModels) ? agent.hiddenModels : []);
    const seen = new Set();
    const all = [];
    const metadataById = new Map();
    for (const item of [...base, ...extra]) {
      const id = String(item?.id || '').trim();
      if (id) metadataById.set(id, { ...(metadataById.get(id) || {}), ...item, id });
    }
    const live = [...registry.values()].find((connection) => !connection.closed && connection.capabilitiesKnown && connection.agentConfig.id === agent.id);

    for (const item of [...base, ...extra]) {
      const id = String(item?.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const metadata = inheritVariantModelMetadata(metadataById.get(id) || item, metadataById);
      all.push({
        ...metadata,
        ...(live ? { inputModalities: live.supportsImages ? ['text', 'image'] : ['text'] } : {}),
        ...(!metadata.context && agent?.contextWindow ? { context: { contextWindow: agent.contextWindow } } : {}),
        ...(live?.currentModel === id && live.activeTurn?.contextUsage?.maxTokens ? { context: { contextWindow: live.activeTurn.contextUsage.maxTokens } } : {}),
        id,
        name: metadata.name || id,
        favorite: favSet.has(id),
        hidden: hiddenSet.has(id),
        discovered: item.discovered === true || !base.some((b) => b.id === id),
        available: !liveModelIds.has(agent.id) || liveModelIds.get(agent.id).has(id),
      });
    }

    if (all.length === 0) {
      all.push({
        id: 'default',
        name: `${agent?.name || 'ACP'} Default`,
        favorite: false,
        hidden: false,
        discovered: false,
        available: !liveModelIds.has(agent?.id) || liveModelIds.get(agent.id).has('default'),
      });
    }

    // Sort favorites to the top while preserving relative order
    all.sort((a, b) => {
      if (a.favorite && !b.favorite) return -1;
      if (!a.favorite && b.favorite) return 1;
      return 0;
    });

    return all;
  }

  /**
   * Returns enabled (non-hidden) models exposed to the composer ModelSelect.
   * Hiding every model yields an empty list — the user asked for none.
   */
  function getEffectiveModels(agent) {
    return getAllModelsForAgent(agent).filter((m) => !m.hidden && m.available !== false);
  }

  function listDelegationAgents() {
    return agentStore.getAgents().filter((agent) => agent.enabled && agent.allowAsSubagent === true).map((agent) => ({
      id: agent.id,
      name: agent.name,
      provider: agent.providerId,
      models: getEffectiveModels(agent).map((model) => ({ id: model.id, name: model.name || model.id, efforts: model.efforts || [], options: model.options || [] })),
      runtimeModes: ['inherit', 'read-only', 'approval-required'], interactionModes: ['default', 'plan'], isolation: ['shared', 'worktree'],
    }));
  }

  async function buildCatalog({ refreshAccounts = false } = {}) {
    const agentList = agentStore.getAgents();
    const activeByAgent = new Map();
    const commandsByAgent = new Map();
    const activeSessions = [];
    for (const [key, conn] of registry.entries()) {
      if (conn.closed) continue;
      const [sessionId, agentId] = decodeConnKey(key);
      activeByAgent.set(agentId, (activeByAgent.get(agentId) || 0) + 1);
      if (
        !commandsByAgent.has(agentId)
        && Array.isArray(conn.availableCommands)
        && conn.availableCommands.length > 0
      ) {
        commandsByAgent.set(agentId, conn.availableCommands);
      }
      activeSessions.push({
        sessionId,
        agentId,
        acpSessionId: conn.acpSessionId,
        cwd: conn.cwd,
        currentModel: conn.currentModel,
        currentModeId: conn.currentModeId,
        availableModes: conn.availableModes,
        availableCommands: conn.availableCommands,
        contextUsage: conn.activeTurn?.contextUsage || null,
      });
    }

    const accountStatuses = await Promise.all(
      agentList.map((agent) =>
        authManager.getAgentAccountStatus(agent, { forceRefresh: refreshAccounts }).catch(() => null),
      ),
    );

    const agents = agentList.map((agent, idx) => {
      const binaryPath = agent.command ? resolveCommandBinary(agent.command, agent.env) : '';
      const account = accountStatuses[idx] || null;
      const authFlow = authManager.getFlowState(agent.id);
      return {
        ...agent,
        // Never broadcast stored secrets to the renderer — secret-shaped env
        // values are masked; a mask coming back on save keeps the stored
        // value (see restoreMaskedEnv, AC-033).
        env: maskEnvSecrets(agent.env),
        models: getEffectiveModels(agent),
        allModels: getAllModelsForAgent(agent),
        configuredModels: agent.models,
        discoveredModels: discoveredModels.get(agent.id) || [],
        binaryFound: Boolean(binaryPath) || agent.registrySource === 'registry',
        binaryPath: binaryPath || null,
        version: account?.version || null,
        account,
        authFlow,
        cliUpdate: getCliUpdateState ? getCliUpdateState(agent, account?.version || null) : null,
        // Surface the live session's slash commands at the agent level so the
        // client can render them without joining activeSessions (AC-043).
        availableCommands: commandsByAgent.get(agent.id) || [],
        activeSessionCount: activeByAgent.get(agent.id) || 0,
      };
    });

    return {
      agents,
      activeSessions,
      storeFile,
      profilesBaseDir: resolveProfilesBaseDir(storeFile),
      // Unreadable stores were preserved aside; the settings page reports them.
      storeIssues: listStoreIssues(ownedStoreFiles),
    };
  }

  /**
   * Discovered models merge into the persisted agent record (flagged
   * `discovered`) so they survive restarts and hidden/favorite ids never
   * dangle across sessions. The runtime map mirrors the latest snapshot for
   * the live catalog view.
   */
  function mergeDiscoveredModels(agentId, found, { replaceStaleDiscovered = false } = {}) {
    if (!Array.isArray(found) || found.length === 0) return 0;
    const sameSnapshot = JSON.stringify(discoveredModels.get(agentId)) === JSON.stringify(found);
    if (sameSnapshot && !replaceStaleDiscovered) return 0;
    const previous = discoveredModels.get(agentId) || [];
    const previousById = new Map(previous.map((item) => [String(item?.id || '').trim(), item]));
    const mergedFound = found.map((item) => {
      const prior = previousById.get(String(item?.id || '').trim());
      if (!prior) return item;
      return {
        ...prior,
        ...item,
        ...(item?.efforts === undefined && prior.efforts !== undefined ? { efforts: prior.efforts } : {}),
        ...(item?.options === undefined && prior.options !== undefined ? { options: prior.options } : {}),
      };
    });
    discoveredModels.set(agentId, mergedFound);
    const agentList = agentStore.getAgents();
    const agent = agentList.find((a) => a.id === agentId);
    if (!agent) return 0;
    const foundById = new Map();
    for (const item of mergedFound) {
      const id = String(item?.id || '').trim();
      if (id && !foundById.has(id)) foundById.set(id, item);
    }
    const existing = Array.isArray(agent?.models) ? agent.models : [];
    const presetIds = new Set([
      ...(BUILTIN_AGENT_PRESETS.find((p) => p.id === (agent.baseAgentId || agent.id))?.models || [])
        .map((m) => String(m?.id || '').trim())
        .filter(Boolean),
      ...((agent.baseAgentId || agent.id) === 'antigravity' ? LEGACY_ANTIGRAVITY_PRESET_IDS : []),
    ]);
    const filteredExisting = replaceStaleDiscovered
      ? existing.filter((model) => {
          const id = String(model?.id || '').trim();
          if (!id) return false;
          if (foundById.has(id)) return true;
          // Drop stale auto-discovered and stale built-in placeholder models, keeping custom user models.
          return model.discovered !== true && !presetIds.has(id);
        })
      : existing;
    const known = new Set(filteredExisting.map((m) => String(m?.id || '')));
    const additions = [];
    for (const item of mergedFound) {
      const id = String(item?.id || '').trim();
      if (!id || known.has(id)) continue;
      known.add(id);
      additions.push({
        id,
        name: String(item.name || id),
        discovered: true,
      });
    }
    const enriched = filteredExisting.map((model) => {
      const metadata = foundById.get(model.id);
      return metadata ? { ...model, ...metadata } : model;
    });
    for (const model of additions) Object.assign(model, foundById.get(model.id));
    const nextModels = [...enriched, ...additions];
    if (sameSnapshot && JSON.stringify(existing) === JSON.stringify(nextModels)) {
      return 0;
    }
    const nextAgents = agentList.map((a) =>
      a.id === agentId ? { ...a, models: nextModels } : a,
    );
    // Mutate in-memory state only after the write succeeds (AC-030).
    agentStore.saveAgents(nextAgents);
    syncAdapterRoutes();
    return additions.length;
  }

  // Records that an ACP `authenticate` succeeded for this agent. Probes
  // (model sync, enable toggle) are only allowed to run silent auth once one
  // interactive login has completed — otherwise session/new always fails for
  // auth-required agents and discovery can never recover.
  function markAcpAuthed(agentId) {
    const agent = agentStore.getAgentById(agentId);
    if (!agent) return;
    // Persist the runtime's confirmed-auth marker too — account status reads authState,
    // not acpAuthedAt, so without this the UI reports "未登录" forever and
    // re-prompts sign-in after every successful session authenticate.
    void authManager?.markAuthenticated?.(agent).catch((error) => appendAcpErrorLog('authentication/persist', error, { agentId }));
    if (agent.acpAuthedAt) return;
    agentStore.updateAgent(agentId, { acpAuthedAt: Date.now() });
  }

  return {
    getAllModelsForAgent,
    getEffectiveModels,
    listDelegationAgents,
    buildCatalog,
    mergeDiscoveredModels,
    markAcpAuthed,
  };
}
