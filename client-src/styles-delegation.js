export const DELEGATION_CSS = `
.dsh-acp-child { margin: 4px 0; min-width: 0; color: var(--dsw-alias-label-primary); container-type: inline-size; }
.dsh-acp-child-open { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; height: 40px; padding: 4px 6px; border: 0; border-radius: 6px; background: transparent; color: inherit; text-align: left; cursor: pointer; font-family: inherit; font-size: 13px; font-weight: 400; line-height: 20px; white-space: nowrap; }
.dsh-acp-child-open:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-acp-child-open:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }
.dsh-acp-child-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex-shrink: 0; }
.dsh-acp-child-icon img { display: block; width: 16px; height: 16px; object-fit: contain; filter: brightness(0); }
html[data-ds-theme-source="dark"] .dsh-acp-child-icon img { filter: brightness(0) invert(1); }
.dsh-acp-child-identity { display: flex; flex-direction: column; justify-content: center; flex: 0 1 176px; min-width: 0; }
.dsh-acp-child-agent { overflow: hidden; text-overflow: ellipsis; font-weight: 500; line-height: 17px; }
.dsh-acp-child-model { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 14px; }
.dsh-acp-child-task { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dsw-alias-label-secondary); }
.dsh-acp-child-status { display: inline-flex; align-items: center; flex-shrink: 0; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-acp-child-elapsed { flex-shrink: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.dsh-acp-child-action { flex-shrink: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-acp-child-open:disabled { cursor: default; opacity: 0.6; }
.dsh-acp-handoff { margin: 4px 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-acp-handoff-heading { cursor: pointer; overflow-wrap: anywhere; }
.dsh-acp-handoff-content { margin: 6px 0; padding: 8px; max-height: 240px; overflow: auto; border-radius: 6px; background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08)); color: var(--dsw-alias-label-primary); font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-acp-child[data-status="failed"] .dsh-acp-child-status, .dsh-acp-child[data-status="failed"] .dsh-acp-child-task { color: var(--dsw-alias-state-error-primary); }
.dsh-acp-child-open > svg { flex-shrink: 0; color: var(--dsw-alias-label-secondary); }
@container (max-width: 480px) {
  .dsh-acp-child-identity { flex: 1; }
  .dsh-acp-child-task, .dsh-acp-child-elapsed, .dsh-acp-child-action, .dsh-acp-child-open > svg { display: none; }
}
.dsh-acp-live-activity { margin: 4px 0; padding: 6px 10px; border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08)); color: var(--dsw-alias-label-primary); font-size: 12.5px; line-height: 18px; min-width: 0; }
.dsh-acp-live-activity-done { padding: 3px 8px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-acp-live-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dsh-acp-live-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dsh-acp-live-activity[data-status="retrying"] .dsh-acp-live-title { color: var(--dsw-alias-state-warning-primary, #d97706); }
.dsh-acp-live-meta { flex-shrink: 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
.dsh-acp-live-elapsed { flex-shrink: 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.dsh-acp-live-tools { margin-top: 4px; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.dsh-acp-live-tool { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-acp-live-tool-dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; opacity: 0.6; flex-shrink: 0; }
.dsh-acp-live-tool-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;
