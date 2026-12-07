export const voiceStyles = `
.cwim-voice {
  display: grid;
  min-inline-size: 0;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.cwim-voice h3, .cwim-voice p, .cwim-voice figure { margin: 0; }
.cwim-voice-header, .cwim-voice-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.cwim-voice-header { justify-content: space-between; }
.cwim-voice-button {
  min-block-size: 36px;
  padding: 5px 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.cwim-voice-button[aria-pressed='true'] { background: var(--dsw-alias-state-business-tertiary); }
.cwim-voice-button:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); }
.cwim-voice-button:disabled { opacity: .6; cursor: default; }
.cwim-voice-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.cwim-voice-join { background: var(--dsw-alias-button-info-fill); color: var(--dsw-alias-label-on-color); }
.cwim-voice-join:not(:disabled):hover { background: var(--dsw-alias-button-info-hover); }
.cwim-voice-leave, .cwim-voice-error { color: var(--dsw-alias-state-error-primary); }
.cwim-voice-muted, .cwim-voice-video figcaption { color: var(--dsw-alias-label-secondary); }
.cwim-voice-devices { min-inline-size: 0; }
.cwim-voice-devices summary { inline-size: fit-content; padding: 8px 0; cursor: pointer; }
.cwim-voice-devices summary:focus-visible, .cwim-voice-device-fields select:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}
.cwim-voice-device-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  gap: 8px;
}
.cwim-voice-device-fields label { display: grid; gap: 4px; min-inline-size: 0; }
.cwim-voice-device-fields select {
  inline-size: 100%;
  min-block-size: 36px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: inherit;
  font: inherit;
}
.cwim-voice-devices p { margin-block-start: 6px; }
.cwim-voice-participants {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  gap: 8px;
  padding: 0;
  margin: 0;
  list-style: none;
}
.cwim-voice-participants:empty { display: none; }
.cwim-voice-tile {
  display: grid;
  align-content: start;
  gap: 6px;
  min-inline-size: 0;
  padding: 8px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform);
  overflow-wrap: anywhere;
}
.cwim-voice-video video {
  display: block;
  inline-size: 100%;
  aspect-ratio: 16 / 9;
  object-fit: contain;
  border-radius: 6px;
  background: var(--dsw-alias-bg-base);
}
.cwim-voice-video figcaption {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 8px;
  padding-block-start: 5px;
}
.cwim-voice-video figcaption button { font-size: .9em; }
.cwim-voice-stage { position: relative; min-inline-size: 0; }
.cwim-voice-stage:has(> .cwim-voice-participants:empty):not(:has(.cwim-voice-overlay-message)) { display: none; }
.cwim-voice-overlay {
  display: grid;
  gap: 4px;
  max-inline-size: min(24rem, 100%);
  pointer-events: none;
}
.cwim-voice-overlay:empty { display: none; }
.cwim-voice-stage:has(> .cwim-voice-participants:not(:empty)) .cwim-voice-overlay {
  position: absolute;
  inset-block-start: 8px;
  inset-inline-end: 8px;
  max-inline-size: min(24rem, calc(100% - 16px));
}
.cwim-voice-overlay-message {
  min-inline-size: 0;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  overflow-wrap: anywhere;
  font-size: .9em;
}
.cwim-voice-overlay-message bdi {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-weight: 600;
}
.cwim-voice-overlay-message p {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
@media (pointer: coarse) { .cwim-voice-button { min-block-size: 44px; } }
`
