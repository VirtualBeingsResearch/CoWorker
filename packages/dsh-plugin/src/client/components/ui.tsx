import * as React from 'react'

/**
 * DSH design-token aliases used by the Coworker surfaces.
 *
 * Every fallback matches DSH Light; the CSS variables resolve to the active
 * Light or Dark palette, so the plugin follows the host theme without a second
 * stylesheet. Keep the `var(...)` names aligned with
 * `@deepseek-ai/dsh-client-ui-theme`; `--dsw-alias-state-warn-primary` is the
 * warning token (not the old dark-only `-warning-` spelling).
 */
export const colors = {
  bg: 'var(--dsw-alias-bg-base, #ffffff)',
  sidebarBg: 'var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1, #f7f8fa))',
  bgSoft: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
  bgCard: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7))',
  bgRaised: 'var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-2, #eef0f4))',
  bgHover: 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08))',
  navHover:
    'var(--dsw-specific-sidebar-nav-item-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)))',
  navActive:
    'var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)))',
  label: 'var(--dsw-alias-label-primary, #1f2329)',
  labelSecondary: 'var(--dsw-alias-label-secondary, #646a73)',
  labelTertiary: 'var(--dsw-alias-label-tertiary, #8f959e)',
  border: 'var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16))',
  borderStrong: 'var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24))',
  cardStroke:
    'var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)))',
  brand: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe))',
  brandHover: 'var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #3b58e8))',
  brandFg: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
  danger: 'var(--dsw-alias-state-error-primary, #e5484d)',
  success: 'var(--dsw-alias-state-success-primary, #2da44e)',
  warning: 'var(--dsw-alias-state-warn-primary, #d97706)',
  codeBg:
    'var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08)))',
  inlineCodeBg:
    'var(--dsw-alias-markdown-inline-code, var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.12)))',
} as const

export const radii = {
  sm: 'var(--dsw-radius-sm, 8px)',
  md: 'var(--dsw-radius-md, 12px)',
  lg: 'var(--dsw-radius-lg, 16px)',
} as const

export function Button(props: {
  children?: React.ReactNode
  onClick?: () => void
  disabled?: boolean
  primary?: boolean
  danger?: boolean
  small?: boolean
  title?: string
  type?: 'button' | 'submit'
  style?: React.CSSProperties
}): React.ReactElement {
  const {
    children,
    onClick,
    disabled,
    primary,
    danger,
    small,
    title,
    type = 'button',
    style,
  } = props
  const className = `cw-btn${primary ? ' cw-btn-primary' : ''}${danger ? ' cw-btn-danger' : ''}${
    small ? ' cw-btn-sm' : ''
  }`
  return React.createElement(
    'button',
    {
      type,
      onClick,
      disabled,
      title,
      className,
      style,
    },
    children,
  )
}

export function IconButton(props: {
  children?: React.ReactNode
  onClick?: () => void
  title?: string
  disabled?: boolean
  active?: boolean
}): React.ReactElement {
  return React.createElement(
    'button',
    {
      type: 'button',
      title: props.title,
      onClick: props.onClick,
      disabled: props.disabled,
      className: `cw-icon-btn${props.active ? ' is-active' : ''}`,
    },
    props.children,
  )
}

export function StatusDot(props: { status: string; title?: string }): React.ReactElement {
  const color =
    props.status === 'online' || props.status === 'running'
      ? colors.success
      : props.status === 'connecting' || props.status === 'starting'
        ? colors.warning
        : props.status === 'error'
          ? colors.danger
          : colors.labelSecondary
  return React.createElement('span', {
    title: props.title,
    style: {
      width: 8,
      height: 8,
      borderRadius: '50%',
      background: color,
      display: 'inline-block',
      flex: '0 0 auto',
    },
  })
}

export function Badge(props: {
  children?: React.ReactNode
  tone?: 'neutral' | 'brand' | 'success' | 'warning' | 'danger'
}): React.ReactElement {
  const tone = props.tone ?? 'neutral'
  const color =
    tone === 'brand'
      ? colors.brand
      : tone === 'success'
        ? colors.success
        : tone === 'warning'
          ? colors.warning
          : tone === 'danger'
            ? colors.danger
            : colors.labelSecondary
  return React.createElement(
    'span',
    {
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        border: `0.5px solid ${color}`,
        color,
        borderRadius: 999,
        padding: '0 6px',
        fontSize: 11,
        lineHeight: '17px',
        whiteSpace: 'nowrap',
      },
    },
    props.children,
  )
}

export function Field(props: {
  label: string
  children?: React.ReactNode
  hint?: string
}): React.ReactElement {
  return React.createElement(
    'label',
    {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        fontSize: 14,
        lineHeight: '22px',
        fontWeight: 500,
        color: colors.label,
      },
    },
    props.label,
    props.children,
    props.hint
      ? React.createElement(
          'span',
          {
            style: {
              fontSize: 12,
              lineHeight: '18px',
              fontWeight: 400,
              color: colors.labelSecondary,
            },
          },
          props.hint,
        )
      : null,
  )
}

export const inputStyle: React.CSSProperties = {
  background: colors.bg,
  color: colors.label,
  border: `0.5px solid ${colors.border}`,
  borderRadius: radii.sm,
  padding: '6px 10px',
  fontSize: 13,
  lineHeight: '20px',
  fontFamily: 'var(--dsw-font-family)',
  outline: 'none',
  width: '100%',
  boxSizing: 'border-box',
}

export function ErrorBanner(props: {
  message: string | null
  onRetry?: () => void
  retryLabel?: string
}): React.ReactElement | null {
  if (!props.message) return null
  return React.createElement(
    'div',
    {
      role: 'alert',
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        background: 'var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08))',
        border: `0.5px solid ${colors.danger}`,
        color: colors.danger,
        borderRadius: radii.sm,
        padding: '6px 10px',
        fontSize: 12,
        lineHeight: '18px',
      },
    },
    React.createElement('span', { style: { flex: 1 } }, props.message),
    props.onRetry
      ? React.createElement(
          Button,
          { small: true, onClick: props.onRetry },
          props.retryLabel ?? 'Retry',
        )
      : null,
  )
}

export function EmptyState(props: { children?: React.ReactNode }): React.ReactElement {
  return React.createElement(
    'div',
    {
      style: {
        padding: 24,
        textAlign: 'center',
        color: colors.labelSecondary,
        fontSize: 13,
        lineHeight: 1.6,
      },
    },
    props.children,
  )
}

export function Spinner(): React.ReactElement {
  return React.createElement(
    'span',
    {
      style: {
        display: 'inline-block',
        width: 12,
        height: 12,
        borderRadius: '50%',
        border: `2px solid ${colors.border}`,
        borderTopColor: colors.brand,
        animation: 'cw-spin 0.8s linear infinite',
      },
    },
    null,
  )
}

export function StyleSheet(props: { css: string }): React.ReactElement {
  return React.createElement('style', null, props.css)
}

export const sharedCss = `
@keyframes cw-spin { to { transform: rotate(360deg); } }
@keyframes cw-toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

.cw-scroll { scrollbar-width: thin; scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 128, 0.28)) transparent; }
.cw-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.cw-scroll::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 128, 0.28)); border-radius: 8px; }
.cw-scroll::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2, rgba(128, 128, 128, 0.4)); }

.cw-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-2, #eef0f4));
  color: var(--dsw-alias-label-primary, #1f2329);
  padding: 5px 12px;
  min-height: 28px;
  box-sizing: border-box;
  font-family: var(--dsw-font-family);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms var(--ds-ease-in-out, ease), border-color 120ms var(--ds-ease-in-out, ease);
}
.cw-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)); }
.cw-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: 1px; }
.cw-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.cw-btn-primary { border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe)); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe)); color: var(--dsw-alias-label-primary-foreground, #fff); }
.cw-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #3b58e8)); border-color: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary, #3b58e8)); }
.cw-btn-danger { border-color: var(--dsw-alias-state-error-primary, #e5484d); background: transparent; color: var(--dsw-alias-state-error-primary, #e5484d); }
.cw-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08)); }
.cw-btn-sm { min-height: 24px; padding: 2px 8px; font-size: 12px; line-height: 18px; }

.cw-icon-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #646a73);
  cursor: pointer;
  flex: 0 0 auto;
}
.cw-icon-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)); color: var(--dsw-alias-label-primary, #1f2329); }
.cw-icon-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: 1px; }
.cw-icon-btn.is-active { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)); color: var(--dsw-alias-label-primary, #1f2329); }
.cw-icon-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.cw-nav-row {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  box-sizing: border-box;
  padding: 0 10px;
  border: 0;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
  color: var(--dsw-alias-label-primary, #1f2329);
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 22px;
  text-align: left;
  cursor: pointer;
}
.cw-nav-row:hover { background: var(--dsw-specific-sidebar-nav-item-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08))); }
.cw-nav-row.is-active { background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14))); }
.cw-nav-row:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: -2px; }

.cw-input {
  background: var(--dsw-alias-bg-base, #fff);
  color: var(--dsw-alias-label-primary, #1f2329);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 6px 10px;
  font-family: var(--dsw-font-family);
  font-size: 13px;
  line-height: 20px;
  width: 100%;
  box-sizing: border-box;
  outline: none;
  transition: border-color 120ms var(--ds-ease-in-out, ease), background-color 120ms var(--ds-ease-in-out, ease);
}
.cw-input:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.04)); }
.cw-input:focus, .cw-input:focus-visible { border-color: var(--dsw-alias-state-business-primary, #4d6bfe); outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: 0; }
.cw-input:disabled { opacity: 0.6; cursor: not-allowed; }

.cw-card {
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7));
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)));
  border-radius: var(--dsw-radius-md, 12px);
  padding: 12px;
  box-sizing: border-box;
}

.cw-composer {
  width: 100%;
  max-width: 820px;
  box-sizing: border-box;
  margin: 0 auto;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-1, #f7f8fa);
  box-shadow: var(--dsw-elevation-soft, 0 4px 16px rgba(0, 0, 0, 0.03));
  overflow: hidden;
}
.cw-composer textarea {
  display: block;
  width: 100%;
  box-sizing: border-box;
  min-height: 54px;
  max-height: 220px;
  padding: 12px 14px 0;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, #1f2329);
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 24px;
}
.cw-composer textarea::placeholder { color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary, #8f959e)); }

.cw-link-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-link, var(--dsw-alias-brand-primary, #4d6bfe));
  padding: 0;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.cw-link-btn:hover { text-decoration: underline; }
.cw-link-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe)); outline-offset: 2px; }

.cw-markdown p { margin: 0 0 8px; }
.cw-markdown p:last-child { margin-bottom: 0; }
.cw-markdown pre {
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.08)));
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 8px 10px;
  overflow: auto;
}
.cw-markdown code { background: var(--dsw-alias-markdown-inline-code, var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.12))); border-radius: 4px; padding: 1px 4px; font-family: var(--ds-font-family-code); font-size: 0.92em; }
.cw-markdown pre code { background: transparent; padding: 0; font-size: inherit; }
.cw-markdown blockquote { margin: 0 0 8px; padding: 2px 10px; border-left: 3px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2)); color: var(--dsw-alias-label-secondary, #646a73); }
.cw-markdown ul, .cw-markdown ol { margin: 0 0 8px; padding-left: 22px; }
.cw-markdown a { color: var(--dsw-alias-link, var(--dsw-alias-brand-primary, #4d6bfe)); }
`
