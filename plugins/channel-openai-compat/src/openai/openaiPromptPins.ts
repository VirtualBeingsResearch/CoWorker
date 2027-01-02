import { createHash } from 'node:crypto'
import { trOpenAiCompat as tr } from '../i18n.js'
import { safeDetailKey, type DetailStore } from '@coworker/channels'

/** Window states kept, oldest first (Python `_PROMPT_STATE_LIMIT`). */
export const OPENAI_PROMPT_STATE_LIMIT = 200
/** Unheld slices kept for reuse, so an unchanged blob is not rendered again (`_SLICE_CACHE_LIMIT`). */
export const OPENAI_SLICE_CACHE_LIMIT = 64
/** System and tools blobs longer than this are folded into a detail file. */
const FOLD_THRESHOLD = 1500
const FOLD_HEAD_CHARS = 400
const PIN_DIGEST_LEN = 16
const LABEL_DIGEST_LEN = 12

export type PromptSliceKind = 'system' | 'tools'

/**
 * The part of core's `ShortTermMemory` the pins need. `pin` on an id that is
 * already pinned updates it in place, and the loop re-injects a pinned item
 * only when it is missing from the primary messages (after compression).
 */
export interface OpenAIShortTermLike {
  pin(pinId: string, label: string, content: string, options?: { systemManaged?: boolean }): unknown
  unpin(pinId: string): unknown
}

interface WindowPromptState {
  systemDigest: string | null
  toolsDigest: string | null
  pointerPinId: string | null
}

/** One hashed system/tools blob, shared by every window that uses it. */
interface PromptSlice {
  pinId: string
  section: string
  holders: Set<string>
}

/** Key of a folded detail file: `<kind>-<sha256 of the text>`. */
export function foldKey(kind: string, text: string): string {
  return `${kind}-${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)}`
}

export function textDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Leading whole lines of `text` within `limit` characters, then an ellipsis. */
export function headLines(text: string, limit: number): string {
  const kept: string[] = []
  let total = 0
  for (const line of text.split('\n')) {
    const addition = line.length + 1
    if (total + addition > limit) {
      const remaining = limit - total
      if (remaining > 1) kept.push(`${line.slice(0, remaining - 1).replace(/\s+$/, '')}…`)
      break
    }
    kept.push(line)
    total += addition
  }
  return kept.join('\n')
}

/** The system instructions of a request, folded into a file when long. */
export function systemSection(systemText: string, details: DetailStore): string {
  if (systemText.length <= FOLD_THRESHOLD) {
    return tr('channel.openai.request_system', { text: systemText })
  }
  const path = details.writeDetail(foldKey('system', systemText), systemText)
  return tr('channel.openai.request_system_folded', {
    text: headLines(systemText, FOLD_HEAD_CHARS),
    path,
  })
}

/** The client tool catalog of a request, folded into a file when long. */
export function toolsSection(
  catalog: Map<string, Record<string, unknown>>,
  details: DetailStore,
): string {
  const rendered = JSON.stringify([...catalog.values()], null, 2)
  if (rendered.length <= FOLD_THRESHOLD) {
    return tr('channel.openai.client_tools', { tools: rendered })
  }
  const path = details.writeDetail(foldKey('tools', rendered), rendered)
  return tr('channel.openai.client_tools_folded', {
    names: [...catalog.keys()].join(', '),
    path,
  })
}

/**
 * Request `system` and `tools` slices as system-managed pins
 * (Python `OpenAIChannel` prompt-slice pinning).
 *
 * Each window gets a pointer pin naming its slices by digest, and shares one
 * content pin per distinct system or tools digest. A slice is injected once,
 * left alone while it is still in the primary messages, and injected again
 * after a compression removed it. When the window's HTTP turn ends the pointer
 * pin is dropped, and a content pin goes away once no window holds it.
 */
export class OpenAIPromptPins {
  private readonly promptState = new Map<string, WindowPromptState>()
  private readonly slices = new Map<string, PromptSlice>()

  constructor(
    private readonly deps: {
      shortTerm: () => OpenAIShortTermLike | null
      details: DetailStore
    },
  ) {}

  /** Pin ids of the slices some window still holds. */
  liveSlicePinIds(): string[] {
    return [...this.slices.values()].filter((s) => s.holders.size > 0).map((s) => s.pinId)
  }

  /** Pin ids of the window pointers currently held. */
  livePointerPinIds(): string[] {
    return [...this.promptState.values()]
      .map((state) => state.pointerPinId)
      .filter((id): id is string => id !== null)
  }

  /**
   * Attach the window's slices and refresh its pointer pin.
   * Resolves `false` when there is no short-term memory, in which case the
   * caller keeps rendering the request slices inline.
   */
  syncWindow(
    participantId: string,
    conversationId: string,
    systemText: string,
    catalog: Map<string, Record<string, unknown>>,
  ): boolean {
    const shortTerm = this.deps.shortTerm()
    if (!shortTerm) return false
    const holder = this.holderKey(participantId, conversationId)
    const state = this.promptStateFor(participantId, conversationId)

    const systemDigest = systemText ? textDigest(systemText) : null
    this.syncPromptSlice(
      holder,
      'system',
      systemDigest,
      state.systemDigest,
      systemText ? systemSection(systemText, this.deps.details) : '',
    )
    state.systemDigest = systemDigest

    const toolsDigest =
      catalog.size > 0 ? textDigest(JSON.stringify([...catalog.values()], null, 2)) : null
    this.syncPromptSlice(
      holder,
      'tools',
      toolsDigest,
      state.toolsDigest,
      catalog.size > 0 ? toolsSection(catalog, this.deps.details) : '',
    )
    state.toolsDigest = toolsDigest

    this.syncPointerPin(participantId, conversationId, state, shortTerm)
    return true
  }

  /** Drop a window's holds once its HTTP turn ended, timed out, or was discarded. */
  releaseWindow(participantId: string, conversationId: string): void {
    const holder = this.holderKey(participantId, conversationId)
    const state = this.promptState.get(holder)
    if (!state) return
    this.promptState.delete(holder)
    this.dropWindowHolds(holder, state)
  }

  /** Drop every window, e.g. when the channel stops. */
  releaseAll(): void {
    for (const [holder, state] of [...this.promptState.entries()]) {
      this.promptState.delete(holder)
      this.dropWindowHolds(holder, state)
    }
  }

  private holderKey(participantId: string, conversationId: string): string {
    return `${participantId}\0${conversationId}`
  }

  private promptStateFor(participantId: string, conversationId: string): WindowPromptState {
    const key = this.holderKey(participantId, conversationId)
    const existing = this.promptState.get(key)
    if (existing) {
      this.promptState.delete(key)
      this.promptState.set(key, existing)
      return existing
    }
    const state: WindowPromptState = { systemDigest: null, toolsDigest: null, pointerPinId: null }
    this.promptState.set(key, state)
    while (this.promptState.size > OPENAI_PROMPT_STATE_LIMIT) {
      const oldest = this.promptState.entries().next().value as
        [string, WindowPromptState] | undefined
      if (!oldest) break
      this.promptState.delete(oldest[0])
      this.dropWindowHolds(oldest[0], oldest[1])
    }
    return state
  }

  private contentPinId(kind: PromptSliceKind, digest: string): string {
    return `openai-req:${kind}:${digest.slice(0, PIN_DIGEST_LEN)}`
  }

  private syncPromptSlice(
    holder: string,
    kind: PromptSliceKind,
    digest: string | null,
    previousDigest: string | null,
    section: string,
  ): void {
    const shortTerm = this.deps.shortTerm()
    if (!shortTerm) return
    if (previousDigest && previousDigest !== digest) {
      this.releaseSliceHold(holder, kind, previousDigest)
    }
    if (!digest) return
    const key = `${kind}\0${digest}`
    const existing = this.slices.get(key)
    if (existing && existing.holders.has(holder)) {
      // Already attached: leave the live pin alone.
      this.slices.delete(key)
      this.slices.set(key, existing)
      return
    }
    let slice = existing
    if (!slice) {
      slice = { pinId: this.contentPinId(kind, digest), section, holders: new Set() }
      this.slices.set(key, slice)
    } else {
      this.slices.delete(key)
      this.slices.set(key, slice)
    }
    const alreadyLive = slice.holders.size > 0
    slice.holders.add(holder)
    this.evictIdleSlices()
    if (alreadyLive) return
    const labelKey =
      kind === 'system' ? 'channel.openai.pin_system_label' : 'channel.openai.pin_tools_label'
    shortTerm.pin(
      slice.pinId,
      tr(labelKey, { digest: digest.slice(0, LABEL_DIGEST_LEN) }),
      slice.section,
      {
        systemManaged: true,
      },
    )
  }

  private pointerPinId(
    participantId: string,
    conversationId: string,
    systemDigest: string | null,
    toolsDigest: string | null,
  ): string {
    const systemPart = (systemDigest ?? 'none').slice(0, 8)
    const toolsPart = (toolsDigest ?? 'none').slice(0, 8)
    return `openai-ptr:${safeDetailKey(participantId)}:${safeDetailKey(conversationId)}:${systemPart}:${toolsPart}`
  }

  private syncPointerPin(
    participantId: string,
    conversationId: string,
    state: WindowPromptState,
    shortTerm: OpenAIShortTermLike,
  ): void {
    if (!state.systemDigest && !state.toolsDigest) {
      if (state.pointerPinId) shortTerm.unpin(state.pointerPinId)
      state.pointerPinId = null
      return
    }
    const pinId = this.pointerPinId(
      participantId,
      conversationId,
      state.systemDigest,
      state.toolsDigest,
    )
    if (state.pointerPinId && state.pointerPinId !== pinId) {
      shortTerm.unpin(state.pointerPinId)
    }
    const absent = tr('channel.openai.pin_absent')
    shortTerm.pin(
      pinId,
      tr('channel.openai.pin_pointer_label', {
        participant: participantId,
        conversation: conversationId,
      }),
      tr('channel.openai.pin_pointer', {
        system_digest: state.systemDigest ? state.systemDigest.slice(0, LABEL_DIGEST_LEN) : absent,
        tools_digest: state.toolsDigest ? state.toolsDigest.slice(0, LABEL_DIGEST_LEN) : absent,
      }),
      { systemManaged: true },
    )
    state.pointerPinId = pinId
  }

  private releaseSliceHold(holder: string, kind: PromptSliceKind, digest: string): void {
    const key = `${kind}\0${digest}`
    const slice = this.slices.get(key)
    if (!slice) return
    slice.holders.delete(holder)
    if (slice.holders.size === 0) {
      this.deps.shortTerm()?.unpin(slice.pinId)
    }
  }

  private dropWindowHolds(holder: string, state: WindowPromptState): void {
    const shortTerm = this.deps.shortTerm()
    if (state.pointerPinId && shortTerm) shortTerm.unpin(state.pointerPinId)
    state.pointerPinId = null
    if (state.systemDigest) this.releaseSliceHold(holder, 'system', state.systemDigest)
    if (state.toolsDigest) this.releaseSliceHold(holder, 'tools', state.toolsDigest)
  }

  private evictIdleSlices(): void {
    const idle = [...this.slices.entries()].filter(([, slice]) => slice.holders.size === 0)
    const excess = idle.length - OPENAI_SLICE_CACHE_LIMIT
    if (excess <= 0) return
    for (const [key] of idle.slice(0, excess)) {
      this.slices.delete(key)
    }
  }
}
