import { createRequire } from 'node:module'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { access, realpath } from 'node:fs/promises'
import path from 'node:path'
import * as net from 'node:net'
import { tr, PROMPT_INSTRUCTIONS_EXTENSION_POINT } from '@coworker/core'
import {
  TOOL_SERVICE,
  type ScopedToolBundle,
  type Tool,
  type ToolExecuteOutput,
} from '@coworker/core'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  ADMIN_HTTP_SERVICE,
  HOST_HTTP_SERVICE,
  HOST_UPGRADE_SERVICE,
  NODE_HOST_ENV_SERVICE,
  PUBLIC_HTTP_SERVICE,
  SERVER_RUNTIME_INFO_SERVICE,
  UPGRADE_ROUTE_SERVICE,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
  type PluginHostHttpRoute,
  type PluginHostUpgradeRoute,
} from '@coworker/server-contracts'
import type { CommunicationTokenRegistry } from '@coworker/core'
import { ServiceAuthenticator } from './auth.js'
import { proxyHttp, resolveTarget, ServiceConnections, sanitizeServiceCookie } from './proxy.js'
import { ServiceSupervisor, serviceCwdIsAllowed } from './supervisor.js'
import { HostedServiceStore, validateSlug } from './store.js'
import type {
  HostedServiceAccess,
  HostedServiceMode,
  HostedServiceSpec,
  ServiceHostConfig,
} from './types.js'
import { serveStatic } from './staticServer.js'

export const SERVICE_HOST_PLUGIN_ID = 'builtin:service-host'
export const HOSTED_SERVICE_TOOL_NAME = 'hosted_service'

const require = createRequire(import.meta.url)

function serviceHostPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

export interface ServiceHostPluginOptions {
  readonly tokens: CommunicationTokenRegistry
  readonly adminToken: () => string
  readonly serverPort: number
  readonly version?: string
}

const defaults: Required<ServiceHostConfig> = {
  appsDomain: '',
  subdomainPrefix: '',
  enableLocalhostSubdomains: true,
  allowSubpathFallback: true,
  allowPublicExposure: false,
  subpathOriginPolicy: 'sandbox',
  defaultAccess: 'authenticated',
  maxServices: 20,
  maxRunningProcesses: 5,
  portRangeStart: 19100,
  portRangeEnd: 19999,
  allowedUpstreamHosts: [],
}

const configSchema: PluginConfigSchema<ServiceHostConfig> = {
  validate(raw) {
    if (raw === undefined || raw === null) return { ok: true, value: {} }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: tr('service_host.config.object_required') }
    }
    const value = raw as Record<string, unknown>
    for (const key of [
      'enableLocalhostSubdomains',
      'allowSubpathFallback',
      'allowPublicExposure',
    ]) {
      if (value[key] !== undefined && typeof value[key] !== 'boolean')
        return { ok: false, reason: tr('service_host.error.invalid_service') }
    }
    for (const [key, min, max] of [
      ['maxServices', 1, 200],
      ['maxRunningProcesses', 0, 50],
    ] as const) {
      if (
        value[key] !== undefined &&
        (typeof value[key] !== 'number' ||
          !Number.isInteger(value[key]) ||
          value[key] < min ||
          value[key] > max)
      )
        return { ok: false, reason: tr('service_host.error.invalid_service') }
    }
    if (
      value['subdomainPrefix'] !== undefined &&
      (typeof value['subdomainPrefix'] !== 'string' ||
        !/^(?:[a-z0-9][a-z0-9-]{0,30})?$/u.test(value['subdomainPrefix']))
    )
      return { ok: false, reason: tr('service_host.config.invalid_domain') }
    if (
      value['subpathOriginPolicy'] !== undefined &&
      !['sandbox', 'trusted'].includes(String(value['subpathOriginPolicy']))
    )
      return { ok: false, reason: tr('service_host.error.invalid_service') }
    const start = value['portRangeStart'] ?? defaults.portRangeStart
    const end = value['portRangeEnd'] ?? defaults.portRangeEnd
    if (
      typeof start !== 'number' ||
      !Number.isInteger(start) ||
      typeof end !== 'number' ||
      !Number.isInteger(end) ||
      start < 1024 ||
      end > 65535 ||
      start > end
    ) {
      return { ok: false, reason: tr('service_host.config.invalid_port_range') }
    }
    if (
      value['defaultAccess'] !== undefined &&
      !['public', 'authenticated', 'admin', 'local_only'].includes(String(value['defaultAccess']))
    ) {
      return { ok: false, reason: tr('service_host.config.invalid_default_access') }
    }
    if (
      value['appsDomain'] !== undefined &&
      (typeof value['appsDomain'] !== 'string' ||
        (value['appsDomain'] !== '' &&
          !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(
            value['appsDomain'],
          )))
    ) {
      return { ok: false, reason: tr('service_host.config.invalid_domain') }
    }
    if (
      value['allowedUpstreamHosts'] !== undefined &&
      (!Array.isArray(value['allowedUpstreamHosts']) ||
        value['allowedUpstreamHosts'].some((host) => typeof host !== 'string'))
    ) {
      return { ok: false, reason: tr('service_host.config.invalid_upstream_hosts') }
    }
    return {
      ok: true,
      value: { ...value, portRangeStart: start, portRangeEnd: end } as ServiceHostConfig,
    }
  },
}

export function settingsContribution() {
  return {
    id: 'settings',
    surface: 'admin' as const,
    declarativeConfig: {
      binding: { mode: 'plugin_config' as const, pluginId: SERVICE_HOST_PLUGIN_ID },
      settingsGroup: 'network' as const,
      navId: 'service-host-config',
      titleKey: 'service_host.settings.title',
      descriptionKey: 'service_host.settings.description',
      order: 90,
      cards: [
        {
          id: 'routing',
          titleKey: 'service_host.settings.routing.title',
          descriptionKey: 'service_host.settings.routing.description',
          fields: [
            {
              key: 'appsDomain',
              type: 'string',
              defaultValue: '',
              labelKey: 'service_host.settings.apps_domain',
              hintKey: 'service_host.settings.apps_domain_hint',
              placeholderKey: 'service_host.settings.apps_domain_placeholder',
              hotReload: true,
            },
            {
              key: 'subdomainPrefix',
              type: 'string',
              defaultValue: '',
              labelKey: 'service_host.settings.subdomain_prefix',
              hintKey: 'service_host.settings.subdomain_prefix_hint',
              hotReload: true,
            },
            {
              key: 'enableLocalhostSubdomains',
              type: 'boolean',
              defaultValue: true,
              labelKey: 'service_host.settings.localhost',
              hintKey: 'service_host.settings.localhost_hint',
              hotReload: true,
            },
            {
              key: 'allowSubpathFallback',
              type: 'boolean',
              defaultValue: true,
              labelKey: 'service_host.settings.subpath',
              hintKey: 'service_host.settings.subpath_hint',
              hotReload: true,
            },
          ],
        },
        {
          id: 'accessSecurity',
          titleKey: 'service_host.settings.access.title',
          descriptionKey: 'service_host.settings.access.description',
          fields: [
            {
              key: 'allowPublicExposure',
              type: 'boolean',
              defaultValue: false,
              labelKey: 'service_host.settings.public',
              hintKey: 'service_host.settings.public_hint',
              hotReload: true,
            },
            {
              key: 'defaultAccess',
              type: 'select',
              defaultValue: 'authenticated',
              labelKey: 'service_host.settings.default_access',
              hintKey: 'service_host.settings.default_access_hint',
              options: ['authenticated', 'admin', 'local_only', 'public'].map((value) => ({
                value,
                labelKey: `service_host.settings.access_${value}`,
              })),
              hotReload: true,
            },
            {
              key: 'allowedUpstreamHosts',
              type: 'string_list',
              defaultValue: [],
              labelKey: 'service_host.settings.upstream_hosts',
              hintKey: 'service_host.settings.upstream_hosts_hint',
              placeholderKey: 'service_host.settings.upstream_hosts_placeholder',
              hotReload: true,
            },
            {
              key: 'subpathOriginPolicy',
              type: 'select',
              defaultValue: 'sandbox',
              labelKey: 'service_host.settings.origin_policy',
              hintKey: 'service_host.settings.origin_warning',
              options: ['sandbox', 'trusted'].map((value) => ({
                value,
                labelKey: `service_host.settings.origin_${value}`,
              })),
              hotReload: true,
            },
          ],
        },
        {
          id: 'limits',
          titleKey: 'service_host.settings.limits.title',
          descriptionKey: 'service_host.settings.limits.description',
          fields: [
            {
              key: 'maxServices',
              type: 'integer',
              defaultValue: 20,
              labelKey: 'service_host.settings.max_services',
              hintKey: 'service_host.settings.max_services_hint',
              min: 1,
              max: 200,
              hotReload: true,
            },
            {
              key: 'maxRunningProcesses',
              type: 'integer',
              defaultValue: 5,
              labelKey: 'service_host.settings.max_processes',
              hintKey: 'service_host.settings.max_processes_hint',
              min: 0,
              max: 50,
              hotReload: true,
            },
            {
              key: 'portRangeStart',
              type: 'integer',
              defaultValue: 19100,
              labelKey: 'service_host.settings.port_start',
              hintKey: 'service_host.settings.port_range_hint',
              min: 1024,
              max: 65535,
              hotReload: true,
            },
            {
              key: 'portRangeEnd',
              type: 'integer',
              defaultValue: 19999,
              labelKey: 'service_host.settings.port_end',
              hintKey: 'service_host.settings.port_range_hint',
              min: 1024,
              max: 65535,
              hotReload: true,
            },
          ],
        },
      ],
    },
    locales: {
      'zh-CN': {
        'service_host.settings.title': '托管参数配置',
        'service_host.settings.description':
          '配置托管服务的域名路由、访问安全与进程资源上限；保存后立即生效。',
        'service_host.settings.routing.title': '域名与子路径路由',
        'service_host.settings.routing.description':
          '配置外部访问域名、localhost 子域名与 /apps 子路径回退。服务管理列表见左侧“服务管理”。',
        'service_host.settings.apps_domain': '托管服务域名后缀',
        'service_host.settings.apps_domain_hint':
          '填写泛域名根后缀（如 apps.example.com），系统会为每个服务生成 <标识>.<域名> 的 HTTPS 地址；需自行配置泛域名 DNS 与证书。留空则不启用独立域名地址。',
        'service_host.settings.apps_domain_placeholder': 'apps.example.com',
        'service_host.settings.subdomain_prefix': '子域名前缀',
        'service_host.settings.subdomain_prefix_hint':
          '可选，添加在独立域名最左侧的小写字母/数字前缀，例如设置为 dev- 后标识 demo 对应 dev-demo.apps.example.com。',
        'service_host.settings.localhost': '启用 localhost 子域名',
        'service_host.settings.localhost_hint':
          '在本机通过 http://<标识>.localhost:<端口> 访问，绕过部分浏览器对裸子路径的安全限制。',
        'service_host.settings.subpath': '启用 /apps 子路径回退',
        'service_host.settings.subpath_hint':
          '通过 http://127.0.0.1:<端口>/apps/<标识>/ 访问，适合临时隧道或无法配置泛域名的环境。',
        'service_host.settings.access.title': '访问安全与上游白名单',
        'service_host.settings.access.description':
          '公网匿名访问默认关闭，需由管理员显式开启；外部服务代理仅允许访问白名单内的本机上游。',
        'service_host.settings.public': '允许匿名公开访问',
        'service_host.settings.public_hint':
          '关闭时，任何服务都无法切换为“匿名公开”级别；开启后请谨慎为公开页面选择该级别。',
        'service_host.settings.default_access': '新服务默认访问级别',
        'service_host.settings.default_access_hint': '新建服务时预选的基础访问控制级别。',
        'service_host.settings.upstream_hosts': '允许代理的上游主机名',
        'service_host.settings.upstream_hosts_hint':
          '除 localhost、127.0.0.1、::1 外，允许外部服务代理连接的主机名列表；不支持通配符，每行一个。',
        'service_host.settings.upstream_hosts_placeholder': 'host.docker.internal',
        'service_host.settings.origin_policy': '子路径源隔离策略',
        'service_host.settings.origin_warning':
          'sandbox 通过独立端口/子域隔离来源；trusted 允许 /apps 下的托管页面访问管理端同源资源与 Cookie，仅可用于完全可信的代码。',
        'service_host.settings.origin_sandbox': '隔离（sandbox）',
        'service_host.settings.origin_trusted': '完全信任（trusted，高风险）',
        'service_host.settings.access_authenticated': '通信令牌',
        'service_host.settings.access_admin': '管理员',
        'service_host.settings.access_local_only': '仅本机',
        'service_host.settings.access_public': '匿名公开',
        'service_host.settings.limits.title': '资源限制与端口范围',
        'service_host.settings.limits.description':
          '限制托管服务总数和并发运行的受管进程数量，避免耗尽本机资源。',
        'service_host.settings.max_services': '最大服务数量',
        'service_host.settings.max_services_hint': '允许登记的服务总数（1–200）。',
        'service_host.settings.max_processes': '最大运行进程数',
        'service_host.settings.max_processes_hint':
          '同时运行的受管后台进程上限（0–50），设为 0 可禁止启动受管进程。',
        'service_host.settings.port_start': '端口范围起始值',
        'service_host.settings.port_range_hint':
          '受管进程分配端口的范围（1024–65535），起始值须小于等于结束值。',
        'service_host.settings.port_end': '端口范围结束值',
      },
      en: {
        'service_host.settings.title': 'Hosting settings',
        'service_host.settings.description':
          'Configure domain routing, access security, and process limits for hosted services. Changes apply immediately when saved.',
        'service_host.settings.routing.title': 'Domain and subpath routing',
        'service_host.settings.routing.description':
          'Configure external domains, localhost subdomains, and the /apps subpath fallback. Use “Service management” in the sidebar to manage services.',
        'service_host.settings.apps_domain': 'Hosted service domain suffix',
        'service_host.settings.apps_domain_hint':
          'A wildcard-capable domain suffix (such as apps.example.com) used to build https://<slug>.<domain> URLs. Wildcard DNS and TLS must be configured separately. Leave blank to disable domain URLs.',
        'service_host.settings.apps_domain_placeholder': 'apps.example.com',
        'service_host.settings.subdomain_prefix': 'Subdomain prefix',
        'service_host.settings.subdomain_prefix_hint':
          'Optional lowercase prefix prepended to slugs on the hosted domain, e.g. dev- turns demo into dev-demo.apps.example.com.',
        'service_host.settings.localhost': 'Enable localhost subdomains',
        'service_host.settings.localhost_hint':
          'Serve at http://<slug>.localhost:<port> for better browser origin isolation on local development.',
        'service_host.settings.subpath': 'Enable /apps path fallback',
        'service_host.settings.subpath_hint':
          'Serve at http://127.0.0.1:<port>/apps/<slug>/, useful behind quick tunnels or when wildcard domains are unavailable.',
        'service_host.settings.access.title': 'Access security and upstream allowlist',
        'service_host.settings.access.description':
          'Anonymous public access stays off until an administrator enables it. External service proxies only connect to loopback or allowlisted upstreams.',
        'service_host.settings.public': 'Allow anonymous public access',
        'service_host.settings.public_hint':
          'While disabled, no service can switch to Public. Enable only when you intend to host unauthenticated pages.',
        'service_host.settings.default_access': 'Default access for new services',
        'service_host.settings.default_access_hint':
          'Preselected access level when adding a new service.',
        'service_host.settings.upstream_hosts': 'Allowed upstream hostnames',
        'service_host.settings.upstream_hosts_hint':
          'Hostnames external service proxies may reach besides localhost, 127.0.0.1, and ::1. Exact hostnames only, no wildcards.',
        'service_host.settings.upstream_hosts_placeholder': 'host.docker.internal',
        'service_host.settings.origin_policy': 'Subpath origin policy',
        'service_host.settings.origin_warning':
          'sandbox isolates origins across ports/subdomains; trusted lets /apps pages access same-origin admin resources and cookies. Use trusted only for fully trusted code.',
        'service_host.settings.origin_sandbox': 'Isolated (sandbox)',
        'service_host.settings.origin_trusted': 'Fully trusted (trusted, high risk)',
        'service_host.settings.access_authenticated': 'Communication token',
        'service_host.settings.access_admin': 'Administrator',
        'service_host.settings.access_local_only': 'Local only',
        'service_host.settings.access_public': 'Anonymous public',
        'service_host.settings.limits.title': 'Resource limits and port range',
        'service_host.settings.limits.description':
          'Cap total hosted services and concurrently running managed processes to protect host resources.',
        'service_host.settings.max_services': 'Maximum services',
        'service_host.settings.max_services_hint': 'Total registered services allowed (1–200).',
        'service_host.settings.max_processes': 'Maximum running processes',
        'service_host.settings.max_processes_hint':
          'Maximum concurrently running managed background processes (0–50). Set to 0 to prevent starting managed processes.',
        'service_host.settings.port_start': 'First port in range',
        'service_host.settings.port_range_hint':
          'Port range allocated to managed processes (1024–65535). Start must be less than or equal to end.',
        'service_host.settings.port_end': 'Last port in range',
      },
    },
  } as const
}

function safeSubpath(pathname: string, slug: string): string {
  const base = `/apps/${slug}`
  if (pathname === base || pathname === `${base}/`) return '/'
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : '/'
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
}

function validateExternalTarget(
  target: string,
  config: ServiceHostConfig,
  serverPort: number,
): URL {
  const url = new URL(target)
  if (
    url.protocol !== 'http:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(tr('service_host.error.invalid_external_url'))
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  const allowed =
    isLoopbackHost(host) ||
    (config.allowedUpstreamHosts ?? []).some((item) => item.toLowerCase() === host)
  if (!allowed || Number(url.port || 80) === serverPort) {
    throw new Error(tr('service_host.error.external_target_denied'))
  }
  return url
}

function serviceAvailable(spec: HostedServiceSpec | null): spec is HostedServiceSpec {
  return Boolean(spec?.enabled && (!spec.expiresAt || Date.parse(spec.expiresAt) > Date.now()))
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function createServiceOperations(
  store: HostedServiceStore,
  supervisor: ServiceSupervisor,
  config: () => ServiceHostConfig,
  roots: readonly string[],
  serverPort: number,
  resolveUrls: (slug: string, port: number | null) => string[],
  connections: ServiceConnections,
) {
  const output = (value: unknown) => JSON.stringify(value, null, 2)
  const deploy = (rawArgs: Record<string, unknown>): Promise<ToolExecuteOutput> =>
    store.exclusive(async () => {
      const normalized = { ...rawArgs }
      for (const [camel, snake] of Object.entries({
        rootDir: 'root_dir',
        spaFallback: 'spa_fallback',
        healthPath: 'health_path',
        restartPolicy: 'restart_policy',
        autoStart: 'auto_start',
        startupTimeoutMs: 'startup_timeout_ms',
        preferredPort: 'preferred_port',
        targetUrl: 'target_url',
        stripPrefix: 'strip_prefix',
        ttlSeconds: 'ttl_seconds',
      })) {
        if (normalized[snake] === undefined && normalized[camel] !== undefined)
          normalized[snake] = normalized[camel]
      }
      const args = normalized
      const slug = String(args['slug'] ?? '')
        .trim()
        .toLowerCase()
      validateSlug(slug)
      const currentConfig = { ...defaults, ...config() }
      const prior = store.get(slug)
      if (!prior && store.list().length >= currentConfig.maxServices)
        throw new Error(tr('service_host.error.service_limit'))
      const mode = String(args['mode']) as HostedServiceMode
      const access = String(args['access'] ?? currentConfig.defaultAccess) as HostedServiceAccess
      if (
        !['static', 'managed', 'external'].includes(mode) ||
        !['public', 'authenticated', 'admin', 'local_only'].includes(access)
      ) {
        throw new Error(tr('service_host.error.invalid_service'))
      }
      if (access === 'public' && !currentConfig.allowPublicExposure)
        throw new Error(tr('service_host.error.public_disabled'))
      const ttl = args['ttl_seconds'] ?? args['ttlSeconds']
      if (
        ttl !== undefined &&
        (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > 31536000)
      )
        throw new Error(tr('service_host.error.invalid_service'))
      const base = {
        slug,
        name: String(args['name'] ?? '').trim(),
        mode,
        access,
        enabled: true,
        stripPrefix: args['strip_prefix'] !== false,
        ...(typeof ttl === 'number'
          ? { expiresAt: new Date(Date.now() + ttl * 1000).toISOString() }
          : {}),
      }
      if (!base.name) throw new Error(tr('service_host.error.invalid_service'))
      let input: Omit<HostedServiceSpec, 'createdAt' | 'updatedAt'>
      if (mode === 'static') {
        const rootInput = String(args['root_dir'] ?? path.join(roots[1]!, slug))
        const absolute = path.resolve(roots[0]!, rootInput)
        const real = await realpath(absolute)
        if (!serviceCwdIsAllowed(real, roots)) throw new Error(tr('service_host.error.path_denied'))
        await accessPath(real)
        input = {
          ...base,
          staticConfig: { rootDir: real, spaFallback: args['spa_fallback'] !== false },
        }
      } else if (mode === 'managed') {
        const command = String(args['command'] ?? '').trim()
        const cwd = path.resolve(
          roots[0]!,
          String(args['cwd'] ?? path.join(roots[0]!, 'services', slug)),
        )
        const real = await realpath(cwd)
        if (!command || !serviceCwdIsAllowed(real, roots))
          throw new Error(tr('service_host.error.path_denied'))
        if (
          !(prior?.mode === 'managed' && supervisor.snapshot(prior).status === 'running') &&
          store
            .list()
            .filter(
              (item) => item.mode === 'managed' && supervisor.snapshot(item).status === 'running',
            ).length >= currentConfig.maxRunningProcesses
        ) {
          throw new Error(tr('service_host.error.process_limit'))
        }
        if (
          (args['health_path'] !== undefined &&
            (typeof args['health_path'] !== 'string' ||
              !/^\/(?!\/)[^\r\n]*$/u.test(args['health_path']))) ||
          (args['startup_timeout_ms'] !== undefined &&
            (typeof args['startup_timeout_ms'] !== 'number' ||
              !Number.isInteger(args['startup_timeout_ms']) ||
              args['startup_timeout_ms'] < 1000 ||
              args['startup_timeout_ms'] > 120000)) ||
          (args['restart_policy'] !== undefined &&
            !['always', 'on-failure', 'never'].includes(String(args['restart_policy'])))
        )
          throw new Error(tr('service_host.error.invalid_service'))
        const env = (args['env'] && typeof args['env'] === 'object' ? args['env'] : {}) as Record<
          string,
          string
        >
        input = {
          ...base,
          managedConfig: {
            command,
            cwd: real,
            env,
            healthPath: typeof args['health_path'] === 'string' ? args['health_path'] : undefined,
            restartPolicy: (args['restart_policy'] ?? 'on-failure') as
              'always' | 'on-failure' | 'never',
            autoStart: args['auto_start'] !== false,
            startupTimeoutMs:
              typeof args['startup_timeout_ms'] === 'number' ? args['startup_timeout_ms'] : 15000,
            ...(typeof args['preferred_port'] === 'number'
              ? { preferredPort: args['preferred_port'] }
              : {}),
          },
        }
      } else {
        const target = validateExternalTarget(
          String(args['target_url'] ?? ''),
          currentConfig,
          serverPort,
        )
        input = { ...base, externalConfig: { targetUrl: target.toString() } }
      }
      connections.close(slug)
      if (prior) await supervisor.stop(slug)
      const spec = await store.put(input)
      if (spec.mode === 'managed') {
        try {
          await supervisor.start(spec)
        } catch (error) {
          return {
            content: output({
              ...supervisor.snapshot(spec),
              error: error instanceof Error ? error.message : String(error),
              logs: supervisor.logs(slug, 40),
            }),
            is_error: true,
          }
        }
      }
      const snapshot = supervisor.snapshot(spec)
      return output({ ...snapshot, urls: resolveUrls(slug, snapshot.port) })
    })
  const control = (args: Record<string, unknown>): Promise<string> =>
    store.exclusive(async () => {
      const slug = String(args['slug'] ?? '')
      const spec = store.get(slug)
      if (!spec) throw new Error(tr('service_host.error.not_found'))
      const action = String(args['action'])
      connections.close(slug)
      if (action === 'stop') {
        await store.put({ ...spec, enabled: false })
        await supervisor.stop(slug)
      } else if (action === 'start' || action === 'restart') {
        if (action === 'restart') await supervisor.stop(slug)
        const configNow = { ...defaults, ...config() }
        const runningCount = store
          .list()
          .filter(
            (item) => item.mode === 'managed' && supervisor.snapshot(item).status === 'running',
          ).length
        if (
          spec.mode === 'managed' &&
          runningCount >= configNow.maxRunningProcesses &&
          supervisor.snapshot(spec).status !== 'running'
        )
          throw new Error(tr('service_host.error.process_limit'))
        const updated = await store.put({ ...spec, enabled: true })
        if (updated.mode === 'managed') await supervisor.start(updated)
      } else if (action === 'set_access') {
        const access = String(args['access']) as HostedServiceAccess
        if (!['public', 'authenticated', 'admin', 'local_only'].includes(access))
          throw new Error(tr('service_host.error.invalid_service'))
        if (access === 'public' && !config().allowPublicExposure)
          throw new Error(tr('service_host.error.public_disabled'))
        await store.put({ ...spec, access })
      } else if (action === 'delete') {
        await supervisor.stop(slug)
        await store.delete(slug)
        return output({ deleted: true, slug })
      } else throw new Error(tr('service_host.error.invalid_action'))
      const updated = store.get(slug) ?? spec
      return output({
        ...supervisor.snapshot(updated),
        urls: resolveUrls(slug, supervisor.snapshot(updated).port),
      })
    })
  const list = async (args: Record<string, unknown>): Promise<string> => {
    return output(
      store
        .list()
        .filter(
          (spec) =>
            (!args['mode'] || spec.mode === args['mode']) &&
            (!args['status'] || supervisor.snapshot(spec).status === args['status']),
        )
        .map((spec) => ({
          ...supervisor.snapshot(spec),
          urls: resolveUrls(spec.slug, supervisor.snapshot(spec).port),
        })),
    )
  }
  const logs = async (args: Record<string, unknown>): Promise<string> => {
    const slug = String(args['slug'] ?? '')
    if (!store.get(slug)) throw new Error(tr('service_host.error.not_found'))
    const tail = Math.max(1, Math.min(500, Number(args['tail'] ?? 100)))
    return output(
      supervisor.logs(slug, tail, (args['stream'] as 'all' | 'stdout' | 'stderr') ?? 'all'),
    )
  }
  return { deploy, control, list, logs }
}

export function toolBundle(
  store: HostedServiceStore,
  supervisor: ServiceSupervisor,
  config: () => ServiceHostConfig,
  roots: readonly string[],
  serverPort: number,
  resolveUrls: (slug: string, port: number | null) => string[],
  connections: ServiceConnections,
): ScopedToolBundle {
  const ops = createServiceOperations(
    store,
    supervisor,
    config,
    roots,
    serverPort,
    resolveUrls,
    connections,
  )
  const hostedService: Tool = {
    definition: {
      name: HOSTED_SERVICE_TOOL_NAME,
      activityKind: 'explore',
      description: tr('tool_schema.description.hosted_service'),
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['deploy', 'list', 'logs', 'start', 'stop', 'restart', 'delete', 'set_access'],
          },
          slug: { type: 'string' },
          name: { type: 'string' },
          mode: { type: 'string', enum: ['static', 'managed', 'external'] },
          access: { type: 'string', enum: ['public', 'authenticated', 'admin', 'local_only'] },
          ttl_seconds: { type: 'integer', minimum: 1, maximum: 31536000 },
          strip_prefix: { type: 'boolean', default: true },
          root_dir: { type: 'string' },
          spa_fallback: { type: 'boolean', default: true },
          command: { type: 'string' },
          cwd: { type: 'string' },
          env: { type: 'object', additionalProperties: { type: 'string' } },
          health_path: { type: 'string' },
          restart_policy: { type: 'string', enum: ['always', 'on-failure', 'never'] },
          auto_start: { type: 'boolean', default: true },
          startup_timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000 },
          preferred_port: { type: 'integer' },
          target_url: { type: 'string' },
          status: { type: 'string', enum: ['stopped', 'starting', 'running', 'failed'] },
          tail: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          stream: { type: 'string', enum: ['all', 'stdout', 'stderr'], default: 'all' },
        },
        required: ['action'],
      },
    },
    async execute(args) {
      switch (String(args['action'] ?? '')) {
        case 'deploy':
          return ops.deploy(args)
        case 'list':
          return ops.list(args)
        case 'logs':
          return ops.logs(args)
        case 'start':
        case 'stop':
        case 'restart':
        case 'delete':
        case 'set_access':
          return ops.control(args)
        default:
          throw new Error(tr('service_host.error.invalid_action'))
      }
    },
  }
  return { tools: [hostedService] }
}

async function accessPath(target: string): Promise<void> {
  await access(target)
}

export function createServiceHostPlugin(
  options: ServiceHostPluginOptions,
): CoworkerPlugin<ServiceHostConfig> {
  return {
    manifest: {
      id: SERVICE_HOST_PLUGIN_ID,
      version: options.version ?? serviceHostPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Hosted Services',
      description: 'Publishes static sites and local services behind controlled host routes',
      category: 'tools',
      localizedDisplayName: { 'zh-CN': '托管服务', en: 'Hosted Services' },
      localizedDescription: {
        'zh-CN': '通过 hosted_service 工具部署和管理静态站点、受管本机进程与获准的外部 HTTP 上游。',
        en: 'Publishes static sites and local services behind controlled host routes with the hosted_service tool.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/service-host/README.md',
      requires: [
        TOOL_SERVICE.id,
        NODE_HOST_ENV_SERVICE.id,
        PUBLIC_HTTP_SERVICE.id,
        ADMIN_HTTP_SERVICE.id,
        HOST_HTTP_SERVICE.id,
        HOST_UPGRADE_SERVICE.id,
        UPGRADE_ROUTE_SERVICE.id,
        SERVER_RUNTIME_INFO_SERVICE.id,
      ],
      defaultEnabled: false,
    },
    configSchema,
    async apply(ctx) {
      const toolService = ctx.services.require(TOOL_SERVICE)
      let disposeToolFactory: (() => void | Promise<void>) | undefined
      const nodeEnv = ctx.services.require(NODE_HOST_ENV_SERVICE)
      const publicHttp = ctx.services.require(PUBLIC_HTTP_SERVICE)
      const adminHttp = ctx.services.require(ADMIN_HTTP_SERVICE)
      const hostHttp = ctx.services.require(HOST_HTTP_SERVICE)
      const hostUpgrade = ctx.services.require(HOST_UPGRADE_SERVICE)
      const pathUpgrade = ctx.services.require(UPGRADE_ROUTE_SERVICE)
      const runtimeInfo = ctx.services.require(SERVER_RUNTIME_INFO_SERVICE)
      let runtimeConfig: Required<ServiceHostConfig> = { ...defaults, ...ctx.config.get() }
      const roots = [nodeEnv.workspaceRoot, path.join(nodeEnv.pluginDataDir, 'sites')]
      await import('node:fs/promises').then(({ mkdir }) => mkdir(roots[1]!, { recursive: true }))
      const store = await HostedServiceStore.open(path.join(nodeEnv.pluginDataDir, 'services.json'))
      const supervisor = new ServiceSupervisor(
        {
          start: runtimeConfig.portRangeStart,
          end: runtimeConfig.portRangeEnd,
        },
        roots,
        (slug) => urlsFor(slug, null)[0] ?? '',
      )
      const connections = new ServiceConnections()
      const expireServices = async () =>
        store.exclusive(async () => {
          for (const spec of store.list()) {
            if (spec.enabled && spec.expiresAt && Date.parse(spec.expiresAt) <= Date.now()) {
              connections.close(spec.slug)
              await store.put({ ...spec, enabled: false })
              await supervisor.stop(spec.slug)
            }
          }
        })
      await expireServices()
      const expiryTimer = setInterval(() => {
        void expireServices().catch((error: unknown) =>
          ctx.logger.warn(tr('service_host.error.expiry_failed'), error),
        )
      }, 1000)
      expiryTimer.unref()
      ctx.effect(() => () => clearInterval(expiryTimer), 'service-host:expiry')
      const auth = new ServiceAuthenticator(options.tokens, options.adminToken)
      const runningRoutes: Array<() => void> = []
      const urlsFor = (slug: string, _processPort: number | null) => {
        const urls: string[] = []
        if (runtimeConfig.appsDomain) {
          const label = `${runtimeConfig.subdomainPrefix ?? ''}${slug}`
          urls.push(`https://${label}.${runtimeConfig.appsDomain.replace(/^\.+|\.+$/gu, '')}/`)
        }
        if (runtimeConfig.enableLocalhostSubdomains !== false) {
          urls.push(`http://${slug}.localhost:${options.serverPort}/`)
        }
        if (runtimeConfig.allowSubpathFallback)
          urls.push(`http://127.0.0.1:${options.serverPort}/apps/${slug}/`)
        return urls
      }
      const upstreamPermitted = (spec: HostedServiceSpec | null): boolean => {
        if (!spec) return false
        if (spec.mode !== 'external') return true
        try {
          validateExternalTarget(
            spec.externalConfig?.targetUrl ?? '',
            runtimeConfig,
            options.serverPort,
          )
          return true
        } catch {
          return false
        }
      }
      const routeForService = async (
        request: Request,
        slug: string,
        hostMode: boolean,
        remoteAddress?: string,
      ): Promise<Response> => {
        if (request.headers.has('x-coworker-service-hop'))
          return new Response(tr('service_host.error.loop_detected'), { status: 508 })
        const spec = store.get(slug)
        if (!serviceAvailable(spec)) return new Response(null, { status: 404 })
        if (!upstreamPermitted(spec)) return new Response(null, { status: 403 })
        if (spec.access === 'public' && !runtimeConfig.allowPublicExposure)
          return new Response(null, { status: 403 })
        const basePath = hostMode ? '' : `/apps/${slug}`
        const pathname = new URL(request.url).pathname
        if (basePath && pathname === basePath)
          return new Response(null, {
            status: 308,
            headers: { Location: `${basePath}/${new URL(request.url).search}` },
          })
        const loginPath = auth.loginPath(basePath)
        if (pathname === loginPath)
          return auth.login(request, spec, basePath ? `${basePath}/` : '/')
        if (!auth.authorized(request, spec, remoteAddress)) {
          if (spec.access === 'local_only') return new Response(null, { status: 403 })
          return new Response(null, {
            status: 303,
            headers: { Location: loginPath, 'Cache-Control': 'no-store' },
          })
        }
        if (spec.mode === 'static')
          return serveStatic(
            spec,
            pathname,
            basePath,
            request.method,
            roots,
            runtimeConfig.subpathOriginPolicy === 'trusted',
          )
        const snapshot = supervisor.snapshot(spec)
        const target = resolveTarget(spec, snapshot.port)
        if (!target) return new Response(null, { status: 503 })
        let targetPath = hostMode || !spec.stripPrefix ? pathname : safeSubpath(pathname, slug)
        if (spec.stripPrefix && !hostMode && pathname.startsWith(`/apps/${slug}`))
          targetPath = safeSubpath(pathname, slug)
        return proxyHttp(
          request,
          spec,
          target,
          targetPath,
          basePath,
          connections,
          runtimeConfig.subpathOriginPolicy === 'trusted',
          auth.ownsAuthorization(request),
        ).catch(() => new Response(null, { status: 502 }))
      }
      const registerRoutes = () => {
        for (const dispose of runningRoutes.splice(0)) dispose()
        const hostMatchers: Array<{ hostSuffix: string; subdomainPrefix?: string }> = []
        if (runtimeConfig.appsDomain) {
          const suffix = `.${runtimeConfig.appsDomain.replace(/^\.+|\.+$/gu, '').toLowerCase()}`
          hostMatchers.push({
            hostSuffix: suffix,
            ...(runtimeConfig.subdomainPrefix
              ? { subdomainPrefix: runtimeConfig.subdomainPrefix }
              : {}),
          })
        }
        if (
          runtimeConfig.enableLocalhostSubdomains !== false &&
          !hostMatchers.some(
            (matcher) => matcher.hostSuffix === '.localhost' && !matcher.subdomainPrefix,
          )
        )
          hostMatchers.push({ hostSuffix: '.localhost' })
        for (const matcher of hostMatchers) {
          const route: PluginHostHttpRoute = {
            ...matcher,
            handler: ({ request, subdomain, remoteAddress }) =>
              routeForService(request, subdomain, true, remoteAddress),
          }
          runningRoutes.push(
            ctx.effect(
              () => hostHttp.registerHostHandler(route),
              `service-host:host:${matcher.hostSuffix}`,
            ),
          )
          const upgrade: PluginHostUpgradeRoute = {
            ...matcher,
            handle: (req, socket, head, meta) =>
              runtimeInfo.isSetupMode() || !upstreamPermitted(store.get(meta.subdomain))
                ? false
                : upgradeService(
                    req,
                    socket,
                    head,
                    meta.subdomain,
                    store,
                    supervisor,
                    auth,
                    runtimeConfig.allowPublicExposure,
                    connections,
                  ),
          }
          runningRoutes.push(
            ctx.effect(
              () => hostUpgrade.registerHostUpgrade(upgrade),
              `service-host:host-upgrade:${matcher.hostSuffix}`,
            ),
          )
        }
        if (runtimeConfig.allowSubpathFallback !== false) {
          for (const routePath of ['/apps/:slug', '/apps/:slug/*']) {
            runningRoutes.push(
              ctx.effect(
                () =>
                  publicHttp.registerRoute({
                    method: 'ALL',
                    path: routePath,
                    handler: ({ request, params, remoteAddress }) =>
                      routeForService(request, params['slug'] ?? '', false, remoteAddress),
                  }),
                `service-host:path:${routePath}`,
              ),
            )
          }
          runningRoutes.push(
            ctx.effect(
              () =>
                pathUpgrade.registerUpgrade({
                  pathPrefix: '/apps',
                  handle: (req, socket, head) => {
                    if (runtimeInfo.isSetupMode()) return false
                    const pathname = (req.url ?? '/').split('?')[0] ?? '/'
                    const match = /^\/apps\/([a-z0-9][a-z0-9-]{0,48})(?:\/|$)/u.exec(pathname)
                    if (!match) return false
                    const service = store.get(match[1]!)
                    if (
                      !service ||
                      !serviceAvailable(service) ||
                      service.mode === 'static' ||
                      req.headers['x-coworker-service-hop']
                    )
                      return false
                    if (service.access === 'public' && !runtimeConfig.allowPublicExposure)
                      return false
                    const request = upgradeAuthRequest(req)
                    if (
                      !upstreamPermitted(service) ||
                      !auth.authorized(request, service, req.socket.remoteAddress)
                    )
                      return false
                    const snapshot = supervisor.snapshot(service)
                    if (!snapshot.port && service.mode === 'managed') return false
                    const target = resolveTarget(service, snapshot.port)
                    if (!target) return false
                    return proxyUpgrade(
                      req,
                      socket,
                      head,
                      target,
                      service.stripPrefix
                        ? safeSubpath(new URL(request.url).pathname, service.slug) +
                            new URL(request.url).search
                        : (req.url ?? '/'),
                      connections,
                      service.slug,
                      `/apps/${service.slug}`,
                      auth.ownsAuthorization(request),
                    )
                  },
                }),
              'service-host:path-upgrade',
            ),
          )
        }
      }
      registerRoutes()
      const disposeConfig = ctx.config.onUpdate((next) => {
        connections.close()
        runtimeConfig = { ...defaults, ...next }
        supervisor.reconfigure({
          start: runtimeConfig.portRangeStart,
          end: runtimeConfig.portRangeEnd,
        })
        registerRoutes()
      })
      if (toolService.registerScopedFactory) {
        // Keep an explicit handle so tools are revoked before processes shut down.
        disposeToolFactory = toolService.registerScopedFactory(() =>
          toolBundle(
            store,
            supervisor,
            () => runtimeConfig,
            roots,
            options.serverPort,
            urlsFor,
            connections,
          ),
        )
      } else {
        disposeToolFactory = toolService.register(
          toolBundle(
            store,
            supervisor,
            () => runtimeConfig,
            roots,
            options.serverPort,
            urlsFor,
            connections,
          ).tools,
        )
      }
      for (const spec of store.list()) {
        if (
          serviceAvailable(spec) &&
          spec.mode === 'managed' &&
          spec.managedConfig?.autoStart !== false
        ) {
          const running = store
            .list()
            .filter(
              (item) => item.mode === 'managed' && supervisor.snapshot(item).status === 'running',
            ).length
          if (running < (runtimeConfig.maxRunningProcesses ?? defaults.maxRunningProcesses)) {
            await supervisor
              .start(spec)
              .catch((error: unknown) =>
                ctx.logger.warn(tr('service_host.error.startup_failed'), error),
              )
          }
        }
      }
      ctx.effect(() => () => supervisor.dispose(), 'service-host:supervisor')

      const disposePrompt = ctx.extensionPoints.contribute(
        PROMPT_INSTRUCTIONS_EXTENSION_POINT,
        {
          id: 'service-host-guide',
          resolve: () => tr('service_host.prompt.guide'),
        },
        { key: 'service-host:guide', priority: 0 },
      )
      const clientBundle = resolvePluginWebBundle(import.meta.url, {
        devEntry: 'plugins/service-host/src/web/index.tsx',
      })
      const disposeUi = ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        { ...settingsContribution(), clientBundle },
        { key: 'settings' },
      )

      const ops = createServiceOperations(
        store,
        supervisor,
        () => runtimeConfig,
        roots,
        options.serverPort,
        urlsFor,
        connections,
      )
      const adminJson = (body: unknown, status = 200) => json(body, status)
      const adminRoutes = [
        adminHttp.registerRoute({
          method: 'GET',
          path: '/service-host/overview',
          handler: () =>
            adminJson({
              config: runtimeConfig,
              services: store.list().map((spec) => ({
                ...supervisor.snapshot(spec),
                urls: urlsFor(spec.slug, supervisor.snapshot(spec).port),
              })),
              runningProcesses: store
                .list()
                .filter(
                  (spec) =>
                    spec.mode === 'managed' && supervisor.snapshot(spec).status === 'running',
                ).length,
            }),
        }),
        ...(['POST', 'PUT'] as const).map((method) =>
          adminHttp.registerRoute({
            method,
            path: method === 'POST' ? '/service-host/services' : '/service-host/services/:slug',
            handler: async ({ request, params, audit }) => {
              const input = (await request.json().catch(() => null)) as Record<
                string,
                unknown
              > | null
              if (!input || Array.isArray(input))
                return adminJson({ error: tr('service_host.error.invalid_service') }, 400)
              try {
                const result = await ops.deploy({
                  ...input,
                  slug: params['slug'] ?? input['slug'],
                  root_dir: input['rootDir'] ?? input['root_dir'],
                  target_url: input['targetUrl'] ?? input['target_url'],
                })
                const content = typeof result === 'string' ? result : result.content
                audit?.(
                  'service-host.deploy',
                  String(input['slug'] ?? params['slug']),
                  typeof result !== 'string' && result.is_error ? 'failed' : 'ok',
                )
                return adminJson(
                  JSON.parse(content),
                  typeof result !== 'string' && result.is_error ? 422 : 201,
                )
              } catch (error) {
                audit?.('service-host.deploy', String(input['slug'] ?? params['slug']), 'failed')
                return adminJson(
                  { error: error instanceof Error ? error.message : String(error) },
                  400,
                )
              }
            },
          }),
        ),
        adminHttp.registerRoute({
          method: 'GET',
          path: '/service-host/services/:slug/logs',
          handler: ({ params, request }) => {
            const slug = params['slug'] ?? ''
            if (!store.get(slug))
              return adminJson({ error: tr('service_host.error.not_found') }, 404)
            const url = new URL(request.url)
            const tail = Math.max(1, Math.min(500, Number(url.searchParams.get('tail') ?? 100)))
            const stream = url.searchParams.get('stream')
            const selected = stream === 'stdout' || stream === 'stderr' ? stream : 'all'
            return adminJson(supervisor.logs(slug, tail, selected))
          },
        }),
        adminHttp.registerRoute({
          method: 'POST',
          path: '/service-host/services/:slug/:action',
          handler: async ({ params, audit }) => {
            const slug = params['slug'] ?? ''
            const action = params['action']
            const spec = store.get(slug)
            if (!spec) return adminJson({ error: tr('service_host.error.not_found') }, 404)
            if (action !== 'start' && action !== 'stop' && action !== 'restart') {
              return adminJson({ error: tr('service_host.error.invalid_action') }, 400)
            }
            try {
              const content = await ops.control({ slug, action })
              audit?.(`service-host.${action}`, slug, 'ok')
              return adminJson(JSON.parse(content))
            } catch (error) {
              audit?.(`service-host.${action}`, slug, 'failed')
              return adminJson(
                { error: error instanceof Error ? error.message : String(error) },
                400,
              )
            }
          },
        }),
        adminHttp.registerRoute({
          method: 'PATCH',
          path: '/service-host/services/:slug/access',
          handler: async ({ params, request, audit }) => {
            const slug = params['slug'] ?? ''
            const spec = store.get(slug)
            if (!spec) return adminJson({ error: tr('service_host.error.not_found') }, 404)
            const input = (await request.json()) as {
              access?: HostedServiceAccess
              enabled?: boolean
            }
            if (
              input.access !== undefined &&
              !['public', 'authenticated', 'admin', 'local_only'].includes(input.access)
            )
              return adminJson({ error: tr('service_host.error.invalid_service') }, 400)
            if (input.access && input.access === 'public' && !runtimeConfig.allowPublicExposure)
              return adminJson({ error: tr('service_host.error.public_disabled') }, 403)
            if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
              return adminJson({ error: tr('service_host.error.invalid_service') }, 400)
            const updated = await store.exclusive(async () => {
              const latest = store.get(slug)
              if (!latest) return null
              const updated = await store.put({
                ...latest,
                ...(input.access ? { access: input.access } : {}),
                ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
              })
              connections.close(slug)
              if (!updated.enabled) await supervisor.stop(slug)
              return updated
            })
            audit?.('service-host.update', slug, updated ? 'ok' : 'failed')
            return updated
              ? adminJson(supervisor.snapshot(updated))
              : adminJson({ error: tr('service_host.error.not_found') }, 404)
          },
        }),
        adminHttp.registerRoute({
          method: 'DELETE',
          path: '/service-host/services/:slug',
          handler: async ({ params, audit }) => {
            const slug = params['slug'] ?? ''
            if (!store.get(slug))
              return adminJson({ error: tr('service_host.error.not_found') }, 404)
            const content = await ops.control({ slug, action: 'delete' })
            audit?.('service-host.delete', slug, 'ok')
            return adminJson(JSON.parse(content))
          },
        }),
      ]
      return async () => {
        clearInterval(expiryTimer)
        await disposeConfig()
        await disposePrompt()
        await disposeUi()
        await disposeToolFactory?.()
        connections.close()
        for (const dispose of adminRoutes) await dispose()
        for (const dispose of runningRoutes.splice(0)) await dispose()
        await supervisor.dispose()
      }
    },
  }
}

function upgradeAuthRequest(req: IncomingMessage): Request {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers[name] = value
    else if (Array.isArray(value)) headers[name] = value.join(', ')
  }
  return new Request('http://' + (req.headers.host ?? 'localhost') + (req.url ?? '/'), {
    headers,
  })
}
async function upgradeService(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  slug: string,
  store: HostedServiceStore,
  supervisor: ServiceSupervisor,
  auth: ServiceAuthenticator,
  allowPublicExposure: boolean,
  connections: ServiceConnections,
): Promise<boolean> {
  const spec = store.get(slug)
  if (req.headers['x-coworker-service-hop']) return false
  if (!serviceAvailable(spec) || spec.mode === 'static') return false
  if (spec.access === 'public' && !allowPublicExposure) return false
  const request = upgradeAuthRequest(req)
  if (!auth.authorized(request, spec, req.socket.remoteAddress)) return false
  const snapshot = supervisor.snapshot(spec)
  const target = resolveTarget(spec, snapshot.port)
  if (!target) return false
  return proxyUpgrade(
    req,
    socket,
    head,
    target,
    req.url ?? '/',
    connections,
    slug,
    '',
    auth.ownsAuthorization(request),
  )
}

export function proxyUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: URL,
  pathname: string,
  connections: ServiceConnections,
  slug: string,
  basePath = '',
  stripAuthorization = true,
): boolean {
  const port = Number(target.port || 80)
  const upstream = net.connect(port, target.hostname.replace(/^\[|\]$/gu, ''))
  connections.socket(slug, socket)
  connections.socket(slug, upstream)
  upstream.setTimeout(60_000, () => upstream.destroy())
  upstream.once('connect', () => {
    const lines = [`GET ${pathname} HTTP/1.1`, `Host: ${target.host}`]
    for (const [name, raw] of Object.entries(req.headers)) {
      const lower = name.toLowerCase()
      if (
        !raw ||
        lower.startsWith('x-forwarded-') ||
        (stripAuthorization && lower === 'authorization') ||
        [
          'host',
          'connection',
          'proxy-connection',
          'proxy-authorization',
          'upgrade',
          'x-coworker-service-hop',
        ].includes(lower)
      )
        continue
      if (lower === 'cookie') {
        const cookie = (Array.isArray(raw) ? raw.join('; ') : raw)
          .split(';')
          .map((part) => part.trim())
          .filter((part) => !part.startsWith('_cw_svc_session='))
        if (cookie.length) lines.push(`Cookie: ${cookie.join('; ')}`)
        continue
      }
      for (const value of Array.isArray(raw) ? raw : [raw]) lines.push(`${name}: ${value}`)
    }
    if (req.headers.host) lines.push(`X-Forwarded-Host: ${req.headers.host}`)
    if (basePath) lines.push(`X-Forwarded-Prefix: ${basePath}`)
    lines.push(
      `X-Forwarded-Proto: ${'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http'}`,
    )
    lines.push('Connection: Upgrade', 'Upgrade: websocket', 'X-Coworker-Service-Hop: 1', '', '')
    upstream.write(lines.join('\r\n'))
    if (head.length) upstream.write(head)
    socket.pipe(upstream)
    let responseHead = Buffer.alloc(0)
    const readHead = (chunk: Buffer) => {
      responseHead = Buffer.concat([responseHead, chunk])
      const end = responseHead.indexOf('\r\n\r\n')
      if (end < 0) {
        if (responseHead.length > 65536) upstream.destroy()
        return
      }
      if (end > 65536) {
        upstream.destroy()
        return
      }
      upstream.off('data', readHead)
      upstream.setTimeout(0)
      const headers = responseHead
        .subarray(0, end)
        .toString('latin1')
        .split('\r\n')
        .flatMap((line) => {
          if (!/^set-cookie:/iu.test(line)) return [line]
          const cookie = sanitizeServiceCookie(line.slice(line.indexOf(':') + 1).trim(), basePath)
          return cookie ? [`Set-Cookie: ${cookie}`] : []
        })
      socket.write(headers.join('\r\n') + '\r\n\r\n')
      socket.write(responseHead.subarray(end + 4))
      upstream.pipe(socket)
    }
    upstream.on('data', readHead)
  })
  upstream.on('close', () => socket.destroy())
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
  socket.on('close', () => upstream.destroy())
  return true
}
