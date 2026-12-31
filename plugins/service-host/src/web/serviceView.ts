export type ServiceStatusTone = 'neutral' | 'success' | 'warning' | 'danger' | 'muted'

export type ServiceMode = 'static' | 'managed' | 'external'
export type ServiceAccess = 'public' | 'authenticated' | 'admin' | 'local_only'
export type ServiceStatus = 'stopped' | 'starting' | 'running' | 'failed'
export type EffectiveStatus = ServiceStatus | 'disabled'
export type StatusFilter = 'all' | 'running' | 'stopped' | 'failed'
export type ModeFilter = 'all' | ServiceMode
export type LogStream = 'all' | 'stdout' | 'stderr'

export interface ServiceSpec {
  readonly slug: string
  readonly name: string
  readonly mode: ServiceMode
  readonly access: ServiceAccess
  readonly enabled: boolean
  readonly stripPrefix?: boolean
  readonly expiresAt?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly staticConfig?: {
    readonly rootDir: string
    readonly indexFile?: string
    readonly spaFallback?: boolean
  }
  readonly managedConfig?: {
    readonly command: string
    readonly cwd: string
    readonly preferredPort?: number
    readonly restartPolicy?: string
    readonly autoStart?: boolean
  }
  readonly externalConfig?: {
    readonly targetUrl: string
  }
}

export interface ServiceItem {
  readonly spec: ServiceSpec
  readonly status: ServiceStatus
  readonly port: number | null
  readonly pid: number | null
  readonly restartCount?: number
  readonly startedAt?: string | null
  readonly error: string | null
  readonly urls: string[]
}

export interface OverviewConfig {
  readonly [key: string]: unknown
  readonly defaultAccess?: string
  readonly allowPublicExposure?: boolean
  readonly subpathOriginPolicy?: string
  readonly allowSubpathFallback?: boolean
  readonly enableLocalhostSubdomains?: boolean
  readonly appsDomain?: string
  readonly maxServices?: number
  readonly maxRunningProcesses?: number
  readonly portRangeStart?: number
  readonly portRangeEnd?: number
}

export interface Overview {
  readonly config: OverviewConfig
  readonly services: ServiceItem[]
  readonly runningProcesses: number
}

export interface LogEntry {
  readonly ts: string
  readonly stream: string
  readonly line: string
}

export interface CreateDraft {
  readonly slug: string
  readonly name: string
  readonly mode: 'static' | 'external'
  readonly access: string
  readonly rootDir: string
  readonly targetUrl: string
}

export type CreateErrorCode =
  | 'slug_required'
  | 'slug_invalid'
  | 'slug_reserved'
  | 'slug_duplicate'
  | 'name_required'
  | 'target_required'
  | 'target_invalid'

export type CreateFieldErrors = Partial<Record<'slug' | 'name' | 'targetUrl', CreateErrorCode>>

export const ACCESS_VALUES: readonly ServiceAccess[] = [
  'authenticated',
  'admin',
  'local_only',
  'public',
]

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u
const RESERVED_SLUGS = new Set(['admin', 'api', 'assets', 'apps', 'health', 'status', 'www'])

export function normalizeSlug(value: string): string {
  return value.trim().toLowerCase()
}

export function defaultCreateDraft(config?: OverviewConfig): CreateDraft {
  const preferred = config?.defaultAccess
  const access =
    preferred && ACCESS_VALUES.includes(preferred as ServiceAccess) ? preferred : 'authenticated'
  const safeAccess =
    access === 'public' && config?.allowPublicExposure !== true ? 'authenticated' : access
  return {
    slug: '',
    name: '',
    mode: 'static',
    access: safeAccess,
    rootDir: '',
    targetUrl: '',
  }
}

export function isExternalTargetShape(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return (
      url.protocol === 'http:' &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    )
  } catch {
    return false
  }
}

export function validateCreateDraft(
  draft: CreateDraft,
  existingSlugs: readonly string[],
): CreateFieldErrors {
  const errors: CreateFieldErrors = {}
  const slug = normalizeSlug(draft.slug)
  if (!slug) errors.slug = 'slug_required'
  else if (!SLUG_PATTERN.test(slug)) errors.slug = 'slug_invalid'
  else if (RESERVED_SLUGS.has(slug)) errors.slug = 'slug_reserved'
  else if (existingSlugs.includes(slug)) errors.slug = 'slug_duplicate'

  if (!draft.name.trim()) errors.name = 'name_required'
  if (draft.mode === 'external') {
    if (!draft.targetUrl.trim()) errors.targetUrl = 'target_required'
    else if (!isExternalTargetShape(draft.targetUrl)) errors.targetUrl = 'target_invalid'
  }
  return errors
}

export function isExpired(service: ServiceItem, now = Date.now()): boolean {
  return Boolean(service.spec.expiresAt && Date.parse(service.spec.expiresAt) <= now)
}

export function effectiveStatus(service: ServiceItem, now = Date.now()): EffectiveStatus {
  if (!service.spec.enabled || isExpired(service, now)) return 'disabled'
  return service.status
}

export function statusTone(status: EffectiveStatus): ServiceStatusTone {
  switch (status) {
    case 'running':
      return 'success'
    case 'starting':
      return 'warning'
    case 'failed':
      return 'danger'
    case 'disabled':
      return 'muted'
    default:
      return 'neutral'
  }
}

export function matchesStatusFilter(status: EffectiveStatus, filter: StatusFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'running') return status === 'running' || status === 'starting'
  if (filter === 'stopped') return status === 'stopped' || status === 'disabled'
  return status === filter
}

export function filterServices(
  services: readonly ServiceItem[],
  options: { readonly query: string; readonly status: StatusFilter; readonly mode: ModeFilter },
  now = Date.now(),
): ServiceItem[] {
  const needle = options.query.trim().toLocaleLowerCase()
  return services.filter((service) => {
    if (!matchesStatusFilter(effectiveStatus(service, now), options.status)) return false
    if (options.mode !== 'all' && service.spec.mode !== options.mode) return false
    if (!needle) return true
    const haystack = [
      service.spec.name,
      service.spec.slug,
      service.spec.externalConfig?.targetUrl ?? '',
      service.spec.staticConfig?.rootDir ?? '',
      service.spec.managedConfig?.command ?? '',
      ...service.urls,
    ]
      .join('\n')
      .toLocaleLowerCase()
    return haystack.includes(needle)
  })
}

export function isServiceReachable(service: ServiceItem, now = Date.now()): boolean {
  return (
    service.spec.enabled &&
    !isExpired(service, now) &&
    service.status !== 'failed' &&
    service.status !== 'stopped'
  )
}

export function urlKind(url: string): 'domain' | 'localhost' | 'subpath' | 'other' {
  try {
    const parsed = new URL(url)
    if (parsed.pathname.startsWith('/apps/')) return 'subpath'
    if (parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost')) {
      return 'localhost'
    }
    return 'domain'
  } catch {
    return 'other'
  }
}

export function serviceSource(service: ServiceItem): { labelKey: string; value: string } | null {
  const { spec } = service
  if (spec.mode === 'static' && spec.staticConfig?.rootDir) {
    return { labelKey: 'service.source.root', value: spec.staticConfig.rootDir }
  }
  if (spec.mode === 'external' && spec.externalConfig?.targetUrl) {
    return { labelKey: 'service.source.target', value: spec.externalConfig.targetUrl }
  }
  if (spec.mode === 'managed' && spec.managedConfig?.command) {
    return { labelKey: 'service.source.command', value: spec.managedConfig.command }
  }
  return null
}

export function formatLogEntries(entries: readonly LogEntry[]): string {
  return entries.map((entry) => `${entry.ts} ${entry.stream} ${entry.line}`).join('\n')
}

export function formatLogTime(ts: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})/u.exec(ts)
  return match?.[1] ?? ts
}
