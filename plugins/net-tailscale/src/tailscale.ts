import { execFile } from 'node:child_process'

export interface EndpointCandidate {
  kind: 'tailscale' | 'tunnel' | 'configured'
  label: string
  url: string
}

const TAILSCALE_TIMEOUT_MS = 1_500

function normalizeTailscaleDnsName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const host = raw.trim().replace(/\.+$/u, '').toLowerCase()
  if (!host || !host.endsWith('.ts.net') || !/^[a-z0-9.-]+$/u.test(host)) return null
  return host
}

/**
 * Best-effort, read-only discovery of a local Tailscale MagicDNS HTTPS hostname.
 * Never throws or blocks startup; returns an empty list when Tailscale is unavailable.
 */
export function detectTailscaleHttpsCandidates(
  execFileImpl: typeof execFile = execFile,
): Promise<EndpointCandidate[]> {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        'tailscale',
        ['status', '--json'],
        { timeout: TAILSCALE_TIMEOUT_MS, windowsHide: true, maxBuffer: 512 * 1024 },
        (error, stdout) => {
          if (error || !stdout) {
            resolve([])
            return
          }
          try {
            const parsed = JSON.parse(String(stdout)) as {
              BackendState?: unknown
              Self?: { DNSName?: unknown; Online?: unknown }
            }
            if (parsed?.BackendState !== 'Running') {
              resolve([])
              return
            }
            const host = normalizeTailscaleDnsName(parsed.Self?.DNSName)
            if (!host) {
              resolve([])
              return
            }
            resolve([
              {
                kind: 'tailscale',
                label: `Tailscale (${host})`,
                url: `https://${host}/a2a`,
              },
            ])
          } catch {
            resolve([])
          }
        },
      )
    } catch {
      resolve([])
    }
  })
}
