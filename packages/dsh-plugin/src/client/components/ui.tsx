import * as React from 'react'
import {
  Button as DshButton,
  Checkbox as DshCheckbox,
  DisclosureRow as DshDisclosureRow,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular,
  IconSlidersTwoOutlineRegular,
  Input as DshInput,
  Menu as DshMenu,
  MenuItemButton as DshMenuItemButton,
  StateDot as DshStateDot,
  Switch as DshSwitch,
  Tag as DshTag,
  Tooltip as DshTooltip,
  writeClipboard,
  type ButtonVariant,
  type StateDotState,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'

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
} as const

export const radii = {
  sm: 'var(--dsw-radius-sm, 8px)',
  md: 'var(--dsw-radius-md, 12px)',
  lg: 'var(--dsw-radius-lg, 16px)',
} as const

/** Copy text through DSH's clipboard primitive, with the native API as a fallback. */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (await writeClipboard(value)) return true
  } catch {
    // Fall through to the direct Clipboard API below.
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      return false
    }
  }
  return false
}

/** Crisp 14px bell aligned with DSH's 1.5px currentColor icon set. */
export function BellIcon(props: { size?: number; className?: string }): React.ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4.25 6.75a3.75 3.75 0 0 1 7.5 0c0 2.6 1 3.75 1 3.75h-9.5s1-1.15 1-3.75Z" />
      <path d="M6.5 13a1.6 1.6 0 0 0 3 0" />
    </svg>
  )
}

/** The same bell with a diagonal slash, used for muted channels. */
export function BellOffIcon(props: { size?: number; className?: string }): React.ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6.35 3.35A3.75 3.75 0 0 1 11.75 6.75c0 2.6 1 3.75 1 3.75h-4.05" />
      <path d="M4.25 6.75c0 2.6-1 3.75-1 3.75h5.1" />
      <path d="M6.5 13a1.6 1.6 0 0 0 3 0" />
      <path d="M2.25 2.25l11.5 11.5" />
    </svg>
  )
}

export type ButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'className'> & {
  primary?: boolean
  danger?: boolean
  small?: boolean
  variant?: ButtonVariant
  icon?: React.ReactNode
  className?: string
}

/** DSH-native button: `primary`/`danger` and `small` map onto the primitive's variants. */
export function Button({
  primary,
  danger,
  small,
  variant,
  className,
  icon,
  ...rest
}: ButtonProps): React.ReactElement {
  const resolved: ButtonVariant = variant ?? (primary ? 'primary' : 'outline')
  return (
    <DshButton
      {...rest}
      variant={resolved}
      size={small ? 'sm' : 'md'}
      icon={icon}
      className={[danger ? 'cw-button-danger' : '', className ?? ''].filter(Boolean).join(' ')}
    />
  )
}

export function IconButton(props: {
  children?: React.ReactNode
  onClick?: React.MouseEventHandler<HTMLButtonElement>
  title: string
  disabled?: boolean
  active?: boolean
  className?: string
}): React.ReactElement {
  return (
    <DshTooltip label={props.title} side="bottom" portal>
      <DshButton
        type="button"
        variant="ghost"
        size="sm"
        aria-label={props.title}
        disabled={props.disabled}
        onClick={props.onClick}
        className={['cw-icon-button', props.active ? 'is-active' : '', props.className ?? '']
          .filter(Boolean)
          .join(' ')}
      >
        {props.children}
      </DshButton>
    </DshTooltip>
  )
}

export type TextInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'className'> & {
  invalid?: boolean
  icon?: React.ReactNode
  className?: string
}

/** DSH-native single-line input with an optional invalid (error) treatment. */
export const TextInput = React.forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  { invalid, icon, className, ...rest },
  ref,
) {
  return (
    <DshInput
      {...rest}
      ref={ref}
      icon={icon}
      aria-invalid={invalid || undefined}
      className={['cw-text-input', invalid ? 'is-invalid' : '', className ?? '']
        .filter(Boolean)
        .join(' ')}
    />
  )
})

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
}

/**
 * DSH-native settings dropdown: a DSH button trigger plus a portaled
 * `Menu`/`MenuItemButton` list, so it never clips inside a settings card or
 * modal. The data-row checkmark, keyboard walk, Escape/Tab dismissal, and
 * focus return all come from the primitive.
 */
export function Select(props: {
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
  ariaLabel?: string
  size?: 'md' | 'sm'
  align?: 'start' | 'end'
  className?: string
  style?: React.CSSProperties
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const selected = props.options.find((option) => option.value === props.value)
  const label = selected?.label ?? props.placeholder ?? props.value
  const size = props.size ?? 'md'
  React.useEffect(() => {
    if (props.disabled) setOpen(false)
  }, [props.disabled])
  return (
    <DshMenu
      open={open && !props.disabled}
      onClose={() => setOpen(false)}
      align={props.align ?? 'end'}
      portal
      minWidthFromAnchor
      className="cw-select"
      anchor={
        <DshButton
          type="button"
          variant="ghost"
          size={size}
          disabled={props.disabled}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={props.ariaLabel}
          className={[
            'cw-select-trigger',
            size === 'sm' ? 'cw-select-trigger-sm' : '',
            props.className ?? '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={props.style}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (
              !open &&
              (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter')
            ) {
              event.preventDefault()
              setOpen(true)
            }
          }}
        >
          <span className="cw-select-label">{label}</span>
          <IconChevronDownOutlineRegular size={12} className="cw-select-chevron" />
        </DshButton>
      }
    >
      {props.options.map((option) => (
        <DshMenuItemButton
          key={option.value}
          disabled={option.disabled}
          current={option.value === props.value}
          onSelect={() => {
            setOpen(false)
            if (option.value !== props.value) props.onChange(option.value)
          }}
        >
          <span className="cw-select-option">
            <span className="cw-select-option-label">{option.label}</span>
            {option.value === props.value ? (
              <IconCheckOutlineRegular size={14} className="cw-select-check" />
            ) : null}
          </span>
        </DshMenuItemButton>
      ))}
    </DshMenu>
  )
}

/** DSH-native boolean toggle, usable directly in custom rows. */
export function ToggleSwitch(props: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
}): React.ReactElement {
  return (
    <DshSwitch
      checked={props.checked}
      onChange={props.onChange}
      label={props.label}
      disabled={props.disabled}
      title={props.title}
      className={props.className}
    />
  )
}

/** DSH Settings-style row: title and description on the left, switch on the right. */
export function SwitchRow(props: {
  label: string
  description?: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  title?: string
  bordered?: boolean
  compact?: boolean
  className?: string
}): React.ReactElement {
  return (
    <div
      className={[
        'cw-settings-row',
        props.bordered === false ? '' : 'is-bordered',
        props.compact ? 'is-compact' : '',
        props.className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="cw-settings-row-text">
        <div className="cw-settings-row-title">{props.label}</div>
        {props.description ? <div className="cw-settings-row-desc">{props.description}</div> : null}
      </div>
      <ToggleSwitch
        checked={props.checked}
        onChange={props.onChange}
        label={props.label}
        disabled={props.disabled}
        title={props.title}
      />
    </div>
  )
}

/** Labeled switch with an optional description, used by room settings. */
export function SwitchControl(props: {
  label: string
  description?: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  title?: string
  className?: string
}): React.ReactElement {
  return (
    <SwitchRow
      label={props.label}
      {...(props.description ? { description: props.description } : {})}
      checked={props.checked}
      onChange={props.onChange}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.title ? { title: props.title } : {})}
      {...(props.className ? { className: props.className } : {})}
      compact
    />
  )
}

/** DSH-native labeled checkbox for consent-style form choices. */
export function CheckboxControl(props: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string
  className?: string
}): React.ReactElement {
  return (
    <DshCheckbox
      checked={props.checked}
      onChange={props.onChange}
      label={props.label}
      disabled={props.disabled}
      title={props.title}
      className={props.className}
    />
  )
}

function dotState(status: string): StateDotState {
  switch (status) {
    case 'online':
    case 'running':
      return 'done'
    case 'connecting':
    case 'starting':
    case 'thinking':
      return 'ongoing'
    case 'warning':
      return 'warning'
    case 'error':
      return 'error'
    default:
      return 'idle'
  }
}

/** DSH `StateDot` wrapper that keeps the accessible status title at the call site. */
export function StatusDot(props: { status: string; title?: string }): React.ReactElement {
  return (
    <span
      className="cw-status-dot"
      title={props.title}
      role={props.title ? 'img' : undefined}
      aria-label={props.title}
    >
      <DshStateDot state={dotState(props.status)} size={8} />
    </span>
  )
}

const tagTones: Record<'neutral' | 'brand' | 'success' | 'warning' | 'danger', TagTone> = {
  neutral: 'neutral',
  brand: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
}

/** DSH `Tag` with the Coworker surface's small semantic tone vocabulary. */
export function Badge(props: {
  children?: React.ReactNode
  tone?: 'neutral' | 'brand' | 'success' | 'warning' | 'danger'
  className?: string
}): React.ReactElement {
  return (
    <DshTag tone={tagTones[props.tone ?? 'neutral']} className={props.className}>
      {props.children}
    </DshTag>
  )
}

export function Field(props: {
  label: string
  children?: React.ReactNode
  hint?: string
}): React.ReactElement {
  return (
    <label className="cw-field">
      <span className="cw-field-label">{props.label}</span>
      {props.children}
      {props.hint ? <span className="cw-field-hint">{props.hint}</span> : null}
    </label>
  )
}

/**
 * DSH-native disclosure. `card` builds a settings-card header with DSH
 * `Button` and chevrons; `row` uses the same 24px `DisclosureRow` process row
 * DSH uses for expandable detail. Neither relies on the browser's native
 * disclosure element.
 */
export function CollapsibleSection(props: {
  title: string
  description?: string
  icon?: React.ReactNode
  children?: React.ReactNode
  defaultOpen?: boolean
  variant?: 'card' | 'row'
  plain?: boolean
  className?: string
}): React.ReactElement {
  const [open, setOpen] = React.useState(props.defaultOpen ?? false)
  const contentId = React.useId()
  if (props.variant === 'row') {
    return (
      <DshDisclosureRow
        icon={props.icon ?? <IconSlidersTwoOutlineRegular size={16} />}
        title={props.title}
        open={open}
        expandable
        expandOnRowClick
        onToggle={() => setOpen((value) => !value)}
        {...(props.description
          ? { collapsedContent: <span className="cw-disclosure-desc">{props.description}</span> }
          : {})}
        className={props.className}
      >
        <div className="cw-disclosure-content" id={contentId}>
          {props.children}
        </div>
      </DshDisclosureRow>
    )
  }
  return (
    <section
      className={['cw-collapsible', props.plain ? 'is-plain' : '', props.className ?? '']
        .filter(Boolean)
        .join(' ')}
    >
      <DshButton
        type="button"
        variant="ghost"
        className="cw-collapsible-header"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="cw-collapsible-icon">
          {props.icon ?? <IconSlidersTwoOutlineRegular size={16} />}
        </span>
        <span className="cw-collapsible-text">
          <span className="cw-collapsible-title">{props.title}</span>
          {props.description ? (
            <span className="cw-collapsible-desc">{props.description}</span>
          ) : null}
        </span>
        {open ? (
          <IconChevronDownOutlineRegular size={14} className="cw-collapsible-chevron" />
        ) : (
          <IconChevronRightOutlineRegular size={14} className="cw-collapsible-chevron" />
        )}
      </DshButton>
      {open ? (
        <div className="cw-collapsible-body" id={contentId}>
          {props.children}
        </div>
      ) : null}
    </section>
  )
}

export function ErrorBanner(props: {
  message: string | null
  onRetry?: () => void
  retryLabel?: string
}): React.ReactElement | null {
  if (!props.message) return null
  return (
    <div role="alert" className="cw-error-banner">
      <span className="cw-error-banner-message">{props.message}</span>
      {props.onRetry ? (
        <Button
          small
          onClick={props.onRetry}
          icon={<IconRefreshOutlineRegular size={14} />}
          className="cw-error-banner-retry"
        >
          {props.retryLabel ?? 'Retry'}
        </Button>
      ) : null}
    </div>
  )
}

export function EmptyState(props: { children?: React.ReactNode }): React.ReactElement {
  return <div className="cw-empty-state">{props.children}</div>
}

export function Spinner(): React.ReactElement {
  return <DshStateDot state="ongoing" size={14} />
}

export function StyleSheet(props: { css: string }): React.ReactElement {
  return <style>{props.css}</style>
}

export const sharedCss = `
@keyframes cw-toast-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

.cw-scroll { scrollbar-width: thin; scrollbar-color: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 128, 0.28)) transparent; }
.cw-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
.cw-scroll::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l2, rgba(128, 128, 128, 0.28)); border-radius: 8px; }
.cw-scroll::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2, rgba(128, 128, 128, 0.4)); }

.cw-button-danger.cw-button-danger {
  --dsh-button-outline-color: var(--dsw-alias-state-error-primary, #e5484d);
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.cw-button-danger.cw-button-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08));
}

.cw-icon-button.cw-icon-button {
  width: 28px;
  min-width: 28px;
  padding: 0;
  flex: 0 0 auto;
  color: var(--dsw-alias-label-secondary);
}
.cw-icon-button.cw-icon-button:hover:not(:disabled),
.cw-icon-button.cw-icon-button.is-active {
  color: var(--dsw-alias-label-primary);
}

.cw-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.cw-field-label { font-weight: 500; }
.cw-field-hint {
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
}

.cw-text-input.cw-text-input {
  display: flex;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}
.cw-text-input.cw-text-input > input { width: 100%; }
.cw-text-input.cw-text-input.is-invalid { border-color: var(--dsw-alias-state-error-primary, #e5484d); }
.cw-text-input.cw-text-input.is-invalid:focus-within { border-color: var(--dsw-alias-state-error-primary, #e5484d); }

.cw-select.cw-select {
  display: flex;
  width: 100%;
  min-width: 0;
}
.cw-select-trigger.cw-select-trigger {
  width: 100%;
  min-width: 0;
  justify-content: space-between;
  gap: 10px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  text-align: left;
}
.cw-select-trigger.cw-select-trigger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.cw-select-trigger.cw-select-trigger-sm.cw-select-trigger-sm {
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
}
.cw-select-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-select-chevron { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-select-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
.cw-select-option-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cw-select-check { flex: none; color: var(--dsw-alias-label-primary); }

.cw-settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 16px 0;
  min-width: 0;
}
.cw-settings-row.is-bordered { border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.cw-settings-row.is-bordered:last-child { border-bottom: none; }
.cw-settings-row.is-compact { padding: 4px 0; }
.cw-settings-row-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
  padding-right: 24px;
}
.cw-settings-row-title {
  font-size: 14px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.cw-settings-row-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.cw-collapsible {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)));
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7));
  box-sizing: border-box;
  overflow: hidden;
}
.cw-collapsible.is-plain {
  border: none;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  background: transparent;
}
.cw-collapsible-header.cw-collapsible-header {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  height: auto;
  min-height: 44px;
  padding: 8px 12px;
  border-radius: 0;
  color: var(--dsw-alias-label-primary);
  text-align: left;
}
.cw-collapsible.is-plain .cw-collapsible-header.cw-collapsible-header {
  min-height: 36px;
  padding: 4px 0;
}
.cw-collapsible-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-secondary);
}
.cw-collapsible-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.cw-collapsible-title {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
}
.cw-collapsible-desc {
  font-size: 12px;
  line-height: 18px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
}
.cw-collapsible-chevron { flex: none; color: var(--dsw-alias-label-tertiary); }
.cw-collapsible-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 12px 12px;
}
.cw-collapsible.is-plain .cw-collapsible-body { padding: 0 0 4px; }
.cw-disclosure-desc { margin-left: 6px; font-size: 11px; color: var(--dsw-alias-label-caption); }
.cw-disclosure-content { padding: 4px 0 6px 22px; }

.cw-status-dot {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 10px;
  height: 10px;
}

.cw-error-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(229, 72, 77, 0.08));
  border: 0.5px solid var(--dsw-alias-state-error-primary, #e5484d);
  color: var(--dsw-alias-state-error-primary, #e5484d);
  border-radius: var(--dsw-radius-sm);
  padding: 6px 10px;
  font-size: 12px;
  line-height: 18px;
}
.cw-error-banner-message { flex: 1; min-width: 0; }
.cw-error-banner-retry.cw-error-banner-retry {
  --dsh-button-outline-color: var(--dsw-alias-state-error-primary, #e5484d);
  color: var(--dsw-alias-state-error-primary, #e5484d);
}

.cw-empty-state {
  padding: 24px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.6;
}

.cw-nav-row.cw-nav-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  height: auto;
  min-height: 36px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 22px;
  text-align: left;
}
.cw-nav-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: 0 0 18px;
  color: var(--dsw-alias-label-secondary);
}
.cw-nav-row.cw-nav-row:hover:not(:disabled) {
  background: var(--dsw-specific-sidebar-nav-item-hover, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08)));
}
.cw-nav-row.cw-nav-row.is-active.is-active {
  background: var(--dsw-specific-sidebar-nav-item-active, var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)));
}

.cw-mention-option.cw-mention-option {
  justify-content: flex-start;
  width: 100%;
  height: auto;
  padding: 4px 6px;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
  text-align: left;
}

.cw-card {
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #f2f4f7));
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22)));
  border-radius: var(--dsw-radius-md);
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

.cw-right-drawer {
  width: 320px;
  flex: 0 0 320px;
  border-left: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.cw-right-drawer-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  flex: 0 0 auto;
}
.cw-right-drawer-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.cw-right-drawer-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
}

.cw-tag-gap.cw-tag-gap { gap: 4px; }
.cw-attachment-remove.cw-attachment-remove {
  width: 18px;
  min-width: 18px;
  height: 18px;
  padding: 0;
  border-radius: 999px;
}
`
