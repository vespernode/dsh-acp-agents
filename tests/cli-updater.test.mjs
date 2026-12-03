import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  compareVersions,
  resolveProxyUrl,
  fetchJsonWithProxy,
  downloadFileWithHashes,
  createCliUpdater,
} from '../lib/cli-updater.js';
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

// Long-lived localhost test certificate generated with CertificateRequest.
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDcZw0lH5WCtKm9
388bmcz1UNMtcUFGJ15q2s1P9yvjqW2S5SWh8ezQe4HYNMylbaCgeoTfiRqM1K+e
uQZF9PMrBLMKshvcZ1+UqQ8QOZhXtroR8laesegnf/E6GfNrQ2DIaO31YkMSZFGL
8/XN5GGjH/pbiKfPjdhr40X91gEuba0GiN/UCtIFFQU8DMa+L+2m2jD89zK3C+h/
E+zPDcfATJC+MnvHJgIv00kj4CZCf4oJdVCQThmWn3Cny2cFPndmjhLCEBsGsulj
ExRQxYP4uoljvLZbU0Ds58LKOmYL3kv09aTlZSnnELEBzNLi/ZT8bCBTa9RNPJOx
5Dpi6EYRAgMBAAECggEARRAlllRnTSW/argO9d8j0lsZUUwD4C/F7kXRwBT7s8ML
itQzDqP4SPvqnA0vc0b+5kp+CG213BtpTJs90/4FlJ1MXTWidVYPJU40YikqC5I+j
BEcA25MCNSWilZHaH0cfrAioJnB2qmExA4WIAZIcg07LiOMMgWIo4X8EKZWiG1Qq
qgm6Ue/KA1lxtYUMWdNF1URiMRNXlqpGqOsDi7SLgxz5VGE4dhbKn9EWfR/yh0cy
by4Ep9IGJ84KnIVeJOvRDDcxvu8ewDmIJaYlHRJk9n1lYt7l36PjGCyFKLCVbJqd
zT3dRiOhx4k6930n4p9EuYPUTCQCPhrj+Ts2sX/YQKBgQDk3eHEk9kQuRngdcZj
VoBIbFLF2oNbQ6KDlgaElp5DyP2bzfXkc/HxLaJNCBd8/edmX+xYTfxyo9wjXHuY
maKIjbQkbm1sxvx6pDep2bqiNvF0VNzRhhlBK2BBPm63JpqaAUoyhXbsz/TLTvIq
4xCERp+3pxET2OlozK+6pX1lYwKBgQD2iEfyccaK8qsW9ZjsvGkoMAfbQUuTNEiw
vJ06688mQus0itijDQegFOjldIfRE5EsDb4Ai21XqpGgvsSWijYDff+EHnlzOdyD
q3N8RzZjM4e+M6khIX25z3z0RAgH8kT9U1C2KeDUevo9ImnCQlsByJudVrCzkgm2
NeDeSQAK+wKBgQCwneYPfIUjmaS1ik3p9SQUP7v0wbdi46PzZgBrq4xBBUdpSBz9
Ctjn5O5+AcOWip5ba6UJVE1/7qIAi+s5jT5XoPsmri01p63JuxbVtZeIfVwCCUdL
TfAJUb77OoHYRytBs8Mdj8+B2s2vY6IQpJ/nZFT3Ni9AoMEnReZK5FELvwKBgQCw
1rzVGevTC5LSG0Wgut2raBiam9G8O8rQi9s0wqWKyoGw5M/U1ancmGMfBGHQBXsi
4JCkD19VfRKM/YpCec2Y366DdOClWKHnCPsD8IkAy5vZQXFWRJHM0RrOlGY2XQBD
vpmssYmGoNgTNjYqlDJ3qxCE4gRKKr0wqKEukaqoNQKBgBrA2rlTD5Bj7gvj+cRT
Z1BRBJhGjsfkxysKj9WOUAPL32s404hZQlO4RAXcNBfOsVqLvV/Wu6iRnkWPPLbg
Wyjimq2b65VlmH/19V0rBjSpfk0SOX9NiPowQzoU8Zzh6lIieT2O7gzzsUeD1sL0
ZNERIsDR/0mwi6/pD5e3FsrE
-----END PRIVATE KEY-----`;

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIC1DCCAbygAwIBAgIJAM+0IYVIuqq9MA0GCSqGSIb3DQEBCwUAMBcxFTATBgNV
BAMTDHVwZGF0ZXMudGVzdDAgFw0xNjEyMDIxNzEzMTlaGA8yMDc2MTIwMjE3MTMx
OVowFzEVMBMGA1UEAxMMdXBkYXRlcy50ZXN0MIIBIjANBgkqhkiG9w0BAQEFAAOC
AQ8AMIIBCgKCAQEA3GcNJR+VgrSpvd/PG5nM9VDTLXFBRideatrNT/cr46ltkuUl
ofHs0HuB2DTMpW2goHqE34kajNSvnrkGRfTzKwSzCrIb3GdflKkPEDmYV7a6EfJW
nrHoJ3/xOhnza0NgyGjt9WJDEmRRi/P1zeRhox/6W4inz43Ya+NF/dYBLm2tBojf
1ArSBRUFPAzGvi/tptow/PcytwvofxPszw3HwEyQvjJ7xyYCL9NJI+AmQn+KCXVQ
kE4Zlp9wp8tnBT53Zo4SwhAbBrLpYxMUUMWD+LqJY7y2W1NA7OfCyjpmC95L9PWk
5WUp5xCxAczS4v2U/GwgU2vUTTyTseQ6YuhGEQIDAQABoyEwHzAdBgNVHREEFjAU
ggx1cGRhdGVzLnRlc3SHBH8AAAEwDQYJKoZIhvcNAQELBQADggEBAJX/iMqtilWu
dFBzTfOwRsgtPWaTYHzP0bb6fJVbKqvkd0iAgxHdfXmnHF3J/nYele8JA0UfzFc0
+KlJmVkEKB5CxPldttKnNslovCFF3eHxehrqOETB2VxNh0dUJEh3UsZ0sIvh/Ab2
AxvvNnUBP6apMx7WDNWusVgm7gzLxN904qQTrUm664bVhlNEBiaeEdKEaE3gA/Oh
ANBrUldRpwEMXCSkdAi8JgdG8MA1UICQeEshrJgvrzHDnh0sxuXYJFeMTxkCvY/l
v5BehOS5Obw9WEbrZBVkgCk9pp4WkRPcJXqio7QV5T81ERcYaZl5QX5Gsb42foeq
k6SgZ+GeyCk=
-----END CERTIFICATE-----`;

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

  try {
    const store = createAgentConfigStore(storeFile);
    const agent = store.getAgentById('antigravity');
    const closedIds = [];
    const invalidatedIds = [];

    const updater = createCliUpdater({
      agentStore: store,
      authManager: { invalidate: async (id) => invalidatedIds.push(id) },
      closeAgentSessions: async (id) => closedIds.push(id),
      getRuntimeHomeDir: () => runtimeDir,
      antigravityManifestBase: 'https://updates.test/manifests',
      registryUrl: 'https://updates.test/registry.json',
      readSystemProxy: async () => null,
      fetchJson: async (url) => {
        assert.equal(url, `https://updates.test/manifests/${target}.json`);
        return {
          version: '1.5.22',
          url: 'https://updates.test/assets/cli_download.bin',
          sha512: serveBadChecksum ? '0'.repeat(128) : validSha512,
        };
      },
      downloadFile: async (url, destination) => {
        assert.equal(url, 'https://updates.test/assets/cli_download.bin');
        fs.writeFileSync(destination, payloadBytes);
        return {
          bytes: payloadBytes.length,
          sha512: crypto.createHash('sha512').update(payloadBytes).digest('hex'),
          sha256: expectedReleaseId,
        };
      },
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
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ACP Registry updater checks remote registry.json against installed version and prunes stale discovered models cleanly', async () => {
  const root = tempDir('acp-reg-updater-');
  const storeFile = path.join(root, 'acp-agents.json');
  const runtimeDir = path.join(root, 'acp-runtime');
  fs.mkdirSync(path.join(runtimeDir, 'tools', 'codex-acp', '2.13.0'), { recursive: true });

  try {
    const store = createAgentConfigStore(storeFile);
    const updater = createCliUpdater({
      agentStore: store,
      getRuntimeHomeDir: () => runtimeDir,
      registryUrl: 'https://updates.test/registry.json',
      readSystemProxy: async () => null,
      fetchJson: async (url) => {
        assert.equal(url, 'https://updates.test/registry.json');
        return {
          version: '1.0.0',
          agents: [{ id: 'codex-acp', name: 'Codex ACP', version: '2.14.0' }],
        };
      },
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

    store.updateAgent('codex', {
      models: [
        { id: 'stale-codex', name: 'Stale Codex', discovered: true },
        { id: 'custom-codex', name: 'Custom Codex' },
      ],
    });
    catalogMgr.mergeDiscoveredModels('codex', [{ id: 'fresh-codex', name: 'Fresh Codex' }], {
      replaceStaleDiscovered: true,
    });
    const codexIds = store.getAgentById('codex').models.map((m) => m.id);
    assert.equal(codexIds.includes('stale-codex'), false);
    assert.equal(codexIds.includes('custom-codex'), true);
    assert.equal(codexIds.includes('fresh-codex'), true);
  } finally {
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

test('HTTPS updates traverse an HTTP CONNECT proxy with one target TLS handshake and reject downgrade redirects', async () => {
  const root = tempDir('acp-connect-');
  const target = https.createServer(
    { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
    (req, res) => {
      if (req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/downgrade') {
        res.writeHead(302, { Location: 'http://updates.test/insecure.json' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));

  const connectHosts = [];
  const openSockets = new Set();
  const proxy = http.createServer();
  proxy.on('connect', (req, clientSocket, head) => {
    connectHosts.push(req.url);
    openSockets.add(clientSocket);
    const targetSocket = net.connect(target.address().port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    openSockets.add(targetSocket);
    targetSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => targetSocket.destroy());
    targetSocket.on('close', () => openSockets.delete(targetSocket));
    clientSocket.on('close', () => openSockets.delete(clientSocket));
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));

  try {
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const options = {
      env: { HTTPS_PROXY: proxyUrl, NO_PROXY: '' },
      readSystemProxy: async () => null,
      requireHttps: true,
      tlsOptions: { ca: TEST_TLS_CERT },
    };
    const result = await fetchJsonWithProxy('https://updates.test/json', options);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(connectHosts, ['updates.test:443']);

    await assert.rejects(
      () => fetchJsonWithProxy('https://updates.test/downgrade', options),
      /HTTPS update redirect/i,
    );
    assert.equal(connectHosts.length, 2);
  } finally {
    for (const socket of openSockets) socket.destroy();
    proxy.closeAllConnections?.();
    target.closeAllConnections?.();
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => target.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('required HTTPS rejects plain HTTP before opening a request', async () => {
  const root = tempDir('acp-http-');
  try {
    await assert.rejects(
      () => fetchJsonWithProxy('http://updates.test/manifest.json', { requireHttps: true }),
      /must use HTTPS/i,
    );
    await assert.rejects(
      () => downloadFileWithHashes('http://updates.test/update.bin', path.join(root, 'update.bin'), {
        requireHttps: true,
      }),
      /must use HTTPS/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CONNECT proxy tunnels fail cleanly on TLS-phase timeout and early socket close', async () => {
  const openSockets = new Set();
  const proxy = http.createServer();
  proxy.on('connect', (_req, socket) => {
    openSockets.add(socket);
    const mode = [...openSockets].length;
    socket.on('close', () => openSockets.delete(socket));
    if (mode > 1) socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const options = {
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
        NO_PROXY: '',
      },
      readSystemProxy: async () => null,
      timeoutMs: 1_000,
    };
    await assert.rejects(
      () => fetchJsonWithProxy('https://updates.test/timeout', options),
      /Proxy tunnel timed out|connect timeout|timed out/i,
    );
    await assert.rejects(
      () => fetchJsonWithProxy('https://updates.test/closed', options),
      /closed before it was ready|disconnected before secure TLS|socket hang up|ECONNRESET/i,
    );
  } finally {
    for (const socket of openSockets) socket.destroy();
    proxy.closeAllConnections?.();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test('Antigravity manifest rejects missing SHA-512 and unsafe download filenames before downloading', async () => {
  const root = tempDir('acp-updater-security-');
  const storeFile = path.join(root, 'acp-agents.json');
  try {
    const store = createAgentConfigStore(storeFile);
    const agent = store.getAgentById('antigravity');
    let downloadCalls = 0;
    let manifest = { version: '9.9.9', url: 'https://updates.test/assets/update.bin' };
    const updater = createCliUpdater({
      agentStore: store,
      getRuntimeHomeDir: () => path.join(root, 'runtime'),
      antigravityManifestBase: 'https://updates.test/manifests',
      readSystemProxy: async () => null,
      fetchJson: async () => manifest,
      downloadFile: async () => {
        downloadCalls += 1;
        throw new Error('download should not run');
      },
    });

    await assert.rejects(() => updater.checkUpdate(agent), /valid SHA-512 digest/i);

    manifest = {
      version: '9.9.9',
      url: 'https://updates.test/assets/unsafe%2fname.bin',
      sha512: 'a'.repeat(128),
    };
    await updater.checkUpdate(agent);
    await assert.rejects(
      () => updater.startUpdate(agent, { wait: true }),
      /unsafe asset filename/i,
    );
    assert.equal(downloadCalls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent checkUpdate waits for an active update instead of resetting its phase', async () => {
  const root = tempDir('acp-updater-inflight-');
  const storeFile = path.join(root, 'acp-agents.json');
  const payload = Buffer.from('update-payload');
  try {
    const store = createAgentConfigStore(storeFile);
    const agent = store.getAgentById('antigravity');
    let fetchCalls = 0;
    let releaseFetch;
    const manifestPromise = new Promise((resolve) => {
      releaseFetch = resolve;
    });
    const updater = createCliUpdater({
      agentStore: store,
      getRuntimeHomeDir: () => path.join(root, 'runtime'),
      antigravityManifestBase: 'https://updates.test/manifests',
      readSystemProxy: async () => null,
      fetchJson: async () => {
        fetchCalls += 1;
        return await manifestPromise;
      },
      downloadFile: async (_url, destination) => {
        fs.writeFileSync(destination, payload);
        return {
          bytes: payload.length,
          sha256: crypto.createHash('sha256').update(payload).digest('hex'),
          sha512: crypto.createHash('sha512').update(payload).digest('hex'),
        };
      },
      verifyAntigravityBinary: async () => ({ version: '9.9.9' }),
    });

    const first = updater.startUpdate(agent, { wait: true });
    await new Promise((resolve) => setImmediate(resolve));
    const concurrent = updater.checkUpdate(agent);
    releaseFetch({
      version: '9.9.9',
      url: 'https://updates.test/assets/update.bin',
      sha512: crypto.createHash('sha512').update(payload).digest('hex'),
    });
    const [firstState, concurrentState] = await Promise.all([first, concurrent]);
    assert.equal(fetchCalls, 1);
    assert.equal(firstState.phase, 'succeeded');
    assert.equal(concurrentState.phase, 'succeeded');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity replacement restores the previous release when active.json activation fails', async (t) => {
  const root = tempDir('acp-updater-rollback-');
  const storeFile = path.join(root, 'acp-agents.json');
  const runtimeDir = path.join(root, 'runtime');
  const platKey = `${process.platform}-${process.arch}`;
  const versionsDir = path.join(runtimeDir, 'tools', 'antigravity-acp', platKey, 'versions');
  const activeFile = path.join(runtimeDir, 'tools', 'antigravity-acp', platKey, 'active.json');
  const payload = Buffer.from('rollback-payload');
  const releaseId = crypto.createHash('sha256').update(payload).digest('hex');
  const finalReleaseDir = path.join(versionsDir, releaseId);
  try {
    fs.mkdirSync(finalReleaseDir, { recursive: true });
    fs.writeFileSync(path.join(finalReleaseDir, 'marker.txt'), 'previous-release');
    const store = createAgentConfigStore(storeFile);
    const agent = store.getAgentById('antigravity');
    const updater = createCliUpdater({
      agentStore: store,
      getRuntimeHomeDir: () => runtimeDir,
      antigravityManifestBase: 'https://updates.test/manifests',
      readSystemProxy: async () => null,
      fetchJson: async () => ({
        version: '9.9.9',
        url: 'https://updates.test/assets/update.bin',
        sha512: crypto.createHash('sha512').update(payload).digest('hex'),
      }),
      downloadFile: async (_url, destination) => {
        fs.writeFileSync(destination, payload);
        return {
          bytes: payload.length,
          sha256: releaseId,
          sha512: crypto.createHash('sha512').update(payload).digest('hex'),
        };
      },
      verifyAntigravityBinary: async () => ({ version: '9.9.9' }),
    });
    await updater.checkUpdate(agent);

    const originalRenameSync = fs.renameSync;
    t.mock.method(fs, 'renameSync', function renameWithActivationFailure(from, to) {
      if (path.basename(from) === 'active.json.tmp' && path.resolve(to) === path.resolve(activeFile)) {
        const error = new Error('simulated activation failure');
        error.code = 'EACCES';
        throw error;
      }
      return originalRenameSync.call(fs, from, to);
    });

    await assert.rejects(
      () => updater.startUpdate(agent, { wait: true }),
      /simulated activation failure/i,
    );
    assert.equal(fs.readFileSync(path.join(finalReleaseDir, 'marker.txt'), 'utf8'), 'previous-release');
    const leftovers = fs.readdirSync(versionsDir).filter(
      (name) => name.includes('.backup-') || name.includes('.failed-'),
    );
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity ZIP install copies the external harness beside the executable', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows ZIP harness regression');
    return;
  }
  const root = tempDir('acp-updater-zip-');
  const storeFile = path.join(root, 'acp-agents.json');
  const runtimeDir = path.join(root, 'runtime');
  const sourceDir = path.join(root, 'archive-source');
  const zipPath = path.join(root, 'bundle.zip');
  try {
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'agy.exe'), 'zip-binary');
    fs.writeFileSync(path.join(sourceDir, 'localharness_external.exe'), 'zip-harness');
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        '$source = [Environment]::GetEnvironmentVariable("ACP_TEST_ZIP_SOURCE"); $archive = [Environment]::GetEnvironmentVariable("ACP_TEST_ZIP_PATH"); Compress-Archive -Path (Join-Path $source "*") -DestinationPath $archive -Force',
      ],
      {
        windowsHide: true,
        env: {
          ...process.env,
          ACP_TEST_ZIP_SOURCE: sourceDir,
          ACP_TEST_ZIP_PATH: zipPath,
        },
      },
    );
    const zipBytes = fs.readFileSync(zipPath);
    const releaseId = crypto.createHash('sha256').update(zipBytes).digest('hex');
    const store = createAgentConfigStore(storeFile);
    const agent = store.getAgentById('antigravity');
    const updater = createCliUpdater({
      agentStore: store,
      getRuntimeHomeDir: () => runtimeDir,
      antigravityManifestBase: 'https://updates.test/manifests',
      readSystemProxy: async () => null,
      fetchJson: async () => ({
        version: '9.9.9',
        url: 'https://updates.test/assets/bundle.zip',
        sha512: crypto.createHash('sha512').update(zipBytes).digest('hex'),
      }),
      downloadFile: async (_url, destination) => {
        fs.copyFileSync(zipPath, destination);
        return {
          bytes: zipBytes.length,
          sha256: releaseId,
          sha512: crypto.createHash('sha512').update(zipBytes).digest('hex'),
        };
      },
      verifyAntigravityBinary: async (binaryPath) => {
        assert.equal(fs.readFileSync(binaryPath, 'utf8'), 'zip-binary');
        return { version: '9.9.9' };
      },
    });
    await updater.checkUpdate(agent);
    await updater.startUpdate(agent, { wait: true });
    const platKey = `${process.platform}-${process.arch}`;
    const releaseDir = path.join(runtimeDir, 'tools', 'antigravity-acp', platKey, 'versions', releaseId);
    assert.equal(fs.readFileSync(path.join(releaseDir, 'agy.exe'), 'utf8'), 'zip-binary');
    assert.equal(fs.readFileSync(path.join(releaseDir, 'localharness_external.exe'), 'utf8'), 'zip-harness');
    const meta = JSON.parse(fs.readFileSync(path.join(releaseDir, '.install-complete.json'), 'utf8'));
    assert.equal(meta.harness.name, 'localharness_external.exe');
    assert.equal(meta.harness.bytes, Buffer.byteLength('zip-harness'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Devin update is exposed and Windows command shims run through ComSpec without mutating proxy env', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows command-shim regression');
    return;
  }
  const root = tempDir('acp-devin-cmd-');
  const commandPath = path.join(root, 'devin.cmd');
  fs.writeFileSync(commandPath, '@echo off\r\n');
  const proxyBefore = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
  };
  const calls = [];
  try {
    const agent = {
      id: 'devin',
      name: 'Devin',
      baseAgentId: 'devin',
      command: commandPath,
      env: {},
      models: [],
    };
    const updater = createCliUpdater({
      readSystemProxy: async () => null,
      execCommand: async (file, args, options) => {
        calls.push({ file, args, options });
        return { stdout: 'devin version 1.2.3\n', stderr: '' };
      },
    });
    const checked = await updater.checkUpdate(agent);
    assert.equal(checked.currentVersion, '1.2.3');
    assert.equal(checked.updateAvailable, true);
    const updated = await updater.startUpdate(agent, { wait: true });
    assert.equal(updated.phase, 'succeeded');
    assert.equal(calls.length >= 3, true);
    for (const call of calls) {
      assert.match(path.basename(call.file), /^cmd(?:\.exe)?$/i);
      assert.deepEqual(call.args.slice(0, 3), ['/d', '/s', '/c']);
      assert.match(call.args[3], /"C:\\/i);
    }
    assert.equal(calls.some((call) => call.args[3].includes('update')), true);
    assert.deepEqual({
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
    }, proxyBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows .cmd execution safely quotes spaces and command metacharacters in the script path', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows CMD quoting regression');
    return;
  }
  const root = tempDir('acp-devin-quote-');
  const commandDir = path.join(root, 'path with spaces & literal');
  const commandPath = path.join(commandDir, 'devin.cmd');
  const argsPath = path.join(commandDir, 'args.log');
  try {
    fs.mkdirSync(commandDir, { recursive: true });
    fs.writeFileSync(
      commandPath,
      '@echo off\r\n>>"%~dp0args.log" echo [%~1]\r\necho devin version 1.2.3\r\n',
    );
    const agent = {
      id: 'devin',
      name: 'Devin',
      baseAgentId: 'devin',
      command: commandPath,
      env: {},
      models: [],
    };
    const updater = createCliUpdater({ readSystemProxy: async () => null });
    await updater.checkUpdate(agent);
    await updater.startUpdate(agent, { wait: true });
    assert.deepEqual(
      fs.readFileSync(argsPath, 'utf8').trim().split(/\r?\n/),
      ['[--version]', '[update]', '[--version]'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
