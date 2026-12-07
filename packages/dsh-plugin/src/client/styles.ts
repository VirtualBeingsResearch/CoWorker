// Scoped to the page, so React mounts and removes the styles with the slot entry.
export const styles = `
.cwim {
  box-sizing: border-box;
  block-size: 100%;
  min-inline-size: 0;
  overflow: auto;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  line-height: 1.5;
}
.cwim *, .cwim *::before, .cwim *::after { box-sizing: inherit; }
.cwim-page {
  display: grid;
  align-content: start;
  gap: 16px;
  max-inline-size: 960px;
  margin-inline: auto;
  padding: 18px clamp(12px, 4%, 32px) 28px;
}
.cwim h1, .cwim h2, .cwim h3, .cwim p, .cwim dl, .cwim dd { margin: 0; }
.cwim h1 { font-size: 1.45em; line-height: 1.25; font-weight: 650; }
.cwim h2 { font-size: 1.14em; line-height: 1.35; font-weight: 650; }
.cwim h3 { font-size: 1em; font-weight: 650; }
.cwim-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  min-block-size: 36px;
  padding-inline-start: var(--dsh-frame-leading-clearance, 0px);
}
.cwim-card {
  min-inline-size: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.cwim-disclosure {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  inline-size: 100%;
  padding: 13px 16px;
  border: 0;
  border-radius: inherit;
  color: inherit;
  text-align: start;
  background: transparent;
  font: inherit;
  cursor: pointer;
}
.cwim-card > h2 { border-radius: inherit; }
.cwim-disclosure:hover { background: var(--dsw-alias-interactive-bg-hover); }
.cwim-disclosure[aria-expanded='true'] svg { transform: rotate(180deg); }
.cwim-pairing { padding: 0 16px 16px; }
.cwim-pairing:not([hidden]), .cwim-chat { display: grid; gap: 12px; }
.cwim-chat { padding: 14px 16px 16px; }
.cwim-muted { color: var(--dsw-alias-label-secondary); }
.cwim-error { color: var(--dsw-alias-state-error-primary); }
.cwim-identity {
  display: grid;
  gap: 6px;
  background: var(--dsw-alias-bg-module-platform);
  border-radius: 8px;
  padding: 10px 12px;
}
.cwim-identity > div {
  display: grid;
  grid-template-columns: minmax(5em, 7em) minmax(0, 1fr);
  gap: 5px 12px;
}
.cwim-identity dt { color: var(--dsw-alias-label-secondary); }
.cwim-identity dd { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
.cwim-steps { display: grid; gap: 14px; margin: 0; padding-inline-start: 1.5em; }
.cwim-steps > li > * + *, .cwim-steps form > * + * { margin-block-start: 6px; }
.cwim-steps p[role='status']:empty { margin: 0; }
.cwim-steps details summary { cursor: pointer; inline-size: fit-content; }
.cwim-steps details label { margin-block-start: 6px; }
.cwim-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
  gap: 10px;
}
.cwim-field { display: grid; gap: 5px; min-inline-size: 0; font-weight: 550; }
.cwim select, .cwim textarea {
  inline-size: 100%;
  min-inline-size: 0;
  padding: 7px 9px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  color: inherit;
  background: var(--dsw-alias-bg-layer-1);
  font: inherit;
  font-weight: 400;
}
.cwim select { min-block-size: 36px; text-overflow: ellipsis; }
.cwim textarea { resize: vertical; overflow-wrap: anywhere; }
.cwim textarea[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.cwim-button {
  min-block-size: 36px;
  max-inline-size: 100%;
  padding: 6px 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-weight: 550;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.cwim-button:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); }
.cwim-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-info-fill);
  color: var(--dsw-alias-label-on-color);
}
.cwim-primary:not(:disabled):hover { background: var(--dsw-alias-button-info-hover); }
.cwim-button:disabled, .cwim select:disabled { opacity: .6; cursor: default; }
.cwim :focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.cwim-timeline { display: grid; gap: 6px; }
.cwim-message-log {
  min-block-size: 76px;
  max-block-size: clamp(160px, 40vh, 430px);
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 10px;
}
.cwim-message-log > ol { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
.cwim-message {
  display: grid;
  gap: 3px;
  justify-items: start;
  justify-self: start;
  min-inline-size: 0;
  max-inline-size: min(100%, 38rem);
}
.cwim-outbound { justify-items: end; justify-self: end; }
.cwim-message-byline {
  display: flex;
  flex-wrap: wrap;
  gap: 0 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: .83em;
  overflow-wrap: anywhere;
}
.cwim-bubble {
  min-inline-size: 0;
  max-inline-size: 100%;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.cwim-outbound .cwim-bubble { background: var(--dsw-alias-state-business-tertiary); }
.cwim-message-status { color: var(--dsw-alias-label-secondary); font-size: .82em; }
.cwim-status-failed { color: var(--dsw-alias-state-error-primary); }
.cwim-compose { display: grid; gap: 8px; }
.cwim-compose-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.cwim-compose-footer p { flex: 1 1 15rem; font-size: .86em; }
.cwim-nav { display: flex; flex-wrap: wrap; gap: 8px; }
.cwim-nav button[aria-pressed='true'] {
  background: var(--dsw-alias-state-business-tertiary);
  border-color: var(--dsw-alias-state-business-primary);
}
.cwim-onboarding-title { margin: 0; font-size: 1rem; }
.cwim-files { list-style: none; padding: 0; display: grid; gap: 6px; }
.cwim-files li { display: flex; gap: 8px; flex-wrap: wrap; overflow-wrap: anywhere; }
.cwim-files a { color: var(--dsw-alias-state-business-primary); }
@media (pointer: coarse) {
  .cwim select, .cwim textarea { font-size: max(16px, 1em); }
  .cwim-button, .cwim select { min-block-size: 44px; }
}
`
