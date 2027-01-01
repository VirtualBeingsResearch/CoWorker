export type HostedServiceMode = 'static' | 'managed' | 'external'
export type HostedServiceAccess = 'public' | 'authenticated' | 'admin' | 'local_only'
export type RestartPolicy = 'on-failure' | 'always' | 'never'
export type HostedServiceStatus = 'stopped' | 'starting' | 'running' | 'failed'

export interface HostedServiceSpec {
  readonly slug: string
  readonly name: string
  readonly mode: HostedServiceMode
  readonly access: HostedServiceAccess
  readonly enabled: boolean
  readonly stripPrefix: boolean
  readonly expiresAt?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly staticConfig?: {
    readonly rootDir: string
    readonly indexFile?: string
    readonly spaFallback?: boolean
  }
  readonly managedConfig?: {
    readonly command: string
    readonly cwd: string
    readonly env?: Readonly<Record<string, string>>
    readonly preferredPort?: number
    readonly healthPath?: string
    readonly startupTimeoutMs?: number
    readonly restartPolicy?: RestartPolicy
    readonly autoStart?: boolean
  }
  readonly externalConfig?: {
    readonly targetUrl: string
  }
}

export interface HostedServiceSnapshot {
  readonly spec: HostedServiceSpec
  readonly status: HostedServiceStatus
  readonly port: number | null
  readonly pid: number | null
  readonly restartCount: number
  readonly startedAt: string | null
  readonly error: string | null
}

export interface ServiceHostConfig {
  appsDomain?: string
  subdomainPrefix?: string
  enableLocalhostSubdomains?: boolean
  allowSubpathFallback?: boolean
  allowPublicExposure?: boolean
  subpathOriginPolicy?: 'sandbox' | 'trusted'
  defaultAccess?: HostedServiceAccess
  maxServices?: number
  maxRunningProcesses?: number
  portRangeStart?: number
  portRangeEnd?: number
  allowedUpstreamHosts?: string[]
}
