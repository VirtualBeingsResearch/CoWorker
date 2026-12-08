export const voiceStyles = `
.cwim-voice {
  display: grid;
  min-inline-size: 0;
  gap: 16px;
  padding: 16px;
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  border-radius: var(--cwi-card-radius);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.cwim-voice h3, .cwim-voice p, .cwim-voice figure { margin: 0; }
.cwim-voice-header, .cwim-voice-title, .cwim-voice-actions, .cwim-voice-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cwim-voice-header { justify-content: space-between; gap: 12px 16px; }
.cwim-voice-heading { flex: 1 1 18rem; display: grid; gap: 4px; min-inline-size: 0; }
.cwim-voice-actions { min-inline-size: 0; }
.cwim-voice-error { color: var(--dsw-alias-state-error-primary); }
.cwim-voice-muted, .cwim-voice-video figcaption { color: var(--dsw-alias-label-secondary); }
.cwim-voice-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.cwim-voice-state:not(:empty)::before {
  content: '';
  inline-size: 6px;
  block-size: 6px;
  flex: none;
  border-radius: 50%;
  corner-shape: round;
  background: currentColor;
}
.cwim-voice-state[data-joined='true'] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-primary)); }
.cwim-voice .cwim-voice-toggle { min-inline-size: 0; gap: 8px; }
.cwim-voice-toggle-state { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.cwim .cwim-voice-toggle[aria-pressed='true'] {
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2));
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsw-alias-brand-primary);
}
.cwim-voice-toggle[aria-pressed='true'] .cwim-voice-toggle-state { color: inherit; }
.cwim-voice-devices {
  min-inline-size: 0;
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2);
}
.cwim-voice-devices > summary {
  padding: 8px 12px;
  border-radius: inherit;
  cursor: pointer;
  font-weight: 500;
}
@media (hover: hover) {
  .cwim-voice-devices > summary:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); }
}
.cwim-voice-devices[open] > summary {
  border-end-start-radius: 0;
  border-end-end-radius: 0;
}
.cwim-voice-device-body { display: grid; gap: 8px; min-inline-size: 0; padding: 4px 12px 12px; }
.cwim-voice-device-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  gap: 8px;
  min-inline-size: 0;
}
.cwim-voice-device-fields:empty { display: none; }
.cwim-voice-device-fields label { display: grid; gap: 4px; min-inline-size: 0; }
.cwim-voice-device-status:empty { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
.cwim-voice-stage { position: relative; display: grid; gap: 8px; min-inline-size: 0; }
.cwim-voice-participants {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  gap: 8px;
  padding: 0;
  margin: 0;
  list-style: none;
}
.cwim-voice-participants:empty { display: none; }
.cwim-voice-stage:not(:has(.cwim-voice-tile, .cwim-voice-overlay-message)) {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.cwim-voice-tile {
  display: grid;
  align-content: start;
  justify-items: start;
  gap: 6px;
  min-inline-size: 0;
  padding: 12px;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2);
}
.cwim-voice-tile > strong { font-weight: 500; }
.cwim-voice-video { inline-size: 100%; min-inline-size: 0; }
.cwim-voice-video video {
  display: block;
  inline-size: 100%;
  aspect-ratio: 16 / 9;
  object-fit: contain;
  border-radius: var(--cwi-radius, 12px);
  background: var(--dsw-alias-bg-base);
}
.cwim-voice-video figcaption {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 8px;
  padding-block-start: 6px;
}
.cwim-voice-overlay {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
  gap: 8px;
  min-inline-size: 0;
}
.cwim-voice-overlay:empty { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
.cwim-voice-overlay-message {
  min-inline-size: 0;
  padding: 6px 10px;
  border-radius: var(--cwi-radius, 12px);
  border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  font-size: 12px;
  line-height: 18px;
}
.cwim-voice-overlay-message bdi {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-weight: 500;
}
.cwim-voice-overlay-message p {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
@media (pointer: coarse) {
  .cwim-voice-devices > summary { min-block-size: 44px; padding-block: 11px; }
  .cwim-voice-button { min-block-size: 44px; }
}
`
