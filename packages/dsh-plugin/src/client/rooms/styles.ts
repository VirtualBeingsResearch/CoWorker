export const styles = `
.cwr { padding: 16px; min-width: 0; }
.cwr-stack { display: grid; gap: 10px; align-content: start; min-width: 0; }
.cwr-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-width: 0; }
.cwr-header { justify-content: space-between; }
.cwr-room-header { display: grid; gap: 10px; min-inline-size: 0; }
.cwr-room-title { flex: 1 1 12rem; flex-wrap: nowrap; }
.cwr-room-name { min-inline-size: 0; overflow-wrap: anywhere; }
.cwr-room-name h3 { font-size: 16px; line-height: 1.4; }
.cwr-room-tabs {
  display: flex; flex-wrap: wrap; gap: 4px; padding-block: 4px 8px;
  border-block-end: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
}
.cwr-room-tabs[hidden] { display: none; }
.cwim .cwr-room-tabs .cwi-action[aria-current] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2));
  font-weight: 600;
}
.cwr-room-title .cwim-muted, .cwr-room-identity { font-size: .9em; }
.cwr-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: 10px; }
.cwr-layout { display: grid; grid-template-columns: minmax(10rem, 1fr) minmax(0, 3fr); gap: 12px; }
.cwr-nav { border-inline-end: 1px solid var(--dsw-alias-border-l2); padding-inline-end: 10px; min-width: 0; }
.cwr-content { min-width: 0; }
.cwr-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.cwr-list li { min-width: 0; }
.cwr-children { margin-inline-start: 10px; }
.cwr-nav-button { display: grid; width: 100%; gap: 2px; padding: 7px 8px; border: 1px solid transparent; border-radius: 7px; text-align: start; cursor: pointer; background: transparent; color: inherit; font: inherit; overflow-wrap: anywhere; }
@media (hover: hover) {
  .cwr-nav-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.cwr-nav-button[aria-current] { background: var(--dsw-alias-interactive-bg-active); border-color: var(--dsw-alias-border-l2); }
.cwr-nav-button small { color: var(--dsw-alias-label-secondary); }
.cwr-section { display: grid; gap: 8px; min-width: 0; }
.cwr-start { justify-self: start; }
.cwr-space-room-heading > strong { flex: 1 1 10ch; min-inline-size: 0; }
.cwr-space-room-heading > .cwim-muted { font-size: .9em; }
.cwr-card, .cwr-confirm {
  padding: 12px; border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  border-radius: var(--cwi-card-radius); min-width: 0; overflow-wrap: anywhere;
}
.cwr-card { background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); }
.cwr-card > form, .cwr-section details > form { margin-block-start: 8px; }
.cwr-confirm { display: flex; flex-wrap: wrap; gap: 6px; background: var(--dsw-alias-bg-module-platform); }
.cwr-confirm p { flex-basis: 100%; }
.cwim .cwr-danger { color: var(--dsw-alias-state-error-primary); }
.cwr-feedback:empty { display: none; }
.cwr-feedback { color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.cwr-text, .cwr-quote { white-space: pre-wrap; overflow-wrap: anywhere; }
.cwr-quote { margin: 0; padding-inline-start: 8px; border-inline-start: 3px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-secondary); }
.cwr-check { display: flex; gap: 6px; align-items: baseline; }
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
.cwr-channel-split > .cwr-channel-thread {
  padding: 12px; border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  border-radius: var(--cwi-card-radius); background: var(--dsw-alias-bg-layer-1);
}
.cwr-channel-thread > div:nth-child(2) { max-block-size: min(52vh, 30rem); overflow: auto; overscroll-behavior: contain; }
.cwr-receipts > .cwr-card { margin-block-start: 6px; }
.cwr-receipts li { gap: 2px; }
.cwr-message .cwim-button { font-size: .86em; min-height: 30px; }
.cwr-group-chat, .cwr-group-stage, .cwr-group-main, .cwr-group-thread {
  display: flex; flex-direction: column; flex: 1 1 0; min-block-size: 0; min-inline-size: 0;
}
.cwr-group-chat [hidden] { display: none; }
.cwr-group-log { flex: 1 1 0; min-block-size: 0; overflow: auto; overscroll-behavior: contain; padding: 12px 4px; }
.cwr-group-log:focus-visible { outline-offset: -2px; }
.cwr-group-empty { min-block-size: 100%; display: grid; place-items: center; padding: 10px; text-align: center; }
.cwr-group-chat .cwr-load-older { display: block; margin: 0 auto 12px; }
.cwr-group-chat .cwr-group-messages { gap: 14px; }
.cwr-group-message { display: grid; gap: 3px; justify-items: start; justify-self: start; max-inline-size: min(86%, 40rem); overflow-wrap: anywhere; }
.cwr-group-own { justify-items: end; justify-self: end; }
.cwr-group-own .cwim-bubble { background: var(--dsw-alias-state-business-tertiary); }
.cwr-group-byline { gap: 0 7px; color: var(--dsw-alias-label-secondary); font-size: .9em; }
.cwr-group-own .cwr-group-byline, .cwr-group-own .cwr-group-message-tools { justify-content: end; }
.cwr-group-message .cwim-bubble, .cwr-group-message .cwr-quote { box-sizing: border-box; max-inline-size: 100%; }
.cwr-group-message > form, .cwr-group-message > .cwim-files { max-inline-size: 100%; }
.cwr-group-message-tools { gap: 3px 6px; }
.cwr-group-message-tools .cwim-button { padding: 1px 6px; min-block-size: 24px; min-height: 24px; }
.cwr-group-reaction { color: var(--dsw-alias-label-secondary); font-size: .85em; }
.cwr-group-message-menu { min-inline-size: 0; }
.cwr-group-message-tools .cwr-group-message-menu summary { display: inline-grid; place-items: center; min-inline-size: 28px; }
.cwr-group-message-menu summary::-webkit-details-marker { display: none; }
.cwr-group-message-menu[open] .cwr-row { margin-block-start: 4px; }
.cwr-group-thread-header { justify-content: space-between; border-block-end: 1px solid var(--dsw-alias-border-l2); padding-block-end: 6px; }
.cwr-group-search { flex: 0 0 auto; max-block-size: min(38vh, 22rem); overflow: auto; overscroll-behavior: contain; border-block-end: 1px solid var(--dsw-alias-border-l2); padding: 4px 6px; }
.cwr-group-search-close { justify-self: start; }
.cwr-group-compose { display: grid; flex: 0 0 auto; gap: 6px; min-inline-size: 0; max-block-size: 50vh; overflow: auto; padding: 6px 4px 4px; }
.cwr-group-entry { margin: 2px; }
.cwr-group-tools details[open] { flex: 1 0 100%; }
.cwr-group-tools summary { list-style: none; }
.cwr-group-tools summary::-webkit-details-marker { display: none; }
.cwr-group-citing { justify-content: space-between; padding-inline-start: 8px; border-inline-start: 2px solid var(--dsw-alias-border-l3); overflow-wrap: anywhere; }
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
  .cwr-group-message-tools .cwr-group-message-menu summary { min-inline-size: 44px; }
}
`
