import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  agentEnvironment,
  initAgentRuntime,
  runtimeBundle,
  runtimeHomeDir,
} from './agent-runtime.js';
import {
  buildAgentRuntimeEnv,
  resolveCommandBinary,
} from './presets.js';
import {
  extractModelsFromProbe,
} from './catalog-models.js';
import { probeAcpAgent } from './acp-probe.js';
import { agentWiring } from './acp-session-utils.js';

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
export const ACP_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

const ANTIGRAVITY_TARGET_MAP = {
  'win32-x64': 'windows_amd64',
  'win32-arm64': 'windows_arm64',
  'darwin-arm64': 'darwin_arm64',
  'darwin-x64': 'darwin_amd64',
  'linux-x64': 'linux_amd64',
  'linux-arm64': 'linux_arm64',
};

const SYSTEM_PROXY_TTL_MS = 5_000;
const cachedSystemProxyByScheme = new Map();

function parseVersionSegments(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '').split('+')[0];
  if (!cleaned) return null;
  const dashIdx = cleaned.indexOf('-');
  const mainPart = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const prePart = dashIdx === -1 ? '' : cleaned.slice(dashIdx + 1);
  if (!/^\d+(?:\.\d+)*$/.test(mainPart)) return null;
  const nums = mainPart.split('.').map((part) => Number.parseInt(part, 10));
  const pre = prePart ? prePart.split('.').map((seg) => (/^\d+$/.test(seg) ? Number.parseInt(seg, 10) : seg)) : [];
  return { nums, pre };
}

/**
 * Compare two semver or dotted calendar version strings.
 * Returns 1 when a > b, -1 when a < b, 0 when equal or unparseable-identical.
 */
export function compareVersions(a, b) {
  const va = String(a || '').trim();
  const vb = String(b || '').trim();
  if (!va && !vb) return 0;
  if (!va) return -1;
  if (!vb) return 1;
  const pa = parseVersionSegments(va);
  const pb = parseVersionSegments(vb);
  if (!pa || !pb) {
    return va === vb ? 0 : va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' });
  }
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa.nums[i] ?? 0;
    const nb = pb.nums[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i += 1) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    if (typeof sa === 'number' && typeof sb === 'number') return sa > sb ? 1 : -1;
    if (typeof sa === 'number') return -1;
    if (typeof sb === 'number') return 1;
    return String(sa).localeCompare(String(sb)) > 0 ? 1 : -1;
  }
  return 0;
}

function normalizeProxySpec(raw, preferScheme = 'http:') {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    try {
      return new URL(text).href;
    } catch {
      return null;
    }
  }
  // WinINET multi-scheme form: "http=127.0.0.1:7897;https=127.0.0.1:7897"
  if (text.includes('=')) {
    const entries = text.split(';').map((part) => part.trim()).filter(Boolean);
    const key = preferScheme === 'https:' ? 'https' : 'http';
    const preferred =
      entries.find((e) => e.toLowerCase().startsWith(`${key}=`))
      || entries.find((e) => e.toLowerCase().startsWith('http='))
      || entries.find((e) => !e.includes('socks='))
      || entries[0];
    const eq = preferred?.indexOf('=') ?? -1;
    const hostPort = eq === -1 ? preferred : preferred.slice(eq + 1);
    return normalizeProxySpec(hostPort, preferScheme);
  }
  try {
    return new URL(`http://${text}`).href;
  } catch {
    return null;
  }
}

async function readWindowsSystemProxy(preferScheme = 'https:') {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  const cached = cachedSystemProxyByScheme.get(preferScheme);
  if (cached && now - cached.at < SYSTEM_PROXY_TTL_MS) {
    return cached.value;
  }
  try {
    const { stdout } = await execFileAsync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ],
      { timeout: 2500, windowsHide: true },
    );
    const enableMatch = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(stdout);
    const enabled = enableMatch ? Number(enableMatch[1]) === 1 : false;
    const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
    const resolved = enabled && serverMatch ? normalizeProxySpec(serverMatch[1], preferScheme) : null;
    cachedSystemProxyByScheme.set(preferScheme, { at: now, value: resolved });
    return resolved;
  } catch {
    cachedSystemProxyByScheme.set(preferScheme, { at: now, value: null });
    return null;
  }
}

function matchesNoProxy(hostname, noProxyValue) {
  const cleanHost = String(hostname || '').toLowerCase();
  const list = String(noProxyValue || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  for (const rule of list) {
    if (rule === '*') return true;
    const hostPart = rule.replace(/:\d+$/, '');
    if (!hostPart) continue;
    if (hostPart.startsWith('.')) {
      if (cleanHost === hostPart.slice(1) || cleanHost.endsWith(hostPart)) return true;
    } else if (cleanHost === hostPart || cleanHost.endsWith(`.${hostPart}`)) {
      return true;
    }
  }
  return false;
}

function requireHttpsUrl(rawUrl, label = 'Update URL') {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error(`${label} is invalid.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use HTTPS.`);
  }
  return parsed;
}

function safeAntigravityAssetName(urlObj) {
  let decoded;
  try {
    decoded = decodeURIComponent(path.posix.basename(urlObj.pathname));
  } catch {
    throw new Error('Antigravity update URL contains an invalid asset filename.');
  }
  if (
    !decoded
    || decoded === '.'
    || decoded === '..'
    || decoded.length > 240
    || /[<>:"/\\|?*\u0000-\u001f]/u.test(decoded)
    || /[. ]$/u.test(decoded)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(decoded)
  ) {
    throw new Error('Antigravity update URL contains an unsafe asset filename.');
  }
  return decoded;
}

function replaceDirectoryFromStaging(stagingDir, finalDir, activate) {
  fs.mkdirSync(path.dirname(finalDir), { recursive: true });
  if (!fs.existsSync(finalDir)) {
    fs.renameSync(stagingDir, finalDir);
    try {
      activate?.();
    } catch (err) {
      try { fs.rmSync(finalDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
    return;
  }

  const backupDir = `${finalDir}.backup-${process.pid}-${Date.now()}`;
  fs.renameSync(finalDir, backupDir);
  try {
    fs.renameSync(stagingDir, finalDir);
    activate?.();
  } catch (err) {
    let failedDir = null;
    try {
      if (fs.existsSync(finalDir)) {
        failedDir = `${finalDir}.failed-${process.pid}-${Date.now()}`;
        fs.renameSync(finalDir, failedDir);
      }
      fs.renameSync(backupDir, finalDir);
      if (failedDir) fs.rmSync(failedDir, { recursive: true, force: true });
    } catch {
      // Preserve the original error. The backup path is still recoverable manually.
    }
    throw err;
  }
  try {
    fs.rmSync(backupDir, { recursive: true, force: true });
  } catch {
    // The new release is active. A later cleanup can remove the backup safely.
  }
}

export async function resolveProxyUrl(targetUrl, env = process.env, readSystemProxy = readWindowsSystemProxy) {
  let urlObj;
  try {
    urlObj = new URL(targetUrl);
  } catch {
    return null;
  }
  const merged = env || process.env;
  const noProxy = merged.NO_PROXY ?? merged.no_proxy ?? '';
  if (matchesNoProxy(urlObj.hostname, noProxy)) return null;

  const isHttps = urlObj.protocol === 'https:';
  const raw = isHttps
    ? (merged.HTTPS_PROXY || merged.https_proxy || merged.HTTP_PROXY || merged.http_proxy || merged.ALL_PROXY || merged.all_proxy)
    : (merged.HTTP_PROXY || merged.http_proxy || merged.ALL_PROXY || merged.all_proxy);
  const explicit = normalizeProxySpec(raw, urlObj.protocol);
  if (explicit) return explicit;
  if (typeof readSystemProxy === 'function') {
    return await readSystemProxy(urlObj.protocol);
  }
  return null;
}

function openProxyConnectTunnel({ proxyUrl, targetHost, targetPort, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      reject(new Error(`Unsupported proxy protocol for CONNECT: ${proxy.protocol}`));
      return;
    }
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const connectOpts = { host: proxy.hostname, port: proxyPort };
    const socket = proxy.protocol === 'https:'
      ? tls.connect({ ...connectOpts, servername: proxy.hostname })
      : net.connect(connectOpts);

    let settled = false;
    let buffer = '';
    const timeout = Math.max(1_000, Math.min(Number(timeoutMs) || 20_000, 20_000));
    const timer = setTimeout(() => {
      fail(new Error(`Proxy tunnel timed out (${proxy.host})`));
    }, timeout);
    timer.unref?.();

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      reject(err);
    };

    socket.once('error', fail);
    socket.once('close', () => {
      if (!settled) fail(new Error(`Proxy tunnel closed before it was ready (${proxy.host})`));
    });
    const onConnected = () => {
      const targetAuthority = `${targetHost}:${targetPort}`;
      const lines = [
        `CONNECT ${targetAuthority} HTTP/1.1`,
        `Host: ${targetAuthority}`,
      ];
      if (proxy.username || proxy.password) {
        const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(creds).toString('base64')}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    };
    if (proxy.protocol === 'https:') socket.once('secureConnect', onConnected);
    else socket.once('connect', onConnected);

    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buffer.length > 16_384) fail(new Error('Proxy response header too large'));
        return;
      }
      socket.off('data', onData);
      clearTimeout(timer);
      const statusLine = buffer.slice(0, headerEnd).split('\r\n')[0] || '';
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
      const code = statusMatch ? Number(statusMatch[1]) : 0;
      if (code < 200 || code >= 300) {
        fail(new Error(`Proxy CONNECT failed (${statusLine || code})`));
        return;
      }
      const leftover = buffer.slice(headerEnd + 4);
      settled = true;
      clearTimeout(timer);
      if (leftover) socket.unshift(Buffer.from(leftover, 'latin1'));
      // Return the raw CONNECT tunnel. https.Agent performs the single target
      // TLS handshake when ClientRequest consumes the supplied socket.
      resolve(socket);
    };
    socket.on('data', onData);
  });
}

async function openUrlStream(targetUrl, options = {}, redirectCount = 0) {
  if (redirectCount > 5) throw new Error('Too many HTTP redirects.');
  const {
    env = process.env,
    timeoutMs = 30_000,
    headers = {},
    readSystemProxy = readWindowsSystemProxy,
    requireHttps = false,
    tlsOptions = {},
  } = options;
  let urlObj;
  try {
    urlObj = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid update URL: ${targetUrl}`);
  }
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new Error(`Unsupported update URL protocol: ${urlObj.protocol}`);
  }
  if (requireHttps && urlObj.protocol !== 'https:') {
    throw new Error(`Update requests must use HTTPS: ${urlObj.hostname}`);
  }
  const isHttps = urlObj.protocol === 'https:';
  const proxyUrl = await resolveProxyUrl(targetUrl, env, readSystemProxy);
  if (proxyUrl) {
    const proxyProtocol = new URL(proxyUrl).protocol;
    if (proxyProtocol !== 'http:' && proxyProtocol !== 'https:') {
      throw new Error(`Unsupported update proxy protocol: ${proxyProtocol}`);
    }
  }

  let proxySocket = null;
  if (proxyUrl && isHttps) {
    const targetPort = Number(urlObj.port) || 443;
    proxySocket = await openProxyConnectTunnel({
      proxyUrl,
      targetHost: urlObj.hostname,
      targetPort,
      timeoutMs,
    });
  }

  return new Promise((resolve, reject) => {
    let req;
    const timeout = setTimeout(() => {
      try { req?.destroy(new Error(`Request timed out: ${targetUrl}`)); } catch {}
    }, timeoutMs);
    timeout.unref?.();

    let reqOptions;
    let requester = isHttps ? https : http;
    if (proxyUrl && !isHttps) {
      const proxy = new URL(proxyUrl);
      const reqHeaders = {
        Host: urlObj.host,
        'User-Agent': 'dsh-acp-agents-updater/1.0',
        ...headers,
      };
      if (proxy.username || proxy.password) {
        const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        reqHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
      }
      requester = proxy.protocol === 'https:' ? https : http;
      reqOptions = {
        hostname: proxy.hostname,
        port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
        path: urlObj.href,
        method: 'GET',
        headers: reqHeaders,
        agent: false,
      };
    } else {
      reqOptions = {
        hostname: urlObj.hostname,
        port: Number(urlObj.port) || (isHttps ? 443 : 80),
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'dsh-acp-agents-updater/1.0',
          ...headers,
        },
        ...(proxySocket ? { agent: false, socket: proxySocket } : {}),
        ...(isHttps ? tlsOptions : {}),
      };
    }

    req = requester.request(reqOptions, async (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        clearTimeout(timeout);
        res.resume();
        try {
          const nextUrl = new URL(res.headers.location, urlObj).href;
          const nextProtocol = new URL(nextUrl).protocol;
          if (isHttps && nextProtocol !== 'https:') {
            throw new Error(`Refusing HTTPS update redirect to ${nextProtocol}`);
          }
          if (requireHttps && nextProtocol !== 'https:') {
            throw new Error(`Update redirects must use HTTPS: ${nextUrl}`);
          }
          resolve(await openUrlStream(nextUrl, options, redirectCount + 1));
        } catch (err) {
          reject(err);
        }
        return;
      }
      clearTimeout(timeout);
      if (status < 200 || status >= 300) {
        let snippet = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (snippet.length < 300) snippet += chunk.slice(0, 300 - snippet.length);
        });
        res.on('end', () => {
          reject(new Error(`HTTP ${status} from ${urlObj.hostname}: ${snippet.trim() || res.statusMessage || 'error'}`));
        });
        return;
      }
      res.pause();
      resolve({ res, finalUrl: urlObj.href });
    });

    req.on('error', (err) => {
      clearTimeout(timeout);
      try { proxySocket?.destroy(); } catch {}
      reject(err);
    });
    req.end();
  });
}

export async function fetchJsonWithProxy(url, options = {}) {
  const { res } = await openUrlStream(url, { ...options, timeoutMs: options.timeoutMs ?? 20_000 });
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    res.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy(new Error(`Response exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    res.on('error', reject);
    res.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`Invalid JSON from ${url}: ${err.message}`));
      }
    });
    res.resume();
  });
}

export async function downloadFileWithHashes(url, destPath, options = {}) {
  const { onProgress, timeoutMs = 45 * 60_000, stallTimeoutMs = 90_000 } = options;
  const { res } = await openUrlStream(url, { ...options, timeoutMs });
  const totalBytesHeader = Number(res.headers['content-length']);
  const totalBytes = Number.isFinite(totalBytesHeader) && totalBytesHeader > 0 ? totalBytesHeader : null;
  const sha512 = crypto.createHash('sha512');
  const sha256 = crypto.createHash('sha256');
  const tmpPath = `${destPath}.part-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const out = fs.createWriteStream(tmpPath);

  let downloadedBytes = 0;
  let lastReportAt = 0;
  const report = (force = false) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastReportAt < 80) return;
    lastReportAt = now;
    onProgress({
      downloadedBytes,
      totalBytes,
      percent: totalBytes ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null,
    });
  };

  try {
    await new Promise((resolve, reject) => {
      let failed = false;
      let paused = false;
      let stallTimer = null;
      let overallTimer = null;

      const clearTimers = () => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
        if (overallTimer !== null) {
          clearTimeout(overallTimer);
          overallTimer = null;
        }
      };

      const fail = (err) => {
        if (failed) return;
        failed = true;
        clearTimers();
        res.destroy();
        out.destroy();
        reject(err);
      };

      const resetStallTimer = () => {
        if (stallTimer !== null) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          fail(new Error(`Download stalled with no data received for ${Math.round(stallTimeoutMs / 1000)}s.`));
        }, stallTimeoutMs);
        stallTimer.unref?.();
      };

      overallTimer = setTimeout(() => {
        fail(new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      overallTimer.unref?.();
      resetStallTimer();

      res.on('data', (chunk) => {
        resetStallTimer();
        downloadedBytes += chunk.length;
        sha512.update(chunk);
        sha256.update(chunk);
        if (!out.write(chunk) && !paused) {
          paused = true;
          res.pause();
          out.once('drain', () => {
            paused = false;
            res.resume();
          });
        }
        report(false);
      });
      res.on('error', fail);
      out.on('error', fail);
      res.on('end', () => {
        clearTimers();
        out.end();
      });
      out.on('finish', () => {
        clearTimers();
        resolve();
      });
      res.resume();
    });
    report(true);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }

  return {
    path: destPath,
    bytes: downloadedBytes,
    sha512: sha512.digest('hex'),
    sha256: sha256.digest('hex'),
  };
}

function readAntigravityInstalledState(baseDir) {
  const platKey = `${process.platform}-${process.arch}`;
  const managedDir = path.join(baseDir, 'tools', 'antigravity-acp', platKey);
  const activeFile = path.join(managedDir, 'active.json');
  if (!fs.existsSync(activeFile)) return null;
  try {
    const active = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
    if (!active?.releaseId) return null;
    const releaseDir = path.join(managedDir, 'versions', active.releaseId);
    const metaFile = path.join(releaseDir, '.install-complete.json');
    if (!fs.existsSync(metaFile)) return null;
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const binName = meta?.executable?.name;
    const executablePath = binName ? path.join(releaseDir, binName) : null;
    if (!executablePath || !fs.existsSync(executablePath)) return null;
    return {
      releaseId: active.releaseId,
      version: meta?.version ? String(meta.version) : null,
      executablePath,
      managedDir,
      releaseDir,
    };
  } catch {
    return null;
  }
}

function readRegistryInstalledVersion(baseDir, registryAgentId) {
  if (!registryAgentId) return null;
  const toolDir = path.join(baseDir, 'tools', registryAgentId);
  if (!fs.existsSync(toolDir)) return null;
  try {
    const entries = fs
      .readdirSync(toolDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => compareVersions(b, a));
    return entries[0] || null;
  } catch {
    return null;
  }
}

function isWindowsScriptPath(binaryPath) {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(binaryPath || ''));
}

function quoteCmdArg(value) {
  const text = String(value ?? '');
  return `\"${text.replace(/(\\*)\"/g, '$1$1\\\"').replace(/(\\+)$/g, '$1$1')}\"`;
}

function commandInvocation(binaryPath, args = []) {
  if (!isWindowsScriptPath(binaryPath)) return { file: binaryPath, args };
  const commandLine = [binaryPath, ...args].map(quoteCmdArg).join(' ');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

async function detectCliVersionViaCommand(binaryPath, env, execute = execFileAsync) {
  if (!binaryPath) return null;
  try {
    const invocation = commandInvocation(binaryPath, ['--version']);
    const { stdout, stderr } = await execute(invocation.file, invocation.args, {
      env,
      timeout: 4_000,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`;
    const match = /\b(?:v)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|\d{4}\.\d+\.\d+)\b/.exec(combined);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function findExtractedBinary(dir, candidates) {
  const stack = [dir];
  const lowerCandidates = new Set(candidates.map((c) => c.toLowerCase()));
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isFile() && lowerCandidates.has(entry.name.toLowerCase())) {
        return full;
      }
      if (entry.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return null;
}

async function defaultVerifyAntigravityBinary(binaryPath, tempRoot, baseEnv) {
  const geminiDir = path.join(tempRoot, 'verify-gemini');
  const tmpDir = path.join(tempRoot, 'verify-tmp');
  const cwd = path.join(tempRoot, 'verify-cwd');
  fs.mkdirSync(path.join(geminiDir, 'antigravity-acp'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  const isModern = /^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/i.test(path.basename(binaryPath));
  const args = isModern
    ? ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-acp']
    : [];
  const spawnEnv = {
    ...baseEnv,
    GEMINI_HOME: geminiDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    PYTHONUNBUFFERED: '1',
    ELECTRON_RUN_AS_NODE: '1',
  };
  if (!isModern) {
    const harnessName = process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external';
    const harness = path.join(path.dirname(binaryPath), harnessName);
    if (fs.existsSync(harness)) spawnEnv.ANTIGRAVITY_HARNESS_PATH = harness;
  }

  return await new Promise((resolve, reject) => {
    const invocation = commandInvocation(binaryPath, args);
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    let buffer = '';
    let stderr = '';
    let finished = false;
    const cleanupChild = () => {
      if (child.killed || child.exitCode !== null) return;
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // best-effort process cleanup
      }
    };
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      cleanupChild();
      reject(new Error(`Antigravity initialize verification timed out.${stderr ? ` (${stderr.slice(0, 200)})` : ''}`));
    }, 90_000);
    timer.unref?.();

    const finish = (err, val) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cleanupChild();
      if (err) reject(err);
      else resolve(val);
    };

    child.on('error', (err) => finish(err));
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 1000) stderr += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      if (!finished) {
        finish(new Error(`Antigravity exited before completing initialize (code ${code ?? 'unknown'}).${stderr ? ` ${stderr.slice(0, 200)}` : ''}`));
      }
    });
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id === 1 && msg.result) {
            const agentName = msg.result.agentInfo?.name;
            if (agentName && agentName !== 'Antigravity ACP Server' && agentName !== 'antigravity-acp') {
              finish(new Error(`Unexpected ACP agent identifier: ${agentName}`));
              return;
            }
            if (msg.result.protocolVersion !== 1 && msg.result.protocolVersion !== 2) {
              finish(new Error(`Unsupported ACP protocol version: ${msg.result.protocolVersion}`));
              return;
            }
            finish(null, {
              version: msg.result.agentInfo?.version || null,
              agentInfo: msg.result.agentInfo || null,
            });
            return;
          }
          if (msg.id === 1 && msg.error) {
            finish(new Error(msg.error?.message || 'Antigravity initialize returned error'));
            return;
          }
        } catch {
          // ignore non-JSON stdout noise
        }
      }
    });

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-acp-agents', version: '0.0.0' },
          },
        })}\n`,
      );
    } catch (err) {
      finish(err);
    }
  });
}

function pruneInactiveAntigravityVersions(versionsDir, keepReleaseId) {
  if (!fs.existsSync(versionsDir)) return;
  try {
    for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === keepReleaseId) continue;
      try {
        fs.rmSync(path.join(versionsDir, entry.name), { recursive: true, force: true });
      } catch {
        // Older Windows builds or active child handles may keep a file open; ignore cleanly.
      }
    }
  } catch {
    // ignore
  }
}

export function createCliUpdater(deps = {}) {
  const {
    ctx,
    agentStore,
    authManager,
    closeAgentSessions,
    mergeDiscoveredModels,
    onCatalogUpdated,
    getRuntimeHomeDir = runtimeHomeDir,
    antigravityManifestBase = ANTIGRAVITY_MANIFEST_BASE,
    registryUrl = ACP_REGISTRY_URL,
    readSystemProxy = readWindowsSystemProxy,
    verifyAntigravityBinary = defaultVerifyAntigravityBinary,
    fetchJson = fetchJsonWithProxy,
    downloadFile = downloadFileWithHashes,
    execCommand = execFileAsync,
  } = deps;

  const states = new Map();
  const inFlightUpdates = new Map();
  let registryInstallTail = Promise.resolve();

  function serializeRegistryInstall(task) {
    const result = registryInstallTail.then(task, task);
    registryInstallTail = result.catch(() => {});
    return result;
  }

  function classifyStrategy(agent) {
    if (!agent) return { strategy: 'unsupported', supported: false };
    const isAntigravity =
      agent.id === 'antigravity'
      || agent.baseAgentId === 'antigravity'
      || agent.registryAgentId === 'antigravity-acp';
    if (isAntigravity) return { strategy: 'antigravity', supported: true };
    if (agent.registrySource === 'registry' && agent.registryAgentId) {
      return { strategy: 'acp-registry', supported: true };
    }
    const isDevin = agent.baseAgentId === 'devin' || agent.id === 'devin' || agent.registryAgentId === 'devin';
    if (isDevin) return { strategy: 'devin', supported: true };
    return { strategy: 'unsupported', supported: false };
  }

  function detectCurrentVersion(agent, reportedVersion) {
    if (!agent) return null;
    const baseDir = getRuntimeHomeDir();
    const { strategy } = classifyStrategy(agent);
    if (strategy === 'antigravity') {
      return readAntigravityInstalledState(baseDir)?.version || reportedVersion || null;
    }
    if (strategy === 'acp-registry') {
      return readRegistryInstalledVersion(baseDir, agent.registryAgentId) || reportedVersion || null;
    }
    return reportedVersion || null;
  }

  function getUpdateState(agentOrId, reportedVersion = null) {
    const agent = typeof agentOrId === 'string'
      ? agentStore?.getAgentById(agentOrId)
      : agentOrId;
    const agentId = agent?.id || String(agentOrId || '');
    const { strategy, supported } = classifyStrategy(agent);
    const prev = states.get(agentId) || {};
    const detected = detectCurrentVersion(agent, reportedVersion);
    const currentVersion = detected || prev.currentVersion || null;
    const latestVersion = prev.latestVersion || null;
    const updateAvailable = strategy === 'devin'
      ? Boolean(supported && prev.updateAvailable)
      : Boolean(
        supported && latestVersion && (!currentVersion || compareVersions(latestVersion, currentVersion) > 0),
      );
    return {
      strategy,
      supported,
      phase: prev.phase || 'idle',
      progress: prev.progress ?? null,
      downloadedBytes: prev.downloadedBytes ?? 0,
      totalBytes: prev.totalBytes ?? null,
      currentVersion,
      latestVersion,
      updateAvailable,
      error: prev.error || null,
      checkedAt: prev.checkedAt || null,
      updatedAt: prev.updatedAt || null,
    };
  }

  function setState(agentId, patch) {
    const next = { ...(states.get(agentId) || {}), ...patch };
    states.set(agentId, next);
    return next;
  }

  function mergedEnvFor(agent) {
    const env = {
      ...process.env,
      ...buildAgentRuntimeEnv(agent, undefined, { ensureFiles: false }),
      ...agentEnvironment(agent),
    };
    return env;
  }

  async function refreshModelsPostUpdate(agent) {
    const refreshedAgent = agentStore?.getAgentById(agent.id) || agent;
    await closeAgentSessions?.(refreshedAgent.id);
    await authManager?.invalidate?.(refreshedAgent.id);
    await onCatalogUpdated?.();

    const commandPath = refreshedAgent.command
      ? resolveCommandBinary(refreshedAgent.command, refreshedAgent.env)
      : '';
    const wiring = agentWiring(refreshedAgent, commandPath || '');
    const canLiveProbe = refreshedAgent.enabled !== false && (!wiring.isAntigravity || refreshedAgent.acpAuthedAt);
    if (ctx && refreshedAgent.enabled !== false && canLiveProbe) {
      try {
        const probe = await probeAcpAgent(ctx, refreshedAgent, process.cwd(), {
          liveSession: wiring.isAntigravity,
        });
        if (probe?.ok) {
          const found = extractModelsFromProbe(probe);
          mergeDiscoveredModels?.(refreshedAgent.id, found, {
            replaceStaleDiscovered: found.length > 0,
          });
        }
      } catch {
        // Best-effort post-update model sync.
      }
    }
  }

  async function checkUpdate(agent) {
    if (!agent) throw new Error('Agent is required');
    const inFlight = inFlightUpdates.get(agent.id);
    if (inFlight) {
      await inFlight.catch(() => {});
      return getUpdateState(agent);
    }
    const { strategy, supported } = classifyStrategy(agent);
    if (!supported) {
      const state = {
        ...getUpdateState(agent),
        supported: false,
        phase: 'idle',
        updateAvailable: false,
        checkedAt: Date.now(),
        error: null,
      };
      setState(agent.id, state);
      return getUpdateState(agent);
    }

    const env = mergedEnvFor(agent);
    setState(agent.id, { phase: 'checking', progress: null, error: null });

    try {
      let currentVersion = detectCurrentVersion(agent);
      let latestVersion = null;
      let manifest = null;

      if (strategy === 'antigravity') {
        const target = ANTIGRAVITY_TARGET_MAP[`${process.platform}-${process.arch}`];
        if (!target) {
          throw new Error(`Unsupported platform for Antigravity updates: ${process.platform}-${process.arch}`);
        }
        const manifestUrl = requireHttpsUrl(
          `${antigravityManifestBase.replace(/\/$/, '')}/${target}.json`,
          'Antigravity manifest URL',
        ).href;
        manifest = await fetchJson(manifestUrl, {
          env,
          readSystemProxy,
          requireHttps: true,
        });
        latestVersion = String(manifest?.version || '').trim() || null;
        if (!latestVersion || !manifest?.url) {
          throw new Error('Antigravity release manifest is missing version or download URL.');
        }
        const manifestDownloadUrl = new URL(String(manifest.url), manifestUrl);
        if (manifestDownloadUrl.protocol !== 'https:') {
          throw new Error('Antigravity update URL must use HTTPS.');
        }
        if (!/^[a-f0-9]{128}$/i.test(String(manifest.sha512 || '').trim())) {
          throw new Error('Antigravity release manifest must include a valid SHA-512 digest.');
        }
        manifest.url = manifestDownloadUrl.href;
        if (!currentVersion && agent.command) {
          const resolved = resolveCommandBinary(agent.command, agent.env);
          currentVersion = await detectCliVersionViaCommand(resolved, env, execCommand);
        }
      } else if (strategy === 'acp-registry') {
        requireHttpsUrl(registryUrl, 'ACP Registry URL');
        const registry = await fetchJson(registryUrl, {
          env,
          readSystemProxy,
          requireHttps: true,
        });
        const entry = Array.isArray(registry?.agents)
          ? registry.agents.find((item) => item?.id === agent.registryAgentId)
          : null;
        latestVersion = String(entry?.version || '').trim() || null;
        if (!currentVersion && agent.command) {
          const resolved = resolveCommandBinary(agent.command, agent.env);
          currentVersion = await detectCliVersionViaCommand(resolved, env, execCommand);
        }
        if (entry) {
          manifest = { registry, entry };
        }
      } else if (strategy === 'devin') {
        const binPath = resolveCommandBinary(agent.command || 'devin', agent.env);
        currentVersion = (await detectCliVersionViaCommand(binPath, env, execCommand)) || currentVersion;
        latestVersion = null;
        manifest = { localUpdate: Boolean(currentVersion || binPath) };
      }

      const updateAvailable = strategy === 'devin'
        ? Boolean(manifest?.localUpdate)
        : Boolean(latestVersion && (!currentVersion || compareVersions(latestVersion, currentVersion) > 0));
      setState(agent.id, {
        phase: 'idle',
        progress: null,
        downloadedBytes: 0,
        totalBytes: null,
        currentVersion,
        latestVersion,
        updateAvailable,
        checkedAt: Date.now(),
        error: null,
        _manifest: manifest,
      });
      return getUpdateState(agent);
    } catch (err) {
      setState(agent.id, {
        phase: 'failed',
        progress: null,
        error: err?.message || String(err),
        checkedAt: Date.now(),
      });
      throw err;
    }
  }

  async function installAntigravityUpdate(agent, manifest) {
    const baseDir = getRuntimeHomeDir();
    const platKey = `${process.platform}-${process.arch}`;
    const managedDir = path.join(baseDir, 'tools', 'antigravity-acp', platKey);
    const versionsDir = path.join(managedDir, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const workRoot = fs.mkdtempSync(path.join(versionsDir, '.update-'));
    const env = mergedEnvFor(agent);

    try {
      const urlObj = requireHttpsUrl(manifest.url, 'Antigravity update URL');
      if (!/^[a-f0-9]{128}$/i.test(String(manifest.sha512 || '').trim())) {
        throw new Error('Antigravity release manifest must include a valid SHA-512 digest.');
      }
      const assetFileName = safeAntigravityAssetName(urlObj);
      const downloadPath = path.join(workRoot, assetFileName);
      setState(agent.id, {
        phase: 'downloading',
        progress: 0,
        downloadedBytes: 0,
        totalBytes: null,
        error: null,
      });

      const downloaded = await downloadFile(manifest.url, downloadPath, {
        env,
        readSystemProxy,
        requireHttps: true,
        onProgress: ({ downloadedBytes, totalBytes, percent }) => {
          setState(agent.id, {
            phase: 'downloading',
            downloadedBytes,
            totalBytes,
            progress: percent,
          });
        },
      });

      if (manifest.sha512) {
        const expected = String(manifest.sha512).trim().toLowerCase();
        if (downloaded.sha512.toLowerCase() !== expected) {
          throw new Error('Downloaded Antigravity binary failed SHA-512 verification.');
        }
      }

      const releaseId = downloaded.sha256;
      const version = String(manifest.version).trim();
      const stagingDir = path.join(workRoot, 'staging');
      fs.mkdirSync(stagingDir, { recursive: true });

      setState(agent.id, { phase: 'installing', progress: 92 });

      const lowerAsset = assetFileName.toLowerCase();
      const isWin = process.platform === 'win32';
      let targetBinName = isWin ? 'agy.exe' : 'antigravity';
      let harnessRecord = null;
      const copyExtractedHarness = (extractDir) => {
        const harnessName = isWin ? 'localharness_external.exe' : 'localharness_external';
        const harnessFound = findExtractedBinary(extractDir, [harnessName]);
        if (!harnessFound) return;
        const harnessDest = path.join(stagingDir, harnessName);
        fs.copyFileSync(harnessFound, harnessDest);
        if (!isWin) fs.chmodSync(harnessDest, 0o755);
        harnessRecord = { name: harnessName, bytes: fs.statSync(harnessDest).size };
      };

      if (lowerAsset.endsWith('.tar.gz') || lowerAsset.endsWith('.tgz')) {
        const extractDir = path.join(workRoot, 'extract');
        fs.mkdirSync(extractDir, { recursive: true });
        await execFileAsync('tar', ['-xzf', downloadPath, '-C', extractDir], {
          timeout: 60_000,
          windowsHide: true,
        });
        const binFound = findExtractedBinary(extractDir, [
          'agy_acp_server.exe',
          'agy_acp_server.par',
          'agy.exe',
          'agy',
          'antigravity',
          'antigravity.exe',
        ]);
        if (!binFound) throw new Error('Downloaded Antigravity archive did not contain the executable.');
        targetBinName = path.basename(binFound);
        fs.copyFileSync(binFound, path.join(stagingDir, targetBinName));
        copyExtractedHarness(extractDir);
      } else if (lowerAsset.endsWith('.zip')) {
        const extractDir = path.join(workRoot, 'extract');
        fs.mkdirSync(extractDir, { recursive: true });
        if (isWin) {
          await execFileAsync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory([Environment]::GetEnvironmentVariable('DSH_ARCHIVE_PATH'), [Environment]::GetEnvironmentVariable('DSH_EXTRACT_PATH'))",
            ],
            {
              timeout: 60_000,
              windowsHide: true,
              env: { ...process.env, DSH_ARCHIVE_PATH: downloadPath, DSH_EXTRACT_PATH: extractDir },
            },
          );
        } else {
          await execFileAsync('unzip', ['-q', downloadPath, '-d', extractDir], {
            timeout: 60_000,
          });
        }
        const binFound = findExtractedBinary(extractDir, [
          'agy.exe',
          'agy',
          'antigravity',
          'antigravity.exe',
          'agy_acp_server.exe',
          'agy_acp_server.par',
        ]);
        if (!binFound) throw new Error('Downloaded Antigravity zip did not contain the executable.');
        targetBinName = path.basename(binFound);
        fs.copyFileSync(binFound, path.join(stagingDir, targetBinName));
        copyExtractedHarness(extractDir);
      } else {
        fs.renameSync(downloadPath, path.join(stagingDir, targetBinName));
      }

      const stagedBinPath = path.join(stagingDir, targetBinName);
      if (!isWin) fs.chmodSync(stagedBinPath, 0o755);

      setState(agent.id, { phase: 'verifying', progress: 96 });
      const verified = await verifyAntigravityBinary(stagedBinPath, workRoot, env);
      const finalVersion = verified?.version || version;
      const binSize = fs.statSync(stagedBinPath).size;

      const metaRecord = {
        releaseId,
        version: finalVersion,
        executable: { name: targetBinName, bytes: binSize },
        ...(harnessRecord ? { harness: harnessRecord } : {}),
      };
      fs.writeFileSync(path.join(stagingDir, '.install-complete.json'), JSON.stringify(metaRecord), {
        mode: 0o600,
      });

      const finalReleaseDir = path.join(versionsDir, releaseId);
      const activeTmp = path.join(workRoot, 'active.json.tmp');
      fs.writeFileSync(activeTmp, JSON.stringify({ releaseId }), { mode: 0o600 });
      const activeFile = path.join(managedDir, 'active.json');
      replaceDirectoryFromStaging(
        stagingDir,
        finalReleaseDir,
        () => fs.renameSync(activeTmp, activeFile),
      );

      pruneInactiveAntigravityVersions(versionsDir, releaseId);

      await refreshModelsPostUpdate(agent);
      setState(agent.id, {
        phase: 'succeeded',
        progress: 100,
        currentVersion: finalVersion,
        latestVersion: finalVersion,
        updateAvailable: false,
        updatedAt: Date.now(),
        checkedAt: Date.now(),
        error: null,
        _manifest: null,
      });
      return getUpdateState(agent);
    } finally {
      try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch {}
    }
  }

  async function installRegistryUpdate(agent, manifest) {
    const baseDir = getRuntimeHomeDir();
    const env = mergedEnvFor(agent);
    requireHttpsUrl(registryUrl, 'ACP Registry URL');
    setState(agent.id, { phase: 'installing', progress: 50, error: null });

    let registryPayload = manifest?.registry;
    if (!registryPayload) {
      registryPayload = await fetchJson(registryUrl, {
        env,
        readSystemProxy,
        requireHttps: true,
      });
    }
    const cacheDir = path.join(baseDir, 'provider-status-cache', 'acp-registry');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, 'registry.json');
    const cacheTmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(cacheTmp, JSON.stringify(registryPayload, null, 2), 'utf8');
    fs.renameSync(cacheTmp, cacheFile);

    // Runtime proxy settings are captured when the agent runtime is initialized.
    // Keep this process environment immutable and let our own network requests use
    // the per-agent `env` snapshot instead.
    await initAgentRuntime();
    const { catalog } = runtimeBundle();
    setState(agent.id, { phase: 'verifying', progress: 80 });
    const prepared = await catalog.prepare({ agentId: agent.registryAgentId });
    const newVersion = prepared?.version || readRegistryInstalledVersion(baseDir, agent.registryAgentId);
    await refreshModelsPostUpdate(agent);
    setState(agent.id, {
      phase: 'succeeded',
      progress: 100,
      currentVersion: newVersion,
      latestVersion: newVersion,
      updateAvailable: false,
      updatedAt: Date.now(),
      checkedAt: Date.now(),
      error: null,
    });
    return getUpdateState(agent);
  }

  async function installDevinUpdate(agent) {
    const env = mergedEnvFor(agent);
    const binPath = resolveCommandBinary(agent.command || 'devin', agent.env);
    if (!binPath) {
      throw new Error(`Command "${agent.command || 'devin'}" not found on PATH.`);
    }
    setState(agent.id, { phase: 'installing', progress: 40, error: null });
    const invocation = commandInvocation(binPath, ['update']);
    await execCommand(invocation.file, invocation.args, {
      env,
      timeout: 5 * 60_000,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    const nextVersion = await detectCliVersionViaCommand(binPath, env, execCommand);
    await refreshModelsPostUpdate(agent);
    setState(agent.id, {
      phase: 'succeeded',
      progress: 100,
      currentVersion: nextVersion,
      latestVersion: nextVersion,
      updateAvailable: false,
      updatedAt: Date.now(),
      checkedAt: Date.now(),
      error: null,
    });
    return getUpdateState(agent);
  }

  async function runUpdate(agent) {
    const { strategy, supported } = classifyStrategy(agent);
    if (!supported) {
      throw new Error(`Automatic CLI updates are not supported for "${agent.name || agent.id}".`);
    }
    try {
      let cached = states.get(agent.id);
      if (!cached?._manifest && (strategy === 'antigravity' || strategy === 'acp-registry')) {
        await checkUpdate(agent);
        cached = states.get(agent.id);
      }
      if (strategy === 'antigravity') {
        return await installAntigravityUpdate(agent, cached._manifest);
      }
      if (strategy === 'acp-registry') {
        return await serializeRegistryInstall(
          () => installRegistryUpdate(agent, cached?._manifest),
        );
      }
      if (strategy === 'devin') {
        return await installDevinUpdate(agent);
      }
      throw new Error(`Unsupported update strategy: ${strategy}`);
    } catch (err) {
      setState(agent.id, {
        phase: 'failed',
        progress: null,
        error: err?.message || String(err),
      });
      throw err;
    }
  }

  function startUpdate(agent, { wait = false } = {}) {
    if (!agent?.id) return Promise.reject(new Error('Agent is required'));
    const existing = inFlightUpdates.get(agent.id);
    if (existing) {
      return wait ? existing : Promise.resolve(getUpdateState(agent));
    }
    const cached = states.get(agent.id);
    setState(agent.id, {
      phase: cached?._manifest ? 'downloading' : 'checking',
      progress: 0,
      error: null,
    });
    const promise = runUpdate(agent).finally(() => {
      if (inFlightUpdates.get(agent.id) === promise) {
        inFlightUpdates.delete(agent.id);
      }
    });
    inFlightUpdates.set(agent.id, promise);
    if (wait) return promise;
    // Catch unhandled background rejection cleanly; status stays recorded in `states`
    promise.catch(() => {});
    return Promise.resolve(getUpdateState(agent));
  }

  return {
    getUpdateState,
    checkUpdate,
    startUpdate,
    classifyStrategy,
  };
}
