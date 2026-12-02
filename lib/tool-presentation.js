import path from 'node:path';

const GENERIC_TITLES = new Set([
  '',
  'tool',
  'ran command',
  'run command',
  'execute',
  'read',
  'edit',
  'search',
  'fetch',
  'think',
  'acp_read',
  'acp_edit',
  'acp_delete',
  'acp_move',
  'acp_search',
  'acp_execute',
  'acp_think',
  'acp_fetch',
  'acp_switch_mode',
  'acp_tool',
]);

const RETRYABLE_ERROR_RE = /encountered retryable error|bad gateway|service unavailable|gateway timeout|rate limit.*retry|temporarily unavailable|error 50[234]\b|status code 50[234]\b/i;

function truncate(text, max = 72) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function shortFilePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function extractLineRange(args) {
  if (!args || typeof args !== 'object') return '';
  const start = args.StartLine ?? args.start_line ?? args.startLine ?? args.offset;
  const end = args.EndLine ?? args.end_line ?? args.endLine;
  const limit = args.limit ?? args.Limit;
  const s = Number.isFinite(Number(start)) && Number(start) > 0 ? Number(start) : null;
  const e = Number.isFinite(Number(end)) && Number(end) > 0
    ? Number(end)
    : (s !== null && Number.isFinite(Number(limit)) && Number(limit) > 0 ? s + Number(limit) - 1 : null);
  if (s !== null && e !== null) return ` #L${s}-${e}`;
  if (s !== null) return ` #L${s}`;
  return '';
}

function extractPathFromArgs(args, locations) {
  if (args && typeof args === 'object') {
    for (const key of ['absolute_path', 'file_path', 'path', 'TargetFile', 'FilePath', 'Path', 'filename', 'file']) {
      if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
    }
  }
  if (Array.isArray(locations) && locations[0]?.path) {
    return String(locations[0].path);
  }
  return '';
}

export function extractCommandFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['CommandLine', 'command_line', 'command', 'cmd']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (Array.isArray(val) && val.length > 0) return val.map(String).join(' ').trim();
  }
  return '';
}

export function extractCwdFromArgs(args) {
  if (!args || typeof args !== 'object') return undefined;
  for (const key of ['Cwd', 'cwd', 'working_dir', 'workdir']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
  }
  return undefined;
}

function summarizeCommand(command) {
  const raw = String(command || '').trim();
  if (!raw) return '';
  // PowerShell here-strings (`@'\n...\n'@ | ...`) — extract first meaningful line or interpreter.
  if (/^@['"]/.test(raw)) {
    const interp = /\|\s*(python|node|powershell|pwsh|bash|sh)\b/i.exec(raw)?.[1];
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^@['"]$|^['"]@/.test(l));
    if (interp) return `${interp} 脚本`;
    return lines[0] ? truncate(lines[0], 56) : 'PowerShell 脚本';
  }
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  // Drop leading env/rtk/shell prefixes for readability
  const stripped = oneLine
    .replace(/^(?:rtk\s+|powershell(?:\.exe)?\s+-(?:NoProfile\s+)?-Command\s+|cmd(?:\.exe)?\s+\/c\s+|bash\s+-lc\s+)/i, '')
    .trim();

  const gitMatch = /^git\s+(?:-C\s+\S+\s+)?([a-z-]+)/i.exec(stripped);
  if (gitMatch) return `git ${gitMatch[1]}`;

  if (/^(?:rg|grep|Select-String)\b/i.test(stripped)) {
    const pat = /(?:-Pattern\s+|["'])([^"']{2,40})["']/.exec(stripped);
    return pat ? `搜索 ${truncate(pat[1], 36)}` : truncate(stripped, 56);
  }
  if (/^(?:Get-Content|cat|head|tail)\b/i.test(stripped)) {
    const target = stripped.match(/([^\s"'|;]+\.[a-z0-9]{1,8})/i);
    return target ? `查看 ${shortFilePath(target[1])}` : truncate(stripped, 56);
  }
  if (/^(?:Get-ChildItem|ls|dir|find)\b/i.test(stripped)) {
    const dirMatch = stripped.match(/(?:-Path\s+)?([A-Za-z]:\\[^\s"'|;]+|\/[^\s"'|;]+)/);
    return dirMatch ? `列出 ${shortFilePath(dirMatch[1])}` : truncate(stripped, 56);
  }
  if (/^(?:npm|pnpm|yarn|node|pytest|cargo|go|python|vitest|jest)\b/i.test(stripped)) {
    return truncate(stripped.split(/[;&|]/, 1)[0], 56);
  }
  return truncate(stripped.split(/[;\n]/, 1)[0], 56);
}

export function isRetryableProviderErrorToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  const status = String(toolCall.status || '').toLowerCase();
  if (status !== 'failed') return false;
  const kind = String(toolCall.kind || '').toLowerCase();
  if (['edit', 'delete', 'move'].includes(kind)) return false;
  const title = String(toolCall.title || '');
  const text = `${title} ${String(toolCall.outputText || '')}`;
  return RETRYABLE_ERROR_RE.test(text);
}

export function summarizeRetryError(text) {
  const s = String(text || '');
  const code = /\b(502|503|504|429|500)\b/.exec(s)?.[1];
  if (code === '429') return '请求限流 (429)';
  if (code) return `模型网关错误 (${code})`;
  if (/bad gateway/i.test(s)) return '模型网关错误 (502)';
  if (/timeout|timed out/i.test(s)) return '上游请求超时';
  return '上游模型瞬态错误';
}

export function extractThoughtFocus(thoughtText) {
  if (typeof thoughtText !== 'string' || !thoughtText.trim()) return null;
  const headings = [...thoughtText.matchAll(/\*\*([^*\n]{3,90})\*\*/g)];
  if (headings.length > 0) {
    return truncate(headings[headings.length - 1][1], 68);
  }
  const lines = thoughtText
    .split('\n')
    .map((line) => line.replace(/^[-*#>\s]+/, '').trim())
    .filter((line) => line.length >= 4);
  if (lines.length === 0) return null;
  return truncate(lines[lines.length - 1], 68);
}

export function summarizeToolCall({ kind, title, args, locations, toolName }) {
  const k = String(kind || args?._kind || 'other').toLowerCase();
  const rawTitle = String(title || args?._title || '').trim();
  const lowerTitle = rawTitle.toLowerCase();
  const hasUsefulTitle = Boolean(rawTitle) && !GENERIC_TITLES.has(lowerTitle);

  if (k === 'read') {
    const filePath = extractPathFromArgs(args, locations);
    if (filePath) {
      return { kind: 'read', title: `读取 ${shortFilePath(filePath)}${extractLineRange(args)}` };
    }
    return { kind: 'read', title: hasUsefulTitle ? truncate(rawTitle, 68) : '读取文件' };
  }

  if (k === 'edit' || k === 'delete' || k === 'move') {
    const verb = k === 'delete' ? '删除' : k === 'move' ? '移动' : '编辑';
    const filePath = extractPathFromArgs(args, locations);
    if (filePath) {
      return { kind: k, title: `${verb} ${shortFilePath(filePath)}` };
    }
    return { kind: k, title: hasUsefulTitle ? truncate(rawTitle, 68) : `${verb}文件` };
  }

  if (k === 'search') {
    const query = args?.Query || args?.query || args?.Pattern || args?.pattern || args?.text || '';
    const target = args?.SearchPath || args?.SearchDirectory || args?.path || args?.directory || '';
    if (query) {
      const suffix = target ? ` · ${shortFilePath(String(target))}` : '';
      return { kind: 'search', title: `搜索 "${truncate(query, 36)}"${suffix}` };
    }
    return { kind: 'search', title: hasUsefulTitle ? truncate(rawTitle, 68) : '搜索代码' };
  }

  if (k === 'fetch') {
    const url = args?.url || args?.Url || args?.uri || '';
    if (url) {
      try {
        const u = new URL(String(url));
        return { kind: 'fetch', title: `获取 ${u.hostname}${truncate(u.pathname, 32)}` };
      } catch {
        return { kind: 'fetch', title: `获取 ${truncate(url, 48)}` };
      }
    }
    return { kind: 'fetch', title: hasUsefulTitle ? truncate(rawTitle, 68) : '获取网络内容' };
  }

  if (k === 'execute') {
    const command = extractCommandFromArgs(args);
    const summary = args?.toolSummary || args?.description || args?.summary;
    if (typeof summary === 'string' && summary.trim()) {
      return { kind: 'execute', title: `运行 ${truncate(summary, 60)}`, command };
    }
    if (hasUsefulTitle && rawTitle !== command && !rawTitle.includes('\n') && rawTitle.length <= 64) {
      return { kind: 'execute', title: rawTitle, command };
    }
    if (command) {
      return { kind: 'execute', title: `运行 ${summarizeCommand(command)}`, command };
    }
    if (args?.server && args?.tool) {
      return { kind: 'execute', title: `调用 ${args.server}/${args.tool}` };
    }
    return { kind: 'execute', title: hasUsefulTitle ? truncate(rawTitle, 64) : '运行命令' };
  }

  if (k === 'think') {
    return { kind: 'think', title: hasUsefulTitle ? truncate(rawTitle, 68) : '分析推理' };
  }

  return {
    kind: ['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch'].includes(k) ? k : 'other',
    title: hasUsefulTitle ? truncate(rawTitle, 68) : path.basename(String(toolName || 'tool')),
  };
}

export function presentAcpToolCall(toolName, args) {
  const info = summarizeToolCall({ kind: args?._kind, title: args?._title, args, toolName });
  const command = info.command || extractCommandFromArgs(args);
  const cwd = extractCwdFromArgs(args);
  if (info.kind === 'execute' && command) {
    return {
      card: 'terminal',
      title: info.title,
      command,
      ...(cwd ? { cwd } : {}),
    };
  }
  return {
    card: 'generic',
    title: info.title,
    kind: info.kind,
  };
}

export function presentAcpToolResult(toolName, args, result) {
  const info = summarizeToolCall({ kind: args?._kind, title: args?._title, args, toolName });
  if (info.kind === 'execute') {
    const text = (result?.content || [])
      .map((b) => (b?.type === 'text' ? b.text : ''))
      .join('') || String(result?.content ?? '');
    return {
      card: 'terminal',
      title: info.title,
      output: text,
      ...(result?.isError ? { isError: true } : {}),
    };
  }
  return {
    card: 'generic',
    title: info.title,
    ...(result?.isError ? { isError: true } : {}),
  };
}
