import ledgerStyles from './RuntimeLedger.module.css'
import { createClassMapper } from '../lib/cssModules'
const lc = createClassMapper(ledgerStyles)
import { useEffect, useMemo, useRef, useState } from 'react'
import { TimelineFeed } from '@coworker/ui/patterns'
import type { RuntimeLogEvent } from '../api/types'
import type { RuntimeLogStatus } from '../hooks/useRuntimeLogStream'
import { deriveFeedRows, type FeedRow } from '../lib/runtimeFeed'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'

// 运行日志的数据源形状（useRuntimeLogStream 的返回值）：events 来自后端
// /api/logs/stream（InteractionLogger → RuntimeEventCollector 的实时 SSE 流）。
export type RuntimeLogFeed = {
  events: RuntimeLogEvent[]
  error?: string | null
  /** `connecting` shows the skeleton; `connected` with no rows is a real empty state. */
  status?: RuntimeLogStatus
}

// 身份证背面 · 运行日志（只展示实时事件流）：每类型专属图标与动效，
// 工具调用↔结果同行合并，thinking 长态生命周期（thinking_start→llm_response 结束），
// 上滑看历史不被拉回 + 回到最新药丸，新消息巨型 emoji 冲屏。无标题/页脚，纯日志。

const KIND_CLASS: Record<string, string> = {
  msg_in: 'msg_in',
  msg_out: 'msg_out',
  skill_load: 'skill_load',
  raw: 'raw',
}

function rowClass(row: FeedRow): string {
  if (row.kind === 'thinking') return row.status === 'done' ? 'le thinking done' : 'le thinking'
  if (row.kind === 'sleep') return row.status === 'done' ? 'le sleep done' : 'le sleep active'
  if (row.kind === 'tool') {
    if (row.status === 'ok') return 'le tool_ok resolved'
    if (row.status === 'err') return 'le tool_err resolved'
    return 'le tool_call active'
  }
  return `le ${KIND_CLASS[row.kind] || 'raw'}`
}

// 后端 ts 是 ISO（2026-06-11T02:15:00.123456）；日志只展示到秒的 HH:MM:SS。
function fmtTime(ts?: string): string {
  if (!ts) return '--:--:--'
  const t = ts.indexOf('T')
  return t >= 0 ? ts.slice(t + 1, t + 9) : ts.slice(0, 8)
}

function fmtDuration(durationMs: number | undefined, t: TranslateFn): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return null
  if (durationMs < 1_000)
    return t('common.milliseconds_ms', { milliseconds: Math.round(durationMs) })

  const seconds = durationMs / 1_000
  if (seconds < 10) return t('common.seconds_sec', { seconds: seconds.toFixed(1) })

  const rounded = Math.round(seconds)
  if (rounded >= 60) {
    return t('common.minutes_min_seconds_sec', {
      minutes: Math.floor(rounded / 60),
      seconds: String(rounded % 60).padStart(2, '0'),
    })
  }
  return t('common.seconds_sec', { seconds: rounded })
}

// 骨架屏：数据到达前的占位行（时间 / 类型胶囊 / 内容，与 .le 完全对齐）
const SK_TEXT_WIDTHS = ['58%', '82%', '46%', '74%', '35%']

function LedgerSkeleton() {
  return (
    <div className={lc('ledger-skeleton')} aria-hidden="true">
      {SK_TEXT_WIDTHS.map((width, index) => (
        <div
          key={index}
          className={lc('sk-row')}
          style={{ '--sk-delay': `${index * 0.08}s` } as React.CSSProperties}
        >
          <div className={lc('sk-bone sk-time')} />
          <div className={lc('sk-bone sk-icon')} />
          <div className={lc('sk-bone sk-text')} style={{ width }} />
        </div>
      ))}
    </div>
  )
}

// 活跃状态（正在进行中）的行不跳过动效，只跳过已结算的历史行
function isSettled(row: FeedRow): boolean {
  if (row.kind === 'thinking') return row.status === 'done'
  if (row.kind === 'sleep') return row.status === 'done'
  if (row.kind === 'tool') return row.status === 'ok' || row.status === 'err'
  return true
}

function LedgerRow({ row, initial }: { row: FeedRow; initial?: boolean }) {
  const { t } = useAdminI18n()
  const noAnim = initial && isSettled(row)
  const duration = fmtDuration(row.durationMs, t)
  return (
    <div className={lc(`${rowClass(row)}${noAnim ? ' no-anim' : ''}`)}>
      <span className={lc('le-time')}>{fmtTime(row.ts)}</span>
      <span className={lc('le-chip')} data-tone={chipTone(row)}>
        {chipDot(row) && <i className={lc('le-chip-dot')} aria-hidden="true" />}
        {row.tag}
      </span>
      <span className={lc('le-body')}>
        <span className={lc('le-text')}>
          {row.text}
          {row.dots && <span className={lc('dots')} />}
        </span>
        {duration && <span className={lc('le-duration')}>{duration}</span>}
      </span>
    </div>
  )
}

// 事件类型胶囊的配色：进行中/失败与已结算的成功分别用 warning/success/danger，
// 收发与完成态沿用设计稿的 accent/neutral 两档。
function chipTone(row: FeedRow): string {
  if (row.kind === 'tool') {
    if (row.status === 'err') return 'danger'
    if (row.status === 'ok') return 'success'
    return 'warning'
  }
  if (row.kind === 'msg_in') return 'accent'
  if (row.kind === 'msg_out') return 'success'
  if (row.kind === 'skill_load') return 'accent'
  if (row.kind === 'thinking' && row.status === 'active') return 'accent'
  if (row.kind === 'sleep' && row.status === 'active') return 'accent'
  return 'neutral'
}

function chipDot(row: FeedRow): boolean {
  const tone = chipTone(row)
  return tone === 'success' || tone === 'warning' || tone === 'danger'
}

interface Hero {
  id: number
  type: 'msg_in' | 'msg_out'
}

function useLedgerScroll(rows: readonly FeedRow[], revealDone: boolean) {
  const feedRef = useRef<HTMLDivElement | null>(null)
  const [following, setFollowing] = useState(true)
  const followingRef = useRef(true)
  // 自身正在程序化平滑贴底：用来区分「平滑动画途中的 scroll 事件」与「用户主动上滑」，
  // 否则平滑滚动尚未到底时 onScroll 会误判成离底而中断跟随。
  const autoRef = useRef(false)
  const [unseen, setUnseen] = useState(0)
  const prevLenRef = useRef(0)

  followingRef.current = following

  // 近底部的增量平滑落底（丝滑），大跨度跳跃用瞬时（避免长动画拖沓）。
  const scrollToBottom = (forceSmooth?: boolean) => {
    const el = feedRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distance <= 1) return
    const smooth = forceSmooth ?? distance < 800
    autoRef.current = true
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
      requestAnimationFrame(() => {
        if (followingRef.current && feedRef.current)
          feedRef.current.scrollTop = feedRef.current.scrollHeight
      })
    }
  }

  const scrollToLatest = () => {
    setFollowing(true)
    setUnseen(0)
    followingRef.current = true
    scrollToBottom(true)
  }

  // 用户主动滚轮/触摸 → 立刻交出控制权，使随后的 onScroll 按「用户上滑」判定。
  const releaseAuto = () => {
    autoRef.current = false
  }

  const onScroll = () => {
    const el = feedRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    if (atBottom) {
      autoRef.current = false
      setFollowing(true)
      setUnseen(0)
    } else if (!autoRef.current) {
      setFollowing(false)
    }
  }

  // 行变化时：在底部就（平滑）贴底，否则累计未读
  useEffect(() => {
    const added = Math.max(0, rows.length - prevLenRef.current)
    const first = prevLenRef.current === 0
    prevLenRef.current = rows.length
    if (followingRef.current) {
      scrollToBottom(first ? false : undefined)
    } else if (added > 0) {
      setUnseen((u) => u + added)
    }
  }, [rows])

  // 逐行插入完成后跳到最新行
  useEffect(() => {
    if (!revealDone) return
    requestAnimationFrame(() => scrollToBottom(false))
  }, [revealDone])

  // 平滑滚轮：把离散的滚轮步进累积成目标位置，用 rAF 指数缓动逼近，得到丝滑滚动手感
  // （这块滚动区嵌在 preserve-3d 翻转卡内，原生滚轮多在主线程逐档重绘、又跳又顿）。
  // 触控板/触屏本就有连续动量，到边界时放行默认，不抢它们的手感。
  useEffect(() => {
    const el = feedRef.current
    if (!el) return
    let target = el.scrollTop
    let raf = 0
    const tick = () => {
      const cur = el.scrollTop
      const diff = target - cur
      if (Math.abs(diff) < 0.5) {
        el.scrollTop = target
        raf = 0
        return
      }
      el.scrollTop = cur + diff * 0.18
      raf = requestAnimationFrame(tick)
    }
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return // 缩放手势放行
      const max = el.scrollHeight - el.clientHeight
      if (max <= 0) return
      autoRef.current = false // 用户接管滚动
      if (!raf) target = el.scrollTop // 静止时重新对齐起点，避免与自动贴底冲突后跳变
      let delta = e.deltaY
      if (e.deltaMode === 1)
        delta *= 16 // 行 → 像素
      else if (e.deltaMode === 2) delta *= el.clientHeight // 页 → 像素
      const next = Math.max(0, Math.min(max, target + delta))
      if (next === target) return // 已到边界：放行默认
      e.preventDefault()
      target = next
      if (!raf) raf = requestAnimationFrame(tick)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])

  return { feedRef, following, unseen, scrollToLatest, releaseAuto, onScroll }
}

export function RuntimeLedger({
  runtimeLogs,
  visible,
}: {
  runtimeLogs: RuntimeLogFeed
  visible?: boolean
}) {
  const { language, t } = useAdminI18n()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deriveFeedRows localizes labels through t(); language triggers re-derivation after a language switch
  const rows = useMemo(() => deriveFeedRows(runtimeLogs.events, t), [language, runtimeLogs.events])
  const rowCount = rows.length

  // 首次翻开时逐行插入动画：先展示最新行，再向上依次插入历史行
  const [revealCount, setRevealCount] = useState(0)
  const [revealDone, setRevealDone] = useState(false)
  const hasRevealedRef = useRef(false)
  const prevVisibleRef = useRef(false)
  const revealIvRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    const became = visible && !prevVisibleRef.current
    prevVisibleRef.current = !!visible
    if (!became || hasRevealedRef.current) return
    hasRevealedRef.current = true

    if (rowCount === 0) {
      setRevealDone(true)
      return
    }

    const total = rowCount
    let n = 1 // 最新行（rows[total-1]）立即可见，通过 Math.max(1, revealCount) 保证
    revealIvRef.current = setInterval(() => {
      n++
      setRevealCount(n)
      if (n >= total) {
        clearInterval(revealIvRef.current!)
        setRevealDone(true)
      }
    }, 30)
    return () => {
      if (revealIvRef.current) clearInterval(revealIvRef.current)
    }
  }, [visible, rowCount])

  const { feedRef, following, unseen, scrollToLatest, releaseAuto, onScroll } = useLedgerScroll(
    rows,
    revealDone,
  )

  const hasInitialRows = useRef(false)
  // hero 大动画 + 已触发过的消息行 key
  const [heroes, setHeroes] = useState<Hero[]>([])
  const seenMsgRef = useRef<Set<string>>(new Set())
  const heroIdRef = useRef(0)

  // 首次加载时已存在的历史行：跳过入场动效 + 不触发 Hero Burst
  const initialKeysRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    // 第一批数据：记录初始行 key（跳过入场动效）+ 预填 seenMsgRef（阻止 Hero Burst）
    if (!hasInitialRows.current && rows.length > 0) {
      hasInitialRows.current = true
      rows.forEach((r) => {
        initialKeysRef.current.add(r.key)
        if (r.kind === 'msg_in' || r.kind === 'msg_out') seenMsgRef.current.add(r.key)
      })
    }
  }, [rows])

  // 新消息行触发巨型 emoji 冲屏（每个 key 仅一次）
  useEffect(() => {
    const fresh: Hero[] = []
    for (const r of rows) {
      if ((r.kind === 'msg_in' || r.kind === 'msg_out') && !seenMsgRef.current.has(r.key)) {
        seenMsgRef.current.add(r.key)
        fresh.push({ id: ++heroIdRef.current, type: r.kind })
      }
    }
    if (!fresh.length) return
    setHeroes((h) => [...h, ...fresh])
    const ids = new Set(fresh.map((f) => f.id))
    const timer = setTimeout(() => setHeroes((h) => h.filter((x) => !ids.has(x.id))), 1250)
    return () => clearTimeout(timer)
  }, [rows])

  return (
    <div className={lc('ledger')}>
      <div className={lc('ledger-feed-wrap')}>
        <TimelineFeed
          className={lc('ledger-feed')}
          ref={feedRef}
          onScroll={onScroll}
          onTouchStart={releaseAuto}
          aria-label={t('status.names_runtime_log_live_event_stream', {
            name: t('common.coworker'),
          })}
        >
          {runtimeLogs.error ? (
            <div className={lc('ledger-empty')}>
              {t('status.log_stream_error', { error: runtimeLogs.error })}
            </div>
          ) : rows.length === 0 ? (
            runtimeLogs.status === 'connected' ? (
              <div className={lc('ledger-empty')}>
                {t('status.no_runtime_events_yet_waiting_for_the_first_one')}
              </div>
            ) : (
              <LedgerSkeleton />
            )
          ) : (
            (revealDone ? rows : rows.slice(0, Math.max(1, revealCount))).map((row) => (
              <LedgerRow key={row.key} row={row} initial={initialKeysRef.current.has(row.key)} />
            ))
          )}
        </TimelineFeed>
        <button
          className={lc(`jump-btn ${!following && unseen > 0 ? 'show' : ''}`)}
          onClick={scrollToLatest}
          aria-label={t('status.back_to_latest_logs')}
        >
          <span className={lc('dot')} />
          <b>{t('status.count_new_logs', { count: unseen > 99 ? '99+' : unseen })}</b>{' '}
          <span className={lc('arr')}>↓</span>
        </button>

        {heroes.map((h) => (
          <HeroBurst key={h.id} type={h.type} />
        ))}
      </div>
    </div>
  )
}

function HeroBurst({ type }: { type: 'msg_in' | 'msg_out' }) {
  const color = type === 'msg_in' ? 'var(--ledger-in)' : 'var(--ledger-out)'
  const fc = { '--fc': color } as React.CSSProperties
  return (
    <>
      <div className={lc('hero-flash')} style={fc} />
      <div className={lc('hero-shock')} style={fc} />
      <div className={lc(`hero ${type === 'msg_in' ? 'in' : 'out'}`)}>
        {type === 'msg_in' ? '📨' : '✈️'}
      </div>
    </>
  )
}
