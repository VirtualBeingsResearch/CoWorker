/**
 * The REAL DSH host palette, transcribed from
 * deepseek-harness/packages/client/ui-theme/src/styles/ (design-platform.css and
 * base.css). "宿主 Token" mode injects this sheet; "系统回退" mode removes it and
 * exercises exactly what the browser tests see (the semantic system-color
 * fallbacks in `dsh-host.css`).
 *
 * Like the host, values are declared on `body` (light) and
 * `body[data-ds-dark-theme]` (dark); no light-dark() and no media queries. The
 * demo toggles the dark attribute from preferences. Values the shared library
 * consumes are quoted verbatim; purely host-internal tokens are omitted.
 */
export function buildHostTokenCss(): string {
  return `
:root {
  --dsh-hairline-width: 1px;
  --dsw-focus-ring-width: 2px;
  --dsw-radius-xs: 4px;
  --dsw-radius-sm: 8px;
  --dsw-radius-md: 12px;
  --dsw-radius-lg: 16px;
  --dsw-radius-xl: 20px;
  --dsw-radius-panel: 28px;
}

body {
  --dsw-alias-bg-base: rgb(255, 255, 255);
  --dsw-alias-bg-layer-1: rgb(255, 255, 255);
  --dsw-alias-bg-layer-2: rgb(255, 255, 255);
  --dsw-alias-bg-layer-3: rgb(255, 255, 255);
  --dsw-alias-bg-overlay: rgb(233, 236, 242);
  --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
  --dsw-alias-border-l4: rgba(0, 0, 0, 0.16);
  --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
  --dsw-alias-interactive-bg-active: rgba(38, 49, 72, 0.1);
  --dsw-alias-brand-primary: rgb(15, 17, 21);
  --dsw-alias-button-primary-fill: var(--dsw-alias-brand-primary);
  --dsw-alias-button-primary-hover: rgb(67, 69, 74);
  --dsw-alias-label-primary: rgb(15, 17, 21);
  --dsw-alias-label-secondary: rgb(97, 102, 107);
  --dsw-alias-label-primary-foreground: rgb(255, 255, 255);
  --dsw-alias-label-on-color: rgb(255, 255, 255);
  --dsw-alias-state-business-primary: rgb(65, 118, 230);
  --dsw-alias-state-error-primary: rgb(236, 19, 19);
  --dsw-alias-state-success-primary: rgb(34, 197, 94);
  --dsw-alias-state-warn-primary: rgb(245, 158, 11);
  --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
  --dsw-alias-settings-card-stroke: var(--dsw-alias-border-l4);
  /* The host paints its shell from these tokens. */
  color: var(--dsw-alias-label-primary);
  background-color: var(--dsw-alias-bg-base);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB',
    'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
  --dsh-content-font-size: 14px;
}

body[data-ds-dark-theme] {
  --dsw-alias-bg-base: rgb(21, 21, 23);
  --dsw-alias-bg-layer-1: rgb(35, 35, 36);
  --dsw-alias-bg-layer-2: rgb(44, 44, 46);
  --dsw-alias-bg-layer-3: rgb(53, 54, 56);
  --dsw-alias-bg-overlay: rgb(97, 102, 107);
  --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
  --dsw-alias-border-l4: rgba(255, 255, 255, 0.2);
  --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
  --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.14);
  --dsw-alias-brand-primary: rgb(249, 250, 251);
  --dsw-alias-button-primary-fill: var(--dsw-alias-brand-primary);
  --dsw-alias-button-primary-hover: rgb(235, 238, 242);
  --dsw-alias-label-primary: rgb(249, 250, 251);
  --dsw-alias-label-secondary: rgb(207, 211, 214);
  --dsw-alias-label-primary-foreground: rgb(15, 17, 21);
  --dsw-alias-label-on-color: rgb(255, 255, 255);
  --dsw-alias-state-business-primary: rgb(122, 170, 255);
  --dsw-alias-state-error-primary: rgb(242, 90, 90);
  --dsw-alias-state-success-primary: rgb(34, 197, 94);
  --dsw-alias-state-warn-primary: rgb(245, 158, 11);
  --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
  --dsw-alias-settings-card-stroke: var(--dsw-alias-border-l4);
}
`;
}
