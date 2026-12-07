export const styles = `
.cwr { padding: 16px; min-width: 0; }
.cwr-stack { display: grid; gap: 10px; align-content: start; min-width: 0; }
.cwr-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.cwr-header { justify-content: space-between; }
.cwr-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: 10px; }
.cwr-layout { display: grid; grid-template-columns: minmax(10rem, 1fr) minmax(0, 3fr); gap: 12px; }
.cwr-nav { border-inline-end: 1px solid var(--dsw-alias-border-l2); padding-inline-end: 10px; min-width: 0; }
.cwr-content { min-width: 0; }
.cwr-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.cwr-list li { min-width: 0; }
.cwr-children { margin-inline-start: 10px; }
.cwr-nav-button { display: grid; width: 100%; gap: 2px; padding: 7px 8px; border: 1px solid transparent; border-radius: 7px; text-align: start; cursor: pointer; background: transparent; color: inherit; font: inherit; overflow-wrap: anywhere; }
.cwr-nav-button:hover, .cwr .cwim-button[aria-pressed='true'] { background: var(--dsw-alias-interactive-bg-hover); }
.cwr-nav-button[aria-current] { background: var(--dsw-alias-interactive-bg-active); border-color: var(--dsw-alias-border-l2); }
.cwr-nav-button small { color: var(--dsw-alias-label-secondary); }
.cwr-section { display: grid; gap: 8px; min-width: 0; }
.cwr-card, .cwr-confirm { padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; min-width: 0; overflow-wrap: anywhere; }
.cwr-card > form, .cwr-section details > form { margin-block-start: 8px; }
.cwr-confirm { display: flex; flex-wrap: wrap; gap: 6px; background: var(--dsw-alias-bg-module-platform); }
.cwr-confirm p { flex-basis: 100%; }
.cwr-feedback:empty { display: none; }
.cwr-feedback { color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.cwr-text, .cwr-quote { white-space: pre-wrap; overflow-wrap: anywhere; }
.cwr-quote { margin: 0; padding-inline-start: 8px; border-inline-start: 3px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-secondary); }
.cwr-check { display: flex; gap: 6px; align-items: baseline; }
.cwr .cwr-field input:not([type='checkbox']) { width: 100%; min-width: 0; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; font: inherit; background: var(--dsw-alias-bg-layer-1); color: inherit; }
.cwr details summary { cursor: pointer; width: fit-content; }
.cwr fieldset { min-width: 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; margin: 0; }
.cwr-tag-select, .cwr-tags { display: flex; flex-wrap: wrap; gap: 6px 10px; }
.cwr-tags { margin: 0; padding: 0; list-style: none; }
.cwr-tags > li { border-radius: 16px; padding: 1px 7px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); }
.cwr-details { display: grid; grid-template-columns: fit-content(9rem) minmax(0,1fr); gap: 3px 8px; overflow-wrap: anywhere; }
.cwr-details dt, .cwr time { color: var(--dsw-alias-label-secondary); }
.cwr time { font-size: .84em; }
.cwr-log { max-height: min(46vh, 38rem); min-height: 4rem; overflow: auto; overscroll-behavior: contain; }
.cwr-room-identity { overflow-wrap: anywhere; }
.cwr-eviction { border-inline-start: 3px solid var(--dsw-alias-state-warn-primary); }
.cwr-channel-feed { max-height: min(56vh, 44rem); }
.cwr-channel-feed > .cwr-list { gap: 14px; }
.cwr-channel-feed .cwr-message { padding: 16px; gap: 12px; }
.cwr-channel-split { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); gap: 14px; align-items: start; }
.cwr-channel-split > .cwr-section { padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; max-height: min(68vh, 54rem); overflow: auto; }
.cwr-receipts > .cwr-card { margin-block-start: 6px; }
.cwr-receipts li { gap: 2px; }
.cwr-message .cwim-button { font-size: .86em; min-height: 30px; }
.cwr .cwr-profile-button { display: inline-flex; align-items: center; gap: 7px; max-width: 100%; text-align: start; }
.cwr .cwr-message .cwr-profile-button { border-color: transparent; background: transparent; padding-inline: 2px 4px; }
.cwr .cwr-message .cwr-profile-button:hover { background: var(--dsw-alias-bg-layer-2); }
.cwr .cwr-message .cwr-profile-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.cwr-profile-initial { flex: none; display: inline-grid; place-items: center; width: 1.65em; height: 1.65em; border-radius: 50%; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-weight: 600; }
.cwr-profile-dialog { box-sizing: border-box; width: min(24rem, calc(100% - 2rem)); max-height: calc(100% - 2rem); padding: 1rem; overflow: auto; overflow-wrap: anywhere; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.cwr-dm-unread { display: inline-block; flex: none; width: 7px; height: 7px; margin-inline-start: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary); }
.cwr-dm-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwr-dm-back { justify-self: start; }
.cwr-profile-dialog::backdrop { background: color-mix(in srgb, var(--dsw-alias-bg-base) 70%, transparent); }
.cwr pre { max-width: 100%; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 760px) {
  .cwr-layout { grid-template-columns: minmax(0,1fr); }
  .cwr-nav { border-inline-end: 0; padding-inline-end: 0; border-block-end: 1px solid var(--dsw-alias-border-l2); padding-block-end: 8px; max-height: 30vh; overflow: auto; }
}
@media (pointer: coarse) {
  .cwr-message .cwim-button, .cwr-nav-button { min-height: 44px; }
}
`
