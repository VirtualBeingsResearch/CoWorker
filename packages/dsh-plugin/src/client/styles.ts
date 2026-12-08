// Scoped to the page, so React mounts and removes the styles with the slot entry.
export const styles = `
.cwim {
  box-sizing: border-box;
  block-size: 100%;
  min-inline-size: 0;
  overflow: auto;
  --cwi-radius: var(--dsw-radius-md, 12px);
  --cwi-radius-compact: var(--dsw-radius-sm, 8px);
  --cwi-card-radius: var(--dsw-radius-xl, 20px);
  --cwi-field-fill: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2));
  --cwi-field-border: var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
  --cwi-focus: var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: 14px;
  line-height: 22px;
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
.cwim h1 { font-size: 20px; line-height: 28px; font-weight: 500; }
.cwim h2, .cwim h3 { font-size: 14px; line-height: 22px; font-weight: 500; }
.cwim.cwim-bundle-settings {
  display: grid;
  gap: 8px;
  block-size: auto;
  overflow: visible;
  background: transparent;
}
.cwim-button-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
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
.cwim-pairing-page { display: grid; gap: 16px; min-inline-size: 0; overflow-wrap: anywhere; }
.cwim-pairing-heading { display: grid; gap: 4px; }
.cwim-pairing-heading p { max-inline-size: 64ch; }
.cwim-pairing { display: grid; gap: 16px; min-inline-size: 0; }
.cwim-pairing-node > summary { cursor: pointer; width: fit-content; color: var(--dsw-alias-label-secondary); }
.cwim-pairing-node .cwim-identity { margin-block-start: 8px; }
.cwim-pairing-settings { display: grid; gap: 8px; min-inline-size: 0; }
.cwim-card.cwim-backup {
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--cwi-card-radius);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
}
.cwim-backup > summary { padding: 12px 16px; cursor: pointer; }
.cwim-backup > :not(summary) { margin-inline: 16px; }
.cwim-backup > :last-child:not(summary) { margin-block-end: 16px; }
.cwim-pairing-settings > .cwr-card {
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--cwi-card-radius);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
  padding: 0;
}
.cwim-pairing-settings > .cwr-card > summary { padding: 12px 16px; }
.cwim-pairing-settings > .cwr-card > :not(summary) { margin: 0 16px 16px; }
.cwim-pairing-settings > h2 { margin-block-end: 2px; }
.cwim-pairing-status { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
.cwim-pairing-result { display: grid; justify-items: start; gap: 8px; }
.cwim-pairing .cwim-identity { overflow-wrap: anywhere; }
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
.cwim-steps { display: grid; gap: 8px; margin: 0; padding: 0; list-style-position: inside; min-inline-size: 0; }
.cwim-steps > li, .cwim-pairing-result {
  min-inline-size: 0;
  padding: 16px;
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--cwi-card-radius);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1));
}
.cwim-steps > li::marker { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.cwim-steps > li > h2 { display: inline; }
.cwim-steps > li > * + *, .cwim-steps form > * + * { margin-block-start: 8px; }
.cwim-steps .cwim-button { margin-block-start: 12px; }
.cwim-steps p[role='status']:empty { margin: 0; }
.cwim-steps details summary { cursor: pointer; inline-size: fit-content; }
.cwim-steps details label { margin-block-start: 6px; }
.cwim-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
  gap: 10px;
}
.cwim-field { display: grid; gap: 5px; min-inline-size: 0; font-weight: 500; }
/* DSH Button (outline/primary/ghost) and Input metrics from the installed Web build. */
.cwim :is(select, textarea, input:not([type='checkbox'], [type='radio'], [type='file'], [type='range'])) {
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 34px;
  padding: 6px 12px;
  border: var(--dsh-hairline-width, .5px) solid var(--cwi-field-border);
  border-radius: var(--cwi-radius);
  background: var(--cwi-field-fill);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
}
.cwim select { text-overflow: ellipsis; }
.cwim textarea { resize: vertical; overflow-wrap: anywhere; }
.cwim [aria-invalid='true']:is(input, textarea, select) { border-color: var(--dsw-alias-state-error-primary); }
.cwim :is(.cwim-button, .cwim-voice-button, .cwwb :where(button), .cwi-action, .cwi-back, .cwi-row-more) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-block-size: 36px;
  max-inline-size: 100%;
  padding: 3px 14px;
  border: 0;
  border-radius: var(--cwi-radius);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.cwim :is(.cwim-button, .cwim-voice-button, .cwwb :where(button)) {
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsw-alias-border-l2);
}
.cwim :is(.cwi-action, .cwi-back, .cwi-row-more) {
  min-block-size: 28px;
  padding: 2px 8px;
  border-radius: var(--cwi-radius-compact);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .cwim :is(.cwim-button, .cwim-voice-button, .cwwb :where(button), .cwi-action, .cwi-back, .cwi-row-more):not(:disabled, [aria-disabled='true'], [aria-current], [aria-expanded='true'], [aria-pressed='true']):hover {
    background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
  }
  .cwim :is(.cwim-primary, .cwim-voice-join, .cwwb :where(button)[type='submit']):not(:disabled):hover {
    background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill));
  }
}
.cwim :is(.cwim-primary, .cwim-voice-join, .cwwb :where(button)[type='submit']) {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-button-info-fill));
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color));
  box-shadow: none;
}
.cwim :is(.cwim-button, .cwim-voice-button)[aria-pressed='true'] {
  background: var(--dsw-alias-interactive-bg-active);
}
.cwim .cwim-voice-leave { color: var(--dsw-alias-state-error-primary); }
.cwim :is(button, input, select, textarea):is(:disabled, [aria-disabled='true']) { opacity: .4; cursor: not-allowed; }
.cwim :focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--cwi-focus); outline-offset: 1px; }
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
.cwim-composer-surface {
  display: grid;
  gap: 4px;
  min-inline-size: 0;
  padding: 6px;
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-alias-bg-layer-1);
}
.cwim .cwim-composer-surface > textarea {
  display: block;
  padding: 8px;
  max-block-size: min(25vh, 10rem);
  min-block-size: 44px;
  border: 0;
  background: transparent;
  resize: none;
  field-sizing: content;
}
.cwim .cwim-composer-surface > textarea:focus-visible { outline: none; }
.cwim-composer-surface:has(> textarea:focus-visible) { outline: var(--dsw-focus-ring-width, 2px) solid var(--cwi-focus); outline-offset: 1px; }
.cwim-composer-surface:has(> textarea[aria-invalid='true']) { border-color: var(--dsw-alias-state-error-primary); }
.cwim-composer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.cwim-composer-actions > .cwim-primary { margin-inline-start: auto; }
.cwim-composer-hint { font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.cwim-timeline-empty { display: grid; place-content: center; min-block-size: 100%; padding: 12px; text-align: center; }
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
  .cwim :is(select, textarea, input:not([type='checkbox'], [type='radio'], [type='file'], [type='range'])) { font-size: 16px; }
  .cwim :is(.cwim-button, .cwim-voice-button, .cwwb :where(button), .cwi-action, .cwi-back, .cwi-row-more, select) { min-block-size: 44px; }
}
`
