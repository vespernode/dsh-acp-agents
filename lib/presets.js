import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, readJsonStore, writeJsonStore } from './store-file.js';
import { SECRET_ENV_KEY, isForbiddenModelOption, isSecretEnvKey, sanitizeId } from './shared-patterns.js';

export { SECRET_ENV_KEY, isSecretEnvKey, sanitizeId };

export const ACP_PROVIDER_PREFIX = 'acp:';

/**
 * Built-in v1 Agent presets (ACP parity):
 * - Claude Code (`claude -p --output-format stream-json --verbose`)
 * - Codex (`codex app-server`)
 * - Antigravity (`agy acp` / `agy_acp_server.exe`)
 * - Devin (`devin acp`)
 */
export const BUILTIN_AGENT_PRESETS = Object.freeze([
  {
    id: 'claude-code',
    baseAgentId: 'claude-code',
    driverKind: 'acp',
    builtin: true,
    name: 'Claude Code',
    badge: 'Anthropic',
    description: 'Anthropic Claude Code (ACP registry: claude-acp)，支持 Claude OAuth 登录与 API Key / 自定义 Base URL',
    registrySource: 'registry',
    registryAgentId: 'claude-acp',
    command: '',
    args: [],
    env: {},
    profileDir: '',
    authMethod: 'claude-oauth',
    enabled: false,
    allowAsSubagent: false,
    permissionPolicy: 'ask',
    contextWindow: 200000,
    favoriteModels: ['claude-sonnet-4-6', 'claude-opus-4-6'],
    hiddenModels: [],
    models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', defaultEffort: 'medium' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', defaultEffort: 'high' },
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', defaultEffort: 'medium' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', defaultEffort: 'low' },
    ],
  },
  {
    id: 'codex',
    baseAgentId: 'codex',
    driverKind: 'acp',
    builtin: true,
    name: 'Codex',
    badge: 'OpenAI',
    description: 'OpenAI Codex (ACP registry: codex-acp)，支持 ChatGPT Pro/Plus 登录、设备码与 API Key',
    registrySource: 'registry',
    registryAgentId: 'codex-acp',
    command: '',
    args: [],
    env: {},
    profileDir: '',
    authMethod: 'chatgpt',
    enabled: false,
    allowAsSubagent: false,
    permissionPolicy: 'ask',
    contextWindow: 272000,
    favoriteModels: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.5'],
    hiddenModels: [],
    models: [
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', defaultEffort: 'high' },
      { id: 'gpt-6-astra', name: 'GPT-6 Astra', defaultEffort: 'high' },
      { id: 'gpt-6-sol', name: 'GPT-6 Sol', defaultEffort: 'medium' },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna', defaultEffort: 'medium' },
      { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', defaultEffort: 'medium' },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', defaultEffort: 'medium' },
      { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', defaultEffort: 'low' },
      { id: 'gpt-5.5', name: 'GPT-5.5', defaultEffort: 'medium' },
      { id: 'gpt-5.4', name: 'GPT-5.4', defaultEffort: 'medium' },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', defaultEffort: 'medium' },
      { id: 'o3', name: 'o3', defaultEffort: 'high' },
    ],
  },
  {
    id: 'antigravity',
    baseAgentId: 'antigravity',
    driverKind: 'acp',
    builtin: true,
    name: 'Antigravity',
    badge: 'Google DeepMind',
    description: 'Google DeepMind Antigravity CLI (antigravity-acp)，支持 Google OAuth 浏览器登录与 Gemini API Key',
    registrySource: 'registry',
    registryAgentId: 'antigravity-acp',
    command: '',
    args: [],
    env: {},
    profileDir: '',
    authMethod: 'oauth-personal',
    enabled: false,
    allowAsSubagent: false,
    permissionPolicy: 'ask',
    contextWindow: 1048576,
    favoriteModels: ['gemini-4-neon', 'gemini-pro-orchestrator-neon'],
    hiddenModels: [],
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { id: 'gemini-pro-orchestrator-neon', name: 'Gemini Pro Orchestrator Neon' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ],
  },
  {
    id: 'devin',
    baseAgentId: 'devin',
    driverKind: 'acp',
    builtin: true,
    name: 'Devin',
    badge: 'Cognition',
    description: 'Cognition Devin CLI (devin acp)，支持 Devin OAuth 账号登录与 130+ 多厂商模型',
    registrySource: 'local',
    registryAgentId: 'devin',
    command: 'devin',
    args: ['acp'],
    env: {},
    profileDir: '',
    authMethod: 'devin-browser',
    enabled: false,
    allowAsSubagent: false,
    permissionPolicy: 'ask',
    contextWindow: 200000,
    favoriteModels: ['swe-1-6', 'claude-sonnet-4-6', 'claude-opus-4-6', 'gpt-5-4-none'],
    hiddenModels: [],
    models: [
      { id: 'swe-1-6', name: 'SWE-1.6', defaultEffort: 'high' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', defaultEffort: 'medium' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', defaultEffort: 'high' },
      { id: 'gpt-5-4-none', name: 'GPT-5.4', defaultEffort: 'medium' },
      { id: 'deepseek-v4-pro-high', name: 'DeepSeek V4 Pro', defaultEffort: 'high' },
    ],
  },
]);

export function providerIdForAgent(agentId) {
  const clean = String(agentId || '').trim();
  return clean.startsWith(ACP_PROVIDER_PREFIX) ? clean : `${ACP_PROVIDER_PREFIX}${clean}`;
}

export function agentIdFromProvider(providerId) {
  const clean = String(providerId || '').trim();
  if (!clean.startsWith(ACP_PROVIDER_PREFIX)) return null;
  const id = clean.slice(ACP_PROVIDER_PREFIX.length).trim();
  return id || null;
}

export function isAcpProvider(providerId) {
  return (
    typeof providerId === 'string'
    && providerId.startsWith(ACP_PROVIDER_PREFIX)
    && providerId.length > ACP_PROVIDER_PREFIX.length
  );
}

export function inferBaseAgentId(raw = {}, preset = null) {
  if (preset?.baseAgentId) return preset.baseAgentId;
  const explicit = String(raw?.baseAgentId || '').trim().toLowerCase();
  if (['claude-code', 'codex', 'antigravity', 'devin', 'cursor', 'custom'].includes(explicit)) {
    return explicit;
  }
  const id = String(raw?.id || '').toLowerCase();
  const registryAgentId = String(raw?.registryAgentId || '').toLowerCase();
  const cmd = path.basename(String(raw?.command || '')).toLowerCase();
  if (id.startsWith('cursor') || registryAgentId === 'cursor' || /^cursor(?:-agent)?(?:\.(exe|cmd|bat))?$/.test(cmd)) return 'cursor';
  if (id.startsWith('claude') || cmd.startsWith('claude')) return 'claude-code';
  if (id.startsWith('codex') || cmd.startsWith('codex')) return 'codex';
  if (id.startsWith('antigravity') || id.startsWith('agy') || cmd.startsWith('agy')) return 'antigravity';
  if (id.startsWith('devin') || cmd.startsWith('devin')) return 'devin';
  return 'custom';
}

export function normalizeModelList(models, fallbackModels = []) {
  const list = Array.isArray(models) ? models : fallbackModels;
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(item.name || id).trim() || id;
    const defaultEffort = String(item.defaultEffort || '').trim();
    const options = Array.isArray(item.options)
      ? item.options.filter((option) => !isForbiddenModelOption(option))
      : null;
    normalized.push({
      id,
      name,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(Array.isArray(item.efforts) ? { efforts: item.efforts } : {}),
      ...(options ? { options } : {}),
      ...(Array.isArray(item.inputModalities) ? { inputModalities: item.inputModalities } : {}),
      ...(item.context ? { context: item.context } : {}),
      ...(item.discovered === true ? { discovered: true } : {}),
    });
  }
  if (normalized.length === 0 && fallbackModels.length > 0 && models !== fallbackModels) {
    return normalizeModelList(fallbackModels, []);
  }
  if (normalized.length === 0) {
    normalized.push({ id: 'default', name: 'Default' });
  }
  return normalized;
}

export function normalizeStringIdArray(list, fallback = []) {
  const src = Array.isArray(list) ? list : fallback;
  const seen = new Set();
  const out = [];
  for (const item of src) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeEnvRecord(env) {
  const out = {};
  if (!env || typeof env !== 'object' || Array.isArray(env)) return out;
  for (const [key, value] of Object.entries(env)) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
    if (value === undefined || value === null) continue;
    out[cleanKey] = String(value);
  }
  return out;
}

export function normalizeArgsList(args, fallback = []) {
  if (Array.isArray(args)) {
    return args.map((arg) => String(arg ?? '').trim()).filter((arg) => arg.length > 0);
  }
  if (typeof args === 'string') {
    return args
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }
  return [...fallback];
}

export function normalizePermissionPolicy(policy) {
  if (policy === 'auto-allow' || policy === 'auto-allow-read' || policy === 'ask') {
    return policy;
  }
  return 'ask';
}

function isLegacyBuiltinCommand(baseAgentId, command) {
  return (
    (baseAgentId === 'codex' && command === 'codex')
    || (baseAgentId === 'claude-code' && command === 'claude')
    || (baseAgentId === 'antigravity' && command === 'agy')
  );
}

// Migrate pre-registry builtin command lines: codex `app-server` and
// claude `stream-json` drivers no longer exist; registry source resolves
// its own managed binary.
function resolveNormalizedCommand(raw, baseAgentId, basePreset, registrySource, id) {
  const rawCommand = raw?.command;
  if (registrySource === 'registry' && (isLegacyBuiltinCommand(baseAgentId, rawCommand) || rawCommand === undefined)) {
    return basePreset?.command ?? '';
  }
  return String(rawCommand ?? basePreset?.command ?? '').trim()
    || (registrySource === 'registry' ? '' : (basePreset?.command ?? id));
}

function resolveNormalizedArgs(raw, baseAgentId, basePreset, registrySource) {
  let rawArgs = raw?.args !== undefined ? raw.args : basePreset?.args;
  if (
    registrySource === 'registry'
    && Array.isArray(rawArgs)
    && (rawArgs.includes('app-server')
      || rawArgs.includes('stream-json')
      || (baseAgentId === 'antigravity' && rawArgs.includes('acp')))
  ) {
    rawArgs = [];
  }
  return normalizeArgsList(rawArgs, basePreset?.args ?? []);
}

export function normalizeAgentRecord(raw, preset = null) {
  const id = preset ? preset.id : sanitizeId(raw?.id || raw?.name);
  if (!id) return null;
  const baseAgentId = inferBaseAgentId({ ...raw, id }, preset);
  const basePreset = preset || BUILTIN_AGENT_PRESETS.find((p) => p.id === baseAgentId) || null;
  const registrySource = String(
    raw?.registrySource ?? basePreset?.registrySource ?? 'local',
  ).trim() || 'local';
  const registryAgentId = String(
    raw?.registryAgentId ?? basePreset?.registryAgentId ?? '',
  ).trim();
  const command = resolveNormalizedCommand(raw, baseAgentId, basePreset, registrySource, id);
  const args = resolveNormalizedArgs(raw, baseAgentId, basePreset, registrySource);
  const driverKind = 'acp';
  const name = String(raw?.name ?? basePreset?.name ?? id).trim() || id;
  const badge = String(raw?.badge ?? basePreset?.badge ?? 'ACP').trim() || 'ACP';
  const description = String(raw?.description ?? basePreset?.description ?? '').trim();
  const env = normalizeEnvRecord(raw?.env !== undefined ? raw.env : basePreset?.env);
  const profileDir = String(raw?.profileDir ?? basePreset?.profileDir ?? '').trim();
  const authMethod = String(raw?.authMethod ?? basePreset?.authMethod ?? '').trim();
  // The ACP method id the user picked at login — a verified id, unlike
  // `authMethod` which is a UI label. Dropped here once and the next
  // session silently authenticated with the provider default (AC-015).
  const acpAuthMethodId =
    String(raw?.acpAuthMethodId ?? basePreset?.acpAuthMethodId ?? '').trim() || null;
  const enabled = Boolean(raw?.enabled ?? basePreset?.enabled ?? false);
  const allowAsSubagent = Boolean(raw?.allowAsSubagent ?? basePreset?.allowAsSubagent ?? false);
  const permissionPolicy = normalizePermissionPolicy(raw?.permissionPolicy ?? basePreset?.permissionPolicy);
  const models = normalizeModelList(raw?.models, basePreset?.models ?? []);
  const rawContextWindow = Number(
    raw?.contextWindow ?? basePreset?.contextWindow ?? (baseAgentId === 'cursor' ? 200000 : 0),
  );
  const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0
    ? Math.trunc(rawContextWindow)
    : null;
  const rawTurnIdleTimeoutMs = Number(
    raw?.turnIdleTimeoutMs ?? basePreset?.turnIdleTimeoutMs ?? 0,
  );
  const turnIdleTimeoutMs =
    Number.isFinite(rawTurnIdleTimeoutMs)
    && rawTurnIdleTimeoutMs >= 1
    && rawTurnIdleTimeoutMs <= 2_147_483_647
    ? Math.trunc(rawTurnIdleTimeoutMs)
    : null;
  const favoriteModels = normalizeStringIdArray(raw?.favoriteModels, basePreset?.favoriteModels ?? []);
  const hiddenModels = normalizeStringIdArray(raw?.hiddenModels, basePreset?.hiddenModels ?? []);
  const icon = String(raw?.icon ?? basePreset?.icon ?? '').trim();

  return {
    id,
    baseAgentId,
    driverKind,
    providerId: providerIdForAgent(id),
    builtin: Boolean(preset?.builtin),
    name,
    badge,
    description,
    registrySource,
    registryAgentId,
    ...(icon ? { icon } : {}),
    command,
    args,
    env,
    profileDir,
    authMethod,
    acpAuthMethodId,
    enabled,
    allowAsSubagent,
    permissionPolicy,
    contextWindow,
    turnIdleTimeoutMs,
    models,
    favoriteModels,
    hiddenModels,
    acpAuthedAt: typeof raw?.acpAuthedAt === 'number' ? raw.acpAuthedAt : null,
  };
}

// Model ids the earlier codex preset shipped. The migration below replaces
// a stored list only when it is provably the untouched placeholder set —
// every entry carries a legacy id verbatim (preset-matching name/effort, no
// discovered flag). Any sign of user curation keeps the whole list so a
// curated subset is never silently rewritten on upgrade (AC-042).
const LEGACY_CODEX_MODEL_IDS = new Set(['gpt-5.4', 'gpt-5.3-codex', 'gpt-5.2-codex', 'o3']);

function isUntouchedCodexLegacyModels(models) {
  if (models.length === 0 || models.length > LEGACY_CODEX_MODEL_IDS.size) return false;
  const preset = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'codex');
  const presetById = new Map((preset?.models || []).map((m) => [m.id, m]));
  return models.every((m) => {
    const id = String(m?.id || '');
    if (!LEGACY_CODEX_MODEL_IDS.has(id) || m?.discovered === true) return false;
    const presetModel = presetById.get(id);
    // Id dropped from the current preset — only untouched legacy stores
    // still carry it. An id still in the preset must match verbatim.
    if (!presetModel) return true;
    return (
      String(m?.name || '') === presetModel.name
      && String(m?.defaultEffort || '') === presetModel.defaultEffort
    );
  });
}

const BUILTIN_PRESET_ID_SET = new Set(BUILTIN_AGENT_PRESETS.map((preset) => preset.id));

export function normalizeDeletedBuiltinIds(ids = []) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(ids)) return out;
  for (const raw of ids) {
    const clean = sanitizeId(raw);
    if (!clean || seen.has(clean) || !BUILTIN_PRESET_ID_SET.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function mergeAgentsWithPresets(storedAgents = [], deletedBuiltinIds = []) {
  const deletedSet = new Set(normalizeDeletedBuiltinIds(deletedBuiltinIds));
  const byId = new Map();
  if (Array.isArray(storedAgents)) {
    for (const entry of storedAgents) {
      if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
        const cleanId = sanitizeId(entry.id);
        if (!cleanId) continue;
        let patched = { ...entry, id: cleanId };
        // Migrate legacy placeholder model IDs from earlier preset versions
        if (
          cleanId === 'devin'
          && Array.isArray(patched.models)
          && patched.models.some((m) => m?.id === 'devin-default')
        ) {
          const { models: _drop, ...rest } = patched;
          patched = rest;
        }
        if (
          cleanId === 'antigravity'
          && Array.isArray(patched.models)
          && patched.models.some((m) => m?.id === 'gemini-2.5-pro')
        ) {
          const { models: _drop, ...rest } = patched;
          patched = rest;
        }
        if (
          cleanId === 'codex'
          && Array.isArray(patched.models)
          && isUntouchedCodexLegacyModels(patched.models)
        ) {
          const { models: _drop, ...rest } = patched;
          patched = rest;
        }
        if (
          typeof patched.description === 'string'
          && (patched.description.includes('(claude --acp)') || patched.description.includes('(codex acp)'))
        ) {
          const { description: _dropDesc, ...rest } = patched;
          patched = rest;
        }
        byId.set(cleanId, patched);
      }
    }
  }
  const merged = [];
  const handled = new Set();
  for (const preset of BUILTIN_AGENT_PRESETS) {
    handled.add(preset.id);
    const saved = byId.get(preset.id);
    if (!saved && deletedSet.has(preset.id)) continue;
    merged.push(normalizeAgentRecord(saved || preset, preset));
  }
  for (const [id, saved] of byId.entries()) {
    if (handled.has(id)) continue;
    const custom = normalizeAgentRecord(saved, null);
    if (custom) merged.push(custom);
  }
  return merged;
}

const HOST_SECRET_ENV_RE = /^(?:DSH_DESKTOP_INSTALL_URL|DSH_DESKTOP_INSTALL_TOKEN|DSH_ACP_STAGE_LOG|DSH_ACP_MCP_.*)$/i;

/** Strip DSH-internal control and bridge secrets before exposing host env to agents/terminals. */
export function sanitizeHostEnvForAgent(baseEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    if (HOST_SECRET_ENV_RE.test(key)) continue;
    out[key] = String(value);
  }
  return out;
}

function deleteEnvKey(out, targetKey, caseInsensitive) {
  if (!caseInsensitive) {
    delete out[targetKey];
    return;
  }
  const lower = targetKey.toLowerCase();
  for (const existingKey of Object.keys(out)) {
    if (existingKey.toLowerCase() === lower) {
      delete out[existingKey];
    }
  }
}

/** Build a client-terminal env from sanitized host env + non-secret agent env entries. */
export function buildTerminalEnv(baseEnv = process.env, agentEnv = {}) {
  const out = {};
  for (const [key, value] of Object.entries(sanitizeHostEnvForAgent(baseEnv))) {
    if (isSecretEnvKey(key, value)) continue;
    out[key] = value;
  }
  const caseInsensitive = process.platform === 'win32';
  for (const [key, value] of Object.entries(agentEnv || {})) {
    if (value === undefined || value === null) continue;
    if (isSecretEnvKey(key, value)) {
      deleteEnvKey(out, key, caseInsensitive);
      continue;
    }
    if (caseInsensitive) deleteEnvKey(out, key, true);
    out[key] = String(value);
  }
  return out;
}

/**
 * Resolve the effective environment variables for spawning an agent or
 * running its auth/probe CLI, including its isolated `profileDir`
 * (`GEMINI_HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`) if configured.
 *
 * Call signature (for the session-spawn wiring in lib/acp-session.js):
 *   const env = buildAgentRuntimeEnv(agent, resolvedBinaryPathOrNull, { ensureFiles })
 * `agentConfig` is the normalized agent record; `resolvedBinary` is the
 * resolved executable path when known (only used for the antigravity
 * harness lookup). The result is a COMPLETE spawn environment —
 * sanitized `process.env` merged under `agentConfig.env` — so pass it to the
 * child verbatim; re-merging `process.env` on top would re-shadow agent env.
 * Side effects (when `ensureFiles` is true): creates `profileDir` (and, for
 * antigravity, its `antigravity-acp/` + `tmp/` dirs and a first-run
 * `settings.json`).
 */
export function buildAgentRuntimeEnv(agentConfig, resolvedBinary = null, { ensureFiles = true } = {}) {
  const mergedEnv = {
    ...sanitizeHostEnvForAgent(process.env),
    ...(agentConfig?.env || {}),
  };
  const baseId = agentConfig?.baseAgentId || inferBaseAgentId(agentConfig || {});
  const profileDir = String(agentConfig?.profileDir || '').trim();

  if (profileDir) {
    if (ensureFiles) {
      try {
        ensureDir(profileDir);
      } catch {
        // ignore
      }
    }
    if (baseId === 'antigravity') {
      mergedEnv.GEMINI_HOME = profileDir;
    } else if (baseId === 'codex') {
      mergedEnv.CODEX_HOME = profileDir;
    } else if (baseId === 'claude-code') {
      mergedEnv.CLAUDE_CONFIG_DIR = profileDir;
    }
  }

  const binName = path.basename(String(resolvedBinary || agentConfig?.command || '')).toLowerCase();
  if (baseId === 'antigravity' || binName.startsWith('agy') || binName.startsWith('antigravity')) {
    if (resolvedBinary) {
      const binDir = path.dirname(resolvedBinary);
      const harnessExe = process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external';
      const harnessCandidate = path.join(binDir, harnessExe);
      if (!mergedEnv.ANTIGRAVITY_HARNESS_PATH && fs.existsSync(harnessCandidate)) {
        mergedEnv.ANTIGRAVITY_HARNESS_PATH = harnessCandidate;
      }
    }
    if (!mergedEnv.AGY_ACP_FORCE_FILE_STORAGE) {
      mergedEnv.AGY_ACP_FORCE_FILE_STORAGE = '1';
    }
    if (!mergedEnv.PYTHONUNBUFFERED) {
      mergedEnv.PYTHONUNBUFFERED = '1';
    }
    if (!mergedEnv.ELECTRON_RUN_AS_NODE) {
      mergedEnv.ELECTRON_RUN_AS_NODE = '1';
    }
    if (!mergedEnv.GEMINI_HOME) {
      const discovered = discoverDefaultAntigravityHome();
      if (discovered) {
        mergedEnv.GEMINI_HOME = discovered;
      }
    }
    if (mergedEnv.GEMINI_HOME) {
      try {
        const agyAcpDir = path.join(mergedEnv.GEMINI_HOME, 'antigravity-acp');
        const tmpDir = path.join(mergedEnv.GEMINI_HOME, 'tmp');
        mergedEnv.TEMP = tmpDir;
        mergedEnv.TMP = tmpDir;
        if (ensureFiles) {
          ensureDir(agyAcpDir);
          ensureDir(tmpDir);
          const settingsFile = path.join(agyAcpDir, 'settings.json');
          if (!fs.existsSync(settingsFile)) {
            // Honor the auth method the user picked before falling back to
            // the API-key heuristic — writing 'oauth-personal' for a
            // gemini-api-key account silently flips its sign-in mode.
            const configuredAuthType = String(
              agentConfig?.acpAuthMethodId || agentConfig?.authMethod || '',
            ).trim();
            const authType = ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'].includes(
              configuredAuthType,
            )
              ? configuredAuthType
              : mergedEnv.GEMINI_API_KEY
                ? 'gemini-api-key'
                : 'oauth-personal';
            writeJsonStore(settingsFile, JSON.stringify({ auth: { type: authType } }));
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return mergedEnv;
}

export function discoverDefaultAntigravityHome() {
  const home = os.homedir();
  const dshAgyHome = path.join(process.env.DSH_HOME || path.join(home, '.dsh'), 'antigravity');
  if (fs.existsSync(path.join(dshAgyHome, 'antigravity-acp', 'settings.json'))) {
    return dshAgyHome;
  }
  const t3ProvidersDir = path.join(home, '.t3', 'userdata', 'providers', 'antigravity');
  try {
    if (fs.existsSync(t3ProvidersDir)) {
      for (const acc of fs.readdirSync(t3ProvidersDir)) {
        const candidateHome = path.join(t3ProvidersDir, acc);
        if (fs.existsSync(path.join(candidateHome, 'antigravity-acp', 'settings.json'))) {
          return candidateHome;
        }
      }
    }
  } catch {
    // ignore
  }
  return dshAgyHome;
}

/**
 * Resolve a CLI binary across PATH and common user tool directories (npm global,
 * .local/bin, .cargo/bin, .t3/tools, AppData/Local/devin, Tools/codex).
 */
export function resolveCommandBinary(command, customEnv = {}) {
  const raw = String(command || '').trim();
  if (!raw) return null;
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? (path.extname(raw) ? [''] : ['.exe', '.cmd', '.bat', ''])
    : [''];

  const checkCandidate = (candidate) => {
    for (const ext of exts) {
      const full = candidate + ext;
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        if (!isWin) fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // ignore
      }
    }
    return null;
  };

  if (path.isAbsolute(raw) || raw.includes('/') || raw.includes('\\')) {
    return checkCandidate(raw);
  }

  const pathEnv = customEnv.PATH || customEnv.Path || process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  if (home) {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'devin', 'cli', 'bin'));
    }
    dirs.push(
      path.join(home, 'Tools', 'codex', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.claude', 'local'),
    );
    // Check managed runtime tools directories under <DSH_HOME>/acp-runtime/tools
    const dshHomeDir = process.env.DSH_HOME || path.join(home, '.dsh');
    const managedToolBases = [
      path.join(dshHomeDir, 'acp-runtime', 'tools'),
      path.join(home, '.t3', 'tools'),
    ];
    for (const baseToolsDir of managedToolBases) {
      const toolDir = path.join(baseToolsDir, raw);
      try {
        if (fs.existsSync(toolDir)) {
          for (const ver of fs.readdirSync(toolDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))) {
            const verDir = path.join(toolDir, ver);
            if (!fs.statSync(verDir).isDirectory()) continue;
            for (const arch of fs.readdirSync(verDir)) {
              dirs.push(path.join(verDir, arch));
              dirs.push(path.join(verDir, arch, 'bin'));
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }

  for (const dir of dirs) {
    const found = checkCandidate(path.join(dir, raw));
    if (found) return found;
  }

  // Fallback for Antigravity (`agy` / `antigravity` / `agy_acp_server`)
  if (raw === 'agy' || raw === 'agy_acp_server' || raw === 'antigravity-acp' || raw === 'antigravity') {
    const dshHomeDir = process.env.DSH_HOME || (home ? path.join(home, '.dsh') : '');
    const platKey = `${process.platform}-${process.arch}`;
    const agyBases = [];
    if (dshHomeDir) agyBases.push(path.join(dshHomeDir, 'acp-runtime', 'tools', 'antigravity-acp', platKey));
    if (home) agyBases.push(path.join(home, '.t3', 'tools', 'antigravity-acp', platKey));
    const readReleaseBin = (releaseDir) => {
      const metaFile = path.join(releaseDir, '.install-complete.json');
      if (fs.existsSync(metaFile)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
          if (meta?.executable?.name) {
            const found = checkCandidate(path.join(releaseDir, meta.executable.name));
            if (found) return found;
          }
        } catch {
          // ignore corrupt meta
        }
      }
      for (const binName of ['agy', 'antigravity', 'agy_acp_server']) {
        const found = checkCandidate(path.join(releaseDir, binName));
        if (found) return found;
      }
      return null;
    };
    for (const agyBase of agyBases) {
      try {
        const activeFile = path.join(agyBase, 'active.json');
        if (fs.existsSync(activeFile)) {
          const active = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
          if (active?.releaseId) {
            const activeBin = readReleaseBin(path.join(agyBase, 'versions', active.releaseId));
            if (activeBin) return activeBin;
          }
        }
        const versionsDir = path.join(agyBase, 'versions');
        if (fs.existsSync(versionsDir)) {
          for (const ver of fs.readdirSync(versionsDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))) {
            const verBin = readReleaseBin(path.join(versionsDir, ver));
            if (verBin) return verBin;
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

export function resolveStoreFile(explicitFile) {
  if (explicitFile) return explicitFile;
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'acp-agents.json');
}

export function resolveProfilesBaseDir(storeFile) {
  const file = resolveStoreFile(storeFile);
  return path.join(path.dirname(file), 'acp-profiles');
}

export function loadAgentsStore(storeFile) {
  const parsed = readJsonStore(resolveStoreFile(storeFile), {
    accept: (value) => Array.isArray(value?.agents) || Array.isArray(value),
  });
  const stored = Array.isArray(parsed?.agents) ? parsed.agents : Array.isArray(parsed) ? parsed : [];
  const deletedBuiltinIds = normalizeDeletedBuiltinIds(parsed?.deletedBuiltinIds);
  return {
    agents: mergeAgentsWithPresets(stored, deletedBuiltinIds),
    deletedBuiltinIds,
  };
}

export function loadAgentsConfig(storeFile) {
  return loadAgentsStore(storeFile).agents;
}

export function saveAgentsConfig(agents, storeFile, deletedBuiltinIds = []) {
  const file = resolveStoreFile(storeFile);
  const storedIds = new Set(
    (Array.isArray(agents) ? agents : [])
      .map((entry) => sanitizeId(entry?.id))
      .filter(Boolean),
  );
  const cleanDeleted = normalizeDeletedBuiltinIds(deletedBuiltinIds).filter((id) => !storedIds.has(id));
  const normalized = mergeAgentsWithPresets(agents, cleanDeleted);
  const payload = cleanDeleted.length > 0
    ? { version: 2, agents: normalized, deletedBuiltinIds: cleanDeleted }
    : { version: 2, agents: normalized };
  writeJsonStore(file, JSON.stringify(payload, null, 2));
  return normalized;
}

/**
 * DSH-session-keyed external session ids for resume (`session/load`,
 * `thread/resume`, `claude --resume`). Kept in a sibling file so agent records
 * and live session bindings evolve independently.
 */
export function resolveSessionStoreFile(storeFile) {
  const file = resolveStoreFile(storeFile);
  return path.join(path.dirname(file), 'acp-agent-sessions.json');
}

// ACP session ids are only meaningful to the agent processes that created them.
// Those processes respawn whenever the plugin reapplies or the app restarts, so
// an id persisted by a previous instance resolves to "Session not found" on
// resume and the turn fails. Tag the store with a per-instance generation and
// treat a mismatch as "no saved sessions", so a fresh plugin instance always
// starts new sessions instead of resuming dead ones. Within one instance the
// generation is stable, so multi-turn resume keeps working.
let defaultStoreGeneration = crypto.randomUUID();

export function beginSessionStoreGeneration() {
  defaultStoreGeneration = crypto.randomUUID();
  return defaultStoreGeneration;
}

function loadSessionStoreFromFile(sessionStoreFile, generation) {
  const parsed = readJsonStore(sessionStoreFile, {
    accept: (value) => value?.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions),
  });
  if (!parsed || parsed.generation !== generation) return {};
  return parsed.sessions || {};
}

export function loadSessionStore(storeFile, generation = defaultStoreGeneration) {
  return loadSessionStoreFromFile(resolveSessionStoreFile(storeFile), generation);
}

function saveSessionStoreToFile(sessionStoreFile, sessions, generation) {
  writeJsonStore(
    sessionStoreFile,
    JSON.stringify({ version: 1, generation, sessions }, null, 2),
  );
}

export function saveSessionStore(sessions, storeFile, generation = defaultStoreGeneration) {
  saveSessionStoreToFile(resolveSessionStoreFile(storeFile), sessions, generation);
}

/**
 * Cohesive persistence store for configured agents and per-session resume state.
 * Mutates in-memory snapshots only after disk writes succeed.
 */
export function createAgentConfigStore(storeFile) {
  // Bind persisted ACP session ids to this store instance so ids from a previous
  // instance (whose agent processes are gone) are never resumed.
  const sessionGeneration = crypto.randomUUID();
  const sessionStoreFile = resolveSessionStoreFile(storeFile);
  let { agents: agentList, deletedBuiltinIds } = loadAgentsStore(storeFile);
  let sessionStore = loadSessionStoreFromFile(sessionStoreFile, sessionGeneration);

  const getAgents = () => agentList;
  const getDeletedBuiltinIds = () => [...deletedBuiltinIds];
  const getAgentById = (id) => {
    const clean = sanitizeId(id);
    return agentList.find((a) => a.id === clean) || null;
  };
  const getAgentByProvider = (providerId) => {
    const id = agentIdFromProvider(providerId);
    return id ? getAgentById(id) : null;
  };
  const saveAgents = (nextAgents, nextDeletedBuiltinIds = deletedBuiltinIds) => {
    const nextIds = new Set(
      (Array.isArray(nextAgents) ? nextAgents : []).map((a) => sanitizeId(a?.id)).filter(Boolean),
    );
    deletedBuiltinIds = normalizeDeletedBuiltinIds(nextDeletedBuiltinIds).filter((id) => !nextIds.has(id));
    agentList = saveAgentsConfig(nextAgents, storeFile, deletedBuiltinIds);
    return agentList;
  };
  const updateAgent = (id, patchOrFn) => {
    const clean = sanitizeId(id);
    const existing = getAgentById(clean);
    if (!existing) return null;
    const preset = BUILTIN_AGENT_PRESETS.find((p) => p.id === clean) || null;
    const rawNext = typeof patchOrFn === 'function' ? patchOrFn(existing, preset) : { ...existing, ...patchOrFn };
    if (!rawNext) return null;
    const updated = normalizeAgentRecord({ ...rawNext, id: clean }, preset);
    if (!updated) throw new Error('Invalid agent configuration');
    saveAgents(agentList.map((a) => (a.id === clean ? updated : a)));
    return updated;
  };
  const upsertAgent = (record) => {
    if (!record?.id) throw new Error('Invalid agent configuration');
    const exists = agentList.some((a) => a.id === record.id);
    const nextDeleted = deletedBuiltinIds.filter((id) => id !== record.id);
    saveAgents(exists ? agentList.map((a) => (a.id === record.id ? record : a)) : [...agentList, record], nextDeleted);
    return getAgentById(record.id);
  };
  const deleteOrResetAgent = (id, { resetOnly = false } = {}) => {
    const clean = sanitizeId(id);
    const preset = BUILTIN_AGENT_PRESETS.find((p) => p.id === clean) || null;
    if (resetOnly && preset) {
      const nextDeleted = deletedBuiltinIds.filter((item) => item !== clean);
      const resetRecord = normalizeAgentRecord(preset, preset);
      const exists = agentList.some((a) => a.id === clean);
      const nextAgents = exists
        ? agentList.map((a) => (a.id === clean ? resetRecord : a))
        : [...agentList, resetRecord];
      saveAgents(nextAgents, nextDeleted);
      return getAgentById(clean);
    }
    const nextAgents = agentList.filter((a) => a.id !== clean);
    const nextDeleted = preset
      ? normalizeDeletedBuiltinIds([...deletedBuiltinIds, clean])
      : deletedBuiltinIds;
    saveAgents(nextAgents, nextDeleted);
    return getAgentById(clean);
  };
  const getSessions = () => sessionStore;
  const updateSession = (connKey, patch) => {
    sessionStore[connKey] = { ...sessionStore[connKey], ...patch };
    saveSessionStoreToFile(sessionStoreFile, sessionStore, sessionGeneration);
    return sessionStore[connKey];
  };
  const removeSession = (connKey) => {
    if (!(connKey in sessionStore)) return false;
    delete sessionStore[connKey];
    saveSessionStoreToFile(sessionStoreFile, sessionStore, sessionGeneration);
    return true;
  };
  const removeAgentSessions = (agentId) => {
    let modified = false;
    for (const key of Object.keys(sessionStore)) {
      const idx = key.lastIndexOf('::');
      if (idx !== -1 && key.slice(idx + 2) === agentId) {
        delete sessionStore[key];
        modified = true;
      }
    }
    if (modified) saveSessionStoreToFile(sessionStoreFile, sessionStore, sessionGeneration);
    return modified;
  };
  const clearSessions = () => {
    sessionStore = {};
    saveSessionStoreToFile(sessionStoreFile, sessionStore, sessionGeneration);
  };

  return {
    storeFile,
    getAgents,
    getDeletedBuiltinIds,
    getAgentById,
    getAgentByProvider,
    saveAgents,
    updateAgent,
    upsertAgent,
    deleteOrResetAgent,
    getSessions,
    updateSession,
    removeSession,
    removeAgentSessions,
    clearSessions,
  };
}
