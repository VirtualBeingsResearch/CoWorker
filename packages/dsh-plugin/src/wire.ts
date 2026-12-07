export const IM_CHANNEL = '/api'
export const IM_ENDPOINT = 'coworker-im'
export const IM_ROUTE = `${IM_CHANNEL}/${IM_ENDPOINT}`
export const ROOM_UPLOAD_PATH = '/api/coworker-im-upload'
export const ROOM_DOWNLOAD_PATH = '/api/coworker-im-download'
export const MAX_ROOM_FILE_BYTES = 20 * 1024 * 1024
export const MIGRATION_RECOVERY_BUDGET_MS = 45_000

export interface VoiceIceServer {
  urls: string[]
  username?: string
  credential?: string
}
