import { describe, expect, it } from 'vitest'
import {
  defaultCreateDraft,
  effectiveStatus,
  filterServices,
  formatLogEntries,
  isServiceReachable,
  isExternalTargetShape,
  matchesStatusFilter,
  normalizeSlug,
  serviceSource,
  statusTone,
  urlKind,
  validateCreateDraft,
  type CreateDraft,
  type ServiceItem,
} from '../src/web/serviceView.js'

const NOW = Date.parse('2026-12-31T08:00:00.000Z')

function item(overrides: Partial<ServiceItem> & { slug: string }): ServiceItem {
  const { slug, ...rest } = overrides
  return {
    spec: {
      slug,
      name: slug,
      mode: 'static',
      access: 'authenticated',
      enabled: true,
    },
    status: 'running',
    port: null,
    pid: null,
    error: null,
    urls: [`http://127.0.0.1:8080/apps/${slug}/`],
    ...rest,
  }
}

describe('service-host view model', () => {
  it('builds safe create defaults from runtime config', () => {
    expect(defaultCreateDraft({ defaultAccess: 'admin' }).access).toBe('admin')
    expect(defaultCreateDraft({ defaultAccess: 'public', allowPublicExposure: false }).access).toBe(
      'authenticated',
    )
    expect(defaultCreateDraft({ defaultAccess: 'public', allowPublicExposure: true }).access).toBe(
      'public',
    )
    expect(defaultCreateDraft({ defaultAccess: 'unknown' }).access).toBe('authenticated')
  })

  it('normalizes and validates slugs, names, and external target URLs', () => {
    const base: CreateDraft = {
      slug: 'My-Site',
      name: '  Demo  ',
      mode: 'static',
      access: 'authenticated',
      rootDir: '',
      targetUrl: '',
    }
    expect(normalizeSlug(base.slug)).toBe('my-site')
    expect(validateCreateDraft(base, [])).toEqual({})
    expect(validateCreateDraft({ ...base, slug: '  ' }, [])).toEqual({ slug: 'slug_required' })
    expect(validateCreateDraft({ ...base, slug: '-bad' }, [])).toEqual({ slug: 'slug_invalid' })
    expect(validateCreateDraft({ ...base, slug: 'a'.repeat(49) }, [])).toEqual({})
    expect(validateCreateDraft({ ...base, slug: 'a'.repeat(50) }, [])).toEqual({
      slug: 'slug_invalid',
    })
    expect(validateCreateDraft({ ...base, slug: 'API' }, [])).toEqual({ slug: 'slug_reserved' })
    expect(validateCreateDraft({ ...base, slug: 'My-Site' }, ['my-site'])).toEqual({
      slug: 'slug_duplicate',
    })
    expect(validateCreateDraft({ ...base, name: '   ' }, [])).toEqual({ name: 'name_required' })

    expect(validateCreateDraft({ ...base, mode: 'external' }, [])).toEqual({
      targetUrl: 'target_required',
    })
    for (const invalid of [
      'https://127.0.0.1:3000',
      'http://user:pass@127.0.0.1:3000',
      'http://127.0.0.1:3000/api',
      'http://127.0.0.1:3000/?q=1',
      'http://127.0.0.1:3000/#hash',
      'not a url',
    ]) {
      expect(isExternalTargetShape(invalid), invalid).toBe(false)
      expect(validateCreateDraft({ ...base, mode: 'external', targetUrl: invalid }, [])).toEqual({
        targetUrl: 'target_invalid',
      })
    }
    expect(isExternalTargetShape('http://127.0.0.1:3000/')).toBe(true)
    expect(
      validateCreateDraft({ ...base, mode: 'external', targetUrl: ' http://localhost:8080 ' }, []),
    ).toEqual({})
  })

  it('separates disabled and expired services from runtime status and maps tones', () => {
    const enabled = item({ slug: 'ok' })
    const stoppedProcess = item({
      slug: 'proc',
      spec: { ...enabled.spec, mode: 'managed', enabled: true },
      status: 'stopped',
    })
    const disabled = item({
      slug: 'off',
      spec: { ...enabled.spec, enabled: false },
      status: 'stopped',
    })
    const expired = item({
      slug: 'expired',
      spec: { ...enabled.spec, expiresAt: '2026-12-31T07:59:00.000Z' },
    })

    expect(effectiveStatus(enabled, NOW)).toBe('running')
    expect(effectiveStatus(stoppedProcess, NOW)).toBe('stopped')
    expect(effectiveStatus(disabled, NOW)).toBe('disabled')
    expect(effectiveStatus(expired, NOW)).toBe('disabled')
    expect(statusTone('running')).toBe('success')
    expect(statusTone('starting')).toBe('warning')
    expect(statusTone('failed')).toBe('danger')
    expect(statusTone('disabled')).toBe('muted')
    expect(statusTone('stopped')).toBe('neutral')

    expect(isServiceReachable(enabled, NOW)).toBe(true)
    expect(isServiceReachable(disabled, NOW)).toBe(false)
    expect(isServiceReachable({ ...enabled, status: 'failed' }, NOW)).toBe(false)
  })

  it('filters by status buckets, mode, and text across URLs and sources', () => {
    const services: ServiceItem[] = [
      item({ slug: 'web', spec: { ...item({ slug: 'web' }).spec, name: 'Dashboard' } }),
      item({
        slug: 'api',
        spec: {
          ...item({ slug: 'api' }).spec,
          mode: 'managed',
          access: 'admin',
        },
        status: 'failed',
      }),
      item({
        slug: 'proxy',
        spec: {
          ...item({ slug: 'proxy' }).spec,
          mode: 'external',
          externalConfig: { targetUrl: 'http://127.0.0.1:9000/' },
        },
        status: 'stopped',
        urls: [],
      }),
      item({ slug: 'paused', spec: { ...item({ slug: 'paused' }).spec, enabled: false } }),
    ]

    expect(filterServices(services, { query: '', status: 'all', mode: 'all' }, NOW)).toHaveLength(4)
    expect(
      filterServices(services, { query: '', status: 'running', mode: 'all' }, NOW).map(
        (s) => s.spec.slug,
      ),
    ).toEqual(['web'])
    expect(
      filterServices(services, { query: '', status: 'stopped', mode: 'all' }, NOW).map(
        (s) => s.spec.slug,
      ),
    ).toEqual(['proxy', 'paused'])
    expect(
      filterServices(services, { query: '9000', status: 'all', mode: 'all' }, NOW).map(
        (s) => s.spec.slug,
      ),
    ).toEqual(['proxy'])
    expect(
      filterServices(services, { query: 'dash', status: 'all', mode: 'managed' }, NOW),
    ).toEqual([])
    expect(matchesStatusFilter('starting', 'running')).toBe(true)
  })

  it('classifies URLs, source details, and log formatting', () => {
    expect(urlKind('https://demo.apps.example.com/')).toBe('domain')
    expect(urlKind('http://demo.localhost:8080/')).toBe('localhost')
    expect(urlKind('http://127.0.0.1:8080/apps/demo/')).toBe('subpath')
    expect(urlKind('not-a-url')).toBe('other')

    const base = item({ slug: 'src' })
    expect(
      serviceSource({
        ...base,
        spec: { ...base.spec, staticConfig: { rootDir: 'C:/workspace/site' } },
      }),
    ).toEqual({ labelKey: 'service.source.root', value: 'C:/workspace/site' })
    expect(
      serviceSource({
        ...base,
        spec: {
          ...base.spec,
          mode: 'external',
          externalConfig: { targetUrl: 'http://127.0.0.1:3000/' },
        },
      }),
    ).toEqual({ labelKey: 'service.source.target', value: 'http://127.0.0.1:3000/' })
    expect(
      serviceSource({
        ...base,
        spec: {
          ...base.spec,
          mode: 'managed',
          managedConfig: { command: 'pnpm start', cwd: '/workspace/app' },
        },
      }),
    ).toEqual({ labelKey: 'service.source.command', value: 'pnpm start' })

    expect(
      formatLogEntries([
        { ts: '2026-12-31T08:00:00.000Z', stream: 'stdout', line: 'ready' },
        { ts: '2026-12-31T08:00:01.000Z', stream: 'stderr', line: 'warn' },
      ]),
    ).toBe('2026-12-31T08:00:00.000Z stdout ready\n2026-12-31T08:00:01.000Z stderr warn')
  })
})
