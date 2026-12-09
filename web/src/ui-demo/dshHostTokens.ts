/**
 * A stand-in for the DSH host palette. The real `--dsw-*` values live inside
 * the DeepSeek Harness host and are not in this repository, so the "模拟宿主"
 * mode injects plausible illustrative values while "系统回退" mode removes the
 * injection and exercises exactly what the browser tests see (the semantic
 * system-color fallbacks in `dsh-host.css`). Values use `light-dark()` so the
 * document `color-scheme` drives both appearances.
 *
 * This lives in a TS file and is injected at runtime: the style guards police
 * CSS files, and a demo palette is demo data, not a shipped theme.
 */
export function buildHostTokenCss(): string {
  return `
:root {
  --dsh-hairline-width: 1px;
  --dsw-radius-panel: 24px;
  --dsw-alias-bg-base: light-dark(#eef1f5, #0f1216);
  --dsw-alias-bg-layer-1: light-dark(#f8fafc, #171b21);
  --dsw-alias-bg-layer-2: light-dark(#eceff4, #212731);
  --dsw-alias-bg-layer-3: light-dark(#e2e7ee, #2a3140);
  --dsw-alias-bg-overlay: light-dark(#ffffff, #1e242e);
  --dsw-alias-label-primary: light-dark(#1c2230, #e7ebf2);
  --dsw-alias-label-secondary: light-dark(#5d6675, #98a2b3);
  --dsw-alias-label-primary-foreground: light-dark(#ffffff, #0e1116);
  --dsw-alias-border-l2: light-dark(#d3dae3, #3b4453);
  --dsw-alias-interactive-bg-hover: light-dark(#e9eef5, #262d39);
  --dsw-alias-interactive-bg-active: light-dark(#dde7f4, #2e3948);
  --dsw-alias-brand-primary: light-dark(#2c66c4, #7ca5ee);
  --dsw-alias-state-business-primary: light-dark(#2c66c4, #7ca5ee);
  --dsw-alias-state-error-primary: light-dark(#b23548, #ef97a4);
  --dsw-alias-state-success-primary: light-dark(#2b7a3e, #92cea0);
  --dsw-alias-state-warn-primary: light-dark(#98690f, #e2bc6d);
  --dsw-alias-label-on-color: light-dark(#ffffff, #0e1116);
  --dsw-alias-button-primary-fill: light-dark(#2c66c4, #3d6fd0);
  --dsw-alias-button-primary-hover: light-dark(#2559aa, #5080da);
  --dsw-alias-settings-card-stroke: light-dark(#dcdfe6, #333c48);
  --dsw-alias-settings-card-fill: light-dark(#ffffff, #1a1f27);
}
`;
}
