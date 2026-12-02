#!/usr/bin/env node
/**
 * Track and optionally sync vendored ACP runtime files from upstream pingdotgg/t3code.
 *
 * Uses GitHub's Git Trees API (recursive) so diffing stays 100% accurate even when
 * upstream is hundreds or thousands of commits ahead (avoiding the 300-file cap of
 * the Compare API).
 *
 * Usage:
 *   node tools/sync-t3code.mjs --check [--json | --markdown]
 *   node tools/sync-t3code.mjs --sync [--branch main] [--no-build] [--no-test]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM_DIR = path.join(ROOT, 'tools', 'runtime-build', 'upstream');
const SOURCE_JSON_PATH = path.join(UPSTREAM_DIR, 'SOURCE.json');

const WATCHED_PREFIXES = [
  'apps/server/src/provider/acp/',
  'apps/server/src/provider/Antigravity',
  'apps/server/src/provider/antigravity',
  'packages/provider-acp/',
  'packages/provider-acp-registry/',
  'packages/provider-core/',
  'packages/effect-acp/',
  'packages/contracts/',
  'packages/shared/',
];

const COMMIT_WATCH_PATHS = [
  'packages/provider-acp',
  'packages/provider-acp-registry',
  'packages/effect-acp',
  'apps/server/src/provider/acp',
];

function parseArgs(argv) {
  const flags = {
    mode: 'check',
    format: 'text',
    branch: 'main',
    build: true,
    test: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sync') flags.mode = 'sync';
    else if (arg === '--check') flags.mode = 'check';
    else if (arg === '--json') flags.format = 'json';
    else if (arg === '--markdown') flags.format = 'markdown';
    else if (arg === '--no-build') flags.build = false;
    else if (arg === '--no-test') flags.test = false;
    else if (arg === '--branch' && argv[i + 1]) {
      flags.branch = argv[++i];
    }
  }
  return flags;
}

function getGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim();
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim();
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function listVendoredFiles(dir, base = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listVendoredFiles(path.join(dir, entry.name), rel));
    } else if (rel !== 'SOURCE.json' && rel !== 'LICENSE') {
      out.push(rel);
    }
  }
  return out;
}

function isWatchedPath(filePath) {
  return WATCHED_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

function parseRepoSlug(repoUrl) {
  const match = String(repoUrl || '').match(/github\.com\/([^/]+\/[^/.]+)/i);
  return match ? match[1] : 'pingdotgg/t3code';
}

async function githubFetchJson(url, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'dsh-acp-agents-sync',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status} for ${url}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function fetchRawFile(repoSlug, sha, filePath, token) {
  const url = `https://raw.githubusercontent.com/${repoSlug}/${sha}/${filePath}`;
  const headers = { 'User-Agent': 'dsh-acp-agents-sync' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  return res.text();
}

async function fetchBlobMap(repoSlug, ref, token) {
  const tree = await githubFetchJson(
    `https://api.github.com/repos/${repoSlug}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    token,
  );
  const map = new Map();
  for (const entry of tree.tree || []) {
    if (entry.type === 'blob' && entry.path) {
      map.set(entry.path, entry.sha);
    }
  }
  return map;
}

function formatMarkdown(report) {
  const lines = [];
  lines.push(`## Upstream \`${report.repo}\` ACP Update Check`);
  lines.push('');
  lines.push(`- **Pinned base revision**: \`${report.baseRevision.slice(0, 12)}\``);
  lines.push(`- **Upstream \`${report.branch}\` HEAD**: \`${report.headRevision.slice(0, 12)}\``);
  lines.push(`- **Vendored files changed upstream**: ${report.changedVendoredFiles.length}`);
  lines.push(`- **Other watched-area files changed**: ${report.otherWatchedFiles.length}`);
  lines.push('');

  if (report.changedVendoredFiles.length > 0) {
    lines.push('### Vendored Files Changed Upstream');
    lines.push('');
    for (const f of report.changedVendoredFiles) {
      lines.push(`- \`${f.filename}\` (${f.status})`);
    }
    lines.push('');
  }

  if (report.otherWatchedFiles.length > 0) {
    lines.push('### Other Watched-Area Files Changed (first 30)');
    lines.push('');
    for (const f of report.otherWatchedFiles.slice(0, 30)) {
      lines.push(`- \`${f.filename}\` (${f.status})`);
    }
    if (report.otherWatchedFiles.length > 30) {
      lines.push(`- ... and ${report.otherWatchedFiles.length - 30} more`);
    }
    lines.push('');
  }

  if (report.recentCommits.length > 0) {
    lines.push('### Recent Upstream ACP Commits');
    lines.push('');
    for (const c of report.recentCommits.slice(0, 25)) {
      lines.push(`- [\`${c.sha.slice(0, 8)}\`](${c.url}) ${c.subject} (${c.date.slice(0, 10)})`);
    }
    lines.push('');
  }

  if (report.localPatches.length > 0) {
    lines.push('### Local Patches to Re-Verify After Sync');
    lines.push('');
    for (const patch of report.localPatches) {
      lines.push(`- [ ] ${patch}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const sourceMeta = JSON.parse(fs.readFileSync(SOURCE_JSON_PATH, 'utf8'));
  const repoSlug = parseRepoSlug(sourceMeta.repository);
  const baseRevision = sourceMeta.revision;
  const token = getGithubToken();

  const branchInfo = await githubFetchJson(
    `https://api.github.com/repos/${repoSlug}/branches/${encodeURIComponent(flags.branch)}`,
    token,
  );
  const headRevision = branchInfo?.commit?.sha || baseRevision;

  const vendoredFiles = new Set(listVendoredFiles(UPSTREAM_DIR));
  const [baseBlobs, headBlobs] = await Promise.all([
    fetchBlobMap(repoSlug, baseRevision, token),
    fetchBlobMap(repoSlug, headRevision, token),
  ]);

  const changedVendoredFiles = [];
  for (const filename of [...vendoredFiles].sort()) {
    const baseSha = baseBlobs.get(filename);
    const headSha = headBlobs.get(filename);
    if (headSha === undefined) {
      changedVendoredFiles.push({ filename, status: 'removed' });
    } else if (baseSha !== headSha) {
      changedVendoredFiles.push({ filename, status: baseSha ? 'modified' : 'added' });
    }
  }

  const otherWatchedFiles = [];
  const allWatchedPaths = new Set();
  for (const p of baseBlobs.keys()) if (!vendoredFiles.has(p) && isWatchedPath(p)) allWatchedPaths.add(p);
  for (const p of headBlobs.keys()) if (!vendoredFiles.has(p) && isWatchedPath(p)) allWatchedPaths.add(p);
  for (const filename of [...allWatchedPaths].sort()) {
    const baseSha = baseBlobs.get(filename);
    const headSha = headBlobs.get(filename);
    if (baseSha !== headSha) {
      otherWatchedFiles.push({
        filename,
        status: !baseSha ? 'added' : !headSha ? 'removed' : 'modified',
      });
    }
  }

  const commitMap = new Map();
  for (const watchPath of COMMIT_WATCH_PATHS) {
    try {
      const commits = await githubFetchJson(
        `https://api.github.com/repos/${repoSlug}/commits?sha=${encodeURIComponent(headRevision)}&path=${encodeURIComponent(watchPath)}&per_page=10`,
        token,
      );
      for (const c of Array.isArray(commits) ? commits : []) {
        if (c.sha === baseRevision) break;
        if (!commitMap.has(c.sha)) {
          commitMap.set(c.sha, {
            sha: c.sha,
            subject: String(c.commit?.message || '').split('\n')[0],
            date: c.commit?.committer?.date || c.commit?.author?.date || '',
            url: c.html_url,
          });
        }
      }
    } catch {
      // Optional path may not exist on all upstream revisions
    }
  }
  const recentCommits = [...commitMap.values()].sort((a, b) => b.date.localeCompare(a.date));

  const report = {
    repo: repoSlug,
    branch: flags.branch,
    baseRevision,
    headRevision,
    hasUpdates: changedVendoredFiles.length > 0 || otherWatchedFiles.length > 0,
    changedVendoredFiles,
    otherWatchedFiles,
    recentCommits,
    localPatches: Array.isArray(sourceMeta.localPatches) ? sourceMeta.localPatches : [],
  };

  if (flags.mode === 'check') {
    if (flags.format === 'json') {
      console.log(JSON.stringify(report, null, 2));
    } else if (flags.format === 'markdown') {
      console.log(formatMarkdown(report));
    } else {
      console.log(`Upstream: ${report.repo} (${report.branch})`);
      console.log(`Pinned:   ${report.baseRevision.slice(0, 12)}`);
      console.log(`HEAD:     ${report.headRevision.slice(0, 12)}`);
      console.log(`Vendored files changed: ${changedVendoredFiles.length}`);
      console.log(`Other watched files changed: ${otherWatchedFiles.length}`);
      if (changedVendoredFiles.length > 0) {
        console.log('\nChanged vendored files (first 25):');
        for (const f of changedVendoredFiles.slice(0, 25)) {
          console.log(`  [${f.status}] ${f.filename}`);
        }
        if (changedVendoredFiles.length > 25) {
          console.log(`  ... and ${changedVendoredFiles.length - 25} more`);
        }
      }
      if (recentCommits.length > 0) {
        console.log('\nRecent ACP commits:');
        for (const c of recentCommits.slice(0, 10)) {
          console.log(`  ${c.sha.slice(0, 8)} ${c.date.slice(0, 10)} ${c.subject}`);
        }
      }
    }
    return;
  }

  // --sync mode
  if (changedVendoredFiles.length === 0) {
    console.log('No vendored files changed upstream; nothing to sync.');
    return;
  }

  console.log(`Syncing ${changedVendoredFiles.length} vendored file(s) from ${repoSlug}@${headRevision.slice(0, 12)}...`);
  for (const file of changedVendoredFiles) {
    const dest = path.join(UPSTREAM_DIR, file.filename);
    if (file.status === 'removed') {
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
      console.log(`  removed  ${file.filename}`);
      continue;
    }
    const content = await fetchRawFile(repoSlug, headRevision, file.filename, token);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
    console.log(`  updated  ${file.filename}`);
  }

  sourceMeta.revision = headRevision;
  sourceMeta.lastSyncedAt = new Date().toISOString();
  fs.writeFileSync(SOURCE_JSON_PATH, `${JSON.stringify(sourceMeta, null, 2)}\n`, 'utf8');
  console.log(`Updated SOURCE.json to revision ${headRevision.slice(0, 12)}`);

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (flags.build) {
    console.log('\nRebuilding ACP runtime bundles...');
    execFileSync(npmCmd, ['run', 'build:runtime'], { cwd: ROOT, stdio: 'inherit' });
  }
  if (flags.test) {
    console.log('\nRunning test suite...');
    execFileSync(npmCmd, ['test'], { cwd: ROOT, stdio: 'inherit' });
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
