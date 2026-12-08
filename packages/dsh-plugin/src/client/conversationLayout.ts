export const conversationStyles = `
.cwim.cwi-shell {
  container: cow-im / inline-size;
  display: grid;
  grid-template-columns: minmax(13rem, 18rem) minmax(0, 1fr);
  overflow: hidden;
}
.cwi-list-pane, .cwi-main { min-inline-size: 0; min-block-size: 0; }
.cwi-list-pane {
  display: flex;
  flex-direction: column;
  border-inline-end: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1));
}
.cwi-list-head { display: grid; gap: 8px; padding: 12px 12px 8px; }
.cwi-list-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-inline-start: var(--dsh-frame-leading-clearance, 0px);
}
.cwi-list-title h1 { font-size: 16px; line-height: 24px; }
.cwi-search { display: block; }
.cwi-tool-groups { display: grid; gap: 6px; }
.cwi-tool-groups > nav + nav {
  padding-block-start: 6px;
  border-block-start: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
}
.cwi-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px 4px;
}
.cwi-action[aria-current] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.cwi-list-scroll { min-block-size: 0; flex: 1; overflow: auto; overscroll-behavior: contain; }
.cwi-list { padding: 3px 6px 9px; list-style: none; margin: 0; }
.cwi-list > li { min-inline-size: 0; }
.cwi-row-controls { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; }
.cwi-row-more { min-inline-size: 32px; }
.cwim .cwi-row-more[aria-expanded='true'] { background: var(--dsw-alias-interactive-bg-active); }
.cwi-row-actions {
  display: grid;
  gap: 2px;
  margin: 0 2px 5px;
  padding: 5px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: var(--dsw-alias-bg-overlay);
}
.cwi-row-actions > button { text-align: start; overflow-wrap: anywhere; }
.cwi-row-actions form, .cwi-row-actions label { display: grid; gap: 6px; min-inline-size: 0; }
.cwi-row-actions form { padding: 4px; }
.cwi-row-actions input { min-inline-size: 0; }
.cwi-row-actions-footer { display: flex; gap: 5px; flex-wrap: wrap; }
.cwi-row-kind { flex-wrap: wrap; row-gap: 1px; }
.cwi-row-kind > bdi { flex: 1 1 30px; }
.cwi-row-flag { white-space: nowrap; }
.cwi-dot.cwi-dot-muted { background: var(--dsw-alias-label-secondary); }
.cwi-notice-mark { color: var(--dsw-alias-state-warn-primary); font-weight: 700; }
.cwi-feedback { font-size: .82em; }
.cwi-feedback:empty { position: absolute; inline-size: 1px; block-size: 1px; clip-path: inset(50%); }
.cwi-row-button {
  inline-size: 100%;
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr);
  align-items: center;
  gap: 9px;
  min-block-size: 58px;
  border: 0;
  border-radius: var(--cwi-radius);
  padding: 6px 8px;
  color: inherit;
  background: transparent;
  cursor: pointer;
  font: inherit;
  text-align: start;
}
@media (hover: hover) {
  .cwi-row-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.cwi-row-button[aria-current] { background: var(--dsw-alias-interactive-bg-active); }
.cwi-avatar {
  display: grid;
  place-items: center;
  inline-size: 36px;
  block-size: 36px;
  border-radius: 9px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-module-platform);
  font-weight: 650;
  line-height: 1;
}
.cwi-avatar-direct { border-radius: 50%; background: var(--dsw-alias-state-business-tertiary); }
.cwi-row-body { display: grid; gap: 1px; min-inline-size: 0; }
.cwi-row-title, .cwi-row-kind { display: flex; align-items: center; gap: 5px; min-inline-size: 0; }
.cwi-row-title bdi { flex: 1; font-weight: 620; }
.cwi-row-title time, .cwi-row-kind { color: var(--dsw-alias-label-secondary); font-size: .74em; }
.cwi-row-title time { white-space: nowrap; }
.cwi-ellipsize { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-inline-size: 0; }
.cwi-preview { display: block; color: var(--dsw-alias-label-secondary); font-size: .84em; }
.cwi-row-state { color: var(--dsw-alias-label-primary); }
.cwi-dot { flex: none; inline-size: 6px; block-size: 6px; border-radius: 50%; background: var(--dsw-alias-state-business-primary); }
.cwi-list-empty { display: grid; gap: 9px; padding: 14px; justify-items: start; }
.cwi-main { container: cow-im-main / inline-size; display: flex; flex-direction: column; overflow: hidden; }
.cwi-shell:has(> .cwi-call-bar) { grid-template-rows: auto minmax(0, 1fr); }
.cwi-shell:has(> .cwi-call-bar) > .cwi-list-pane { grid-area: 1 / 1 / 3 / 2; }
.cwi-shell:has(> .cwi-call-bar) > .cwi-main { grid-area: 2 / 2 / 3 / 3; }
.cwi-call-bar {
  grid-area: 1 / 2 / 2 / 3;
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; padding: 4px 12px; min-inline-size: 0;
  border-block-end: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.cwi-call-bar > button:first-child { min-inline-size: 0; text-align: start; }
.cwi-call-bar bdi { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.cwi-call-bar > .cwim-voice-leave { flex: none; }
.cwi-main-scroll > .cwr[hidden] { display: none; }
.cwi-mobile-bar { display: none; }
.cwi-main-scroll { flex: 1; min-block-size: 0; overflow: auto; overscroll-behavior: contain; }
.cwi-main-scroll[hidden] { display: none; }
.cwi-main-scroll > .cwr { padding: 14px clamp(12px, 3%, 24px) 18px; }
.cwi-main-scroll > .cwr-group-frame:not([hidden]):has(.cwr-group-chat-slot:not([hidden])) {
  display: flex;
  flex-direction: column;
  min-block-size: 20rem;
  padding-block-start: 0;
}
.cwi-main-scroll > .cwr-group-frame { block-size: 100%; }
.cwr-group-room { display: flex; flex-direction: column; min-inline-size: 0; }
.cwr-group-room:has(> .cwr-group-chat-slot:not([hidden])) { flex: 1 1 0; min-block-size: 0; }
.cwr-group-chat-slot:not([hidden]) { flex: 1; min-block-size: 0; min-inline-size: 0; display: flex; flex-direction: column; }
.cwr-group-chat-slot .cwr-group-log { min-block-size: 6rem; }
.cwr-group-header { display: grid; gap: 6px; }
.cwr-group-header [hidden], .cwi-main-scroll > .cwr-group-frame[hidden] { display: none; }
.cwi-chat-header {
  flex: none;
  padding-block: 10px;
  border-block-end: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
}
.cwi-chat-header :is(h2, h3) { font-size: 16px; line-height: 24px; }
.cwi-chat-header p.cwim-muted { font-size: 12px; line-height: 18px; }
.cwr-group-header > .cwr-header { flex-wrap: nowrap; }
.cwr-group-title { flex: 1 1 0; min-inline-size: 0; overflow-wrap: anywhere; }
.cwr-group-title h3 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.cwr-group-actions { justify-content: flex-end; margin-inline-start: auto; }
.cwr-group-header .cwr-group-migrate { align-self: start; }
.cwr-group-announcement { display: flex; align-items: baseline; gap: 8px; min-inline-size: 0; max-inline-size: 100%; justify-self: start; text-align: start; }
.cwr-group-announcement strong { flex: none; }
.cwr-group-announcement bdi { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cwi-main-scroll > .cwim-page { padding: 14px clamp(12px, 3%, 24px) 22px; }
.cwi-main-scroll > .cwr > .cwr-stack > header h3 { font-size: 1.16em; }
.cwi-placeholder {
  display: grid;
  place-items: center;
  align-content: center;
  gap: 10px;
  padding: 18px;
  min-block-size: 100%;
  text-align: center;
}
.cwi-direct {
  display: flex;
  flex-direction: column;
  gap: 8px;
  block-size: 100%;
  min-block-size: 20rem;
  padding: 0 clamp(12px, 3%, 24px) 18px;
}
.cwi-direct-header { display: flex; align-items: center; gap: 10px; min-inline-size: 0; }
.cwi-direct-header > div { min-inline-size: 0; overflow-wrap: anywhere; }
.cwi-direct-header .cwi-room-dm-source { max-inline-size: 100%; white-space: normal; overflow-wrap: anywhere; text-align: start; }
.cwi-direct .cwim-timeline { display: flex; flex-direction: column; flex: 1; min-block-size: 4rem; }
.cwi-direct .cwim-timeline > h3 { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.cwi-direct .cwim-message-log { flex: 1; min-block-size: 0; max-block-size: none; border: 0; border-radius: 0; padding: 8px 4px; }
.cwi-direct .cwim-message-log:focus-visible { outline-offset: -2px; }
.cwi-direct .cwim-dm-compose { flex: 0 0 auto; }
@container cow-im-main (max-width: 480px) {
  .cwr-group-header > .cwr-header { flex-wrap: wrap; }
  .cwr-group-inline-actions { flex: 0 0 100%; }
}
@container cow-im (max-width: 660px) {
  .cwi-list-pane, .cwi-main { grid-area: 1 / 1 / 2 / 3; }
  .cwi-shell:has(> .cwi-call-bar) > :is(.cwi-list-pane, .cwi-main) { grid-area: 2 / 1 / 3 / 3; }
  .cwi-call-bar { grid-area: 1 / 1 / 2 / 3; padding-inline-start: max(10px, var(--dsh-frame-leading-clearance, 0px)); }
  .cwi-list-pane { border-inline-end: 0; }
  .cwi-shell[data-mobile-view='list'] .cwi-main,
  .cwi-shell[data-mobile-view='detail'] .cwi-list-pane { display: none; }
  .cwi-mobile-bar {
    display: flex;
    align-items: center;
    padding: 5px 10px;
    padding-inline-start: max(10px, var(--dsh-frame-leading-clearance, 0px));
    border-block-end: 1px solid var(--dsw-alias-border-l2);
  }
}
@media (pointer: coarse) {
  .cwi-search, .cwi-row-actions input { font-size: max(16px, 1em); }
  .cwi-row-button { touch-action: pan-y; user-select: none; }
  .cwi-action, .cwi-back, .cwi-row-more { min-block-size: 44px; }
  .cwi-row-more { min-inline-size: 44px; }
}
`
