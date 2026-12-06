// Scoped CSS for the dedicated ACP Harnesses settings page in OpenCode Desktop.
// Uses OpenCode host CSS custom properties so dark and light themes inherit natively.
export const STEWARD_ACP_GUI_CSS = `
.sacp-root {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--text-base, inherit);
}

.sacp-context-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.sacp-context-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  color: var(--text-muted, rgba(160, 168, 180, 0.85));
}

.sacp-auth-note {
  font-size: 11px;
  color: var(--text-muted, rgba(160, 168, 180, 0.78));
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.09));
  background: var(--surface-base, rgba(255, 255, 255, 0.02));
}

.sacp-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 0 2px;
}

.sacp-toolbar-left {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sacp-toolbar-title {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.sacp-toolbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--text-muted, rgba(160, 168, 180, 0.78));
}

.sacp-checked-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 5px;
}

.sacp-checked-btn:hover {
  color: var(--text-base, inherit);
  background: var(--surface-raised, rgba(255, 255, 255, 0.05));
}

.sacp-split {
  display: grid;
  grid-template-columns: minmax(248px, 286px) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.sacp-rail {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sacp-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  text-align: left;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.sacp-card:hover {
  background: var(--surface-base, rgba(255, 255, 255, 0.035));
}

.sacp-card:focus-visible {
  outline: 2px solid var(--border-strong, rgba(96, 165, 250, 0.65));
  outline-offset: -1px;
}

.sacp-card--active {
  background: var(--surface-raised, rgba(255, 255, 255, 0.065));
  border-color: var(--border-strong, rgba(255, 255, 255, 0.14));
}

.sacp-card-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  flex: 1;
}

.sacp-card-icon {
  flex-shrink: 0;
  margin-top: 2px;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.sacp-card-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.sacp-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sacp-card-name {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sacp-card-ver {
  font-family: var(--font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  color: var(--text-muted, rgba(160, 168, 180, 0.72));
  white-space: nowrap;
}

.sacp-update-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 999px;
  border: 1px solid var(--border-strong, rgba(255, 255, 255, 0.28));
  font-size: 10px;
  line-height: 1;
  color: var(--text-base, inherit);
}

.sacp-card-status {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--text-muted, rgba(160, 168, 180, 0.78));
  min-width: 0;
}

.sacp-card-status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sacp-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex-shrink: 0;
}

.sacp-add-drawer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.1));
  background: var(--surface-base, rgba(255, 255, 255, 0.025));
}

.sacp-detail-panel {
  border-radius: 12px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.09));
  background: var(--surface-base, rgba(255, 255, 255, 0.02));
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  min-width: 0;
}

.sacp-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.sacp-section + .sacp-section {
  padding-top: 18px;
  border-top: 1px solid var(--border-weak, rgba(255, 255, 255, 0.08));
}

.sacp-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.sacp-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.sacp-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--border-weak, rgba(255, 255, 255, 0.06));
}

.sacp-row--first {
  padding-top: 0;
  border-top: none;
}

.sacp-row-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.sacp-row-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  font-weight: 500;
}

.sacp-ownership-badge {
  font-size: 10.5px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.12));
  color: var(--text-muted, rgba(160, 168, 180, 0.88));
  background: var(--surface-raised, rgba(255, 255, 255, 0.04));
}

.sacp-ownership-badge--connect {
  border-color: var(--border-strong, rgba(96, 165, 250, 0.35));
  color: var(--text-base, inherit);
}

.sacp-ownership-badge--local {
  border-color: var(--border-weak, rgba(255, 255, 255, 0.14));
}

.sacp-ownership-note {
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--text-muted, rgba(160, 168, 180, 0.85));
  max-width: 48ch;
}

.sacp-row-desc {
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted, rgba(160, 168, 180, 0.78));
  max-width: 48ch;
}

.sacp-row-control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.sacp-mono {
  font-family: var(--font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}

.sacp-inline-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 9px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.1));
  background: var(--surface-raised, rgba(255, 255, 255, 0.035));
}

.sacp-env-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sacp-env-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.09));
  background: var(--surface-raised, rgba(255, 255, 255, 0.03));
}

.sacp-env-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.sacp-env-key {
  font-family: var(--font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sacp-env-val {
  font-family: var(--font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  color: var(--text-muted, rgba(160, 168, 180, 0.88));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sacp-env-scope {
  font-size: 10.5px;
  color: var(--text-muted, rgba(160, 168, 180, 0.78));
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border-weak, rgba(255, 255, 255, 0.08));
}

.sacp-env-footer {
  font-size: 11.5px;
  color: var(--text-muted, rgba(160, 168, 180, 0.72));
}

@media (max-width: 780px) {
  .sacp-split {
    grid-template-columns: 1fr;
  }
  .sacp-row {
    flex-direction: column;
  }
  .sacp-row-control {
    justify-content: flex-start;
    width: 100%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sacp-card {
    transition: none;
  }
}
`
