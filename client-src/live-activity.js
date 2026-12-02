import { h, useState, useEffect, StateDot } from './primitives.js';

export const activityDefinition = {
  kind: 'acp-activity',
  target: 'chat',
  match(event) {
    if (event.type === 'turn/start') {
      return { id: `turn-${event.data?.turn ?? event.seq}`, role: 'start' };
    }
    if (event.type === 'acp-activity/start') return { id: event.data.runId, role: 'start' };
    if (event.type === 'acp-activity/update') return { id: event.data.runId, role: 'update' };
    if (event.type === 'acp-activity/end') return { id: event.data.runId, role: 'update' };
    return null;
  },
  start: (_context, match) => {
    if (match.event.type === 'turn/start') {
      return { liveTurn: true, turn: match.event.data?.turn ?? null, startedAt: match.event.time || 0 };
    }
    return match.event.data;
  },
  update: (context, match) => ({ ...context.state, ...match.event.data }),
  buildViewNode(context) {
    if (!context.start || !context.state) return null;
    const turnEndKind = context.start.location.turn?.end?.data?.reason?.kind;
    const endedByTurn = Boolean(turnEndKind);
    if (context.state.liveTurn) {
      if (endedByTurn) return null;
      return {
        key: context.key,
        id: context.id,
        kind: 'acp-activity',
        target: 'chat',
        anchorSeq: context.start.event.seq,
        location: context.start.location,
        visibility: 'visible',
        processVisibility: 'independent',
        data: context.state,
      };
    }
    return {
      key: context.key,
      id: context.id,
      kind: 'acp-activity',
      target: 'chat',
      anchorSeq: context.start.event.seq,
      location: context.start.location,
      visibility: 'visible',
      processVisibility: 'independent',
      data: {
        ...context.state,
        ...(endedByTurn && !context.state.endedAt ? { endedAt: Date.now(), stopReason: turnEndKind } : {}),
      },
    };
  },
};

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function LiveActivityRow({ node, readActivity, t }) {
  const nodeData = node?.data || {};
  const isLiveTurn = nodeData.liveTurn === true;
  const [liveData, setLiveData] = useState(null);

  useEffect(() => {
    if (!isLiveTurn || typeof readActivity !== 'function') return undefined;
    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await readActivity();
        if (!cancelled) setLiveData(res?.activity || null);
      } catch {
        // Best-effort live telemetry; ignore transient RPC errors.
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const id = setInterval(() => void poll(), 500);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [isLiveTurn, readActivity, node?.id]);

  const turnStartedAt = Number(nodeData.startedAt) || 0;
  const stalePreviousTurn = isLiveTurn
    && liveData?.endedAt
    && turnStartedAt > 0
    && Number(liveData.startedAt || 0) < turnStartedAt - 2000;
  const data = isLiveTurn ? (stalePreviousTurn ? null : liveData) : nodeData;
  const running = Boolean(data) && !data.endedAt;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);

  if (!data) return null;

  const retryCount = Number(data.retry?.count) || 0;
  const retrying = running && data.retry?.active === true;
  const activeTools = Array.isArray(data.activeTools) ? data.activeTools : [];

  // Hide finished activity bars unless transient retries occurred (show compact summary).
  if (!running) {
    if (retryCount <= 0) return null;
    return h(
      'div',
      { className: 'dsh-acp-live-activity dsh-acp-live-activity-done', 'data-status': 'done' },
      h(
        'div',
        { className: 'dsh-acp-live-head' },
        h(StateDot, { state: 'done' }),
        h(
          'span',
          { className: 'dsh-acp-live-title' },
          t('activity.retriedSummary', { count: retryCount }),
        ),
      ),
    );
  }

  const startedAt = Number(data.startedAt) || now;
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));

  let headline;
  if (retrying) {
    headline = t('activity.retrying', {
      message: data.retry?.message || t('activity.transientError'),
      count: retryCount,
    });
  } else if (activeTools.length > 0) {
    const primary = activeTools[0]?.title || t('activity.runningTool');
    headline = activeTools.length > 1
      ? t('activity.runningMulti', { title: primary, extra: activeTools.length - 1 })
      : primary;
  } else if (data.focus) {
    headline = data.focus;
  } else {
    headline = t('activity.thinking');
  }

  const completedCount = Number(data.completedCount) || 0;

  return h(
    'div',
    {
      className: 'dsh-acp-live-activity',
      'data-status': retrying ? 'retrying' : 'running',
    },
    h(
      'div',
      { className: 'dsh-acp-live-head' },
      h(StateDot, { state: retrying ? 'warning' : 'ongoing' }),
      h('span', { className: 'dsh-acp-live-title', title: headline }, headline),
      completedCount > 0
        ? h(
            'span',
            { className: 'dsh-acp-live-meta' },
            t('activity.stepsDone', { count: completedCount }),
          )
        : null,
      h('span', { className: 'dsh-acp-live-elapsed' }, formatDuration(elapsed)),
    ),
    activeTools.length > 1
      ? h(
          'div',
          { className: 'dsh-acp-live-tools' },
          ...activeTools.slice(1, 5).map((tool) => {
            const toolElapsed = Math.max(0, Math.floor((now - (Number(tool.startedAt) || startedAt)) / 1000));
            return h(
              'div',
              { key: tool.id, className: 'dsh-acp-live-tool' },
              h('span', { className: 'dsh-acp-live-tool-dot' }),
              h('span', { className: 'dsh-acp-live-tool-title', title: tool.title }, tool.title),
              h('span', { className: 'dsh-acp-live-elapsed' }, formatDuration(toolElapsed)),
            );
          }),
        )
      : null,
  );
}
