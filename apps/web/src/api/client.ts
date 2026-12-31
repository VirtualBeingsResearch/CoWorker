import type { ChatSpriteSummary, FullStatus, ProfileInfo } from './types'
import { readAdminToken } from '../lib/adminToken'
import { assertSameOriginApiPath } from './sameOriginPath'

export { assertSameOriginApiPath }

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')

/** 对话的下行通道：EventSource 负责接收搭档的实时回复并自动重连。 */
export function getChatEventStreamUrl(participantId: string): string {
  return `${API_BASE}/sse/${encodeURIComponent(participantId)}`
}

/** Validation failures arrive as a list of issues; show them as one readable line. */
function describeError(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map((item) =>
        typeof item === 'string'
          ? item
          : String((item as { msg?: string })?.msg ?? JSON.stringify(item)),
      )
      .join('；')
  }
  return detail ? JSON.stringify(detail) : ''
}

/**
 * A refused administration request. `code` and `params` are stable across
 * languages when the server names the refusal, so a page can word the error in
 * the console's own language instead of the server's.
 */
export class AdminApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string = '',
    readonly params: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'AdminApiError'
  }
}

function readErrorCode(body: Record<string, unknown>): string {
  return typeof body.code === 'string' ? body.code : ''
}

function readErrorParams(body: Record<string, unknown>): Record<string, unknown> {
  if (!body.params || typeof body.params !== 'object' || Array.isArray(body.params)) return {}
  return body.params as Record<string, unknown>
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, init)
  if (!response.ok) {
    const detail = await response
      .json()
      .then((body) => describeError(body.detail || body.message))
      .catch(() => response.statusText)
    throw new Error(detail || `HTTP ${response.status}`)
  }
  if (response.status === 204) return undefined as T
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

/** Authenticated JSON request for the same-origin administration console. */
export async function adminApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  assertSameOriginApiPath(path)
  const isForm = init.body instanceof FormData
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body && !isForm ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${readAdminToken()}`,
      ...init.headers,
    },
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    const detail = describeError(body.detail || body.message) || `HTTP ${response.status}`
    throw new AdminApiError(detail, response.status, readErrorCode(body), readErrorParams(body))
  }
  if (response.status === 204) return undefined as T
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

export function postMessage(
  payload: {
    sender_id: string
    content: string
    conversation_id?: string
    /** `'sprite:<id>'` opens that sprite's direct Web Chat; main line when omitted. */
    target?: string
    /** Base64 payloads; the host persists every file and inlines images/PDFs. */
    attachments?: Array<{ filename: string; media_type: string; data: string }>
  },
  communicationToken = '',
) {
  return requestJson<{
    status: string
    sender_id: string
    conversation_id?: string
    target?: string
  }>('/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(communicationToken ? { Authorization: `Bearer ${communicationToken}` } : {}),
    },
    body: JSON.stringify(payload),
  })
}

/** Non-archived sprites the local Web Chat may talk to directly. */
export function getChatSprites(communicationToken = '') {
  return requestJson<{ sprites: ChatSpriteSummary[] }>('/api/chat/sprites', {
    headers: communicationToken ? { Authorization: `Bearer ${communicationToken}` } : undefined,
  })
}

export function switchModel(payload: { provider: string; model_id?: string }) {
  return requestJson<{ status: string; provider: string; model_id: string }>('/switch_model', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

/** 完整状态（身份证正面身份 + 生命体征的数据源）。后端动态计算 age_days。 */
export function getStatus(communicationToken = '') {
  return requestJson<FullStatus>('/status', {
    headers: communicationToken ? { Authorization: `Bearer ${communicationToken}` } : undefined,
  })
}

/** Agent 基础档案：身份、目标、最早记忆时间戳。变化慢，建议低频轮询。 */
export function getProfile(communicationToken = '') {
  return requestJson<ProfileInfo>('/profile', {
    headers: communicationToken ? { Authorization: `Bearer ${communicationToken}` } : undefined,
  })
}

/** 运行日志 SSE 流（身份证背面运行日志的数据源）。同源部署留空 API_BASE，走 Vite /logs 代理。 */
export function getRuntimeLogStreamUrl(): string {
  return `${API_BASE}/logs/stream`
}
