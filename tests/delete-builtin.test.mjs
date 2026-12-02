import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_AGENT_PRESETS,
  createAgentConfigStore,
  loadAgentsConfig,
  saveAgentsConfig,
} from '../lib/presets.js';
import { createCatalogManager, createConnectionRegistry } from '../lib/catalog-models.js';
import { createRpcHandler } from '../lib/rpc-handlers.js';

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeRpcHarness(storeFile) {
  const agentStore = createAgentConfigStore(storeFile);
  const discoveredModels = new Map();
  const liveModelIds = new Map();
  const registry = createConnectionRegistry({ liveModelIds });
  const authManager = {
    getAgentAccountStatus: async () => ({ authenticated: false }),
    getFlowState: () => null,
    cancelLogin: async () => {},
    invalidate: async () => {},
  };
  const catalogManager = createCatalogManager({
    storeFile,
    ownedStoreFiles: [storeFile],
    discoveredModels,
    liveModelIds,
    registry,
    authManager,
    agentStore,
    syncAdapterRoutes: () => {},
    appendAcpErrorLog: () => {},
  });
  const rpcHandler = createRpcHandler({
    ctx: {},
    agentStore,
    registry,
    tasks: { tasks: new Map() },
    authManager,
    discoveredModels,
    getAllModelsForAgent: catalogManager.getAllModelsForAgent,
    buildCatalog: catalogManager.buildCatalog,
    mergeDiscoveredModels: catalogManager.mergeDiscoveredModels,
    markAcpAuthed: catalogManager.markAcpAuthed,
    syncAdapterRoutes: () => {},
    stopCredentialSessions: async () => {},
    getLiveActivity: () => null,
  });
  return { agentStore, rpcHandler };
}

test('built-in instances can all be deleted permanently via RPC, stay deleted across reloads, and support reset vs re-create', async () => {
  const root = tempDir('acp-delete-builtin-');
  const storeFile = path.join(root, 'acp-agents.json');
  try {
    saveAgentsConfig([], storeFile);
    const { agentStore, rpcHandler } = makeRpcHarness(storeFile);
    assert.deepEqual(
      agentStore.getAgents().map((a) => a.id),
      BUILTIN_AGENT_PRESETS.map((p) => p.id),
    );

    // Customize codex, then reset it with mode: 'reset' — must remain present with defaults restored
    await rpcHandler.handleRpc('agent/save', {
      agent: { id: 'codex', name: 'My Custom Codex', command: 'custom-codex', enabled: true },
    });
    assert.equal(agentStore.getAgentById('codex').name, 'My Custom Codex');

    await rpcHandler.handleRpc('agent/delete', { id: 'codex', mode: 'reset' });
    const resetCodex = agentStore.getAgentById('codex');
    assert.ok(resetCodex);
    assert.equal(resetCodex.name, 'Codex');
    assert.equal(resetCodex.builtin, true);

    // Delete all 4 built-in instances
    for (const preset of BUILTIN_AGENT_PRESETS) {
      const cat = await rpcHandler.handleRpc('agent/delete', { id: preset.id, mode: 'delete' });
      assert.equal(cat.agents.some((a) => a.id === preset.id), false);
    }

    assert.equal(agentStore.getAgents().length, 0);
    assert.deepEqual(
      new Set(agentStore.getDeletedBuiltinIds()),
      new Set(BUILTIN_AGENT_PRESETS.map((p) => p.id)),
    );

    // Reloading from disk must NOT resurrect deleted built-ins
    const reloaded = loadAgentsConfig(storeFile);
    assert.equal(reloaded.length, 0);
    const freshStore = createAgentConfigStore(storeFile);
    assert.equal(freshStore.getAgents().length, 0);

    // Re-creating a deleted built-in restores its canonical preset ID and clears deletedBuiltinIds
    const { createdId, catalog } = await rpcHandler.handleRpc('agent/create-account', {
      baseAgentId: 'antigravity',
      name: '',
    });
    assert.equal(createdId, 'antigravity');
    const restored = catalog.agents.find((a) => a.id === 'antigravity');
    assert.ok(restored);
    assert.equal(restored.builtin, true);
    assert.equal(restored.name, 'Antigravity');
    assert.equal(agentStore.getDeletedBuiltinIds().includes('antigravity'), false);
    assert.equal(loadAgentsConfig(storeFile).map((a) => a.id).includes('antigravity'), true);
    assert.equal(loadAgentsConfig(storeFile).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
