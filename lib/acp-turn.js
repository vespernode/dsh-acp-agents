import crypto from 'node:crypto';
import { acpErrorMessage } from './errors.js';
import {
  abortSignalError,
  hostToolName,
  TurnQueue,
} from './acp-session-utils.js';

// Cap on how long a turn may go without any agent activity before it is
// treated as hung and cancelled. Matches the host's default stream idle cap.
const ACP_TURN_IDLE_TIMEOUT_MS = 600_000;
const PENDING_TOOL_IDLE_EXTENSION = 4;
import {
  normalizeProviderToolCall,
  extractProviderSubagentUpdate,
  isProviderProvisionalSubagentTool,
} from './acp-session-handlers.js';
import {
  extractThoughtFocus,
  isRetryableProviderErrorToolCall,
  summarizeRetryError,
  summarizeToolCall,
} from './tool-presentation.js';

function extractContentArrayText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => part?.type === 'content' && part.content?.type === 'text'
      ? part.content.text : typeof part?.text === 'string' ? part.text : '')
    .filter(Boolean)
    .join('\n');
}

// Some ACP providers (notably codex-acp) surface tool output in several
// shapes: `rawOutput`/`output` that is a string, an array of content parts,
// `{ text }`, `{ aggregatedOutput }`, nested `{ result }`/`{ error }`, or
// stdout/stderr streams. Flatten them all so the tool card shows real output
// instead of an empty card.
function extractRawOutputText(raw, depth = 0) {
  if (raw == null || depth > 3) return '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return extractContentArrayText(raw);
  if (typeof raw !== 'object') return '';
  for (const key of ['text', 'combined_output', 'combinedOutput', 'output', 'message']) {
    if (typeof raw[key] === 'string' && raw[key].trim()) return raw[key];
  }
  if (typeof raw.content === 'string' && raw.content.trim()) return raw.content;
  if (Array.isArray(raw.content)) {
    const fromContent = extractContentArrayText(raw.content);
    if (fromContent) return fromContent;
  }
  if (raw.result !== undefined) {
    const fromResult = extractRawOutputText(raw.result, depth + 1);
    if (fromResult) return fromResult;
  }
  if (raw.error !== undefined) {
    const fromError = extractRawOutputText(raw.error, depth + 1);
    if (fromError) return fromError;
  }
  if (raw.structuredContent?.failure?.message && typeof raw.structuredContent.failure.message === 'string') {
    return raw.structuredContent.failure.message;
  }
  const streams = [raw.stdout, raw.stderr].filter((s) => typeof s === 'string' && s.trim());
  if (streams.length > 0) return streams.join('\n');
  return '';
}

export function extractToolCallOutputText(toolCall) {
  const data = toolCall?.data;
  if (!data || typeof data !== 'object') return '';
  const fromRaw = extractRawOutputText(data.rawOutput ?? data.output);
  if (fromRaw) return fromRaw;
  if (typeof data.item?.aggregatedOutput === 'string' && data.item.aggregatedOutput.trim()) {
    return data.item.aggregatedOutput;
  }
  return extractContentArrayText(data.content);
}

export class AcpTurnExecution {
  constructor({ connection, promptBlocks, signal, hostAgent }) {
    this.connection = connection;
    this.promptBlocks = promptBlocks;
    this.signal = signal;
    this.hostAgent = hostAgent;
    this.turnKey = crypto.randomUUID();
    this.startedAt = Date.now();
    this.queue = new TurnQueue();
    this.toolCalls = new Map();
    this.usage = null;
    this.contextUsage = null;
    // Prompt-side context samples observed during the ACP prompt. Each sample
    // belongs to one internal model request; the adapter spends them on the
    // tool-call steps they precede and reconciles the cumulative PromptResponse
    // usage on the final reply step.
    this.contextUsageSamples = [];
    this.reportedUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    };
    this.stopReason = null;
    this.promptDone = false;
    this.promptPromise = null;
    this._onAbort = null;
    this.thoughtBuffer = '';
    this.currentFocus = null;
    this.retryState = null;
    this._lastProgressAt = this.startedAt;
    this._idleTimer = null;
  }

  /**
   * Max time a turn may sit with no activity before the external agent is
   * treated as unresponsive and cancelled. Some ACP agents never send an
   * end/idle notification when they hang, leaving the turn spinning forever
   * ("暂未响应"). This bounds that wait and converts it into a clear failure.
   * Defaults to the provider-style 10-minute idle cap; override per agent with
   * `agentConfig.turnIdleTimeoutMs`.
   */
  _idleTimeoutMs() {
    const configured = Number(this.connection?.agentConfig?.turnIdleTimeoutMs);
    if (Number.isFinite(configured) && configured > 0) return configured;
    return ACP_TURN_IDLE_TIMEOUT_MS;
  }

  _touchProgress() {
    this._lastProgressAt = Date.now();
  }

  _hasPendingToolWork() {
    for (const entry of this.toolCalls.values()) {
      if (!['completed', 'failed'].includes(entry.status)) return true;
    }
    return false;
  }

  _pendingToolIdleTimeoutMs() {
    return Math.min(
      2_147_483_647,
      this._idleTimeoutMs() * PENDING_TOOL_IDLE_EXTENSION,
    );
  }

  _armIdleWatchdog() {
    this._disarmIdleWatchdog();
    if (this.promptDone) return;
    const timeoutMs = this._idleTimeoutMs();
    const stepMs = Math.max(250, Math.min(15_000, Math.floor(timeoutMs / 2)));
    this._idleTimer = setInterval(() => {
      if (this.promptDone) {
        this._disarmIdleWatchdog();
        return;
      }
      const idleMs = Date.now() - this._lastProgressAt;
      if (idleMs < timeoutMs) return;
      // Native tools and approval requests can legitimately stay silent for
      // longer than the model inactivity cap. Activity updates still refresh
      // `_lastProgressAt`; a fully silent tool gets this finite extension and
      // then follows the same cancel/reset path as an unresponsive model.
      const pendingToolWork = this._hasPendingToolWork();
      const allowedIdleMs = pendingToolWork ? this._pendingToolIdleTimeoutMs() : timeoutMs;
      if (idleMs < allowedIdleMs) return;
      this._disarmIdleWatchdog();
      const connection = this.connection;
      if (connection) connection.workQuarantined = true;
      // Cancel the remote turn and fail locally so the UI recovers instead of
      // waiting forever on an agent that stopped responding. A provider that
      // goes silent cannot be trusted for the next prompt, so close this
      // transport and let the next foreground turn start a fresh session.
      try {
        connection?.api?.cancel?.().catch(() => { /* best-effort remote cancel */ });
      } catch { /* ignore */ }
      const stalledWork = pendingToolWork ? 'native tool' : 'agent';
      const error = new Error(
        `ACP agent "${connection?.agentConfig?.name || 'agent'}" stopped responding for ${Math.round(idleMs / 1000)}s while running ${stalledWork} work; turn cancelled and connection reset.`,
      );
      error.code = 'ACP_TURN_UNRESPONSIVE';
      this.fail(error);
      queueMicrotask(() => {
        void connection?.close?.().catch(() => {
          /* The failed turn already reports the timeout. */
        });
      });
    }, stepMs);
    this._idleTimer.unref?.();
  }

  _disarmIdleWatchdog() {
    if (this._idleTimer) {
      clearInterval(this._idleTimer);
      this._idleTimer = null;
    }
  }

  registerToolCall(fields) {
    const existing = this.toolCalls.get(fields.toolCallId);
    if (existing) {
      Object.assign(existing, fields);
      return existing;
    }
    const entry = {
      waiters: [],
      onPermissionArrived: null,
      pendingPermission: null,
      outputText: '',
      status: 'pending',
      startedAt: Date.now(),
      ...fields,
    };
    entry.name = hostToolName(entry.kind);
    this.toolCalls.set(entry.toolCallId, entry);
    // Native tools execute independently of the Host mirror. Only a settled
    // receipt enters the synchronous Host executor; pending/background work
    // must not block consumption of later native text and tool updates.
    this.publishTool(entry);
    return entry;
  }

  publishTool(entry) {
    if (!entry.projected && !entry.projectionQueued && ['completed', 'failed'].includes(entry.status)) {
      entry.projectionQueued = true;
      this.queue.push({ type: 'tool-call', entry });
    }
  }

  reportActivity() {
    this._touchProgress();
    const allTools = [...this.toolCalls.values()];
    const activeTools = allTools
      .filter((entry) => !['completed', 'failed'].includes(entry.status))
      .map((entry) => {
        const summary = summarizeToolCall({
          kind: entry.kind,
          title: entry.title,
          args: entry.args,
          locations: entry.locations,
          toolName: entry.name,
        });
        return {
          id: entry.toolCallId,
          kind: summary.kind,
          title: summary.title || entry.title || entry.name,
          status: entry.status,
          startedAt: entry.startedAt || this.startedAt,
        };
      })
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const completedCount = allTools.filter((entry) => ['completed', 'failed'].includes(entry.status)).length;
    const phase = this.retryState?.active
      ? 'retrying'
      : activeTools.length > 0
        ? 'tool'
        : this.currentFocus
          ? 'thinking'
          : 'working';
    this.connection.onActivity?.({
      runId: this.turnKey,
      startedAt: this.startedAt,
      lastActivityAt: Date.now(),
      usagePending: !this.promptDone,
      done: this.promptDone,
      stopReason: this.stopReason,
      phase,
      focus: this.currentFocus,
      retry: this.retryState ? { ...this.retryState } : null,
      completedCount,
      activeTools,
    });
  }

  _normalizeToolStatus(status) {
    if (status === 'completed') return 'completed';
    if (status === 'failed') return 'failed';
    if (status === 'inProgress') return 'in_progress';
    return 'pending';
  }

  _applySubagentToolUpdate(conn, tc, fields) {
    const subagent = extractProviderSubagentUpdate(conn?.wiring, tc);
    if (subagent) {
      fields.subagent = subagent;
      fields.title = subagent.title || fields.title;
      if (subagent.status === 'completed' || subagent.status === 'failed') fields.status = subagent.status;
      if (subagent.result) fields.outputText = subagent.result;
      if (subagent.childSessionId && conn) {
        conn._subagentToolByChildSession.set(subagent.childSessionId, tc.toolCallId);
      }
    }
    // ACP runtime isProvisionalSubagentTool: claude emits a placeholder Task tool
    // before its input arrives — keep it pending and unnamed until then.
    if (isProviderProvisionalSubagentTool(conn?.wiring, tc)) {
      fields.status = 'pending';
      fields.provisional = true;
    }
  }

  _handleToolCallUpdated(event) {
    const conn = this.connection;
    const tc = normalizeProviderToolCall(conn?.wiring, event.toolCall);
    if (!tc?.toolCallId) return;
    const entry = this.toolCalls.get(tc.toolCallId);
    const fields = {
      toolCallId: tc.toolCallId,
      name: hostToolName(tc.kind),
      kind: tc.kind,
      title: tc.title || tc.command || '',
      args: tc.data?.rawInput ?? tc.data ?? {},
      locations: tc.data?.locations,
      status: this._normalizeToolStatus(tc.status),
    };
    this._applySubagentToolUpdate(conn, tc, fields);
    const outputText = extractToolCallOutputText(tc);
    // Antigravity/provider gateways emit transient 502/503/429 retries as failed
    // tool calls. Fold them into live retry status instead of spamming red rows.
    if (!entry && isRetryableProviderErrorToolCall({ ...fields, outputText })) {
      this.retryState = {
        active: true,
        count: (this.retryState?.count || 0) + 1,
        message: summarizeRetryError(`${fields.title} ${outputText}`),
        lastAt: Date.now(),
      };
      this.reportActivity();
      return;
    }
    if (this.retryState?.active && fields.status !== 'failed') {
      this.retryState.active = false;
    }
    if (entry) {
      if (entry._settledByClientFs && fields.status !== 'completed') {
        fields.status = 'completed';
      }
      Object.assign(entry, fields);
      if (outputText && !(entry._settledByClientFs && fields.status === 'failed')) {
        entry.outputText = outputText;
      }
      for (const waiter of entry.waiters.splice(0)) waiter();
    } else {
      const created = this.registerToolCall(fields);
      if (outputText) created.outputText = outputText;
    }
    this.publishTool(this.toolCalls.get(tc.toolCallId));
    this.reportActivity();
  }

  handleEvent(event) {
    switch (event?._tag) {
      case 'ContentDelta':
        if (event.text) {
          if (this.retryState?.active) this.retryState.active = false;
          this.queue.push({ type: 'text', text: event.text });
          this.reportActivity();
        }
        return;
      case 'ThoughtDelta':
        if (event.text) {
          if (this.retryState?.active) this.retryState.active = false;
          this.thoughtBuffer = (this.thoughtBuffer + event.text).slice(-2000);
          const nextFocus = extractThoughtFocus(this.thoughtBuffer);
          if (nextFocus) this.currentFocus = nextFocus;
          this.queue.push({ type: 'thought', text: event.text });
          this.reportActivity();
        }
        return;
      case 'ToolCallUpdated':
        this._handleToolCallUpdated(event);
        return;
      case 'UsageUpdated': {
        // ACP runtime normalizes all ACP usage into context-window occupancy
        // ({usedTokens, maxTokens?, cost?}), not per-turn input/output. Keep it
        // as a side channel; real turn usage comes from the PromptResponse.
        if (event.rawPayload?.update?.sessionUpdate === 'state_update') return;
        const usage = event.usage || {};
        if (usage.usedTokens == null) return;
        const usedTokens = Number(usage.usedTokens);
        if (!Number.isFinite(usedTokens) || usedTokens < 0) return;
        const maxTokens = Number(usage.maxTokens);
        this.contextUsage = {
          usedTokens,
          ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : this.contextUsage?.maxTokens ? { maxTokens: this.contextUsage.maxTokens } : {}),
          ...(usage.cost ? { cost: usage.cost } : {}),
        };
        if (usedTokens > 0) this.contextUsageSamples.push(usedTokens);
        return;
      }
      default:
        return;
    }
  }

  _handleAbort() {
    // session/cancel must reach the agent before local teardown — otherwise
    // the agent keeps running a turn nobody is consuming (AC-002).
    try {
      this.connection.api?.cancel?.().catch(() => { /* Local abort still fails the active turn if the remote cancel channel is closed. */ });
    } catch { /* Local abort below still fails the turn when the remote cancel channel is closed. */ }
    this.fail(abortSignalError());
    this.connection.workQuarantined = true;
  }

  _clearAbortListener() {
    if (this._onAbort && this.signal) {
      this.signal.removeEventListener('abort', this._onAbort);
    }
    this._onAbort = null;
  }

  attachSignal(signal) {
    this._clearAbortListener();
    this.signal = signal;
    if (!signal || this.promptDone) return;
    this._onAbort = () => this._handleAbort();
    if (signal.aborted) this._handleAbort();
    else signal.addEventListener('abort', this._onAbort, { once: true });
  }

  beginPrompt() {
    const api = this.connection.api;
    this.attachSignal(this.signal);
    this._touchProgress();
    this._armIdleWatchdog();
    this.promptPromise = api
      .makeDeferred()
      .then(async (dispatched) =>
        // Cancel already fired: dispatching now would start a fresh turn the
        // agent no longer knows to stop.
        this.signal?.aborted
          ? { stopReason: 'cancelled' }
          : (typeof this.connection.waitForFirstPrompt === 'function'
            ? await this.connection.waitForFirstPrompt(this.signal)
            : undefined,
            this.signal?.aborted
              ? { stopReason: 'cancelled' }
              : api.prompt({ prompt: this.promptBlocks }, { dispatched })),
      )
      .then((result) => {
        if (this.promptDone) return;
        this.promptResponse = result;
        if (
          this.connection.protocolVersion === 2
          && this.connection.agentWork
          && this.connection.agentWork.state !== 'idle'
          && result?.stopReason !== 'error'
          && result?.stopReason !== 'cancelled'
        ) return;
        this.complete(result);
      })
      .catch((error) => this.fail(error));
    this.promptPromise.catch(() => { /* The original prompt promise is returned and reports failure to its caller. */ });
    return this.promptPromise;
  }

  _recordReportedUsage(usage) {
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']) {
      this.reportedUsage[key] += Number(usage?.[key]) || 0;
    }
  }

  /**
   * Usage chunk for one DSH assistant step.
   *
   * ACP reports one cumulative PromptResponse.usage for the whole prompt while
   * DSH accounts per assistant message. Tool-call steps therefore receive the
   * context samples observed for their internal requests, and the final reply
   * receives the remainder. Its input side is pinned to the real context
   * occupancy so `contextPressure` reflects the live prompt, not the sum of
   * every internal request. Summed across steps the buckets still reconstruct
   * the cumulative PromptResponse usage.
   * @param {{ final?: boolean }} [options]
   */
  takeUsageForStep({ final = false } = {}) {
    if (!final) {
      const samples = this.contextUsageSamples.splice(0);
      if (samples.length === 0) return null;
      const inputTokens = samples.reduce((total, sample) => total + sample, 0);
      const usage = { inputTokens, outputTokens: 0, totalTokens: inputTokens };
      this._recordReportedUsage(usage);
      return usage;
    }
    const contextTokens = Number.isFinite(this.contextUsage?.usedTokens) ? this.contextUsage.usedTokens : null;
    if (!this.usage && contextTokens === null) return null;
    const cumulative = this.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const remaining = {
      inputTokens: Math.max(0, (cumulative.inputTokens || 0) - this.reportedUsage.inputTokens),
      outputTokens: Math.max(0, (cumulative.outputTokens || 0) - this.reportedUsage.outputTokens),
      cacheReadTokens: Math.max(0, (cumulative.cacheReadTokens || 0) - this.reportedUsage.cacheReadTokens),
      cacheWriteTokens: Math.max(0, (cumulative.cacheWriteTokens || 0) - this.reportedUsage.cacheWriteTokens),
      reasoningTokens: Math.max(0, (cumulative.reasoningTokens || 0) - this.reportedUsage.reasoningTokens),
      totalTokens: Math.max(0, (cumulative.totalTokens || 0) - this.reportedUsage.totalTokens),
    };
    let inputTokens;
    let cacheReadTokens;
    let cacheWriteTokens;
    if (contextTokens === null) {
      // No live context sample: PromptResponse buckets are additive, so keep
      // the cumulative cache buckets intact instead of carving them out of
      // the remaining input tokens.
      inputTokens = remaining.inputTokens;
      cacheReadTokens = remaining.cacheReadTokens;
      cacheWriteTokens = remaining.cacheWriteTokens;
    } else {
      // The final assistant message is the one DSH uses for contextPressure.
      // Its prompt side must equal the live context occupancy; cache buckets
      // share that same prompt budget.
      cacheReadTokens = Math.min(remaining.cacheReadTokens, contextTokens);
      cacheWriteTokens = Math.min(remaining.cacheWriteTokens, Math.max(0, contextTokens - cacheReadTokens));
      inputTokens = Math.max(0, contextTokens - cacheReadTokens - cacheWriteTokens);
    }
    const usage = {
      inputTokens,
      outputTokens: remaining.outputTokens,
      totalTokens: this.usage
        ? remaining.totalTokens
        : inputTokens + cacheReadTokens + cacheWriteTokens + remaining.outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(remaining.reasoningTokens > 0 ? { reasoningTokens: remaining.reasoningTokens } : {}),
    };
    this._recordReportedUsage(usage);
    return usage;
  }

  complete(result) {
    if (this.promptDone) return;
    if (result?.stopReason === 'error') {
      const error = new Error(result.error?.message || 'ACP provider turn failed.');
      error.code = result.error?.code;
      error.data = result.error?.data;
      this.stopReason = 'error';
      this.fail(error);
      return;
    }
    this._clearAbortListener();
    this._disarmIdleWatchdog();
    this.promptDone = true;
    // PromptResponse carries the real per-turn ACP Usage and stopReason.
    this.stopReason = result?.stopReason || null;
    const usage = result?.usage;
    if (usage) {
      this.usage = {
        inputTokens: Number(usage.inputTokens) || 0,
        outputTokens: Number(usage.outputTokens) || 0,
        totalTokens: Number(usage.totalTokens) || (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0) + (Number(usage.cachedReadTokens) || 0) + (Number(usage.cachedWriteTokens) || 0),
        ...(usage.thoughtTokens ? { reasoningTokens: Number(usage.thoughtTokens) } : {}),
        ...(usage.cachedReadTokens ? { cacheReadTokens: Number(usage.cachedReadTokens) } : {}),
        ...(usage.cachedWriteTokens ? { cacheWriteTokens: Number(usage.cachedWriteTokens) } : {}),
      };
    }
    // Some ACP agents finish the prompt without sending a final tool
    // update. The host is waiting in tools/execute, not reading our queue.
    this._settleTools(this.stopReason === 'end_turn' ? null : new Error(`Agent stopped: ${this.stopReason || 'unknown'}`));
    this.queue.push({ type: 'prompt-done', stopReason: this.stopReason });
    this.queue.close();
  }

  _settleTools(error) {
    for (const [, entry] of this.toolCalls) {
      if (entry.pendingPermission) {
        entry.pendingPermission.resolve('cancelled');
        entry.pendingPermission = null;
      }
      if (entry.status !== 'completed' && entry.status !== 'failed') {
        entry.status = error ? 'failed' : 'completed';
        entry.outputText ||= error ? acpErrorMessage(error) : 'Agent turn completed without a separate tool result.';
      }
      for (const waiter of entry.waiters.splice(0)) waiter();
      this.publishTool(entry);
    }
    this.reportActivity();
  }

  fail(error) {
    if (this.promptDone) return;
    this._clearAbortListener();
    this._disarmIdleWatchdog();
    this.promptDone = true;
    this._settleTools(error);
    this.connection?.onTurnFailed?.(this, error);
    this.queue.push({ type: 'prompt-error', error });
    this.queue.close();
  }
}
