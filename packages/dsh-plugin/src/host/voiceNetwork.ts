import type { VoiceIceServer } from '../wire.js'

const ICE_URL =
  /^(stun|stuns|turn|turns):(?:\[[\da-f:.]+\]|[a-z0-9.-]+)(?::[1-9]\d{0,4})?(?:\?transport=(?:udp|tcp))?$/i

export function voiceIceServers(setting: string | undefined): VoiceIceServer[] {
  if (!setting) return []
  if (setting.length > 4096) throw new Error('invalid_ice_servers')
  const value: unknown = JSON.parse(setting)
  if (!Array.isArray(value) || value.length > 4) throw new Error('invalid_ice_servers')
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('urls' in entry))
      throw new Error('invalid_ice_servers')
    const rawUrls = entry.urls
    const urls: unknown[] =
      typeof rawUrls === 'string' ? [rawUrls] : Array.isArray(rawUrls) ? rawUrls : []
    if (!urls.length || urls.length > 4) throw new Error('invalid_ice_servers')
    const validatedUrls = urls.map((url) => {
      if (typeof url !== 'string' || url.length > 256 || !ICE_URL.test(url))
        throw new Error('invalid_ice_servers')
      const port = /:(\d+)(?:\?|$)/.exec(url)?.[1]
      if (port && Number(port) > 65_535) throw new Error('invalid_ice_servers')
      return url
    })
    if (!validatedUrls.some((url) => /^turns?:/i.test(url))) return { urls: validatedUrls }
    if (
      !('username' in entry) ||
      typeof entry.username !== 'string' ||
      !entry.username ||
      entry.username.length > 256 ||
      !('credential' in entry) ||
      typeof entry.credential !== 'string' ||
      !entry.credential ||
      entry.credential.length > 512
    )
      throw new Error('invalid_ice_servers')
    return { urls: validatedUrls, username: entry.username, credential: entry.credential }
  })
}
