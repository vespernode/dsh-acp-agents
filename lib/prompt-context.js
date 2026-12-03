/**
 * Auxiliary LLM call classification and conversation prompt projection helpers
 * shared by the host LLM adapter.
 */

const AUTHORED_USER_SOURCES = new Set(['user', 'agent-message', 'subagent-settled']);

function messageProvider(message) {
  return message?.provider || message?.source?.provider;
}

function isAuthoredUserMessage(message) {
  if (!message || message.role !== 'user') return false;
  const sourceKind = message.source?.kind;
  return sourceKind === undefined || AUTHORED_USER_SOURCES.has(sourceKind);
}

function extractMessageBlocks(content) {
  if (typeof content === 'string') {
    return content.trim() ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text });
    } else if ((block.type === 'file' || block.type === 'image') && block.attachment) {
      blocks.push(block);
    }
  }
  return blocks;
}

const DEFAULT_CONTEXT_CHAR_BUDGET = 32_000;
const TOOL_BLOCK_CHAR_LIMIT = 400;

function truncateTranscriptText(value, limit = TOOL_BLOCK_CHAR_LIMIT) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function compactValue(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value ?? ''); }
}

function formatTranscriptBlock(block) {
  if (block?.type === 'text') return block.text;
  if ((block?.type === 'file' || block?.type === 'image') && block.attachment) {
    return `[Attached ${block.type}: ${block.attachment.name || block.attachment.path || 'attachment'}]`;
  }
  if (block?.type === 'tool-call') {
    const name = block.name || block.toolName || block.entry?.name || 'tool';
    const args = block.arguments ?? block.args ?? block.input ?? block.rawInput ?? block.entry?.args ?? {};
    return truncateTranscriptText(`[Tool call: ${name} ${compactValue(args)}]`);
  }
  if (block?.type === 'tool-result') {
    const output = block.text ?? block.outputText ?? block.output ?? block.result ?? block.error ?? block.content ?? block.entry?.outputText ?? '';
    return truncateTranscriptText(`[Tool result: ${compactValue(output)}]`);
  }
  return '';
}

function formatTranscriptMessage(message) {
  const text = typeof message.content === 'string'
    ? message.content
    : (message.content || []).map(formatTranscriptBlock).filter(Boolean).join('\n');
  return text ? `${message.role === 'assistant' ? 'Assistant' : 'User'}:\n${text}` : '';
}

function collectRelevantAttachments(relevant, prompt) {
  for (const message of relevant) {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type === 'image' && block.attachment && !block.offloaded) prompt.push(block);
      if (block.type === 'file' && block.attachment) prompt.push(block);
    }
  }
}

/**
 * Auxiliary LLM calls (session title, compaction, vision describe, and the
 * next-prompt predictor) must not become ACP conversation turns.
 */
export function isAuxiliaryCall(callOptions) {
  if (!callOptions || typeof callOptions !== 'object') return false;
  if (callOptions.purpose !== undefined) return true;
  const tools = callOptions.tools;
  if (!Array.isArray(tools) || tools.length !== 0) return false;
  const text = (callOptions.messages ?? [])
    .map((m) => {
      if (typeof m?.content === 'string') return m.content;
      if (Array.isArray(m?.content)) return m.content.filter((b) => b?.type === 'text').map((b) => b.text).join(' ');
      return '';
    })
    .join('\n');
  return text.includes('Conversation reference data')
    || text.includes("USER'S NEXT message")
    || text.includes('Predict one short message');
}

/** Extract the latest user turn's prompt blocks from `GenerateOptions.messages`. */
export function extractLatestUserPromptBlocks(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [{ type: 'text', text: '' }];
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!isAuthoredUserMessage(messages[i])) continue;
    const blocks = extractMessageBlocks(messages[i].content);
    if (blocks.length > 0) return blocks;
  }
  return [{ type: 'text', text: 'Continue.' }];
}

/** Pure helper: compute prompt blocks & next cursor without mutating connection. */
export function prepareConversationPrompt(messages, connection = {}, options = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  const latest = extractLatestUserPromptBlocks(rows);
  const nextCursor = rows.findLast(isAuthoredUserMessage)?.id;

  // Native slash commands (e.g. /compact, /clear) must pass through verbatim
  // on any turn without wrapping in "Conversation context".
  if (latest.length > 0 && latest[0]?.type === 'text' && String(latest[0].text || '').trimStart().startsWith('/')) {
    return { prompt: latest, nextCursor };
  }

  const previous = connection?.promptCursor;
  const index = previous ? rows.findIndex((message) => message.id === previous) : -1;
  const relevant = previous
    ? rows.slice(index + 1)
    : connection?.restoredSession && !connection?.promptStarted
      ? []
      : rows;

  const ownAssistantId = options.lastAssistantId ?? connection?.lastAssistantMessageId;
  const ownProvider = options.providerId ?? connection?.agentConfig?.providerId;
  const authoredAndAssistant = relevant.filter(
    (message) => message.role === 'assistant' || isAuthoredUserMessage(message),
  );

  // On consecutive turns of the same stateful ACP agent, skip re-injecting the
  // agent's own immediately preceding assistant reply.
  if (index >= 0 && (ownAssistantId || ownProvider)) {
    const assistants = authoredAndAssistant.filter((message) => message.role === 'assistant');
    const users = authoredAndAssistant.filter(isAuthoredUserMessage);
    const allOwnAssistants = assistants.length > 0 && assistants.every(
      (message) => (ownAssistantId && message.id === ownAssistantId)
        || (ownProvider && messageProvider(message) === ownProvider),
    );
    if (allOwnAssistants && users.length <= 1) {
      return { prompt: latest, nextCursor };
    }
  }

  const transcriptRows = authoredAndAssistant
    .map((message) => ({ message, text: formatTranscriptMessage(message) }))
    .filter((entry) => entry.text);
  const transcript = transcriptRows.map((entry) => entry.text);
  const requestedBudget = options.maxContextChars ?? options.maxTranscriptChars ?? options.contextBudget;
  const budget = Number.isInteger(requestedBudget) && requestedBudget > 0
    ? requestedBudget
    : DEFAULT_CONTEXT_CHAR_BUDGET;
  const contextText = transcript.length > 1 ? transcriptWithinBudget(transcriptRows, budget) : '';
  const prompt = contextText
    ? [{ type: 'text', text: 'Conversation context (earlier turns may have used another agent):\n\n' + contextText }]
    : latest;
  if (transcript.length > 1) collectRelevantAttachments(relevant, prompt);
  const sourceProvider = messageProvider(transcriptRows.findLast((entry) => entry.message.role === 'assistant')?.message)
    || options.sourceProvider;
  const handoff = contextText && typeof sourceProvider === 'string' && sourceProvider
    && typeof ownProvider === 'string' && ownProvider && sourceProvider !== ownProvider
    ? { sourceProvider, targetProvider: ownProvider, summary: contextText }
    : undefined;
  return { prompt, nextCursor, ...(handoff ? { handoff } : {}) };
}

function transcriptWithinBudget(rows, budget) {
  const full = rows.map((entry) => entry.text).join('\n\n');
  if (full.length <= budget) return full;
  const marker = '[... earlier turns omitted for context budget ...]';
  const firstIndex = rows.findIndex((entry) => entry.message.role === 'user');
  const first = rows[firstIndex >= 0 ? firstIndex : 0]?.text || '';
  const tailRows = rows.filter((_entry, index) => index !== (firstIndex >= 0 ? firstIndex : 0));
  const chunks = [];
  let used = Math.min(first.length, Math.max(0, budget - marker.length - 4));
  const firstChunk = first.slice(0, used);
  for (let index = tailRows.length - 1; index >= 0; index -= 1) {
    const candidate = tailRows[index].text;
    const extra = candidate.length + (chunks.length ? 2 : 0);
    if (used + extra + marker.length + 4 > budget) continue;
    chunks.unshift(candidate);
    used += extra;
  }
  return [firstChunk, marker, ...chunks].filter(Boolean).join('\n\n').slice(0, budget);
}

/** Format a bounded recent parent-session transcript for a delegated child. */
export function recentConversationHandoff(session, { maxMessages = 12, maxChars = 16_000 } = {}) {
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
  const rows = [];
  for (const event of events) {
    const message = event?.data?.message || (event?.data?.role ? event.data : null);
    if (message?.role === 'user' || message?.role === 'assistant') {
      rows.push(message);
      continue;
    }
    if (['tool/call', 'tool/call-update', 'tool/result', 'tool/result-update'].includes(event?.type)) {
      const blockType = event.type.startsWith('tool/call') ? 'tool-call' : 'tool-result';
      rows.push({ role: 'assistant', content: [{ type: blockType, ...(event.data || {}) }] });
    }
  }
  const selected = rows.slice(-maxMessages);
  const text = selected.map(formatTranscriptMessage).filter(Boolean).join('\n\n');
  return text ? `Parent conversation handoff:\n\n${text.slice(-maxChars)}` : '';
}

/** Seed a newly selected agent with the visible conversation, then relay only missed turns. */
export function conversationPrompt(messages, connection, options) {
  const { prompt, nextCursor } = prepareConversationPrompt(messages, connection, options);
  if (connection && typeof connection === 'object') {
    connection.promptCursor = nextCursor;
    connection.promptStarted = true;
  }
  return prompt;
}
