import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, resolveProxyUrl, downloadFileWithHashes, createCliUpdater } from '../lib/cli-updater.js';
import { createAgentConfigStore } from '../lib/presets.js';
import { createCatalogManager, createConnectionRegistry } from '../lib/catalog-models.js';

const TARGET_BY_PLAT = {
  'win32-x64': 'windows_amd64',
  'win32-arm64': 'windows_arm64',
  'darwin-arm64': 'darwin_arm64',
  'darwin-x64': 'darwin_amd64',
  'linux-x64': 'linux_amd64',
  'linux-arm64': 'linux_arm64',
};

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('compareVersions handles semver, calendar versions, v-prefix, and prereleases', () => {
  assert.equal(compareVersions('1.5.22', '1.3.0'), 1);
  assert.equal(compareVersions('1.3.0', '1.5.22'), -1);
  assert.equal(compareVersions('v1.5.22', '1.5.22'), 0);
  assert.equal(compareVersions('1.5.22-rc.1', '1.5.22'), -1);
  assert.equal(compareVersions('2026.11.30', '2026.11.29'), 1);
  assert.equal(compareVersions('2.13.0', '2.12.1'), 1);
});

test('resolveProxyUrl prefers explicit env, honors NO_PROXY, and uses system proxy fallback', async () => {
  assert.equal(
    await resolveProxyUrl(
      'https://chatgpt.com/api',
      { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'localhost,127.0.0.1' },
      async () => 'http://127.0.0.1:9999',
    ),
    'http://127.0.0.1:7897/',
  );
  assert.equal(
    await resolveProxyUrl(
      'https://chatgpt.com/api',
      { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'chatgpt.com' },
      async () => 'http://127.0.0.1:9999',
    ),
    null,
  );
  assert.equal(
    await resolveProxyUrl(
      'https://chatgpt.com/api',
      {},
      async () => 'http://127.0.0.1:8888/',
    ),
    'http://127.0.0.1:8888/',
  );
});

test('Antigravity CLI updater checks manifest, verifies SHA-512, activates release, and rejects corrupted downloads', async (t) => {
  const target = TARGET_BY_PLAT[`${process.platform}-${process.arch}`];
  if (!target) {
    t.skip(`Unsupported test platform ${process.platform}-${process.arch}`);
    return;
  }

  const root = tempDir('acp-cli-updater-');
  const storeFile = path.join(root, 'acp-agents.json');
  const runtimeDir = path.join(root, 'acp-runtime');
  const platKey = `${process.platform}-${process.arch}`;
  const agyBase = path.join(runtimeDir, 'tools', 'antigravity-acp', platKey);

  // Seed legacy v1.3.0 active release
  const oldReleaseId = 'a'.repeat(64);
  const oldReleaseDir = path.join(agyBase, 'versions', oldReleaseId);
  fs.mkdirSync(oldReleaseDir, { recursive: true });
  const oldBin = process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par';
  fs.writeFileSync(path.join(oldReleaseDir, oldBin), 'old-binary');
  fs.writeFileSync(
    path.join(oldReleaseDir, '.install-complete.json'),
    JSON.stringify({
      releaseId: oldReleaseId,
      version: '1.3.0',
      executable: { name: oldBin, bytes: 10 },
      harness: { name: 'localharness', bytes: 10 },
    }),
  );
  fs.writeFileSync(path.join(agyBase, 'active.json'), JSON.stringify({ releaseId: oldReleaseId }));

  const payloadBytes = Buffer.from('#!/usr/bin/env node\nconsole.log("ok");\n');
  const validSha512 = crypto.createHash('sha512').update(payloadBytes).digest('hex');
  const expectedReleaseId = crypto.createHash('sha256').update(payloadBytes).digest('hex');
  let serveBadChecksum = false;

  const server = http.createServer((req, res) => {
    if (req.url === `/manifests/${target}.json`) {
      const url = `http://127.0.0.1:${server.address().port}/assets/cli_download.bin`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '1.5.22',
          url,
          sha512: serveBadChecksum ? '0'.repeat(128) : validSha512,
        }),
      );
      return;
    }
    if (req.url === '/assets/cli_download.bin') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payloadBytes.length),
      });
      res.end(payloadBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const store = createAgentConfigStore(storeFile);
    const agent = store.getAgentById('antigravity');
    const closedIds = [];
    const invalidatedIds = [];

    const updater = createCliUpdater({
      agentStore: store,
      authManager: { invalidate: async (id) => invalidatedIds.push(id) },
      closeAgentSessions: async (id) => closedIds.push(id),
      getRuntimeHomeDir: () => runtimeDir,
      antigravityManifestBase: `${baseUrl}/manifests`,
      registryUrl: `${baseUrl}/registry.json`,
      readSystemProxy: async () => null,
      verifyAntigravityBinary: async (binPath) => {
        assert.ok(fs.existsSync(binPath));
        return { version: '1.5.22', agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' } };
      },
    });

    const initialState = updater.getUpdateState(agent);
    assert.equal(initialState.currentVersion, '1.3.0');
    assert.equal(initialState.updateAvailable, false);

    // 1. Check detects newer v1.5.22
    const checked = await updater.checkUpdate(agent);
    assert.equal(checked.currentVersion, '1.3.0');
    assert.equal(checked.latestVersion, '1.5.22');
    assert.equal(checked.updateAvailable, true);
    assert.equal(checked.supported, true);

    // 2. Tampered SHA-512 rejects without mutating active.json
    serveBadChecksum = true;
    await updater.checkUpdate(agent);
    await assert.rejects(() => updater.startUpdate(agent, { wait: true }), /SHA-512/i);
    assert.equal(updater.getUpdateState(agent).phase, 'failed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(agyBase, 'active.json'), 'utf8')).releaseId, oldReleaseId);

    // 3. Valid SHA-512 installs, verifies, and updates active.json
    serveBadChecksum = false;
    await updater.checkUpdate(agent);
    const done = await updater.startUpdate(agent, { wait: true });
    assert.equal(done.phase, 'succeeded');
    assert.equal(done.currentVersion, '1.5.22');
    assert.equal(done.updateAvailable, false);
    assert.deepEqual(closedIds, ['antigravity']);
    assert.deepEqual(invalidatedIds, ['antigravity']);

    const nextActive = JSON.parse(fs.readFileSync(path.join(agyBase, 'active.json'), 'utf8'));
    assert.equal(nextActive.releaseId, expectedReleaseId);
    const nextMeta = JSON.parse(
      fs.readFileSync(path.join(agyBase, 'versions', expectedReleaseId, '.install-complete.json'), 'utf8'),
    );
    assert.equal(nextMeta.version, '1.5.22');
    assert.equal(nextMeta.harness, undefined);
    const expectedBin = process.platform === 'win32' ? 'agy.exe' : 'antigravity';
    assert.equal(nextMeta.executable.name, expectedBin);
    assert.equal(nextMeta.executable.bytes, payloadBytes.length);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ACP Registry updater checks remote registry.json against installed version and prunes stale discovered models cleanly', async () => {
  const root = tempDir('acp-reg-updater-');
  const storeFile = path.join(root, 'acp-agents.json');
  const runtimeDir = path.join(root, 'acp-runtime');
  fs.mkdirSync(path.join(runtimeDir, 'tools', 'codex-acp', '2.13.0'), { recursive: true });

  const server = http.createServer((req, res) => {
    if (req.url === '/registry.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '1.0.0',
          agents: [{ id: 'codex-acp', name: 'Codex ACP', version: '2.14.0' }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const store = createAgentConfigStore(storeFile);
    const updater = createCliUpdater({
      agentStore: store,
      getRuntimeHomeDir: () => runtimeDir,
      registryUrl: `http://127.0.0.1:${server.address().port}/registry.json`,
      readSystemProxy: async () => null,
    });
    const codex = store.getAgentById('codex');
    const checked = await updater.checkUpdate(codex);
    assert.equal(checked.strategy, 'acp-registry');
    assert.equal(checked.currentVersion, '2.13.0');
    assert.equal(checked.latestVersion, '2.14.0');
    assert.equal(checked.updateAvailable, true);

    // Test replaceStaleDiscovered keeps custom user model and drops stale discovered/preset placeholders
    store.updateAgent('antigravity', {
      models: [
        { id: 'gemini-4-argon-high', name: 'Old Preset' },
        { id: 'old-discovered', name: 'Old Discovered', discovered: true },
        { id: 'user-custom-model', name: 'User Custom' },
      ],
    });
    const catalogMgr = createCatalogManager({
      storeFile,
      ownedStoreFiles: [storeFile],
      discoveredModels: new Map(),
      liveModelIds: new Map(),
      registry: createConnectionRegistry(),
      authManager: { getAgentAccountStatus: async () => null, getFlowState: () => null },
      agentStore: store,
      syncAdapterRoutes: () => {},
      appendAcpErrorLog: () => {},
    });
    const added = catalogMgr.mergeDiscoveredModels(
      'antigravity',
      [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      { replaceStaleDiscovered: true },
    );
    assert.equal(added, 1);
    const ids = store.getAgentById('antigravity').models.map((m) => m.id);
    assert.equal(ids.includes('gemini-4-argon-high'), false);
    assert.equal(ids.includes('old-discovered'), false);
    assert.equal(ids.includes('user-custom-model'), true);
    assert.equal(ids.includes('gemini-4-neon'), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('downloadFileWithHashes routes HTTP downloads through proxy and aborts stalled streams cleanly', async () => {
  const root = tempDir('acp-dl-proxy-');
  const payload = Buffer.from('proxy-payload-ok-' + 'x'.repeat(2048));
  let proxiedUrl = '';
  const proxyServer = http.createServer((req, res) => {
    proxiedUrl = req.url;
    if (req.url.endsWith('/stall')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000' });
      res.write('partial');
      // Intentionally leave open to trigger stallTimeoutMs
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
    });
    res.end(payload);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));

  try {
    const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
    const dest = path.join(root, 'downloaded.bin');
    const result = await downloadFileWithHashes('http://example.invalid/assets/file.bin', dest, {
      env: { HTTP_PROXY: proxyUrl, NO_PROXY: '' },
      readSystemProxy: async () => null,
    });
    assert.equal(proxiedUrl, 'http://example.invalid/assets/file.bin');
    assert.equal(result.bytes, payload.length);
    assert.equal(result.sha512, crypto.createHash('sha512').update(payload).digest('hex'));

    const stallDest = path.join(root, 'stalled.bin');
    await assert.rejects(
      () =>
        downloadFileWithHashes('http://example.invalid/assets/stall', stallDest, {
          env: { HTTP_PROXY: proxyUrl, NO_PROXY: '' },
          readSystemProxy: async () => null,
          stallTimeoutMs: 120,
        }),
      /stalled/i,
    );
  } finally {
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
