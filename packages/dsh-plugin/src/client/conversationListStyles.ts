// Loaded after the conversation layout. Keep the selected paint on the complete row.
export const conversationListStyles = `
.cwi-list { display: grid; gap: 2px; }
.cwi-list .cwi-row-controls {
  position: relative;
  border-radius: var(--cwi-radius);
}
.cwi-list .cwi-row-controls:has(.cwi-row-button[aria-current]) {
  background: var(--dsw-alias-interactive-bg-active);
}
@media (hover: hover) {
  .cwi-list .cwi-row-controls:has(.cwi-row-button:hover):not(:has(.cwi-row-button[aria-current])) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.cwi-list .cwi-row-button {
  grid-template-columns: 32px minmax(0, 1fr);
  min-block-size: 52px;
  gap: 8px;
  padding: 6px 4px 6px 8px;
  background: transparent;
}
.cwi-list .cwi-avatar { inline-size: 32px; block-size: 32px; }
.cwi-list .cwi-row-body { position: relative; gap: 0; }
.cwi-list .cwi-row-title { line-height: 20px; }
.cwi-list .cwi-row-title bdi { font-weight: 500; }
.cwi-list .cwi-row-button:has(.cwi-dot) .cwi-row-title bdi { font-weight: 600; }
.cwi-list .cwi-row-title time {
  flex: 0 1 auto;
  max-inline-size: 40%;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.cwi-list .cwi-notice-mark { flex: none; }
.cwi-list .cwi-row-metadata {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.cwi-list .cwi-preview { font-size: 12px; line-height: 18px; }
.cwi-list .cwi-row-preview { display: flex; align-items: baseline; gap: 6px; min-inline-size: 0; }
.cwi-list .cwi-preview-scope {
  flex: 0 1 auto;
  max-inline-size: 45%;
  border-inline-end: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  padding-inline-end: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 14px;
}
.cwi-list .cwi-action-metadata { padding: 4px 8px; font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.cwi-list .cwi-row-more { margin-inline-end: 2px; }
.cwi-list :is(.cwi-row-button, .cwi-row-more):focus-visible { outline-offset: -2px; }
@media (pointer: coarse) {
  .cwi-list .cwi-row-more { min-block-size: 44px; min-inline-size: 44px; }
}
`
