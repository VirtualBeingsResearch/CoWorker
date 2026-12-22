import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import {
  ADMIN_CREDENTIAL_USERNAME,
  ADMIN_PASSWORD_AUTOCOMPLETE,
  ADMIN_USERNAME_AUTOCOMPLETE,
} from '../lib/browserCredentials'
import { clearAdminToken, persistAdminToken, readAdminToken } from '../lib/adminToken'
import {
  Activity,
  AlarmClock,
  ArchiveRestore,
  BarChart3,
  Bot,
  Brain,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleGauge,
  Check,
  Clock3,
  CloudUpload,
  Database,
  ExternalLink,
  FileCode2,
  FileCog,
  FileText,
  Fingerprint,
  FolderOpen,
  HeartPulse,
  KeyRound,
  ListTodo,
  LogOut,
  MessagesSquare,
  Orbit,
  Pause,
  Play,
  RefreshCw,
  Save,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  TerminalSquare,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
  Pencil,
  Plus,
  RotateCcw,
  Users,
} from 'lucide-react'
import './admin.css'
import { settingsPanelLabels, settingsPanelRegistration } from './settings/registry'
import {
  COMMON_MODEL_PRICE_CURRENCIES,
  modelPriceCurrencyDetails,
  validateModelPrices,
} from './settings/modelPricing'
import { EditableCombobox } from './EditableCombobox'
import { Select } from './Select'
import type { SelectEntry, SelectOption } from './selectMenu'
import type { Json } from './settings/types'
import { useSettingsDraft } from './settings/useSettingsDraft'
import { CONFIG_LABELS } from './settings/configLabels'
import { configFieldPresentation } from './settings/configFieldPresentation'
import { SearchBackendOrderEditor } from './settings/searchBackends'
import { AdminLanguageSwitch, t, useAdminI18n } from '../i18n/admin'
import { loadInteractionHistoryPage } from './interactionHistory'
import {
  createBootstrapReconnectProof,
  resolveBootstrapAdminTarget,
  type BootstrapAdminTarget,
} from './bootstrapReconnect'
import { bootstrapTimezoneAdvice, detectBrowserTimezone } from './bootstrapTimezone'
import { AdminUsageOverview } from './UsageOverview'
import { AdminUsageAnalytics } from './UsageAnalytics'
import { LineNumberTextarea } from './LineNumberTextarea'
import { isTargetBubbleRecord, shouldShowInteractionContextAction } from './interactionNavigation'
import { bubbleTokenTotal, mergeBubbleEvent, mergeBubbleSnapshot } from './bubbleEvents'
import { useBubbleEventStream, type BubbleStreamStatus } from '../hooks/useBubbleEventStream'
import type { BubbleLifecycleEvent, UsageStats } from '../api/types'
import { SpritesPage } from './SpriteAdmin'
import { spriteIsPromotable, sortSprites, type SpriteListItem } from './sprites'
import { TriggerPanel } from './TriggerPanel'
import { SpriteIdentitySubject } from './SpriteIdentity'
import { PromptTemplateEditor, type PromptTemplateData } from './PromptTemplateEditor'
import { SubjectBar, useAdminSubject, withSpriteQuery } from './SubjectBar'
import {
  Empty,
  Field,
  Loading,
  Panel,
  TabBar,
  api,
  useLoad,
  useUrlParam,
  useUrlTab,
} from './primitives'
import {
  formatDate,
  formatDateTime,
  formatTime,
  localDateKey,
  localDateTimeInputToIso,
  pastedLogTimeToInput,
  setServerTimezone,
  timestampMillis,
  toAbsoluteIso,
  toLocalDateTimeInput,
} from '../lib/dateTime'
import { terminalText } from '../lib/terminalText'

type Section =
  | 'overview'
  | 'usage'
  | 'memory'
  | 'models'
  | 'settings'
  | 'runtime'
  | 'identity'
  | 'people'
  | 'sprites'
  | 'content'
  | 'relay'
  | 'audit'
type Workspace = 'overview' | 'operations' | 'configuration' | 'relationships' | 'advanced'
type RuntimeTab = 'tasks' | 'alarms' | 'logs' | 'maintenance'
type LifeState = 'live' | 'resting' | 'paused' | 'degraded' | 'quiet'
type AdminIdentity = { name: string; confirmation_name: string }

const NAV: Array<{
  id: Section
  label: string
  description: string
  workspace: Workspace
  icon: typeof Activity
}> = [
  {
    id: 'overview',
    label: '生命总览',
    description: '状态、模型用量和关键运行指标',
    workspace: 'overview',
    icon: HeartPulse,
  },
  {
    id: 'usage',
    label: '运行分析',
    description: 'Token、工具、技能与自主执行结果',
    workspace: 'overview',
    icon: BarChart3,
  },
  {
    id: 'runtime',
    label: '运行中心',
    description: '任务、触发器、运行账本与维护',
    workspace: 'operations',
    icon: Activity,
  },
  {
    id: 'memory',
    label: '记忆中心',
    description: '短期上下文、长期召回与并行思考记录',
    workspace: 'operations',
    icon: Database,
  },
  {
    id: 'audit',
    label: '诊断与审计',
    description: '事件循环健康与管理员操作记录',
    workspace: 'operations',
    icon: ShieldCheck,
  },
  {
    id: 'models',
    label: '模型编排',
    description: '主线模型、摘要与失败降级链',
    workspace: 'configuration',
    icon: Brain,
  },
  {
    id: 'settings',
    label: '运行设置',
    description: '连接、记忆与循环参数',
    workspace: 'configuration',
    icon: Settings2,
  },
  {
    id: 'identity',
    label: '身份档案',
    description: '主线与精灵的姓名、人格和提示词',
    workspace: 'relationships',
    icon: Fingerprint,
  },
  {
    id: 'sprites',
    label: '精灵',
    description: '持久化精灵、直聊与独立记忆',
    workspace: 'relationships',
    icon: Bot,
  },
  {
    id: 'people',
    label: '通信录',
    description: '人物与跨信道身份',
    workspace: 'relationships',
    icon: Users,
  },
  {
    id: 'content',
    label: '能力内容',
    description: 'Skill、Palace 与潜意识模式',
    workspace: 'advanced',
    icon: FileCog,
  },
  {
    id: 'relay',
    label: '远程访问',
    description: '安全连接自托管 Relay 或 Cloudflare Tunnel',
    workspace: 'advanced',
    icon: CloudUpload,
  },
]
const WORKSPACES: Array<{
  id: Workspace
  label: string
  mobileLabel: string
  description: string
  icon: typeof Activity
  sections: Section[]
}> = [
  {
    id: 'overview',
    label: '观测',
    mobileLabel: '总览',
    description: '状态、用量和关键指标',
    icon: HeartPulse,
    sections: ['overview', 'usage'],
  },
  {
    id: 'operations',
    label: '运维',
    mobileLabel: '运维',
    description: '任务、记忆与运行诊断',
    icon: Activity,
    sections: ['runtime', 'memory', 'audit'],
  },
  {
    id: 'configuration',
    label: '配置',
    mobileLabel: '配置',
    description: '模型连接与运行参数',
    icon: SlidersHorizontal,
    sections: ['models', 'settings'],
  },
  {
    id: 'relationships',
    label: '关系',
    mobileLabel: '人物',
    description: '身份与跨信道人物关系',
    icon: Users,
    sections: ['identity', 'sprites', 'people'],
  },
  {
    id: 'advanced',
    label: '扩展',
    mobileLabel: '高级',
    description: '能力与远程接入',
    icon: Sparkles,
    sections: ['content', 'relay'],
  },
]
const DEFAULT_SECTION_BY_WORKSPACE: Record<Workspace, Section> = {
  overview: 'overview',
  operations: 'runtime',
  configuration: 'models',
  relationships: 'identity',
  advanced: 'content',
}

const NavigationGuardContext = createContext<(owner: string, dirty: boolean) => void>(
  () => undefined,
)

function useNavigationGuard(owner: string, dirty: boolean) {
  const report = useContext(NavigationGuardContext)
  useEffect(() => {
    report(owner, dirty)
    return () => report(owner, false)
  }, [dirty, owner, report])
}

function sectionFromLocation(): Section {
  const requested = new URLSearchParams(window.location.search).get('section')
  return NAV.some((item) => item.id === requested) ? (requested as Section) : 'overview'
}

function workspaceForSection(section: Section) {
  const navItem = NAV.find((item) => item.id === section) || NAV[0]
  return WORKSPACES.find((workspace) => workspace.id === navItem.workspace) || WORKSPACES[0]
}

function sectionHref(next: Section) {
  const url = new URL(window.location.href)
  const current = sectionFromLocation()
  if (next === 'overview') url.searchParams.delete('section')
  else url.searchParams.set('section', next)
  if (next !== 'settings' || current !== 'settings') {
    url.searchParams.delete('group')
    url.searchParams.delete('source')
  }
  if (next !== 'runtime' || current !== 'runtime') {
    url.searchParams.delete('runtime_tab')
    url.searchParams.delete('log_start')
    url.searchParams.delete('log_end')
    url.searchParams.delete('log_type')
    url.searchParams.delete('log_seq')
    url.searchParams.delete('log_q')
    url.searchParams.delete('log_seq_start')
    url.searchParams.delete('log_seq_end')
    url.searchParams.delete('log_cursor')
  }
  if (next !== 'memory' || current !== 'memory') {
    url.searchParams.delete('memory_tab')
    url.searchParams.delete('thought_scope')
    url.searchParams.delete('bubble_id')
  }
  if (next !== 'usage') {
    const rawSubject = url.searchParams.get('subject') || ''
    if (rawSubject === 'all' || rawSubject === 'main') {
      url.searchParams.delete('subject')
    }
  }
  url.hash = ''
  return `${url.pathname}${url.search}${url.hash}`
}

function modelPricingHref() {
  const url = new URL(window.location.href)
  url.searchParams.set('section', 'settings')
  url.searchParams.set('group', 'llm')
  url.searchParams.delete('source')
  url.hash = 'model-pricing'
  return `${url.pathname}${url.search}${url.hash}`
}

function logTimeFromLocation(key: 'log_start' | 'log_end'): string {
  const value = new URLSearchParams(window.location.search).get(key) || ''
  return toAbsoluteIso(value)
}

function logTypeFromLocation(): string {
  const value = new URLSearchParams(window.location.search).get('log_type') || ''
  return /^[A-Za-z0-9_.:-]{1,120}$/.test(value) ? value : ''
}

function safeLocationParam(key: string, pattern: RegExp): string {
  const value = new URLSearchParams(window.location.search).get(key) || ''
  return pattern.test(value) ? value : ''
}

function boundedLocationParam(key: string, maxLength: number): string {
  const value = new URLSearchParams(window.location.search).get(key) || ''
  return value.length <= maxLength ? value : ''
}

function logSeqFromLocation(): number | null {
  const value = safeLocationParam('log_seq', /^\d+$/)
  const seq = value ? Number(value) : NaN
  return Number.isSafeInteger(seq) ? seq : null
}

function thoughtScopeFromLocation(): 'bubbles' | 'subconscious' {
  return new URLSearchParams(window.location.search).get('thought_scope') === 'subconscious'
    ? 'subconscious'
    : 'bubbles'
}

function bubbleIdFromLocation(): string {
  return safeLocationParam('bubble_id', /^bbl_[A-Za-z0-9_-]{1,160}$/)
}

function editableLogTimeValue(value: string): string {
  return value.replace('T', ' ').replace(/\.000$/, '')
}

function logTimeInputValue(value: string): string {
  return editableLogTimeValue(toLocalDateTimeInput(value))
}

function storedToken() {
  return readAdminToken()
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function generateCommunicationToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `cwct_v1_${bytesToBase64Url(bytes)}`
}

const EXTRA_TOKEN_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/
const RESERVED_EXTRA_TOKEN_NAMES = new Set(['api', 'control'])

function ExtraCommunicationTokens({
  tokens,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
  hot = false,
}: {
  tokens: Record<string, unknown>
  change: (value: Record<string, string>) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Json
  hot?: boolean
}) {
  const [newName, setNewName] = useState('')
  const [copyState, setCopyState] = useState<
    Record<string, 'idle' | 'copying' | 'copied' | 'error'>
  >({})
  const names = Object.keys(tokens).sort()
  const asSecrets = (): Record<string, string> =>
    Object.fromEntries(Object.entries(tokens).map(([name]) => [name, '']))
  const secretPath = (name: string) => `api.communication_tokens.${name}`
  const trimmedName = newName.trim()
  const nameValid =
    EXTRA_TOKEN_NAME_RE.test(trimmedName) &&
    !RESERVED_EXTRA_TOKEN_NAMES.has(trimmedName) &&
    !(trimmedName in tokens)
  const nameMessage = !trimmedName
    ? ''
    : RESERVED_EXTRA_TOKEN_NAMES.has(trimmedName)
      ? t('api 与 control 是保留短名')
      : trimmedName in tokens
        ? t('这个短名已经有一把令牌了')
        : EXTRA_TOKEN_NAME_RE.test(trimmedName)
          ? ''
          : t('短名会用作 openai:{短名} 地址：以小写字母开头，之后只能用小写字母、数字、- 和 _')
  const addToken = () => {
    const name = newName.trim()
    if (!EXTRA_TOKEN_NAME_RE.test(name) || RESERVED_EXTRA_TOKEN_NAMES.has(name) || name in tokens)
      return
    change({ ...asSecrets(), [name]: '' })
    setSecretInputs({ ...secretInputs, [secretPath(name)]: generateCommunicationToken() })
    setNewName('')
  }
  const copyToken = async (name: string) => {
    setCopyState((current) => ({ ...current, [name]: 'copying' }))
    try {
      const result = await api<Json>(`/api/admin/communication-tokens/${encodeURIComponent(name)}`)
      const token = String(result.communication_token || '')
      if (!token) throw new Error(t('通信令牌未配置'))
      await navigator.clipboard.writeText(token)
      setCopyState((current) => ({ ...current, [name]: 'copied' }))
    } catch {
      setCopyState((current) => ({ ...current, [name]: 'error' }))
    }
    window.setTimeout(() => {
      setCopyState((current) => ({ ...current, [name]: 'idle' }))
    }, 1600)
  }
  return (
    <div className="extra-tokens">
      <div className="config-section-heading">
        <div>
          <b>
            {t('OpenAI 额外通信令牌')}
            {hot && <em className="effect-badge hot">{t('立即生效')}</em>}
          </b>
          <small>
            {t(
              '由她经 openai:control 签发。这里只做备份：复制或作废。短名对应 openai:{短名}，轮换密钥不改地址。主令牌不能在此改写。',
            )}
          </small>
        </div>
      </div>
      {names.length ? (
        names.map((name) => {
          const status = secretStatus[secretPath(name)] || {}
          const state = copyState[name] || 'idle'
          return (
            <article className="extra-token-row" key={name}>
              <Field
                label={name}
                hint={
                  status.configured
                    ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
                    : t('新令牌将在保存后生效')
                }
              >
                <code>openai:{name}</code>
              </Field>
              <button
                type="button"
                className="ghost mini"
                disabled={state === 'copying' || !status.configured}
                title={t('复制通信令牌')}
                onClick={() => void copyToken(name)}
              >
                {t(
                  state === 'copied'
                    ? '通信令牌已复制'
                    : state === 'copying'
                      ? '正在复制…'
                      : state === 'error'
                        ? '通信令牌复制失败'
                        : '复制令牌',
                )}
              </button>
              <button
                type="button"
                className="danger-icon"
                title={t('作废额外令牌')}
                onClick={() => {
                  const next = asSecrets()
                  delete next[name]
                  change(next)
                  setSecretInputs(
                    Object.fromEntries(
                      Object.entries(secretInputs).filter(([path]) => path !== secretPath(name)),
                    ),
                  )
                }}
              >
                <Trash2 size={15} />
              </button>
            </article>
          )
        })
      ) : (
        <div className="provider-empty">
          {t('还没有额外通信令牌。她可以用 openai:control 签发；管理员也可在此增加一把以免卡住。')}
        </div>
      )}
      <div className="extra-token-add">
        <input
          value={newName}
          maxLength={32}
          onChange={(event) => setNewName(event.target.value)}
          placeholder={t('短名，如 cursor')}
        />
        <button type="button" className="ghost mini" onClick={addToken} disabled={!nameValid}>
          <Plus size={14} />
          {t('增加一把')}
        </button>
        {nameMessage && <small className="extra-token-hint">{nameMessage}</small>}
      </div>
    </div>
  )
}

function Login({ onReady }: { onReady: (identity: AdminIdentity) => void }) {
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    persistAdminToken(token)
    try {
      const result = await api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' })
      onReady(result)
    } catch (e) {
      clearAdminToken()
      setError(e instanceof Error ? e.message : t('验证失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="admin-login">
      <AdminLanguageSwitch className="admin-language-toggle-floating" />
      <section className="login-card">
        <div className="login-presence">
          <div className="login-sigil">
            <Orbit size={34} />
            <i />
            <i />
            <i />
          </div>
          <div>
            <p className="eyebrow">{t('本地控制台')}</p>
            <h1>{t('进入照看室')}</h1>
            <p className="login-copy">{t('查看生命迹象，调整她的运行方式，并谨慎触碰记忆。')}</p>
          </div>
          <div className="login-life-trace" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
          <div className="login-assurance">
            <span>
              <i />
              {t('本地值守')}
            </span>
            <span>{t('关闭页面后仍然保留')}</span>
          </div>
        </div>
        <div className="login-access">
          <p className="access-step">{t('访问步骤 01')}</p>
          <div>
            <h2>{t('确认照看权限')}</h2>
            <p>{t('使用管理员令牌开启这次值守会话。')}</p>
          </div>
          <form onSubmit={submit}>
            <input
              className="credential-username"
              type="text"
              name="username"
              value={ADMIN_CREDENTIAL_USERNAME}
              autoComplete={ADMIN_USERNAME_AUTOCOMPLETE}
              readOnly
              tabIndex={-1}
              aria-hidden="true"
            />
            <label>
              <span>{t('管理员令牌')}</span>
              <div className="token-input">
                <KeyRound size={17} />
                <input
                  autoFocus
                  type="password"
                  name="password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={t('输入 ADMIN__TOKEN')}
                  autoComplete={ADMIN_PASSWORD_AUTOCOMPLETE}
                />
              </div>
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="primary" disabled={!token || busy}>
              {busy ? t('正在确认…') : t('进入值守台')}
              <ChevronRight size={16} />
            </button>
          </form>
          <a href="/">
            {t('返回生命体主页')} <ChevronRight size={14} />
          </a>
        </div>
      </section>
    </main>
  )
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  qwen: '通义千问',
  zhipu: '智谱 GLM',
  minimax: 'MiniMax',
  'opencode-go': 'OpenCode Go',
  openai_compatible: '通用 OpenAI 兼容',
  anthropic_compatible: '通用 Anthropic 兼容',
  openai_responses_compatible: '通用 OpenAI Responses 兼容',
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  xai: 'xAI',
  'moonshotai-cn': 'Moonshot CN (Kimi)',
  moonshotai: 'Moonshot (Kimi)',
  groq: 'Groq',
  mistral: 'Mistral',
  opencode: 'OpenCode',
}
const PROVIDER_CATEGORY_LABELS: Record<string, string> = {
  featured: '常用供应商',
  builtin: '更多内置供应商',
  generic: '通用兼容协议',
}
// Older backends do not send provider_types; keep the original flat list for them.
const FALLBACK_PROVIDER_TYPES: Json[] = [
  'openai',
  'anthropic',
  'deepseek',
  'qwen',
  'zhipu',
  'minimax',
  'opencode-go',
  'openai_compatible',
].map((type) => ({ type }))
const THINKING_EFFORT_OPTIONS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const PROVIDER_DEFAULT_MODELS: Record<string, string> = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-6.1-sol',
  deepseek: 'deepseek-flash',
  qwen: 'qwen3.8-max',
  zhipu: 'glm-5.3',
  minimax: 'MiniMax-M3',
  'opencode-go': 'deepseek-v4.1-flash',
}
// Locale names stay in their own language in both UI locales.
const LOCALE_OPTIONS: SelectOption[] = [
  { value: 'zh-CN', label: '简体中文 (zh-CN)' },
  { value: 'en', label: 'English (en)' },
]
const thinkingEffortOptions = (): SelectOption[] =>
  THINKING_EFFORT_OPTIONS.map((level) => ({ value: level, label: level || t('Provider 默认') }))
const providerOptions = (names: string[]): SelectOption[] =>
  names.map((name) => ({ value: name, label: name }))

function providerTypeLabel(item: Json) {
  const type = String(item.type)
  return t(PROVIDER_LABELS[type] || item.label || type)
}

function providerTypeSelectEntries(descriptors: Json[], currentValue: string): SelectEntry[] {
  const known = new Set(descriptors.map((item: Json) => String(item.type)))
  const option = (item: Json): SelectOption => ({
    value: String(item.type),
    label: providerTypeLabel(item),
  })
  const extra: SelectOption[] =
    currentValue && !known.has(currentValue)
      ? [{ value: currentValue, label: t(PROVIDER_LABELS[currentValue] || currentValue) }]
      : []
  const categories = Object.keys(PROVIDER_CATEGORY_LABELS)
  if (!descriptors.some((item: Json) => categories.includes(item.category)))
    return [...descriptors.map(option), ...extra]
  const grouped = categories.flatMap((category) => {
    const items = descriptors.filter((item: Json) => item.category === category)
    return items.length
      ? [{ label: t(PROVIDER_CATEGORY_LABELS[category]), options: items.map(option) }]
      : []
  })
  return [
    ...grouped,
    ...descriptors.filter((item: Json) => !categories.includes(item.category)).map(option),
    ...extra,
  ]
}

function preferredModelFor(providerType: string, models: string[], explicitDefault = '') {
  if (explicitDefault && (models.length === 0 || models.includes(explicitDefault)))
    return explicitDefault
  const preferred = PROVIDER_DEFAULT_MODELS[providerType]
  return preferred && models.includes(preferred) ? preferred : models[0] || ''
}

const BOOTSTRAP_CONFIG_GROUP_ORDER = [
  'llm',
  'memory',
  'agent',
  'web_search',
  'i18n',
  'api',
  'relay',
  'channel_access',
  'wecom',
  'weixin',
  'telegram',
]
const BOOTSTRAP_CONFIG_GROUP_LABELS: Record<string, string> = {
  llm: '模型与 Provider',
  memory: '记忆系统',
  agent: 'Agent 循环',
  web_search: '联网搜索',
  i18n: '运行语言',
  api: 'API 服务',
  relay: '远程访问',
  channel_access: '信道访问',
  wecom: '企业微信',
  weixin: '微信 Claw',
  telegram: 'Telegram',
}
const BOOTSTRAP_CONFIG_GROUP_NOTES: Record<string, string> = {
  llm: '首个 Provider 连接由上方统一生成；这里可以继续设置输出预算、摘要、视觉与降级链。',
  memory: '短期上下文、压缩树、自动召回、记忆抽取与人物记忆。',
  agent: '目录、轮询、批处理、Bubble、潜意识和主动运行的全部循环参数。',
  web_search: '拖动调整自动顺序，并填写各搜索后端的密钥。',
  i18n: '控制系统 Prompt、工具说明和运行时通知所使用的语言。',
  api: '公开访问地址、内部监听地址、端口、跨域来源与桌面通信凭据。',
  relay: '自托管 Relay 的连接、实例身份与认证参数。',
  channel_access: '所有信道的入站和出站 participant 匹配规则。',
  wecom: '每个实例独立保存 Bot ID、Secret 与 WebSocket 地址，可同时连接多个企业微信 Bot。',
  weixin: '个人微信 ClawBot 的全局启用状态；账号配对需初始化后完成。',
  telegram: '每个实例独立保存 Token、长轮询 offset 与已知 chat；同一 chat 可通过多个实例接入。',
}
const BOOTSTRAP_CONFIG_EXCLUSIONS = new Set([
  'llm.default_provider',
  'llm.default_model',
  'llm.managed_providers',
  'llm.providers_file',
  'llm.runtime_config_file',
  'admin.token',
  'admin.config_file',
])
function bootstrapFieldVisible(group: string, key: string) {
  const path = `${group}.${key}`
  if (BOOTSTRAP_CONFIG_EXCLUSIONS.has(path)) return false
  return !(group === 'llm' && /_(api_key|base_url)$/.test(key))
}

const BOOTSTRAP_CONFIG_HIDDEN_GROUPS = new Set(['desktop_updates'])
function bootstrapConfigurationGroups(configuration: Json) {
  const visible = Object.keys(configuration).filter(
    (group) => !BOOTSTRAP_CONFIG_HIDDEN_GROUPS.has(group),
  )
  const known = BOOTSTRAP_CONFIG_GROUP_ORDER.filter((group) => configuration[group] !== undefined)
  const extensions = visible.filter(
    (group) => group !== 'admin' && !BOOTSTRAP_CONFIG_GROUP_ORDER.includes(group),
  )
  return [...known, ...extensions]
}

function bootstrapConfigurationChanges(baseline: Json, draft: Json) {
  const changes: Json = {}
  for (const group of bootstrapConfigurationGroups(draft)) {
    if (group === 'channel_access') {
      if (JSON.stringify(baseline[group] || {}) !== JSON.stringify(draft[group] || {}))
        changes[group] = structuredClone(draft[group] || {})
      continue
    }
    const groupChanges: Json = {}
    for (const [key, value] of Object.entries(draft[group] || {})) {
      if (!bootstrapFieldVisible(group, key)) continue
      if (JSON.stringify(baseline[group]?.[key]) !== JSON.stringify(value))
        groupChanges[key] = structuredClone(value)
    }
    if (Object.keys(groupChanges).length) changes[group] = groupChanges
  }
  return changes
}

function BootstrapConfigurationEditor({
  baseline,
  value,
  change,
  replaceGroup,
  secretInputs,
  setSecretInputs,
  secretStatus,
  invalidPaths,
  setJsonValidity,
  initialGroup = 'llm',
}: {
  baseline: Json
  value: Json
  change: (group: string, key: string, value: unknown) => void
  replaceGroup: (group: string, value: Json) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Json
  invalidPaths: Set<string>
  setJsonValidity: (path: string, valid: boolean) => void
  initialGroup?: string
}) {
  const [group, setGroup] = useState(initialGroup)
  const panelRef = useRef<HTMLElement>(null)
  const groups = bootstrapConfigurationGroups(value)
  const fields = Object.entries(value[group] || {}).filter(
    ([key]) =>
      bootstrapFieldVisible(group, key) &&
      !(group === 'web_search' && (key === 'provider_order' || key === 'disabled_providers')),
  )
  const groupDirty =
    JSON.stringify(baseline[group] || {}) !== JSON.stringify(value[group] || {}) ||
    Object.entries(secretInputs).some(([path, secret]) => path.startsWith(`${group}.`) && secret)
  const reset = () => {
    replaceGroup(group, structuredClone(baseline[group] || {}))
    setSecretInputs(
      Object.fromEntries(
        Object.entries(secretInputs).filter(([path]) => !path.startsWith(`${group}.`)),
      ),
    )
  }
  const CustomSettingsPanel = ['channel_access', 'telegram', 'wecom'].includes(group)
    ? settingsPanelRegistration(group)?.component
    : undefined
  useEffect(() => {
    panelRef.current?.scrollTo({ top: 0, behavior: 'auto' })
  }, [group])
  return (
    <div className="bootstrap-config-workbench">
      <nav aria-label={t('完整初始化配置组')}>
        {groups.map((key) => {
          const dirty =
            JSON.stringify(baseline[key] || {}) !== JSON.stringify(value[key] || {}) ||
            Object.entries(secretInputs).some(
              ([path, secret]) => path.startsWith(`${key}.`) && secret,
            )
          return (
            <button
              type="button"
              className={group === key ? 'active' : ''}
              onClick={() => setGroup(key)}
              key={key}
            >
              <span>
                {t(BOOTSTRAP_CONFIG_GROUP_LABELS[key] || key)}
                {dirty && <i />}
              </span>
              <ChevronRight size={13} />
            </button>
          )
        })}
      </nav>
      <section className="bootstrap-config-panel" ref={panelRef}>
        <header>
          <div>
            <b>{t(BOOTSTRAP_CONFIG_GROUP_LABELS[group] || group)}</b>
            <small>{t(BOOTSTRAP_CONFIG_GROUP_NOTES[group] || '')}</small>
          </div>
          <button type="button" className="ghost mini" disabled={!groupDirty} onClick={reset}>
            <RotateCcw size={13} />
            {t('恢复推荐值')}
          </button>
        </header>
        {group === 'llm' && (
          <div className="bootstrap-config-managed">
            <ShieldCheck size={15} />
            <span>
              <b>{t('首个连接由基础设置管理')}</b>
              <small>
                {t('Provider、启动模型、API Key 和 Base URL 会以页面上方填写的连接为准。')}
              </small>
            </span>
          </div>
        )}
        {group === 'web_search' && (
          <SearchBackendOrderEditor
            value={value.web_search || {}}
            onChange={(key, next) => change('web_search', key, next)}
          />
        )}
        {CustomSettingsPanel ? (
          <CustomSettingsPanel
            value={value[group] || {}}
            change={(key, next) => change(group, key, next)}
            apply={async () => true}
            dirty={groupDirty}
            saving={false}
            request={api}
            secretInputs={secretInputs}
            setSecretInputs={setSecretInputs}
            secretStatus={secretStatus}
          />
        ) : (
          <div className="bootstrap-config-grid">
            {fields.map(([key, fieldValue]) => {
              const path = `${group}.${key}`
              return (
                <ConfigurationField
                  key={key}
                  path={path}
                  value={fieldValue}
                  change={(next) => change(group, key, next)}
                  secretInputs={secretInputs}
                  setSecretInputs={setSecretInputs}
                  secretStatus={secretStatus}
                  setJsonValidity={setJsonValidity}
                  passiveMode={Boolean(value.agent?.passive_mode)}
                />
              )
            })}
          </div>
        )}
        {invalidPaths.size > 0 &&
          Array.from(invalidPaths).some(
            (path) => path === group || path.startsWith(`${group}.`),
          ) && (
            <p className="field-error" role="alert">
              {t('请先修正这个配置组中的 JSON 格式。')}
            </p>
          )}
      </section>
    </div>
  )
}

function FirstRun({ data, onComplete }: { data: Json; onComplete: () => void }) {
  const { language } = useAdminI18n()
  const catalogs = data.providers || []
  const configurationDefaults = data.defaults?.configuration || {}
  const [detectedTimezone] = useState(() => detectBrowserTimezone())
  const [configurationBaseline] = useState<Json>(() => structuredClone(configurationDefaults))
  const initialType = catalogs.some((item: Json) => item.type === 'deepseek')
    ? 'deepseek'
    : catalogs[0]?.type || 'openai'
  const [providerType, setProviderType] = useState(initialType)
  const [remoteModels, setRemoteModels] = useState<Record<string, string[]>>({})
  const staticModels: string[] =
    catalogs.find((item: Json) => item.type === providerType)?.models || []
  const models: string[] = remoteModels[providerType] || staticModels
  const providerDefaultModel: string =
    catalogs.find((item: Json) => item.type === providerType)?.default_model || ''
  const preferredModel = preferredModelFor(providerType, models, providerDefaultModel)
  const [model, setModel] = useState(preferredModel)
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [name, setName] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [discoveryError, setDiscoveryError] = useState('')
  const [configuration, setConfiguration] = useState<Json>(() =>
    structuredClone(configurationBaseline),
  )
  const [configurationSecrets, setConfigurationSecrets] = useState<Record<string, string>>({})
  const [invalidConfigurationPaths, setInvalidConfigurationPaths] = useState<Set<string>>(new Set())
  const [customModelCapabilities, setCustomModelCapabilities] = useState({
    tools: false,
    vision: false,
    video: false,
  })
  const submitInFlight = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<'form' | 'restarting'>('form')
  const [restartTarget, setRestartTarget] = useState<BootstrapAdminTarget | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [advancedInitialGroup, setAdvancedInitialGroup] = useState('llm')
  const advancedReturnFocus = useRef<HTMLButtonElement | null>(null)
  const normalizedModel = model.trim()
  const normalizedName = name.trim()
  const nameExamples =
    language === 'en' ? ['Mira', 'Rowan', 'Nova', 'Sol'] : ['阿澈', '星野', 'Nova', 'Mira']
  const productStyleName = /(?:coworker|co-worker|assistant|bot|助手|助理|机器人)$/i.test(
    normalizedName,
  )
  const customModel = normalizedModel !== '' && !staticModels.includes(normalizedModel)
  const passiveMode = Boolean(configuration.agent?.passive_mode)
  const serverTimezone =
    typeof data.server_timezone === 'string' && data.server_timezone.trim()
      ? data.server_timezone.trim()
      : t('未能读取')
  const timezoneAdvice = bootstrapTimezoneAdvice(detectedTimezone)
  const timezoneAdviceText = t(
    '检测到浏览器使用 {{browserTimezone}}。Coworker 不会修改系统时区；若时间显示不一致，建议在容器或启动环境中使用：',
    {
      browserTimezone: timezoneAdvice.detectedTimezone,
    },
  )
  const changeConfiguration = (group: string, key: string, next: unknown) =>
    setConfiguration((current) => ({
      ...current,
      [group]: { ...(current[group] || {}), [key]: next },
    }))
  const replaceConfigurationGroup = (group: string, next: Json) =>
    setConfiguration((current) => ({ ...current, [group]: next }))
  const setConfigurationJsonValidity = useCallback(
    (path: string, valid: boolean) =>
      setInvalidConfigurationPaths((current) => {
        const next = new Set(current)
        if (valid) next.delete(path)
        else next.add(path)
        if (next.size === current.size && Array.from(next).every((item) => current.has(item)))
          return current
        return next
      }),
    [],
  )
  const setPassiveMode = (next: boolean) => changeConfiguration('agent', 'passive_mode', next)
  const openAdvanced = (group: string, trigger: HTMLButtonElement) => {
    advancedReturnFocus.current = trigger
    setAdvancedInitialGroup(group)
    setAdvancedOpen(true)
  }
  const closeAdvanced = () => {
    setAdvancedOpen(false)
    window.requestAnimationFrame(() => advancedReturnFocus.current?.focus())
  }

  const changeProvider = (nextProvider: string) => {
    const nextMeta = catalogs.find((item: Json) => item.type === nextProvider)
    const nextModels: string[] = remoteModels[nextProvider] || nextMeta?.models || []
    setProviderType(nextProvider)
    setModel(preferredModelFor(nextProvider, nextModels, nextMeta?.default_model || ''))
    setCustomModelCapabilities({ tools: false, vision: false, video: false })
    setDiscoveryError('')
  }

  const discoverModels = async () => {
    if (!apiKey.trim() || discovering) return
    setDiscovering(true)
    setDiscoveryError('')
    try {
      const result = await api<Json>('/api/admin/model/discover', {
        method: 'POST',
        body: JSON.stringify({
          provider_type: providerType,
          api_key: apiKey.trim(),
          base_url: baseUrl.trim(),
        }),
      })
      const nextModels: string[] = Array.isArray(result.models) ? result.models.map(String) : []
      setRemoteModels((current) => ({ ...current, [providerType]: nextModels }))
      if (nextModels.length)
        setModel(preferredModelFor(providerType, nextModels, providerDefaultModel))
      if (result.error) setDiscoveryError(String(result.error))
    } catch (discoverError) {
      setDiscoveryError(
        discoverError instanceof Error ? discoverError.message : t('模型目录拉取失败'),
      )
    } finally {
      setDiscovering(false)
    }
  }

  useEffect(() => {
    if (!advancedOpen) return
    const previousOverflow = document.body.style.overflow
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeAdvanced()
    }
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [advancedOpen])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (submitInFlight.current) return
    submitInFlight.current = true
    setSubmitting(true)
    setError('')
    try {
      const target = resolveBootstrapAdminTarget(
        window.location.href,
        configurationDefaults.api || {},
        configuration.api || {},
      )
      const reconnectProof = createBootstrapReconnectProof()
      await api('/api/admin/bootstrap', {
        method: 'POST',
        body: JSON.stringify({
          provider_type: providerType,
          model: normalizedModel,
          api_key: apiKey,
          base_url: baseUrl,
          coworker_name: normalizedName,
          reconnect_proof: reconnectProof,
          model_capabilities: customModel ? customModelCapabilities : null,
          configuration: bootstrapConfigurationChanges(configurationDefaults, configuration),
          secrets: Object.fromEntries(
            Object.entries(configurationSecrets).filter(([, value]) => value !== ''),
          ),
        }),
      })
      setRestartTarget(target)
      setPhase('restarting')
      const deadline = Date.now() + 90_000
      const waitUntilReady = async () => {
        while (Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 1500))
          try {
            if (target.originChanged) {
              const response = await fetch(target.reconnectUrl, { cache: 'no-store' })
              if (!response.ok) throw new Error('Coworker reconnect probe is not ready')
              const probe = await response.json()
              if (probe.proof !== reconnectProof)
                throw new Error('Coworker reconnect proof mismatch')
              window.location.replace(target.adminUrl)
              return
            }
            const status = await api<Json>('/api/admin/bootstrap')
            if (!status.required) {
              onComplete()
              return
            }
          } catch {
            /* Restart temporarily closes the connection. */
          }
        }
        setError(
          t(
            target.originChanged
              ? '新管理员地址暂时无法访问，请稍后通过下方地址打开。'
              : '配置已经保存，但服务仍在重启。请稍后刷新页面。',
          ),
        )
      }
      void waitUntilReady()
    } catch (e) {
      submitInFlight.current = false
      setSubmitting(false)
      setError(e instanceof Error ? e.message : t('初始化失败'))
    }
  }

  return (
    <main className="admin-login admin-bootstrap">
      <AdminLanguageSwitch className="admin-language-toggle-floating" />
      <section className="bootstrap-card">
        <aside className="bootstrap-rail">
          <div className="login-sigil">
            <Orbit size={32} />
            <i />
            <i />
            <i />
          </div>
          <p className="eyebrow">{t('初始设置')}</p>
          <h1>
            {t('接通她的')}
            <br />
            {t('第一束信号')}
          </h1>
          <p>{t('管理员入口已经准备好。再连接一个模型服务，Coworker 就能开始工作。')}</p>
          <ol className="awakening-circuit">
            <li className="done">
              <span>
                <KeyRound size={16} />
              </span>
              <div>
                <b>{t('访问凭证')}</b>
                <small>{t('已安全生成并保存')}</small>
              </div>
            </li>
            <li className={phase === 'form' ? 'active' : 'done'}>
              <span>
                <Brain size={16} />
              </span>
              <div>
                <b>{t('模型连接')}</b>
                <small>{phase === 'form' ? t('等待填写') : t('配置已写入')}</small>
              </div>
            </li>
            <li className={phase === 'restarting' ? 'active' : ''}>
              <span>
                <RefreshCw size={16} />
              </span>
              <div>
                <b>{t('唤醒运行')}</b>
                <small>{phase === 'restarting' ? t('正在安全重启') : t('完成后自动进行')}</small>
              </div>
            </li>
          </ol>
        </aside>
        <section className="bootstrap-form-stage">
          {phase === 'restarting' ? (
            <div className="bootstrap-restarting" role="status">
              <div className="restart-orbit">
                <Orbit size={34} />
                <i />
                <i />
              </div>
              <p className="access-step">{t('设置步骤 03')}</p>
              <h2>{t('正在带着新配置醒来')}</h2>
              <p>
                {t(
                  restartTarget?.originChanged
                    ? '管理员访问地址已变更。服务恢复后会自动前往新地址；浏览器会要求你在新地址重新输入管理员令牌。'
                    : '页面会在服务恢复后自动进入照看室，不需要重复填写。',
                )}
              </p>
              {restartTarget?.originChanged && (
                <div className="bootstrap-reconnect-target">
                  <span>{t('新的管理员地址')}</span>
                  <code>{restartTarget.adminUrl}</code>
                  <a className="primary" href={restartTarget.adminUrl}>
                    {t('立即前往新地址')}
                    <ChevronRight size={15} />
                  </a>
                </div>
              )}
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <>
              <div className="bootstrap-heading">
                <p className="access-step">{t('设置步骤 02')}</p>
                <h2>{t('配置第一个模型连接')}</h2>
                <p>
                  {t('这些值会写入本地管理配置，不需要创建')} <code>.env</code>
                  {t('。')}
                </p>
              </div>
              <form className="bootstrap-form" onSubmit={submit}>
                <div className="bootstrap-sections">
                  <section className="bootstrap-section">
                    <header className="bootstrap-section-head">
                      <span className="bootstrap-section-index">01</span>
                      <div>
                        <h3>{t('模型连接')}</h3>
                        <p>{t('选择一个 Provider，填写 API Key；模型目录可以实时拉取。')}</p>
                      </div>
                    </header>
                    <div className="bootstrap-grid">
                      <label>
                        <span>{t('供应商类型')}</span>
                        <Select
                          value={providerType}
                          onChange={changeProvider}
                          options={providerTypeSelectEntries(catalogs, providerType)}
                        />
                      </label>
                      <div className="bootstrap-model-field">
                        <label id="bootstrap-model-label" htmlFor="bootstrap-model-input">
                          {t('启动模型')}
                        </label>
                        <EditableCombobox
                          id="bootstrap-model-input"
                          value={model}
                          options={models.map((item: string) => ({ value: item }))}
                          onChange={(next) => {
                            setModel(next)
                            setCustomModelCapabilities({
                              tools: false,
                              vision: false,
                              video: false,
                            })
                          }}
                          placeholder={t('选择推荐模型或输入模型 ID')}
                          emptyMessage={t('没有匹配的推荐模型；仍可直接使用当前模型 ID。')}
                          toggleLabel={t('展开推荐模型')}
                        />
                      </div>
                      <label>
                        <span>API Key</span>
                        <input
                          autoFocus
                          required
                          type="password"
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={t('只会保存到本机配置')}
                          autoComplete="new-password"
                        />
                      </label>
                      <label>
                        <span>
                          {t('自定义 Base URL')} <em>{t('可选')}</em>
                        </span>
                        <div className="bootstrap-base-url-row">
                          <input
                            type="url"
                            value={baseUrl}
                            onChange={(e) => setBaseUrl(e.target.value)}
                            placeholder={t('使用官方地址时留空')}
                          />
                          <button
                            type="button"
                            className="ghost mini"
                            disabled={!apiKey.trim() || discovering}
                            onClick={() => void discoverModels()}
                          >
                            {t(discovering ? '正在拉取模型目录…' : '拉取模型目录')}
                          </button>
                        </div>
                        {discoveryError && (
                          <small className="field-error" role="alert">
                            {discoveryError}
                          </small>
                        )}
                      </label>
                    </div>
                    {customModel && (
                      <div className="bootstrap-model-warning bootstrap-model-capabilities">
                        <TriangleAlert size={17} />
                        <div>
                          <b>{t('声明这个自定义模型的能力')}</b>
                          <p>
                            {t(
                              '初始化不会发起可能计费的在线探测。请按当前 API 服务的实际能力选择；主模型必须支持工具调用。',
                            )}
                          </p>
                          <div className="model-capability-toggles">
                            <label>
                              <input
                                type="checkbox"
                                checked={customModelCapabilities.tools}
                                onChange={(e) =>
                                  setCustomModelCapabilities((current) => ({
                                    ...current,
                                    tools: e.target.checked,
                                  }))
                                }
                              />
                              <span>
                                {t('工具调用')}
                                <small>{t('主模型必需')}</small>
                              </span>
                            </label>
                            <label>
                              <input
                                type="checkbox"
                                checked={customModelCapabilities.vision}
                                onChange={(e) =>
                                  setCustomModelCapabilities((current) => ({
                                    ...current,
                                    vision: e.target.checked,
                                    video: e.target.checked ? current.video : false,
                                  }))
                                }
                              />
                              <span>
                                {t('图片理解')}
                                <small>{t('接受图片输入')}</small>
                              </span>
                            </label>
                            <label>
                              <input
                                type="checkbox"
                                checked={customModelCapabilities.video}
                                onChange={(e) =>
                                  setCustomModelCapabilities((current) => ({
                                    ...current,
                                    video: e.target.checked,
                                    vision: e.target.checked ? true : current.vision,
                                  }))
                                }
                              />
                              <span>
                                {t('视频理解')}
                                <small>{t('接受原生视频输入')}</small>
                              </span>
                            </label>
                          </div>
                          {!customModelCapabilities.tools && (
                            <p className="field-error" role="alert">
                              {t('当前模型不能作为主模型：请确认它支持工具调用，或选择其他模型。')}
                            </p>
                          )}
                        </div>
                      </div>
                    )}
                  </section>
                  <section className="bootstrap-section">
                    <header className="bootstrap-section-head">
                      <span className="bootstrap-section-index">02</span>
                      <div>
                        <h3>{t('伙伴身份')}</h3>
                        <p>{t('名字可留空，她之后可以自己决定。')}</p>
                      </div>
                    </header>
                    <div className="bootstrap-name-field">
                      <label>
                        <span>
                          {t('给新伙伴取个名字')} <em>{t('可选')}</em>
                        </span>
                        <input
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder={t('例如：阿澈、星野、Nova、Mira')}
                        />
                      </label>
                      <p>
                        {t(
                          '像给孩子取名一样，选择一个自然的称呼，不需要添加 Coworker、助手或 Bot 等产品后缀。留空时，她以后也可以自己取名。',
                        )}
                      </p>
                      <div className="bootstrap-name-examples" aria-label={t('名字举例，仅作说明')}>
                        <small>{t('仅作举例，不是推荐')}</small>
                        {nameExamples.map((example) => (
                          <span key={example}>{example}</span>
                        ))}
                      </div>
                      {productStyleName && (
                        <div className="bootstrap-name-warning">
                          <TriangleAlert size={14} />
                          {t('这个名字更像产品标识。可以试试更自然、能直接呼唤的名字。')}
                        </div>
                      )}
                    </div>
                  </section>
                  <section className="bootstrap-section">
                    <header className="bootstrap-section-head">
                      <span className="bootstrap-section-index">03</span>
                      <div>
                        <h3>{t('运行偏好')}</h3>
                        <p>{t('思考强度、运行语言和启动模式会随本次初始化写入。')}</p>
                      </div>
                    </header>
                    <div className="bootstrap-grid">
                      <label>
                        <span>
                          {t('主线思考强度')} <em>{t('可选')}</em>
                        </span>
                        <Select
                          value={configuration.llm?.thinking_effort || ''}
                          onChange={(effort) =>
                            changeConfiguration('llm', 'thinking_effort', effort)
                          }
                          options={thinkingEffortOptions()}
                        />
                      </label>
                      <label>
                        <span>{t('运行语言')}</span>
                        <Select
                          value={configuration.i18n?.locale || 'zh-CN'}
                          onChange={(locale) => changeConfiguration('i18n', 'locale', locale)}
                          options={LOCALE_OPTIONS}
                        />
                        <small>
                          {t('控制系统 Prompt、工具说明和运行时通知；界面语言用右上角切换')}
                        </small>
                      </label>
                    </div>
                    <div className="bootstrap-runtime-defaults">
                      <div className="bootstrap-runtime-default">
                        <Clock3 size={17} />
                        <span>
                          <small className="bootstrap-runtime-label">
                            {t('运行时区')}
                            <em> · {t('由系统环境决定')}</em>
                          </small>
                          <b>
                            <code>
                              {t('服务器')} · {serverTimezone}
                            </code>
                          </b>
                          {timezoneAdvice.available && (
                            <small
                              className="bootstrap-timezone-guidance"
                              role="note"
                              aria-label={timezoneAdviceText}
                              title={timezoneAdviceText}
                            >
                              <TriangleAlert size={10} />
                              <span>
                                <span>{t('仅提醒 · 建议')}</span>
                                <code>{timezoneAdvice.recommendation}</code>
                              </span>
                            </small>
                          )}
                        </span>
                      </div>
                      <div
                        className="bootstrap-mode-inline"
                        role="radiogroup"
                        aria-label={t('启动模式')}
                      >
                        <span>
                          <small>{t('启动模式')}</small>
                          <b>
                            {t(
                              passiveMode
                                ? '只响应外部事件 · 面向开发者'
                                : '会自主继续推进 · 推荐给大多数用户',
                            )}
                          </b>
                        </span>
                        <div>
                          <button
                            type="button"
                            className={!passiveMode ? 'active' : ''}
                            role="radio"
                            aria-checked={!passiveMode}
                            onClick={() => setPassiveMode(false)}
                          >
                            {t('主动模式')}
                          </button>
                          <button
                            type="button"
                            className={passiveMode ? 'active' : ''}
                            role="radio"
                            aria-checked={passiveMode}
                            onClick={() => setPassiveMode(true)}
                          >
                            {t('Passive 模式')}
                          </button>
                        </div>
                      </div>
                      {passiveMode && (
                        <div className="bootstrap-passive-guidance">
                          <TriangleAlert size={16} />
                          <p>
                            <b>{t('第一次运行需要由你开始')}</b>
                            <span>
                              {t(
                                '初始化完成后，请在管理员总览点击“继续运行”。第一次唤醒会参与形成她对这个世界最初的记忆。',
                              )}
                            </span>
                          </p>
                        </div>
                      )}
                    </div>
                  </section>
                </div>
                {error && (
                  <p className="form-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="bootstrap-submit-row">
                  <button
                    type="button"
                    className="bootstrap-advanced-trigger"
                    onClick={(event) => openAdvanced('llm', event.currentTarget)}
                  >
                    <SlidersHorizontal size={16} />
                    <span>
                      <b>{t('高级初始化')}</b>
                      <small>{t('全部参数')}</small>
                    </span>
                  </button>
                  <button
                    className="primary"
                    disabled={
                      submitting ||
                      !apiKey.trim() ||
                      !normalizedModel ||
                      invalidConfigurationPaths.size > 0 ||
                      (customModel && !customModelCapabilities.tools)
                    }
                  >
                    {t(
                      submitting
                        ? '正在保存…'
                        : passiveMode
                          ? '保存，等待第一次继续'
                          : '保存并唤醒',
                    )}{' '}
                    <ChevronRight size={16} />
                  </button>
                </div>
                {advancedOpen && (
                  <div
                    className="modal-layer bootstrap-advanced-layer"
                    onMouseDown={(event) => {
                      if (event.target === event.currentTarget) closeAdvanced()
                    }}
                  >
                    <section
                      className="bootstrap-advanced-dialog"
                      role="dialog"
                      aria-modal="true"
                      aria-labelledby="bootstrap-advanced-title"
                    >
                      <header>
                        <div>
                          <span>{t('高级初始化')}</span>
                          <h3 id="bootstrap-advanced-title">{t('高级初始化 · 全部参数')}</h3>
                          <p>
                            {t(
                              '初始化时即可调整运行设置中的完整配置面；未修改的字段继续使用推荐值。',
                            )}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={t('关闭高级初始化')}
                          title={t('关闭')}
                          onClick={closeAdvanced}
                          autoFocus
                        >
                          <X size={16} />
                        </button>
                      </header>
                      <div className="bootstrap-advanced-scroll">
                        <div className="bootstrap-config-intro">
                          <Database size={17} />
                          <p>
                            <b>{t('完整配置工作台')}</b>
                            <span>
                              {t(
                                '共覆盖模型、记忆、Agent、运行语言、API、Relay、信道与微信。敏感值单独写入且不会回显。',
                              )}
                            </span>
                          </p>
                        </div>
                        <BootstrapConfigurationEditor
                          initialGroup={advancedInitialGroup}
                          baseline={configurationBaseline}
                          value={configuration}
                          change={changeConfiguration}
                          replaceGroup={replaceConfigurationGroup}
                          secretInputs={configurationSecrets}
                          setSecretInputs={setConfigurationSecrets}
                          secretStatus={data.defaults?.secret_status || {}}
                          invalidPaths={invalidConfigurationPaths}
                          setJsonValidity={setConfigurationJsonValidity}
                        />
                      </div>
                      <footer>
                        <span>{t('这些修改会与基础设置一起保存。')}</span>
                        <button type="button" className="primary" onClick={closeAdvanced}>
                          {t('完成')}
                        </button>
                      </footer>
                    </section>
                  </div>
                )}
              </form>
              <p className="bootstrap-footnote">
                <ShieldCheck size={13} />
                {t('配置保存在')} <code>data/admin_config.json</code>
                {t('，API Key 不会回显到页面。')}
              </p>
            </>
          )}
        </section>
      </section>
    </main>
  )
}

function runtimeErrorCategoryLabel(category: string) {
  switch (category) {
    case 'transient':
      return t('瞬时网络/上游故障')
    case 'auth':
      return t('模型鉴权失败')
    case 'quota':
      return t('额度/计费受限')
    case 'config':
      return t('模型配置不可用')
    case 'context_overflow':
      return t('上下文长度溢出')
    case 'invalid_request':
      return t('请求格式异常')
    default:
      return t('执行异常')
  }
}

function runtimeErrorActionLabel(action: string) {
  switch (action) {
    case 'long_backoff':
      return t('上下文已保留，长退避探活中')
    case 'compressing':
      return t('正在尝试紧急压缩上下文')
    case 'context_reset':
      return t('已应急备份并重置上下文，冷却中')
    default:
      return t('上下文已保留，自动退避重试中')
  }
}

function runtimePresenceLabel(status: Json) {
  if (!status.is_running) return t('未运行')
  if (status.paused) return t('已暂停')
  if (status.error_state) {
    return status.error_state.recovery_action === 'long_backoff' ? t('故障等待中') : t('异常退避中')
  }
  if (status.is_sleeping) return t(status.passive_mode ? '等待事件' : '休息中')
  return t(status.passive_mode ? '处理事件' : '正在运行')
}

function runtimeWakePolicy(status: Json) {
  if (status.passive_mode) return t('仅由外部事件唤醒')
  if (Number(status.idle_sleep_seconds) === 0) return t('无间隔持续运行')
  return t('每 {{seconds}} 秒自唤醒', { seconds: status.idle_sleep_seconds })
}

function Overview({
  name,
  onNavigate,
}: {
  name: string
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, section: Section) => void
}) {
  const { data, error, loading, reload } = useLoad(() => api<Json>('/api/admin/overview'), [])
  const usage = useLoad(() => api<UsageStats>('/api/admin/usage'), [])
  const [resuming, setResuming] = useState(false)
  const [resumeError, setResumeError] = useState('')
  const [pausing, setPausing] = useState(false)
  const reloadAll = async () => {
    await Promise.all([reload(), usage.reload()])
  }
  const resume = async () => {
    setResuming(true)
    setResumeError('')
    try {
      await api('/api/admin/resume', { method: 'POST' })
      await reload()
    } catch (error) {
      setResumeError(error instanceof Error ? error.message : t('继续运行失败'))
    } finally {
      setResuming(false)
    }
  }
  const pause = async () => {
    setPausing(true)
    setResumeError('')
    try {
      await api('/api/admin/pause', { method: 'POST' })
      await reload()
    } catch (error) {
      setResumeError(error instanceof Error ? error.message : t('暂停失败'))
    } finally {
      setPausing(false)
    }
  }
  if (loading || !data) return <Loading error={error} />
  const status = data.status
  const counts = data.counts
  const running = status.is_running
  const paused = running && Boolean(status.paused)
  const errorState = status.error_state ?? null
  const degraded = running && !paused && Boolean(errorState)
  const resting = running && Boolean(status.is_sleeping)
  const firstPassiveStart =
    running &&
    status.startup_reason === 'bootstrap' &&
    Boolean(status.passive_mode) &&
    Number(status.cycle_count || 0) === 0
  const presenceState = running
    ? paused
      ? 'paused'
      : degraded
        ? 'degraded'
        : resting
          ? 'resting'
          : 'running'
    : 'quiet'
  const isConfigLikeError =
    errorState && ['auth', 'quota', 'config'].includes(String(errorState.category))
  const presenceLabel = runtimePresenceLabel(status)
  const wakePolicy = runtimeWakePolicy(status)
  const sampledAt = formatTime(new Date(), undefined, { hour: '2-digit', minute: '2-digit' })
  const operations: Array<{
    label: string
    value: number
    note: string
    icon: typeof Activity
    section: Section
  }> = [
    {
      label: t('活跃任务'),
      value: counts.active_tasks,
      note: t('{{count}} 项总计', { count: counts.tasks }),
      icon: ListTodo,
      section: 'runtime',
    },
    {
      label: t('运行 Bubble'),
      value: counts.active_bubbles,
      note: t('并行思考分支'),
      icon: Orbit,
      section: 'memory',
    },
    {
      label: t('短期上下文'),
      value: counts.short_term_messages,
      note: t('{{count}} 个树节点', { count: data.memory.tree_nodes }),
      icon: MessagesSquare,
      section: 'memory',
    },
    {
      label: t('长期记忆'),
      value: counts.long_term_memories,
      note: t('可语义检索'),
      icon: Database,
      section: 'memory',
    },
    {
      label: t('待触发触发器'),
      value: counts.alarms,
      note: t('后台守候中'),
      icon: AlarmClock,
      section: 'runtime',
    },
    {
      label: t('上下文容量'),
      value: data.memory.max_tokens,
      note: 'Token',
      icon: CircleGauge,
      section: 'memory',
    },
  ]
  return (
    <div className="page-stack overview-dashboard">
      <section className={`overview-status-strip ${presenceState}`}>
        <div className="overview-status-lead">
          <div className="overview-mini-signal" aria-hidden="true">
            {[22, 58, 92, 46, 72].map((height, index) => (
              <i
                style={{ '--h': `${height}%`, '--d': `${index * 0.08}s` } as React.CSSProperties}
                key={height + '-' + index}
              />
            ))}
          </div>
          <div>
            <p className="eyebrow">{t('当前状态')}</p>
            <h1>
              <span className="overview-name" title={name || 'Coworker'}>
                {name || 'Coworker'}
              </span>
              <span className={`live-badge ${presenceState}`}>{presenceLabel}</span>
            </h1>
          </div>
        </div>
        <div className="overview-status-facts">
          <div>
            <span>{t('主线模型')}</span>
            <strong className="overview-model-value" title={`${status.provider}/${status.model}`}>
              <span>{status.provider}</span>
              <span>/{status.model}</span>
            </strong>
          </div>
          <div>
            <span>{t('生命循环')}</span>
            <strong>{t('第 {{count}} 次', { count: status.cycle_count || 0 })}</strong>
          </div>
          <div>
            <span>{t('唤醒方式')}</span>
            <strong title={wakePolicy}>{wakePolicy}</strong>
          </div>
          <div>
            <span>{t('本次采样')}</span>
            <strong>{sampledAt}</strong>
          </div>
        </div>
        <div className="overview-status-actions">
          {running && !paused && (
            <button
              type="button"
              className="ghost mini"
              disabled={pausing}
              onClick={() => void pause()}
              title={t('暂停主线：立即中断当前模型调用；新消息保留，恢复后一起处理')}
            >
              <Pause size={14} />
              {t(pausing ? '正在暂停…' : '暂停')}
            </button>
          )}
          {(paused || (resting && !firstPassiveStart)) && (
            <button
              type="button"
              className="primary mini"
              disabled={resuming}
              onClick={() => void resume()}
              title={paused ? t('结束暂停，继续处理保留的消息') : t('不添加消息，直接唤醒主循环')}
            >
              <Play size={14} />
              {t(resuming ? '正在继续…' : paused ? '恢复运行' : '继续运行')}
            </button>
          )}
          <button
            className="icon-btn"
            onClick={() => void reloadAll()}
            title={t('刷新总览')}
            aria-label={t('刷新总览')}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      </section>
      {paused && (
        <div className="notice paused">
          <Pause size={17} />
          <span>
            {t(
              '搭档已暂停：当前模型调用已中断，新消息会保留在收件队列，恢复运行后一起处理。暂停状态在重启后保持。',
            )}
          </span>
        </div>
      )}
      {errorState && (
        <div
          className={`notice runtime-error-notice ${errorState.category === 'transient' ? 'amber' : 'error'}`}
        >
          <TriangleAlert size={17} />
          <div className="runtime-error-body">
            <div className="runtime-error-head">
              <strong>{runtimeErrorCategoryLabel(String(errorState.category))}</strong>
              {errorState.status_code ? (
                <span className="runtime-error-pill">HTTP {errorState.status_code}</span>
              ) : null}
              <span className="runtime-error-pill">
                {t('连续 {{count}} 次', { count: errorState.consecutive_count || 1 })}
              </span>
              <span className="runtime-error-action-note">
                {runtimeErrorActionLabel(String(errorState.recovery_action))}
              </span>
            </div>
            {errorState.message && <p className="runtime-error-detail">{errorState.message}</p>}
            <small className="runtime-error-meta">
              {errorState.provider || status.provider}/{errorState.model || status.model}
              {errorState.next_retry_at
                ? ` · ${t('下次预计重试 {{time}}', { time: formatDateTime(errorState.next_retry_at) })}`
                : ''}
            </small>
          </div>
          <div className="runtime-error-actions">
            {isConfigLikeError && (
              <a
                className="ghost mini"
                href={sectionHref('models')}
                onClick={(event) => onNavigate(event, 'models')}
              >
                {t('检查模型设置')}
              </a>
            )}
            {running && !paused && (
              <button
                type="button"
                className="ghost mini"
                disabled={resuming}
                onClick={() => void resume()}
              >
                {t(resuming ? '正在重试…' : '立即重试')}
              </button>
            )}
          </div>
        </div>
      )}
      {firstPassiveStart && (
        <section className="overview-first-cycle" role="note">
          <div className="overview-first-cycle-mark">
            <Orbit size={22} />
            <i />
          </div>
          <div>
            <span>{t('Passive 模式 · 第一次运行')}</span>
            <h2>{t('请由你开启她对世界的第一次观察')}</h2>
            <p>
              {t(
                '被动模式不会自行开始生命循环。点击“开始第一次运行”会在不添加对话消息的情况下主动继续；这次醒来所感知的环境，将参与形成她最初的世界记忆。',
              )}
            </p>
          </div>
          {resting ? (
            <button
              type="button"
              className="primary"
              disabled={resuming}
              onClick={() => void resume()}
            >
              <Play size={15} />
              {t(resuming ? '正在开始…' : '开始第一次运行')}
            </button>
          ) : (
            <small>{t('正在准备第一次运行，请稍候刷新。')}</small>
          )}
        </section>
      )}
      {resumeError && (
        <div className="notice error">
          <TriangleAlert size={17} />
          <span>{resumeError}</span>
        </div>
      )}
      {data.pending_restart && (
        <div className="notice amber">
          <TriangleAlert size={17} />
          <span>{t('有配置等待重启后生效。')}</span>
        </div>
      )}
      <div className="overview-main-grid">
        <AdminUsageOverview
          stats={usage.data}
          loading={usage.loading}
          error={usage.error}
          analyticsHref={sectionHref('usage')}
          pricingHref={modelPricingHref()}
          onOpenAnalytics={(event) => onNavigate(event, 'usage')}
        />
        <Panel
          title="运行快照"
          note="当前任务、记忆和后台守候"
          className="overview-operations-panel"
        >
          <div className="overview-operation-grid">
            {operations.map((item) => (
              <a
                className="overview-operation"
                href={sectionHref(item.section)}
                onClick={(event) => onNavigate(event, item.section)}
                key={item.label}
              >
                <item.icon size={16} />
                <span>{item.label}</span>
                <strong>{Number(item.value).toLocaleString()}</strong>
                <small>{item.note}</small>
              </a>
            ))}
          </div>
          <footer className="overview-runtime-footer">
            <span>
              <b>{t('回溯状态')}</b>
              {data.memory.backfill?.running
                ? `${data.memory.backfill.done}/${data.memory.backfill.total}`
                : t('空闲')}
            </span>
            <span>
              <b>{t('本轮启动')}</b>
              {formatDateTime(status.started_at)}
            </span>
          </footer>
        </Panel>
      </div>
    </div>
  )
}

/** Usage analytics subjects: `all` (default), `main`, or a sprite id. */
const USAGE_SUBJECT_PATTERN = /^(?:all|main|spr_[A-Za-z0-9_-]{1,80})$/

function UsageAnalyticsPage({
  hostName,
  onOpenLogs,
  pricingHref,
}: {
  hostName: string
  onOpenLogs: (startTime?: string, endTime?: string, eventType?: string) => void
  pricingHref: string
}) {
  const [urlSubject, setUrlSubject] = useUrlParam('subject', USAGE_SUBJECT_PATTERN)
  // Default (and absent param) is the combined view of every subject.
  const subject = urlSubject || 'all'
  const spritesLoad = useLoad(
    () => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites').catch(() => ({ sprites: [] })),
    [],
  )
  const sprites = useMemo(
    () => sortSprites(spritesLoad.data?.sprites || []),
    [spritesLoad.data?.sprites],
  )
  const usagePath = (subjectKey: string) => {
    if (subjectKey === 'main') return '/api/admin/usage?subject=main'
    if (subjectKey.startsWith('spr_'))
      return `/api/admin/usage?sprite=${encodeURIComponent(subjectKey)}`
    return '/api/admin/usage'
  }
  const usage = useLoad(() => api<UsageStats>(usagePath(subject)), [subject])
  const subjectOptions = useMemo<SelectEntry[]>(() => {
    const entries: SelectEntry[] = [
      { label: t('全部（主线 + 精灵）'), value: 'all' },
      { label: t('主线 · {{name}}', { name: hostName || t('主线') }), value: 'main' },
    ]
    if (sprites.length > 0) {
      entries.push({
        label: t('精灵'),
        options: sprites.map((item) => ({
          value: item.manifest.id,
          label:
            item.manifest.status === 'archived'
              ? t('{{name}}（已归档）', { name: item.manifest.name })
              : item.manifest.name,
        })),
      })
    }
    return entries
  }, [hostName, sprites])
  const subjectMeta = usage.data?.subject
  const subjectLabel = !subjectMeta
    ? t('全部（主线 + 精灵）')
    : subjectMeta.mode === 'all'
      ? t('全部（主线 + 精灵）')
      : subjectMeta.mode === 'sprite'
        ? subjectMeta.name
        : t('主线 · {{name}}', { name: subjectMeta.name })
  const switchSubject = (next: string) => {
    if (next === subject || !USAGE_SUBJECT_PATTERN.test(next)) return
    setUrlSubject(next === 'all' ? '' : next)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
  return (
    <AdminUsageAnalytics
      stats={usage.data}
      loading={usage.loading}
      error={usage.error}
      onReload={usage.reload}
      onLoadRange={(startDate, endDate) => {
        const query = new URLSearchParams({ start_date: startDate, end_date: endDate })
        const path = usagePath(subject)
        return api<UsageStats>(`${path}${path.includes('?') ? '&' : '?'}${query.toString()}`)
      }}
      onOpenLogs={onOpenLogs}
      pricingHref={pricingHref}
      subjectBar={
        <div className="subject-bar usage-subject-bar">
          <div className="subject-picker">
            <span>{t('统计对象')}</span>
            <Select
              aria-label={t('统计对象')}
              value={subject}
              onChange={switchSubject}
              options={subjectOptions}
            />
          </div>
          {subject.startsWith('spr_') && (
            <div className="row-actions">
              <a
                className="ghost mini"
                href={`?section=sprites&sprite=${encodeURIComponent(subject)}`}
              >
                <Sparkles size={13} />
                {t('打开精灵页')}
              </a>
            </div>
          )}
        </div>
      }
      subjectLabel={subjectLabel}
      subjects={subjectMeta?.mode === 'all' ? usage.data?.subjects : undefined}
      activeSubjectId={subject}
      onSwitchSubject={switchSubject}
    />
  )
}

function MainModelSettings() {
  const { data, error, loading, reload, setData } = useLoad(() => api<Json>('/api/admin/model'), [])
  const catalog = useLoad(() => api<Json>('/api/admin/model/catalog'), [])
  const [switchTo, setSwitchTo] = useState({ provider: '', model_id: '' })
  const [switchError, setSwitchError] = useState('')
  const [actionMessage, setActionMessage] = useState('')
  const [switching, setSwitching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const [draft, setDraft] = useState<Json | null>(null)
  const [fallbackText, setFallbackText] = useState('')
  useEffect(() => {
    if (data) {
      setDraft(JSON.parse(JSON.stringify(data)))
      setFallbackText((data.fallbacks || []).join('\n'))
      setSwitchTo({ provider: data.active.provider || '', model_id: data.active.model || '' })
    }
  }, [data])
  const selectedCatalog = (catalog.data?.providers || []).find(
    (item: Json) => item.name === switchTo.provider,
  )
  const switchModels: string[] = selectedCatalog?.models || []
  const refreshCatalog = async () => {
    setSwitchError('')
    setActionMessage('')
    setRefreshingCatalog(true)
    try {
      const next = await api<Json>('/api/admin/model/catalog/refresh', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      catalog.setData(next)
      const failedProviders = (next.providers || [])
        .filter((provider: Json) => provider.error)
        .map((provider: Json) => provider.name)
      if (failedProviders.length) {
        setSwitchError(
          t('模型目录刷新完成，但 {{count}} 个 Provider 拉取失败：{{providers}}', {
            count: failedProviders.length,
            providers: failedProviders.join(', '),
          }),
        )
      } else {
        setActionMessage(t('模型目录已刷新。'))
      }
    } catch (catalogError) {
      setSwitchError(catalogError instanceof Error ? catalogError.message : t('模型目录刷新失败'))
    } finally {
      setRefreshingCatalog(false)
    }
  }
  const modelsDirty = Boolean(
    data &&
    draft &&
    JSON.stringify({
      thinking_effort: draft.thinking_effort,
      summary: draft.summary,
      vision: draft.vision,
      fallbacks: draft.fallbacks,
      mem0: draft.mem0,
    }) !==
      JSON.stringify({
        thinking_effort: data.thinking_effort,
        summary: data.summary,
        vision: data.vision,
        fallbacks: data.fallbacks,
        mem0: data.mem0,
      }),
  )
  useNavigationGuard('models', modelsDirty)
  const save = async () => {
    if (!draft) return
    setSwitchError('')
    setActionMessage('')
    setSaving(true)
    try {
      const next = await api<Json>('/api/admin/model', {
        method: 'PATCH',
        body: JSON.stringify({
          thinking_effort: draft.thinking_effort,
          summary: draft.summary,
          fallbacks: draft.fallbacks,
          vision: draft.vision,
          mem0: draft.mem0,
        }),
      })
      setData(next)
      setDraft(next)
      setFallbackText((next.fallbacks || []).join('\n'))
      setActionMessage(t('模型编排已保存并热更新。'))
    } catch (saveError) {
      setSwitchError(saveError instanceof Error ? saveError.message : t('模型编排更新失败'))
    } finally {
      setSaving(false)
    }
  }
  const switchModel = async () => {
    setSwitchError('')
    setActionMessage('')
    setSwitching(true)
    try {
      const next = await api<Json>('/api/admin/model/switch', {
        method: 'POST',
        body: JSON.stringify(switchTo),
      })
      setData(next)
      setDraft(next)
      setSwitchTo({ provider: next.active.provider || '', model_id: next.active.model || '' })
      setActionMessage(
        t(
          next.active_changed
            ? '主线模型已切换至 {{provider}}/{{model}}。'
            : '主线模型未变化，当前仍为 {{provider}}/{{model}}。',
          { provider: next.active.provider, model: next.active.model },
        ),
      )
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : t('切换模型失败'))
    } finally {
      setSwitching(false)
    }
  }
  if (loading || !draft) return <Loading error={error} />
  const set = (path: string, value: unknown) => {
    setActionMessage('')
    setDraft((old: Json) => {
      const n = structuredClone(old)
      const [a, b] = path.split('.')
      if (b === undefined) {
        n[a] = value
      } else {
        n[a][b] = value
      }
      return n
    })
  }
  const modelOptionsFor = (provider: string) => {
    const providerCatalog = (catalog.data?.providers || []).find(
      (item: Json) => item.name === provider,
    )
    return (providerCatalog?.models || []).map((modelId: string) => ({ value: modelId }))
  }
  const summaryModelOptions = modelOptionsFor(draft.summary.provider || draft.active.provider)
  const visionModelOptions = modelOptionsFor(draft.vision.provider)
  const mem0ModelOptions = modelOptionsFor(draft.mem0.provider || draft.active.provider)
  return (
    <>
      <Panel title="主线模型" note="切换立即生效，并会中断正在执行的主线调用（可用来解卡）。">
        <div className="active-model">
          <Bot size={28} />
          <div>
            <span>{t('当前生效模型')}</span>
            <strong>
              {draft.active.provider}/{draft.active.model}
            </strong>
          </div>
        </div>
        <div className="inline-form">
          <Select
            aria-label={t('选择 Provider')}
            value={switchTo.provider}
            onChange={(provider) => {
              setActionMessage('')
              setSwitchError('')
              setSwitchTo({ ...switchTo, provider })
            }}
            options={[
              { value: '', label: t('选择 Provider') },
              ...providerOptions(draft.providers),
            ]}
          />
          <EditableCombobox
            id="switch-model-input"
            value={switchTo.model_id}
            options={switchModels.map((modelId: string) => ({ value: modelId }))}
            onChange={(next) => {
              setActionMessage('')
              setSwitchError('')
              setSwitchTo({ ...switchTo, model_id: next })
            }}
            placeholder={t('模型 ID（留空使用默认）')}
            emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
            toggleLabel={t('展开模型目录')}
          />
          <div className="inline-form-actions">
            <button
              className="primary"
              disabled={!switchTo.provider || switching}
              onClick={() => void switchModel()}
            >
              {switching ? t('正在切换…') : t('切换模型')}
            </button>
            <button
              type="button"
              className="ghost mini"
              disabled={refreshingCatalog}
              onClick={() => void refreshCatalog()}
            >
              {t(refreshingCatalog ? '正在刷新目录…' : '刷新模型目录')}
            </button>
          </div>
        </div>
        <Field
          label="主线思考强度"
          hint="空值沿用 Provider 默认；none 关闭思考，其余档位按 Provider 原生能力映射"
          hot
        >
          <Select
            value={draft.thinking_effort || ''}
            onChange={(effort) => set('thinking_effort', effort)}
            options={thinkingEffortOptions()}
          />
        </Field>
        {(switchError || selectedCatalog?.error || catalog.error) && (
          <div className="notice error" role="alert">
            <TriangleAlert size={16} />
            <span>{switchError || selectedCatalog?.error || catalog.error}</span>
          </div>
        )}
        {actionMessage && (
          <div className="notice success" role="status">
            <Check size={16} />
            <span>{actionMessage}</span>
          </div>
        )}
      </Panel>
      <div className="two-col">
        <Panel title="摘要与压缩" note="控制上下文压缩时使用的模型。">
          <div className="field-grid">
            <Field label="Provider" hint="留空时跟随主线模型">
              <Select
                value={draft.summary.provider}
                onChange={(provider) => set('summary.provider', provider)}
                options={[
                  {
                    value: '',
                    label: t('跟随主线（{{provider}}）', { provider: draft.active.provider }),
                  },
                  ...providerOptions(draft.providers),
                ]}
              />
            </Field>
            <ComboboxField id="summary-model-input" label="模型" hint="留空时跟随主线模型">
              <EditableCombobox
                id="summary-model-input"
                value={draft.summary.model}
                options={summaryModelOptions}
                onChange={(next) => set('summary.model', next)}
                placeholder={draft.active.model}
                emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
                toggleLabel={t('展开模型目录')}
              />
            </ComboboxField>
            <label className="switch">
              <input
                type="checkbox"
                checked={draft.summary.thinking}
                onChange={(e) => set('summary.thinking', e.target.checked)}
              />
              <i />
              <span>{t('启用 Thinking')}</span>
            </label>
            <Field label="思考强度">
              <Select
                value={draft.summary.thinking_effort || ''}
                onChange={(effort) => set('summary.thinking_effort', effort)}
                options={thinkingEffortOptions()}
              />
            </Field>
          </div>
        </Panel>
        <Panel title="视觉理解" note="为纯文本主模型提供图片分析能力。">
          <div className="field-grid">
            <Field label="Provider" hint="留空时关闭视觉分析">
              <Select
                value={draft.vision.provider}
                onChange={(provider) => set('vision.provider', provider)}
                options={[{ value: '', label: t('关闭') }, ...providerOptions(draft.providers)]}
              />
            </Field>
            <ComboboxField id="vision-model-input" label="模型" hint="视觉分析使用该模型">
              <EditableCombobox
                id="vision-model-input"
                value={draft.vision.model}
                options={visionModelOptions}
                onChange={(next) => set('vision.model', next)}
                placeholder={t('选择推荐模型或输入模型 ID')}
                emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
                toggleLabel={t('展开模型目录')}
              />
            </ComboboxField>
            <label className="switch">
              <input
                type="checkbox"
                checked={draft.vision.thinking}
                onChange={(e) => set('vision.thinking', e.target.checked)}
              />
              <i />
              <span>{t('启用 Thinking')}</span>
            </label>
            <Field label="思考强度">
              <Select
                value={draft.vision.thinking_effort || ''}
                onChange={(effort) => set('vision.thinking_effort', effort)}
                options={thinkingEffortOptions()}
              />
            </Field>
          </div>
        </Panel>
      </div>
      <Panel
        title="记忆 LLM（mem0 抽取）"
        note="控制记忆提取/去重推断使用的模型；留空跟随主线，修改后立即生效。"
      >
        <div className="field-grid">
          <Field label="Provider" hint="留空时跟随主线模型">
            <Select
              value={draft.mem0.provider}
              onChange={(provider) => set('mem0.provider', provider)}
              options={[
                {
                  value: '',
                  label: t('跟随主线（{{provider}}）', { provider: draft.active.provider }),
                },
                ...providerOptions(draft.providers),
              ]}
            />
          </Field>
          <ComboboxField id="mem0-model-input" label="模型" hint="留空时跟随主线模型">
            <EditableCombobox
              id="mem0-model-input"
              value={draft.mem0.model}
              options={mem0ModelOptions}
              onChange={(next) => set('mem0.model', next)}
              placeholder={draft.active.model}
              emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
              toggleLabel={t('展开模型目录')}
            />
          </ComboboxField>
          <label className="switch">
            <input
              type="checkbox"
              checked={draft.mem0.thinking}
              onChange={(e) => set('mem0.thinking', e.target.checked)}
            />
            <i />
            <span>{t('启用 Thinking')}</span>
          </label>
        </div>
      </Panel>
      <Panel
        title="失败降级链"
        note="每行填写 provider 或 provider/model，按从上到下的顺序依次接管。"
      >
        <LineNumberTextarea
          className="code-area short"
          aria-label={t('失败降级链')}
          value={fallbackText}
          onChange={(e) => {
            setActionMessage('')
            setFallbackText(e.target.value)
            setDraft({
              ...draft,
              fallbacks: e.target.value
                .split('\n')
                .map((x) => x.trim())
                .filter(Boolean),
            })
          }}
        />
        <div className="panel-actions">
          <button className="primary" disabled={saving || !modelsDirty} onClick={() => void save()}>
            <Save size={15} />
            {t(saving ? '正在保存…' : '保存并热更新')}
          </button>
          <button
            className="ghost"
            disabled={saving || !modelsDirty}
            onClick={() => {
              setActionMessage('')
              setFallbackText((data?.fallbacks || []).join('\n'))
              void reload()
            }}
          >
            {t('放弃修改')}
          </button>
        </div>
      </Panel>
    </>
  )
}

function Models({ hostName }: { hostName: string }) {
  const subject = useAdminSubject(hostName)
  return (
    <div className="page-stack">
      <SubjectBar
        subject={subject}
        extraLinks={
          subject.subjectId
            ? [
                {
                  href: `?section=runtime&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '运行中心',
                },
                {
                  href: `?section=memory&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '记忆中心',
                },
                {
                  href: `?section=identity&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '身份档案',
                },
              ]
            : undefined
        }
      />
      {subject.subjectId ? (
        <SpriteModelSettings
          key={subject.subjectId}
          spriteId={subject.subjectId}
          spriteName={subject.subjectName}
        />
      ) : (
        <MainModelSettings />
      )}
    </div>
  )
}

type SpriteModelView = {
  subject?: string
  sprite?: { id?: string; name?: string; status?: string }
  active?: { provider?: string; model?: string }
  configured?: { provider?: string; model?: string; thinking_effort?: string | null }
  inherits_model?: boolean
  inherits_thinking_effort?: boolean
  thinking_effort?: string | null
  host_active?: { provider?: string; model?: string }
  host_thinking_effort?: string | null
  providers?: string[]
}

function SpriteModelSettings({ spriteId, spriteName }: { spriteId: string; spriteName: string }) {
  const model = useLoad(
    () => api<SpriteModelView>(`/api/admin/model?sprite=${encodeURIComponent(spriteId)}`),
    [spriteId],
  )
  const catalog = useLoad(() => api<Json>('/api/admin/model/catalog'), [spriteId])
  const [provider, setProvider] = useState('')
  const [modelId, setModelId] = useState('')
  const [effort, setEffort] = useState('')
  const [switching, setSwitching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const view = model.data
  useEffect(() => {
    if (!view) return
    setProvider(view.configured?.provider || '')
    setModelId(view.configured?.model || '')
    setEffort(view.configured?.thinking_effort || '')
  }, [view])

  const hostProvider = view?.host_active?.provider || ''
  const hostModel = view?.host_active?.model || ''
  const providers = useMemo(() => {
    const names: string[] = [...(view?.providers || [])]
    for (const item of catalog.data?.providers || []) {
      names.push(String((item as Json).name || (item as Json).provider || ''))
    }
    return [...new Set(names.filter(Boolean))]
  }, [view?.providers, catalog.data])
  const providerNames = useMemo(
    () =>
      new Set(
        (catalog.data?.providers || [])
          .map((item: Json) => String(item.name || item.provider || ''))
          .filter(Boolean),
      ),
    [catalog.data],
  )
  const modelsFor = (name: string): string[] => {
    const catalogProvider = (catalog.data?.providers || []).find(
      (item: Json) => String(item.name || item.provider || '') === name,
    )
    const rawModels: unknown = catalogProvider ? catalogProvider.models : null
    const models: string[] = Array.isArray(rawModels) ? rawModels.map((model) => String(model)) : []
    return [...new Set(models.filter(Boolean))]
  }
  const effectiveProvider = provider || hostProvider
  const effectiveModels =
    providerNames.has(effectiveProvider) || providers.includes(effectiveProvider)
      ? modelsFor(effectiveProvider)
      : []
  const activeProvider = view?.active?.provider || hostProvider
  const activeModel = view?.active?.model || hostModel
  const inheritedModel = Boolean(view?.inherits_model)
  const currentSpriteName = view?.sprite?.name || spriteName
  const spriteStatus = view?.sprite?.status || ''

  const refreshCatalog = async () => {
    setError('')
    setMessage('')
    setRefreshing(true)
    try {
      const next = await api<Json>('/api/admin/model/catalog/refresh', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      catalog.setData(next)
      const failed = (next.providers || [])
        .filter((item: Json) => item.error)
        .map((item: Json) => item.name)
      if (failed.length) {
        setError(
          t('模型目录刷新完成，但 {{count}} 个 Provider 拉取失败：{{providers}}', {
            count: failed.length,
            providers: failed.join(', '),
          }),
        )
      } else {
        setMessage(t('模型目录已刷新。'))
      }
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : t('模型目录刷新失败'))
    } finally {
      setRefreshing(false)
    }
  }

  const switchSpriteModel = async () => {
    setError('')
    setMessage('')
    setSwitching(true)
    try {
      const next = await api<SpriteModelView & { active_changed?: boolean }>(
        `/api/admin/model/switch?sprite=${encodeURIComponent(spriteId)}`,
        { method: 'POST', body: JSON.stringify({ provider, model_id: modelId }) },
      )
      model.setData(next)
      setMessage(
        provider
          ? t('已把精灵 {{name}} 切换到 {{provider}}/{{model}}。', {
              name: currentSpriteName,
              provider: next.active?.provider || provider,
              model: next.active?.model || modelId,
            })
          : t('已让精灵 {{name}} 跟随主线模型（{{provider}}/{{model}}）。', {
              name: currentSpriteName,
              provider: next.active?.provider || activeProvider,
              model: next.active?.model || activeModel,
            }),
      )
    } catch (switchError) {
      setError(switchError instanceof Error ? switchError.message : t('切换精灵模型失败'))
    } finally {
      setSwitching(false)
    }
  }

  const saveThinkingEffort = async () => {
    setError('')
    setMessage('')
    setSaving(true)
    try {
      const next = await api<SpriteModelView>(
        `/api/admin/model?sprite=${encodeURIComponent(spriteId)}`,
        { method: 'PATCH', body: JSON.stringify({ thinking_effort: effort || null }) },
      )
      model.setData(next)
      setMessage(
        effort
          ? t('已保存精灵 {{name}} 的思考强度。', { name: currentSpriteName })
          : t('已让精灵 {{name}} 跟随主线的思考强度。', { name: currentSpriteName }),
      )
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : t('保存精灵思考强度失败'))
    } finally {
      setSaving(false)
    }
  }

  if (model.loading || !view) return <Loading error={model.error} />

  const hostEffort = view.host_thinking_effort || ''
  return (
    <>
      <Panel
        title="精灵模型"
        note="只覆盖这只精灵的主模型与思考强度；摘录、视觉、记忆 LLM 与失败降级链仍在主线模型设置中统一配置。"
      >
        <div className="active-model">
          <Bot size={28} />
          <div>
            <span>{t('当前生效模型')}</span>
            <strong>
              {activeProvider}/{activeModel}
            </strong>
            <small>
              {inheritedModel
                ? t('继承自主线')
                : t('精灵显式覆盖（{{provider}}/{{model}}）', {
                    provider: view.configured?.provider || '—',
                    model: view.configured?.model || '—',
                  })}
            </small>
          </div>
        </div>
        {spriteStatus === 'archived' && (
          <div className="notice amber">
            <TriangleAlert size={15} />
            <span>{t('这只精灵已归档；模型设置会保存，唤醒后生效。')}</span>
          </div>
        )}
        <div className="inline-form">
          <Select
            aria-label={t('选择 Provider')}
            value={provider}
            onChange={(next) => {
              setMessage('')
              setError('')
              setProvider(next)
              setModelId('')
            }}
            options={[
              { value: '', label: t('跟随主线（{{provider}}）', { provider: hostProvider }) },
              ...providers.map((name) => ({ value: name, label: name })),
            ]}
          />
          <EditableCombobox
            id="sprite-switch-model-input"
            value={modelId}
            options={effectiveModels.map((name) => ({ value: name }))}
            onChange={(next) => {
              setMessage('')
              setError('')
              setModelId(next)
            }}
            placeholder={provider ? t('模型 ID（留空使用默认）') : t('留空跟随主线模型')}
            emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
            toggleLabel={t('展开模型目录')}
          />
          <div className="inline-form-actions">
            <button
              className="primary"
              disabled={switching}
              onClick={() => void switchSpriteModel()}
            >
              {switching ? t('正在切换…') : t('切换模型')}
            </button>
            <button
              type="button"
              className="ghost mini"
              disabled={refreshing}
              onClick={() => void refreshCatalog()}
            >
              {t(refreshing ? '正在刷新目录…' : '刷新模型目录')}
            </button>
          </div>
        </div>
        <Field
          label="精灵思考强度"
          hint="留空跟随主线；none 关闭思考，其余档位按 Provider 原生能力映射"
          hot
        >
          <div className="inline-form">
            <Select
              aria-label={t('选择思考强度')}
              value={effort}
              onChange={(next) => {
                setMessage('')
                setError('')
                setEffort(next)
              }}
              options={[
                {
                  value: '',
                  label: hostEffort
                    ? t('跟随主线（{{effort}}）', { effort: hostEffort })
                    : t('跟随主线'),
                },
                ...thinkingEffortOptions().filter((option) => option.value),
              ]}
            />
            <div className="inline-form-actions">
              <button
                className="primary"
                disabled={saving}
                onClick={() => void saveThinkingEffort()}
              >
                {saving ? t('正在保存…') : t('保存思考强度')}
              </button>
            </div>
          </div>
        </Field>
        {(error || catalog.error) && (
          <div className="notice error" role="alert">
            <TriangleAlert size={16} />
            <span>{error || catalog.error}</span>
          </div>
        )}
        {message && (
          <div className="notice success" role="status">
            <Check size={16} />
            <span>{message}</span>
          </div>
        )}
      </Panel>
      <Panel
        title="继承自主线"
        note="精灵只覆盖自己的主模型；其他模型编排统一跟随主线，避免同一实例内出现两套摘要或记忆模型。"
      >
        <div className="sprite-model-inherited-note">
          <p>
            {t(
              '摘要与压缩、视觉理解、记忆 LLM（mem0 抽取）和失败降级链都继承主线设置。要调整这些，请回到主线模型设置。',
            )}
          </p>
          <a className="ghost mini" href="?section=models">
            {t('回到主线模型设置')}
          </a>
        </div>
      </Panel>
    </>
  )
}

function ComboboxField({
  id,
  label,
  hint,
  children,
}: {
  id: string
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {t(label)}
      </label>
      {children}
      {hint && <small>{t(hint)}</small>}
    </div>
  )
}

function StringListEditor({
  label,
  hint,
  value,
  onChange,
  placeholder,
}: {
  label: string
  hint: string
  value: string[]
  onChange: (value: string[]) => void
  placeholder: string
}) {
  const [candidate, setCandidate] = useState('')
  const addCandidate = () => {
    const next = candidate.trim()
    if (!next || value.includes(next)) return
    onChange([...value, next])
    setCandidate('')
  }
  return (
    <div className="field string-list-field">
      <span>{t(label)}</span>
      <div className="string-list-editor">
        {value.length > 0 ? (
          <div className="string-list-items">
            {value.map((item, index) => (
              <div className="string-list-item" key={`${item}:${index}`}>
                <code>{item}</code>
                <button
                  type="button"
                  onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
                  title={t('删除匹配规则')}
                  aria-label={t('删除匹配规则 {{item}}', { item })}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="string-list-empty">{t('当前不按 participant 匹配')}</div>
        )}
        <div className="string-list-add">
          <input
            value={candidate}
            onChange={(event) => setCandidate(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addCandidate()
              }
            }}
            placeholder={placeholder}
          />
          <button
            type="button"
            className="ghost mini"
            disabled={!candidate.trim() || value.includes(candidate.trim())}
            onClick={addCandidate}
          >
            <Plus size={14} />
            {t('添加规则')}
          </button>
        </div>
      </div>
      <small>{t(hint)}</small>
    </div>
  )
}

function ProviderModelCapabilityEditor({
  value,
  onChange,
}: {
  value: Json[]
  onChange: (value: Json[]) => void
}) {
  const changeCapability = (index: number, key: string, nextValue: string | boolean) => {
    const next = value.map((item, itemIndex) =>
      itemIndex === index ? { ...item, [key]: nextValue } : item,
    )
    if (key === 'video' && nextValue === true) next[index].vision = true
    if (key === 'vision' && nextValue === false) next[index].video = false
    onChange(next)
  }
  return (
    <section className="provider-model-capabilities">
      <header>
        <div>
          <b>{t('自定义模型能力')}</b>
          <small>{t('为当前连接声明目录外模型或覆盖内置判断；能力按模型 ID 精确匹配。')}</small>
        </div>
        <button
          type="button"
          className="ghost mini"
          onClick={() =>
            onChange([...value, { model: '', tools: false, vision: false, video: false }])
          }
        >
          <Plus size={13} />
          {t('添加模型')}
        </button>
      </header>
      {value.length ? (
        <div className="provider-model-list">
          {value.map((capability, index) => (
            <article key={index}>
              <label className="provider-model-id">
                <span>{t('模型 ID')}</span>
                <input
                  value={capability.model || ''}
                  onChange={(event) => changeCapability(index, 'model', event.target.value)}
                  placeholder="model-id"
                />
              </label>
              <div className="model-capability-toggles compact">
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.tools)}
                    onChange={(event) => changeCapability(index, 'tools', event.target.checked)}
                  />
                  <span>{t('工具调用')}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.vision)}
                    onChange={(event) => changeCapability(index, 'vision', event.target.checked)}
                  />
                  <span>{t('图片理解')}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(capability.video)}
                    onChange={(event) => changeCapability(index, 'video', event.target.checked)}
                  />
                  <span>{t('视频理解')}</span>
                </label>
              </div>
              <button
                type="button"
                className="danger-icon"
                title={t('移除模型能力')}
                aria-label={t('移除模型能力')}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={14} />
              </button>
            </article>
          ))}
        </div>
      ) : (
        <p>{t('尚未声明自定义模型；未列出的模型继续使用接口协议的内置能力目录。')}</p>
      )}
    </section>
  )
}

function ProviderModelPriceEditor({
  value,
  onChange,
  providerNames,
}: {
  value: Json[]
  onChange: (value: Json[]) => void
  providerNames: string[]
}) {
  const { language } = useAdminI18n()
  const changePrice = (index: number, key: string, nextValue: unknown) => {
    onChange(
      value.map((item, itemIndex) => (itemIndex === index ? { ...item, [key]: nextValue } : item)),
    )
  }
  const numberValue = (raw: string, optional = false) =>
    raw === '' ? (optional ? null : '') : Number(raw)
  const validationError = validateModelPrices(value)
  const validationMessage =
    validationError === 'identity'
      ? t('模型定价必须填写 Provider 和模型 ID。')
      : validationError === 'currency'
        ? t('模型定价币种必须是三个英文字母。')
        : validationError === 'rates'
          ? t('输入价和输出价必须是非负数。')
          : validationError === 'cached_rate'
            ? t('缓存输入价必须留空或填写非负数。')
            : validationError === 'duplicate'
              ? t('同一个 Provider 中不能重复配置模型价格。')
              : ''
  const providerOptions = providerNames.map((name) => ({ value: name }))
  const currencyOptions = COMMON_MODEL_PRICE_CURRENCIES.map((currency) => {
    const details = modelPriceCurrencyDetails(currency, language)
    return {
      value: currency,
      label: details.displayName,
      detail: details.symbol === currency ? undefined : details.symbol,
    }
  })
  return (
    <section className="provider-model-prices" id="model-pricing">
      <header>
        <div>
          <b>{t('模型定价')}</b>
          <small>
            {t(
              '按 Provider 与模型 ID 精确匹配；价格单位为每百万 Token，修改后立即重算历史消费估算。',
            )}
          </small>
        </div>
        <button
          type="button"
          className="ghost mini"
          onClick={() =>
            onChange([
              ...value,
              {
                provider: providerNames[0] || '',
                model: '',
                currency: 'USD',
                input_per_million: 0,
                output_per_million: 0,
                cached_input_per_million: null,
              },
            ])
          }
        >
          <Plus size={13} />
          {t('添加价格')}
        </button>
      </header>
      {value.length ? (
        <div className="provider-price-list">
          {value.map((price, index) => (
            <article key={index}>
              <div className="provider-price-object-grid">
                <ComboboxField
                  id={`model-price-provider-${index}`}
                  label="Provider"
                  hint="可选择有效连接，也可输入历史 Provider"
                >
                  <EditableCombobox
                    id={`model-price-provider-${index}`}
                    value={String(price.provider || '')}
                    options={providerOptions}
                    onChange={(next) => changePrice(index, 'provider', next)}
                    placeholder="openai"
                    emptyMessage={t('没有匹配的 Provider；可继续使用当前输入。')}
                    toggleLabel={t('展开 Provider 选项')}
                  />
                </ComboboxField>
                <Field label="模型 ID" hint="区分大小写并精确匹配">
                  <input
                    value={price.model || ''}
                    onChange={(event) => changePrice(index, 'model', event.target.value)}
                    placeholder="gpt-5.2"
                  />
                </Field>
                <ComboboxField
                  id={`model-price-currency-${index}`}
                  label="币种"
                  hint="可选择常用币种，也可输入其他三字母代码"
                >
                  <EditableCombobox
                    id={`model-price-currency-${index}`}
                    value={String(price.currency || '')}
                    options={currencyOptions}
                    onChange={(next) => changePrice(index, 'currency', next)}
                    placeholder="USD"
                    emptyMessage={t('没有匹配的常用币种；可继续使用三字母代码。')}
                    toggleLabel={t('展开币种选项')}
                    maxLength={3}
                    normalize={(next) => next.toUpperCase()}
                  />
                </ComboboxField>
              </div>
              <button
                type="button"
                className="danger-icon provider-price-remove"
                title={t('移除模型价格')}
                aria-label={t('移除模型价格')}
                onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 size={14} />
              </button>
              <div className="provider-price-rate-block">
                <div className="provider-price-rate-heading">
                  <span>{t('Token 单价')}</span>
                  <small>{t('以下金额均按每百万 Token 计算')}</small>
                </div>
                <div className="provider-price-rate-grid">
                  <Field label="输入">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={price.input_per_million ?? ''}
                      onChange={(event) =>
                        changePrice(index, 'input_per_million', numberValue(event.target.value))
                      }
                    />
                  </Field>
                  <Field label="输出">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={price.output_per_million ?? ''}
                      onChange={(event) =>
                        changePrice(index, 'output_per_million', numberValue(event.target.value))
                      }
                    />
                  </Field>
                  <Field label="缓存输入" hint="留空时使用普通输入价">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={price.cached_input_per_million ?? ''}
                      onChange={(event) =>
                        changePrice(
                          index,
                          'cached_input_per_million',
                          numberValue(event.target.value, true),
                        )
                      }
                      placeholder={t('同输入价')}
                    />
                  </Field>
                </div>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <p>{t('尚未配置模型价格；用量仍会统计 Token，但消费估算会标记为未定价。')}</p>
      )}
      {validationMessage && (
        <p className="field-error" role="alert">
          {validationMessage}
        </p>
      )}
      <div className="provider-price-note">
        <TriangleAlert size={15} />
        <span>
          {t(
            '消费为本地估算，不含请求费、图片或视频独立计费、缓存写入、阶梯价、折扣与税费；最终以 Provider 账单为准。',
          )}
        </span>
      </div>
    </section>
  )
}

function TransportListEditor({
  value,
  onChange,
}: {
  value: string[]
  onChange: (value: string[]) => void
}) {
  const options = [
    { value: 'websocket', label: 'WebSocket', hint: '桌面与网页聊天的实时连接' },
    { value: 'sse', label: 'SSE', hint: '基于事件流的实时连接' },
  ]
  const toggle = (transport: string, enabled: boolean) => {
    onChange(enabled ? [...value, transport] : value.filter((item) => item !== transport))
  }
  return (
    <div className="field transport-list-field">
      <span>{t('透明接管实时信道')}</span>
      <div className="transport-list-editor">
        {options.map((option) => (
          <label key={option.value}>
            <input
              type="checkbox"
              checked={value.includes(option.value)}
              onChange={(event) => toggle(option.value, event.target.checked)}
            />
            <i>
              <Check size={12} />
            </i>
            <span>
              <b>{option.label}</b>
              <small>{t(option.hint)}</small>
            </span>
          </label>
        ))}
      </div>
      <small>
        {t('勾选后，这些实时信道会显示泡泡接手和归还的结构化状态。修改后需要安全重启。')}
      </small>
    </div>
  )
}

function JsonEditor({
  value,
  onChange,
  onValidityChange,
}: {
  value: unknown
  onChange: (value: unknown) => void
  onValidityChange: (valid: boolean) => void
}) {
  const serialize = (next: unknown) => JSON.stringify(next, null, 2) ?? ''
  const [text, setText] = useState(() => serialize(value))
  const [valid, setValid] = useState(true)
  const lastSubmitted = useRef(serialize(value))
  const invalidDraft = useRef(false)
  const validityCallback = useRef(onValidityChange)
  validityCallback.current = onValidityChange
  useEffect(() => {
    const serialized = serialize(value)
    if (invalidDraft.current || serialized !== lastSubmitted.current) {
      setText(serialized)
      setValid(true)
      invalidDraft.current = false
      validityCallback.current(true)
    }
    lastSubmitted.current = serialized
  }, [value])
  const edit = (next: string) => {
    setText(next)
    try {
      const parsed = JSON.parse(next)
      const serialized = serialize(parsed)
      setValid(true)
      invalidDraft.current = false
      lastSubmitted.current = serialized
      onValidityChange(true)
      onChange(parsed)
    } catch {
      setValid(false)
      invalidDraft.current = true
      onValidityChange(false)
    }
  }
  return (
    <>
      <LineNumberTextarea
        className={`code-area compact${valid ? '' : ' invalid'}`}
        value={text}
        onChange={(event) => edit(event.target.value)}
        aria-invalid={!valid}
      />
      {!valid && (
        <small className="field-error" role="alert">
          {t('JSON 格式无效；修正后才能保存这个字段。')}
        </small>
      )}
    </>
  )
}

function ConfigurationField({
  path,
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
  setJsonValidity,
  hot = false,
  passiveMode = false,
  activeAdminToken,
}: {
  path: string
  value: unknown
  change: (value: unknown) => void
  secretInputs: Record<string, string>
  setSecretInputs: (value: Record<string, string>) => void
  secretStatus: Json
  setJsonValidity: (path: string, valid: boolean) => void
  hot?: boolean
  passiveMode?: boolean
  activeAdminToken?: Json
}) {
  const [copyTokenState, setCopyTokenState] = useState<'idle' | 'copying' | 'copied' | 'error'>(
    'idle',
  )
  const segments = path.split('.')
  const key = segments[segments.length - 1] || path
  const label = CONFIG_LABELS[path] || humanize(key)
  const presentation = configFieldPresentation(path, { passiveMode })
  const copyCommunicationToken = async () => {
    setCopyTokenState('copying')
    try {
      const result = await api<Json>('/api/admin/communication-token')
      const token = String(result.communication_token || '')
      if (!token) throw new Error(t('通信令牌未配置'))
      await navigator.clipboard.writeText(token)
      setCopyTokenState('copied')
    } catch {
      setCopyTokenState('error')
    }
    window.setTimeout(() => setCopyTokenState('idle'), 1600)
  }
  if (presentation.editor === 'locale')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <Select value={String(value)} onChange={change} options={LOCALE_OPTIONS} />
      </Field>
    )
  if (presentation.editor === 'choice') {
    const choices = presentation.choices || []
    const current = String(value ?? '')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <Select
          value={current}
          onChange={change}
          options={[
            ...(!choices.some((choice) => choice.value === current)
              ? [{ value: current, label: current }]
              : []),
            ...choices.map((choice) => ({ value: choice.value, label: t(choice.label) })),
          ]}
        />
      </Field>
    )
  }
  if (
    presentation.editor === 'fallback-list' ||
    presentation.editor === 'cors-list' ||
    presentation.editor === 'participant-list'
  )
    return (
      <Fragment>
        {presentation.editor === 'participant-list' && (
          <div className="config-section-heading">
            <div>
              <b>{t('泡泡接管提示')}</b>
              <small>{t('控制哪些对话能看到泡泡接手、代答和归还；修改后需要安全重启。')}</small>
            </div>
          </div>
        )}
        <StringListEditor
          label={label}
          hint={presentation.hint || ''}
          value={Array.isArray(value) ? value.map(String) : []}
          onChange={change}
          placeholder={presentation.placeholder || ''}
        />
      </Fragment>
    )
  if (presentation.editor === 'transport-list')
    return (
      <TransportListEditor
        value={Array.isArray(value) ? value.map(String) : []}
        onChange={change}
      />
    )
  if (secretStatus[path] !== undefined) {
    const status = secretStatus[path] || {}
    const usesAdminToken =
      path === 'api.communication_token' && !status.configured && activeAdminToken?.configured
    const hint = status.configured
      ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
      : usesAdminToken
        ? t('当前使用管理员令牌；可设置独立令牌以隔离权限')
        : path.startsWith('web_search.')
          ? t(presentation.hint || '当前未配置')
          : t('当前未配置；请设置以保护 REST 消息、状态与 Desktop 通信')
    const placeholder = status.configured
      ? t('••••••••{{last4}}（留空保留）', { last4: status.last4 || '' })
      : usesAdminToken
        ? t('留空继续使用管理员令牌')
        : path.startsWith('web_search.')
          ? t('输入 API Key')
          : t('输入新值（建议设置）')
    return (
      <Field label={label} hot={hot} hint={hint}>
        <div className="secret-field-row">
          <input
            type="password"
            value={secretInputs[path] || ''}
            onChange={(event) => setSecretInputs({ ...secretInputs, [path]: event.target.value })}
            placeholder={placeholder}
          />
          {path === 'api.communication_token' && (
            <>
              <button
                type="button"
                className="ghost mini"
                title={t('生成符合 Relay 要求的通信令牌')}
                onClick={() =>
                  setSecretInputs({ ...secretInputs, [path]: generateCommunicationToken() })
                }
              >
                {t('生成')}
              </button>
              <button
                type="button"
                className="ghost mini"
                disabled={copyTokenState === 'copying'}
                title={t('复制通信令牌')}
                onClick={() => void copyCommunicationToken()}
              >
                {t(
                  copyTokenState === 'copied'
                    ? '通信令牌已复制'
                    : copyTokenState === 'copying'
                      ? '正在复制…'
                      : copyTokenState === 'error'
                        ? '通信令牌复制失败'
                        : '复制令牌',
                )}
              </button>
            </>
          )}
        </div>
      </Field>
    )
  }
  if (typeof value === 'boolean')
    return (
      <label className="switch config-switch">
        <input type="checkbox" checked={value} onChange={(event) => change(event.target.checked)} />
        <i />
        <span>
          {t(label)}
          {hot && <em className="effect-badge hot">{t('立即生效')}</em>}
        </span>
      </label>
    )
  if (typeof value === 'number')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <input
          type="number"
          value={value}
          min={presentation.minimum}
          max={presentation.maximum}
          step={presentation.step ?? 'any'}
          onChange={(event) => change(Number(event.target.value))}
        />
      </Field>
    )
  if (typeof value === 'string')
    return (
      <Field label={label} hint={presentation.hint} hot={hot}>
        <input
          type={presentation.inputType}
          value={value}
          onChange={(event) => change(event.target.value)}
          placeholder={presentation.placeholder}
        />
      </Field>
    )
  return (
    <Field label={label} hint="JSON 结构" hot={hot}>
      <JsonEditor
        value={value}
        onChange={change}
        onValidityChange={(valid) => setJsonValidity(path, valid)}
      />
    </Field>
  )
}

const GROUP_LABELS: Record<string, string> = {
  llm: '模型与 Provider',
  i18n: '运行语言',
  memory: '记忆系统',
  agent: 'Agent 循环',
  web_search: '联网搜索',
  api: 'API 服务',
  wecom: '企业微信',
  admin: '管理端',
  ...settingsPanelLabels(),
}
const HIDDEN_CONFIG = new Set([
  'admin.token',
  'agent.system_prompt_template',
  'agent.paused',
  'api.communication_tokens',
])
const SYSTEM_PROMPT_VARIABLE_DESCRIPTIONS: Record<string, string> = {
  IDENTITY: '姓名、位置与人格身份',
  ENVIRONMENT: '操作系统、Node.js 运行时、目录与时区',
  INSTINCTS: '内置本能与新生指引',
  GUIDELINES: '通用行为与记忆指引',
  LANGUAGE_POLICY: '参与者回复语言策略',
  THINKING: 'thinking.md 中的可选思维内容',
  CHANNELS: '当前信道的可选操作指引',
  SKILLS: '已加载 Skill 的可选注册表',
  PALACES: '已加载 Palace 的可选注册表',
}
const LLM_MODEL_ORCHESTRATION_FIELDS = new Set([
  'summary_provider',
  'summary_model',
  'summary_thinking',
  'fallbacks',
  'vision_provider',
  'vision_model',
  'vision_thinking',
])

const WEB_SEARCH_FIELD_ORDER = [
  'strategy',
  'provider',
  'provider_order',
  'disabled_providers',
  'timeout_seconds',
  'ddgs_backend',
  'bocha_api_key',
  'zhipu_api_key',
  'zhipu_use_llm_key',
  'zhipu_api_base',
  'zhipu_search_engine',
  'zhipu_content_size',
  'zhipu_prime_api_key',
  'zhipu_prime_use_llm_key',
  'zhipu_prime_api_base',
  'zhipu_prime_content_size',
  'zhipu_prime_location',
  'deepseek_api_key',
  'deepseek_use_llm_key',
  'deepseek_api_base',
  'qianfan_api_key',
  'qianfan_api_base',
  'linkai_api_key',
  'linkai_api_base',
  'anysearch_api_key',
  'anysearch_anonymous',
  'anysearch_zone',
  'anysearch_language',
  'serply_api_key',
  'tavily_api_key',
  'tavily_search_depth',
  'searxng_url',
  'searxng_language',
  'searxng_categories',
  'keenable_api_key',
  'keenable_anonymous',
]

const LLM_CONFIG_FIELD_ORDER = [
  'default_provider',
  'default_model',
  'max_tokens',
  'thinking_effort',
  'summary_provider',
  'summary_model',
  'summary_thinking',
  'summary_thinking_effort',
  'fallbacks',
  'fallback_recovery_seconds',
  'vision_provider',
  'vision_model',
  'vision_thinking',
  'vision_thinking_effort',
  'managed_providers',
  'model_prices',
]

function orderedConfigEntries(group: string, value: Json): [string, unknown][] {
  const order =
    group === 'llm'
      ? LLM_CONFIG_FIELD_ORDER
      : group === 'web_search'
        ? WEB_SEARCH_FIELD_ORDER
        : null
  if (!order || !value || Array.isArray(value) || typeof value !== 'object') {
    return Object.entries(value || {})
  }
  const rank = new Map(order.map((key, index) => [key, index]))
  return Object.entries(value).sort(([left], [right]) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER
    return leftRank - rightRank || left.localeCompare(right)
  })
}

function Settings() {
  const { data, error, setData } = useLoad(() => api<Json>('/api/admin/config'), [])
  const settings = useSettingsDraft({
    serverData: data,
    updateServerData: setData,
    request: api,
  })
  const {
    change,
    changeProvider,
    clearOverridePaths,
    dirtyGroups,
    draft,
    group,
    invalidJsonPaths,
    isHot,
    message,
    resetGroup,
    save,
    saving,
    secretInputs,
    selectGroup,
    setJsonValidity,
    setSecretInputs,
    toggleClearOverride,
  } = settings
  useNavigationGuard('settings', dirtyGroups.size > 0)
  useEffect(() => {
    if (!data || !draft || group !== 'llm' || window.location.hash !== '#model-pricing') return
    const frame = window.requestAnimationFrame(() => {
      document
        .getElementById('model-pricing')
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [data, draft, group])
  if (!data || !draft) return <Loading error={error} />
  const effectiveProviders = data.effective_providers || []
  const providerTypes: Json[] =
    Array.isArray(data.provider_types) && data.provider_types.length
      ? data.provider_types
      : FALLBACK_PROVIDER_TYPES
  const externalProviders = effectiveProviders.filter((provider: Json) => !provider.managed)
  const providerNames = Array.from(
    new Set(
      [...effectiveProviders, ...(draft.llm?.managed_providers || [])]
        .map((provider: Json) => String(provider.name || ''))
        .filter(Boolean),
    ),
  )
  const groups = Object.keys(draft).filter((k) => GROUP_LABELS[k])
  const adminToken = data.secret_status['admin.token']
  const activeAdminToken = adminToken
  const providerSource = data.sources?.providers
    ? t('、{{source}}', { source: data.sources.providers })
    : ''
  const configNote = t('有效配置来自 {{env}}{{providers}}，并由 {{override}} 覆盖。', {
    env: '.env',
    providers: providerSource,
    override: data.override_path,
  })
  const groupOverrides = (data.overridden_fields || []).filter((path: string) => {
    const field = path.split('.')[1] || ''
    return (
      path.startsWith(`${group}.`) &&
      !HIDDEN_CONFIG.has(path) &&
      field !== 'config_file' &&
      !field.endsWith('runtime_config_file') &&
      !(group === 'llm' && /_(api_key|base_url)$/.test(field))
    )
  })
  const CustomSettingsPanel = settingsPanelRegistration(group)?.component
  return (
    <div className="settings-layout">
      <nav className="subnav">
        {groups.map((k) => (
          <button
            className={group === k ? 'active' : ''}
            disabled={saving}
            onClick={() => selectGroup(k)}
            key={k}
          >
            <span>
              {t(GROUP_LABELS[k])}
              {dirtyGroups.has(k) && <i className="settings-dirty-dot" title={t('有未保存修改')} />}
            </span>
            <ChevronRight size={14} />
          </button>
        ))}
      </nav>
      <Panel title={GROUP_LABELS[group]} note={configNote} className="config-panel">
        {data.pending_restart && (
          <div className="notice amber">
            <TriangleAlert size={16} />
            {t('存在等待重启的修改')}
          </div>
        )}
        {group !== 'admin' && groupOverrides.length > 0 && (
          <div className="config-override-strip">
            <div>
              <Database size={16} />
              <span>
                <b>{t('管理端覆盖')}</b>
                <small>{t('这些字段不会跟随启动环境变化；可以恢复为继承配置。')}</small>
              </span>
            </div>
            <div>
              {groupOverrides.map((path: string) => {
                const pending = clearOverridePaths.has(path)
                return (
                  <button
                    className={pending ? 'pending' : ''}
                    key={path}
                    onClick={() => toggleClearOverride(path)}
                  >
                    <span>{t(CONFIG_LABELS[path] || humanize(path.split('.')[1] || path))}</span>
                    <RotateCcw size={12} />
                    {t(pending ? '保存后恢复继承' : '恢复继承')}
                  </button>
                )
              })}
            </div>
          </div>
        )}
        {group === 'admin' ? (
          <div className="admin-settings-status">
            <section
              className={`admin-security-hero ${activeAdminToken?.configured ? 'ready' : 'missing'}`}
            >
              <div className="security-seal">
                <ShieldCheck size={27} />
                <i />
              </div>
              <div>
                <span>{t('保护状态')}</span>
                <h3>
                  {t(activeAdminToken?.configured ? '管理端访问已受保护' : '管理端令牌尚未配置')}
                </h3>
                <p>
                  {activeAdminToken?.configured
                    ? t('当前令牌已加载，仅显示尾号 {{last4}}。完整值不会发送到浏览器。', {
                        last4: activeAdminToken.last4,
                      })
                    : t('请在启动环境中设置 ADMIN__TOKEN，然后重启 Coworker。')}
                </p>
              </div>
              <b>{t(activeAdminToken?.configured ? '已启用' : '未启用')}</b>
            </section>
            <div className="admin-setting-cards">
              <article>
                <KeyRound size={18} />
                <div>
                  <span>{t('令牌来源')}</span>
                  <b>{adminToken?.configured ? 'ADMIN__TOKEN' : t('未配置')}</b>
                  <small>{t('令牌只能通过启动配置轮换，管理页不会回显或覆盖。')}</small>
                </div>
              </article>
              <article>
                <FileCog size={18} />
                <div>
                  <span>{t('配置覆盖文件')}</span>
                  <code>{data.override_path}</code>
                  <small>{t('其他设置在这里持久化；管理员令牌不写入普通表单。')}</small>
                </div>
              </article>
              <article>
                <RefreshCw size={18} />
                <div>
                  <span>{t('配置生效状态')}</span>
                  <b>{t(data.pending_restart ? '等待安全重启' : '当前配置已加载')}</b>
                  <small>
                    {t(
                      data.pending_restart
                        ? '保存的修改会在下一次安全重启后生效。'
                        : '当前没有等待重启的管理端修改。',
                    )}
                  </small>
                </div>
              </article>
              <article>
                <Fingerprint size={18} />
                <div>
                  <span>{t('浏览器会话')}</span>
                  <b>{t('关闭页面后仍然有效')}</b>
                  <small>{t('管理员令牌保存在此浏览器，退出本次值守后才会移除。')}</small>
                </div>
              </article>
            </div>
            <div className="admin-security-note">
              <TriangleAlert size={16} />
              <p>
                <b>{t('如何轮换管理员令牌')}</b>
                <span>
                  {t('修改部署环境中的')} <code>ADMIN__TOKEN</code>
                  {t('，再执行安全重启。旧会话会在重启后失效。')}
                </span>
              </p>
            </div>
          </div>
        ) : (
          <>
            {CustomSettingsPanel ? (
              <CustomSettingsPanel
                value={draft[group] || {}}
                change={change}
                apply={save}
                dirty={dirtyGroups.has(group)}
                saving={saving}
                request={api}
                secretInputs={secretInputs}
                setSecretInputs={setSecretInputs}
                secretStatus={data.secret_status || {}}
              />
            ) : (
              <>
                {group === 'llm' && (
                  <div className="llm-config-overview">
                    <div className="llm-config-copy">
                      <Brain size={22} />
                      <div>
                        <span>{t('启动配置')}</span>
                        <h3>{t('启动默认值与服务连接')}</h3>
                        <p>
                          {t(
                            '这里决定 Coworker 重启时先连接哪个模型服务。运行中的模型切换、摘要模型和降级链请在“模型编排”页面调整。',
                          )}
                        </p>
                      </div>
                    </div>
                    <div className="llm-config-facts">
                      <span>
                        <b>{t(draft.llm.default_provider || '未设置')}</b>
                        {t('启动 Provider')}
                      </span>
                      <span>
                        <b>{t(draft.llm.default_model || '使用 Provider 默认值')}</b>
                        {t('启动模型')}
                      </span>
                      <span>
                        <b>{effectiveProviders.length}</b>
                        {t('个可用连接')}
                      </span>
                      <span>
                        <b>{draft.llm.model_prices?.length || 0}</b>
                        {t('个定价模型')}
                      </span>
                    </div>
                  </div>
                )}
                <div className="config-fields">
                  {group === 'llm' && (
                    <div className="config-section-heading">
                      <div>
                        <b>{t('启动默认值')}</b>
                        <small>{t('只在进程启动时读取；修改后需要安全重启。')}</small>
                      </div>
                    </div>
                  )}
                  {group === 'i18n' && (
                    <div className="config-section-heading">
                      <div>
                        <b>{t('实例级运行语言')}</b>
                        <small>
                          {t('语言控制系统 Prompt、工具说明和系统通知；修改后需要安全重启。')}
                        </small>
                      </div>
                    </div>
                  )}
                  {group === 'agent' && (
                    <div className="config-section-heading">
                      <div>
                        <b>{t('空闲唤醒策略')}</b>
                        <small>
                          {t(
                            '主动模式适合大多数用户，会按间隔继续运行；Passive 模式主要用于开发者控制，只等待外部事件，也可在总览中手动“继续运行”。',
                          )}
                        </small>
                      </div>
                    </div>
                  )}
                  {group === 'wecom' && (
                    <div className="config-section-heading">
                      <div>
                        <b>{t('长连接热配置')}</b>
                        <small>
                          {t(
                            '保存后立即启用、停用或重连企业微信；切换期间可能短暂不可用，无需重启 Coworker。',
                          )}
                        </small>
                      </div>
                    </div>
                  )}
                  {group === 'web_search' && (
                    <div className="config-section-heading">
                      <div>
                        <b>{t('搜索后端')}</b>
                        <small>
                          {t(
                            '用下面的列表调整自动模式顺序，并关闭不需要的后端。关闭后，自动模式、固定后端和模型指定都不会再用它。未配置密钥的后端会自动跳过。DDGS 不需要密钥。智谱、智谱套餐和 DeepSeek 默认只用各自的搜索密钥；打开“使用模型密钥”后，搜索密钥留空时才使用模型配置里的对应 API Key。智谱套餐搜索需要 GLM Coding Plan 的 API Key，与开放平台 Web Search 密钥不通用。保存后立即生效。',
                          )}
                        </small>
                      </div>
                    </div>
                  )}
                  {group === 'web_search' && (
                    <SearchBackendOrderEditor value={draft.web_search || {}} onChange={change} />
                  )}
                  {orderedConfigEntries(group, draft[group]).map(([key, value]) => {
                    const path = `${group}.${key}`
                    if (
                      HIDDEN_CONFIG.has(path) ||
                      key === 'config_file' ||
                      path.endsWith('runtime_config_file')
                    )
                      return null
                    if (
                      group === 'web_search' &&
                      (key === 'provider_order' || key === 'disabled_providers')
                    )
                      return null
                    if (
                      group === 'llm' &&
                      (key === 'providers_file' ||
                        LLM_MODEL_ORCHESTRATION_FIELDS.has(key) ||
                        /_(api_key|base_url)$/.test(key))
                    )
                      return null
                    if (key === 'model_prices' && Array.isArray(value))
                      return (
                        <ProviderModelPriceEditor
                          key={key}
                          value={value}
                          providerNames={providerNames}
                          onChange={(next) => change('model_prices', next)}
                        />
                      )
                    if (key === 'managed_providers' && Array.isArray(value))
                      return (
                        <div className="provider-editor" key={key}>
                          <div className="provider-editor-head">
                            <div>
                              <b>
                                {t('Provider 连接')}{' '}
                                <em className="effect-badge hot">{t('修改后立即生效')}</em>
                              </b>
                              <small>
                                {t(
                                  '一个连接代表一套模型服务地址、接口协议、访问密钥和模型能力。正在执行的单次调用不受影响，下一次调用使用新连接。',
                                )}
                              </small>
                            </div>
                            <button
                              className="ghost mini"
                              onClick={() =>
                                change('managed_providers', [
                                  ...value,
                                  {
                                    name: '',
                                    type: 'openai',
                                    api_key: '',
                                    base_url: '',
                                    default_model: '',
                                    model_capabilities: [],
                                  },
                                ])
                              }
                            >
                              <Plus size={14} />
                              {t('添加连接')}
                            </button>
                          </div>
                          <div className="provider-source-note">
                            <Database size={16} />
                            <p>
                              <b>{t('配置来源彼此独立')}</b>
                              <span>
                                <code>.env</code> {t('和')} <code>providers.json</code>
                                {t(
                                  '中的连接只读展示；下方只编辑管理端覆盖，不会复制或接管外部密钥。',
                                )}
                              </span>
                            </p>
                          </div>
                          {externalProviders.length > 0 && (
                            <div className="provider-effective">
                              <b>{t('外部有效连接（只读）')}</b>
                              {externalProviders.map((provider: Json) => (
                                <span key={provider.name}>
                                  <strong>{provider.name}</strong>
                                  <code>{provider.type}</code>
                                  <small>{provider.base_url || t('协议默认地址')}</small>
                                </span>
                              ))}
                            </div>
                          )}
                          {value.length ? (
                            value.map((provider: Json, index: number) => {
                              const secretPath = `llm.managed_providers.${index}.api_key`
                              const status = data.secret_status[secretPath]
                              const selectedType = providerTypes.find(
                                (item: Json) => item.type === (provider.type || 'openai'),
                              )
                              return (
                                <article className="provider-row" key={index}>
                                  <Field label="连接名称" hint="在模型编排中引用的名称">
                                    <input
                                      value={provider.name || ''}
                                      onChange={(e) =>
                                        changeProvider(index, 'name', e.target.value)
                                      }
                                      placeholder={t('例如 openai-work')}
                                    />
                                  </Field>
                                  <Field
                                    label="接口协议"
                                    hint={
                                      selectedType?.apis?.length
                                        ? t('支持协议：{{apis}}', {
                                            apis: selectedType.apis.join(' / '),
                                          })
                                        : undefined
                                    }
                                  >
                                    <Select
                                      value={provider.type || 'openai'}
                                      onChange={(type) => changeProvider(index, 'type', type)}
                                      options={providerTypeSelectEntries(
                                        providerTypes,
                                        provider.type || 'openai',
                                      )}
                                    />
                                  </Field>
                                  <Field label="服务地址（Base URL）">
                                    <input
                                      value={provider.base_url || ''}
                                      onChange={(e) =>
                                        changeProvider(index, 'base_url', e.target.value)
                                      }
                                      placeholder={
                                        selectedType?.default_base_url || t('留空使用协议默认地址')
                                      }
                                    />
                                  </Field>
                                  <Field label="默认模型" hint="调用未指定模型时使用">
                                    <input
                                      value={provider.default_model || ''}
                                      onChange={(e) =>
                                        changeProvider(index, 'default_model', e.target.value)
                                      }
                                      placeholder={selectedType?.default_model || t('可留空')}
                                    />
                                  </Field>
                                  <Field
                                    label="API Key"
                                    hint={
                                      status?.configured
                                        ? t('当前已配置 · 尾号 {{last4}}', {
                                            last4: status.last4 || '',
                                          })
                                        : t('当前未配置')
                                    }
                                  >
                                    <input
                                      type="password"
                                      value={secretInputs[secretPath] || ''}
                                      onChange={(e) =>
                                        setSecretInputs({
                                          ...secretInputs,
                                          [secretPath]: e.target.value,
                                        })
                                      }
                                      placeholder={
                                        status?.configured
                                          ? t('••••••••{{last4}}（留空保留）', {
                                              last4: status.last4 || '',
                                            })
                                          : t('输入 API Key')
                                      }
                                    />
                                  </Field>
                                  <ProviderModelCapabilityEditor
                                    value={
                                      Array.isArray(provider.model_capabilities)
                                        ? provider.model_capabilities
                                        : []
                                    }
                                    onChange={(next) =>
                                      changeProvider(index, 'model_capabilities', next)
                                    }
                                  />
                                  <button
                                    className="danger-icon provider-remove"
                                    title={t('移除 Provider')}
                                    onClick={() => {
                                      change(
                                        'managed_providers',
                                        value.filter((_: unknown, i: number) => i !== index),
                                      )
                                      setSecretInputs((current) =>
                                        Object.fromEntries(
                                          Object.entries(current).filter(
                                            ([path]) => !path.startsWith('llm.managed_providers.'),
                                          ),
                                        ),
                                      )
                                    }}
                                  >
                                    <Trash2 size={15} />
                                  </button>
                                </article>
                              )
                            })
                          ) : (
                            <div className="provider-empty">
                              {t('还没有可用的 Provider 连接。点击“添加连接”配置模型服务。')}
                            </div>
                          )}
                        </div>
                      )
                    if (group === 'llm' && key.endsWith('thinking_effort'))
                      return (
                        <Field
                          key={key}
                          label={CONFIG_LABELS[path] || humanize(key)}
                          hint="空值沿用 Provider 默认；none 关闭思考，其余档位按 Provider 原生能力映射"
                        >
                          <Select
                            value={String(value || '')}
                            onChange={(effort) => change(key, effort)}
                            options={thinkingEffortOptions()}
                          />
                        </Field>
                      )
                    if (path === 'llm.default_provider')
                      return (
                        <Field
                          key={key}
                          label={CONFIG_LABELS[path]}
                          hint="Coworker 启动后首先使用的连接"
                        >
                          <Select
                            value={String(value)}
                            onChange={(name) => change(key, name)}
                            options={[
                              ...(!providerNames.includes(String(value))
                                ? [{ value: String(value), label: String(value) }]
                                : []),
                              ...providerOptions(providerNames),
                            ]}
                          />
                        </Field>
                      )
                    return (
                      <ConfigurationField
                        key={key}
                        path={path}
                        value={value}
                        change={(next) => change(key, next)}
                        secretInputs={secretInputs}
                        setSecretInputs={setSecretInputs}
                        secretStatus={data.secret_status || {}}
                        setJsonValidity={setJsonValidity}
                        hot={isHot(path)}
                        passiveMode={Boolean(draft.agent?.passive_mode)}
                        activeAdminToken={activeAdminToken}
                      />
                    )
                  })}
                  {group === 'api' && (
                    <ExtraCommunicationTokens
                      tokens={
                        draft.api?.communication_tokens &&
                        typeof draft.api.communication_tokens === 'object' &&
                        !Array.isArray(draft.api.communication_tokens)
                          ? draft.api.communication_tokens
                          : {}
                      }
                      change={(next) => change('communication_tokens', next)}
                      secretInputs={secretInputs}
                      setSecretInputs={setSecretInputs}
                      secretStatus={data.secret_status || {}}
                      hot={isHot('api.communication_tokens')}
                    />
                  )}
                </div>
              </>
            )}
            {message && (
              <div
                className={`notice ${message.kind}`}
                role={message.kind === 'error' ? 'alert' : 'status'}
              >
                {message.text}
              </div>
            )}
            <div className="panel-actions">
              <span className={'save-state ' + (dirtyGroups.has(group) ? 'dirty' : '')}>
                {t(dirtyGroups.has(group) ? '有未保存修改' : '当前分组已同步')}
              </span>
              <button
                className="primary"
                disabled={saving || !dirtyGroups.has(group) || invalidJsonPaths.size > 0}
                onClick={() => void save()}
              >
                <Save size={15} />
                {t(
                  saving
                    ? '正在保存…'
                    : group === 'wecom' ||
                        group === 'weixin' ||
                        group === 'telegram' ||
                        group === 'channel_access'
                      ? '保存并立即应用'
                      : '保存覆盖',
                )}
              </button>
              <button
                className="ghost"
                disabled={saving || !dirtyGroups.has(group)}
                onClick={resetGroup}
              >
                {t('放弃本组修改')}
              </button>
            </div>
          </>
        )}
      </Panel>
    </div>
  )
}

function humanize(text: string) {
  return text.replace(/_/g, ' ').replace(/\b\w/g, (m: string) => m.toUpperCase())
}

const TASK_STATUS: Record<string, string> = {
  pending: '待处理',
  in_progress: '进行中',
  completed: '已完成',
}
const taskStatusOptions = (): SelectOption[] =>
  Object.entries(TASK_STATUS).map(([value, label]) => ({ value, label: t(label) }))
const HISTORY_LOG_EVENT_TYPES = [
  'message_in',
  'thinking_start',
  'llm_response',
  'tool_call',
  'tool_result',
  'system_prompt',
  'summary_llm_response',
  'vision_llm_response',
  'mem0_llm_response',
  'memory_compression',
  'subconscious_spawned',
  'subconscious_done',
]

const RUNTIME_TABS = ['tasks', 'alarms', 'logs', 'maintenance'] as const

function Runtime({ hostName, confirmationName }: { hostName: string; confirmationName: string }) {
  const subject = useAdminSubject(hostName)
  const [tab, selectTab] = useUrlTab<RuntimeTab>('runtime_tab', RUNTIME_TABS, 'tasks', (url) => {
    // Leaving the log view drops its filters with it.
    if (url.searchParams.get('runtime_tab') !== 'logs') {
      ;[
        'log_start',
        'log_end',
        'log_type',
        'log_seq',
        'log_q',
        'log_seq_start',
        'log_seq_end',
        'log_cursor',
      ].forEach((key) => url.searchParams.delete(key))
    }
  })
  const isSprite = Boolean(subject.subjectId)
  const activeTab: RuntimeTab = isSprite && tab === 'maintenance' ? 'tasks' : tab
  const tabItems = isSprite
    ? [
        { id: 'tasks' as const, label: '任务' },
        { id: 'alarms' as const, label: '触发器' },
        { id: 'logs' as const, label: '运行日志' },
      ]
    : [
        { id: 'tasks' as const, label: '任务' },
        { id: 'alarms' as const, label: '触发器' },
        { id: 'logs' as const, label: '运行日志' },
        { id: 'maintenance' as const, label: '维护' },
      ]
  return (
    <div className="page-stack">
      <SubjectBar
        subject={subject}
        extraLinks={
          subject.subjectId
            ? [
                {
                  href: `?section=memory&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '记忆中心',
                },
                {
                  href: `?section=identity&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '身份档案',
                },
              ]
            : undefined
        }
      />
      <TabBar label="运行中心视图" value={activeTab} onChange={selectTab} items={tabItems} />
      {activeTab === 'tasks' && (
        <Tasks
          key={subject.subjectId || 'main'}
          spriteId={subject.subjectId}
          archived={subject.archived}
        />
      )}
      {activeTab === 'alarms' && (
        <TriggerPanel
          key={subject.subjectId || 'main'}
          spriteId={subject.subjectId}
          archived={subject.archived}
        />
      )}
      {activeTab === 'logs' && (
        <Logs key={subject.subjectId || 'main'} spriteId={subject.subjectId} />
      )}
      {activeTab === 'maintenance' && !isSprite && (
        <Maintenance confirmationName={confirmationName} />
      )}
    </div>
  )
}

const MEMORY_TABS = ['short', 'long', 'thoughts'] as const

function MemoryCenter({
  coworkerName,
  confirmationName,
}: {
  coworkerName: string
  confirmationName: string
}) {
  const subject = useAdminSubject(coworkerName)
  const [tab, selectTab] = useUrlTab<'short' | 'long' | 'thoughts'>(
    'memory_tab',
    MEMORY_TABS,
    'short',
    (url) => {
      if (url.searchParams.get('memory_tab') !== 'thoughts') {
        url.searchParams.delete('thought_scope')
        url.searchParams.delete('bubble_id')
      }
    },
  )
  const activeName = subject.subjectName || coworkerName
  return (
    <div className="page-stack memory-center">
      <SubjectBar
        subject={subject}
        extraLinks={
          subject.subjectId
            ? [
                {
                  href: `?section=runtime&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '运行中心',
                },
                {
                  href: `?section=identity&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '身份档案',
                },
              ]
            : undefined
        }
      />
      <TabBar
        className="memory-tabs"
        label="记忆中心视图"
        value={tab}
        onChange={selectTab}
        items={[
          { id: 'short', label: '短期记忆', icon: MessagesSquare },
          { id: 'long', label: '长期记忆', icon: Database },
          { id: 'thoughts', label: '并行思考记录', icon: Orbit },
        ]}
      />
      {tab === 'short' ? (
        <ShortTermMemoryView
          key={subject.subjectId || 'main'}
          coworkerName={activeName}
          confirmationName={confirmationName}
          spriteId={subject.subjectId}
          archived={subject.archived}
        />
      ) : tab === 'long' ? (
        <Memories
          key={subject.subjectId || 'main'}
          spriteId={subject.subjectId}
          subjectName={activeName}
        />
      ) : (
        <Bubbles
          key={subject.subjectId || 'main'}
          coworkerName={activeName}
          spriteId={subject.subjectId}
          archived={subject.archived}
        />
      )}
    </div>
  )
}

const MEMORY_ROLE: Record<string, string> = {
  user: '消息',
  assistant: '搭档',
  system: '系统',
  tool: '工具结果',
}
const MEMORY_SOURCE: Record<string, string> = {
  file: '文件投递',
  rest: 'REST API',
  websocket: 'WebSocket',
  wecom: '企业微信',
  weixin: '微信 Claw',
  telegram: 'Telegram',
  coworker_desktop: '桌面端',
  codex: 'Codex',
  bubble: '气泡',
  alarm: '触发器提醒',
  main: '主线',
  sprite: '精灵',
  code_job: '代码任务',
  task_reminder: '任务提醒',
  system: '系统',
  并行思考: '并行思考',
  system_recovery: '系统恢复',
  system_error: '系统错误',
  skill_warning: '技能提醒',
  tick: '自主循环',
  model_switch: '模型切换',
  auto_recall: '自动回忆',
  compress_memory: '记忆压缩',
  sleep_interrupt: '唤醒消息',
}

function memorySourceName(source: unknown) {
  const names = String(source || '')
    .split(' + ')
    .map((item) => MEMORY_SOURCE[item])
    .filter((item): item is string => Boolean(item))
  return names.length ? names.map((item) => t(item)).join(' + ') : t('消息')
}

function memoryContentText(content: unknown) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return String(block)
      const item = block as Json
      const kind = String(item.type || t('结构化内容'))
      if (['text', 'input_text', 'output_text'].includes(kind)) return String(item.text ?? '')
      const filename = item.filename || item._filename || item.name
      return '[' + kind + (filename ? ' · ' + filename : '') + ']'
    })
    .join('\n')
}

function memoryDetailText(value: unknown) {
  if (Array.isArray(value)) return memoryContentText(value)
  if (value && typeof value === 'object') return JSON.stringify(value, null, 2)
  return String(value ?? '')
}

function memoryImageBlocks(content: unknown): Json[] {
  if (!Array.isArray(content)) return []
  return content.filter((block): block is Json =>
    Boolean(
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as Json).type === 'image' &&
      typeof (block as Json).preview_url === 'string',
    ),
  )
}

function MemoryImagePreview({ image }: { image: Json }) {
  const [source, setSource] = useState('')
  const [failed, setFailed] = useState(false)
  const url = String(image.preview_url || '')
  const filename = String(image.filename || t('图片'))
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl = ''
    setSource('')
    setFailed(false)
    void fetch(url, {
      headers: { Authorization: `Bearer ${storedToken()}` },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status))
        objectUrl = URL.createObjectURL(await response.blob())
        if (!controller.signal.aborted) setSource(objectUrl)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url])
  return (
    <figure className="memory-image-preview">
      {source ? (
        <a href={source} target="_blank" rel="noreferrer">
          <img src={source} alt={filename} loading="lazy" />
        </a>
      ) : (
        <div className={failed ? 'failed' : ''}>{t(failed ? '加载失败' : '正在加载…')}</div>
      )}
      <figcaption>{filename}</figcaption>
    </figure>
  )
}

function MemoryImageGallery({ content }: { content: unknown }) {
  const images = memoryImageBlocks(content)
  return images.length ? (
    <div className="memory-image-gallery">
      {images.map((image, index) => (
        <MemoryImagePreview image={image} key={String(image.preview_url) + '-' + index} />
      ))}
    </div>
  ) : null
}

function memoryPreview(message: Json) {
  const toolCalls = message.tool_calls || []
  const fallback = toolCalls.length
    ? t('调用 {{names}}', { names: toolCalls.map((call: Json) => call.name).join(t('、')) })
    : t('无可预览内容')
  return (
    memoryContentText(message.content).trim() ||
    String(message.reasoning_content || '').trim() ||
    fallback
  ).replace(/\s+/g, ' ')
}

function formatRequestDuration(durationMs: unknown) {
  const milliseconds = Number(durationMs)
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return ''
  if (milliseconds < 1_000)
    return t('{{milliseconds}}毫秒', { milliseconds: Math.round(milliseconds) })
  const seconds = milliseconds / 1_000
  return t('{{seconds}}秒', { seconds: seconds < 10 ? seconds.toFixed(1) : Math.round(seconds) })
}

function MemoryMessage({
  message,
  index,
  defaultOpen = false,
  coworkerName = '',
}: {
  message: Json
  index: number
  defaultOpen?: boolean
  coworkerName?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  const role =
    message.role === 'assistant' && coworkerName && coworkerName.toLowerCase() !== 'coworker'
      ? coworkerName
      : message.role === 'user'
        ? memorySourceName(message.source)
        : t(MEMORY_ROLE[message.role] || message.role)
  const requestMetrics =
    message.role === 'assistant' && message.usage
      ? [
          t('输入 {{input}} / 输出 {{output}} / 缓存 {{cached}} token', {
            input: Number(message.usage.input_tokens || 0).toLocaleString(),
            output: Number(message.usage.output_tokens || 0).toLocaleString(),
            cached: Number(message.usage.cached_tokens || 0).toLocaleString(),
          }),
          message.duration_ms == null
            ? ''
            : t('耗时 {{duration}}', { duration: formatRequestDuration(message.duration_ms) }),
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  const usage = requestMetrics ? ` · ${requestMetrics}` : ''
  const sourceName = memorySourceName(message.source)
  const summaryState = message.pin_id
    ? t('固定')
    : message.tool_calls?.length
      ? t('{{count}} 个工具调用', { count: message.tool_calls.length })
      : message.stop_reason || ''
  return (
    <details
      className={'short-message role-' + message.role}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="message-index">{String(index + 1).padStart(2, '0')}</span>
        <span className="message-summary-copy">
          <b>{role}</b>
          <small>
            {formatDateTime(message.timestamp)}
            {' · '}
            {sourceName}
            {usage}
          </small>
          <em className="message-preview">{memoryPreview(message)}</em>
        </span>
        <i>{summaryState}</i>
      </summary>
      <div className="short-message-body">
        <pre>{memoryContentText(message.content)}</pre>
        {open && <MemoryImageGallery content={message.content} />}
        {message.reasoning_content && (
          <section className="message-reasoning">
            <b>
              <Brain size={12} />
              {t('思考')}
            </b>
            <pre>{message.reasoning_content}</pre>
          </section>
        )}
        {message.tool_calls?.length > 0 && (
          <section className="message-tool-section">
            <b>
              <Wrench size={12} />
              {t('工具调用')}
            </b>
            <div className="message-tools">
              {message.tool_calls.map((call: Json) => (
                <details className="tool-exchange" key={call.id || call.name} open>
                  <summary>
                    <span>
                      <Wrench size={11} />
                      {call.name}
                    </span>
                    <small>{'result' in call ? t('已返回') : t('等待结果')}</small>
                  </summary>
                  <div>
                    <label>{t('参数')}</label>
                    <pre>{memoryDetailText(call.arguments)}</pre>
                    <label>{t('结果')}</label>
                    <pre>
                      {'result' in call ? memoryDetailText(call.result) : t('尚未返回结果')}
                    </pre>
                    {open && <MemoryImageGallery content={call.result} />}
                  </div>
                </details>
              ))}
            </div>
          </section>
        )}
        {message.recalled_memory_ids?.length > 0 && (
          <p>
            {t('召回长期记忆：')} {message.recalled_memory_ids.join(' · ')}
          </p>
        )}
        {message.tool_call_id && (
          <p>
            {t('工具调用 ID：')} {message.tool_call_id}
          </p>
        )}
      </div>
    </details>
  )
}

function MemoryTreeNode({ node, depth = 0 }: { node: Json; depth?: number }) {
  const children = node.children || []
  return (
    <details
      className="short-tree-node"
      open={depth === 0}
      style={{ '--indent': Math.min(depth, 3) * 7 + 'px' } as React.CSSProperties}
    >
      <summary>
        <span className="tree-level">L{node.level}</span>
        <span className="tree-node-copy">
          <b>
            {formatDateTime(node.t_start)} → {formatDateTime(node.t_end)}
          </b>
          <small>
            {t('{{count}} 条消息', { count: node.msg_count })}
            {' · '}
            {Number(node.token_estimate).toLocaleString()} token{' · '}
            {node.token_count_source === 'exact' ? t('精确摘要计数') : t('估算摘要计数')}
          </small>
        </span>
        <span className={node.raw_available ? 'raw-state' : 'raw-state summary-only'}>
          {node.raw_available ? t('原文可达') : t('仅摘要')}
        </span>
      </summary>
      <div className="tree-node-detail">
        <p>{node.summary}</p>
        {children.length > 0 && (
          <div className="tree-children">
            {children.map((child: Json, childIndex: number) => (
              <MemoryTreeNode
                node={child}
                depth={depth + 1}
                key={child.t_start + '-' + child.level + '-' + childIndex}
              />
            ))}
          </div>
        )}
      </div>
    </details>
  )
}

function ShortTermMemoryView({
  coworkerName,
  confirmationName,
  spriteId = '',
  archived = false,
}: {
  coworkerName: string
  confirmationName: string
  spriteId?: string
  archived?: boolean
}) {
  const { data, error, loading, reload, setData } = useLoad(
    () => api<Json>(withSpriteQuery('/api/admin/memory/short-term', spriteId)),
    [spriteId],
  )
  const [maxLeaves, setMaxLeaves] = useState(64)
  const [pinDraft, setPinDraft] = useState({ label: '', content: '' })
  const [pinSaving, setPinSaving] = useState(false)
  const [pinError, setPinError] = useState('')
  const [pinMessage, setPinMessage] = useState('')
  const [actionError, setActionError] = useState('')
  const [actionMessage, setActionMessage] = useState('')
  const tailRef = useRef<HTMLDivElement | null>(null)
  const tailStick = useRef(true)
  const readOnly = Boolean(archived || data?.archived)
  useEffect(() => {
    const node = tailRef.current
    if (node && tailStick.current) node.scrollTop = node.scrollHeight
  }, [data?.messages])
  const onTailScroll = () => {
    const node = tailRef.current
    if (node) tailStick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
  }
  useEffect(() => {
    if (readOnly) return
    // 实时观察：挂载期间用轻量端点高频刷新当前消息尾部；完整快照在进入页面/手动刷新时拉取。
    const timer = window.setInterval(
      () => {
        void api<Json>(withSpriteQuery('/api/admin/memory/short-term/messages', spriteId))
          .then((tail) =>
            setData((current) => (current ? { ...current, messages: tail.messages } : current)),
          )
          .catch(() => undefined)
      },
      data?.backfill?.running ? 1500 : 2000,
    )
    return () => window.clearInterval(timer)
  }, [data?.backfill?.running, readOnly, setData, spriteId])
  if (loading || !data) return <Loading error={error} />
  const water = data.token_watermark
  const ratio = Math.max(0, Number(water.ratio || 0))
  const percent = Math.round(ratio * 100)
  const measured = water.measured_at ? formatDateTime(water.measured_at) : t('当前读取')
  const startBackfill = async () => {
    setActionError('')
    setActionMessage('')
    try {
      await api(
        withSpriteQuery(
          '/api/admin/memory/backfill?max_leaves=' + Math.max(1, Math.min(512, maxLeaves)),
          spriteId,
        ),
        { method: 'POST' },
      )
      setActionMessage(t('记忆树回溯已开始'))
      await reload()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('回溯启动失败'))
    }
  }
  const addPin = async (event: FormEvent) => {
    event.preventDefault()
    setPinError('')
    setPinMessage('')
    setPinSaving(true)
    try {
      await api(withSpriteQuery('/api/admin/memory/pinned', spriteId), {
        method: 'POST',
        body: JSON.stringify(pinDraft),
      })
      setPinDraft({ label: '', content: '' })
      setPinMessage(t('固定上下文已添加'))
      await reload()
    } catch (error) {
      setPinError(error instanceof Error ? error.message : t('固定上下文添加失败'))
    } finally {
      setPinSaving(false)
    }
  }
  const removePin = async (item: Json) => {
    if (!confirm(t('删除固定上下文“{{label}}”？', { label: item.label }))) return
    setPinError('')
    setPinMessage('')
    try {
      await api(
        withSpriteQuery('/api/admin/memory/pinned/' + encodeURIComponent(item.pin_id), spriteId),
        { method: 'DELETE' },
      )
      setPinMessage(t('固定上下文已删除'))
      await reload()
    } catch (error) {
      setPinError(error instanceof Error ? error.message : t('固定上下文删除失败'))
    }
  }
  return (
    <div className="page-stack short-memory-page">
      {readOnly && (
        <div className="notice">
          <span>{t('该精灵已归档：以下为磁盘快照只读视图，唤醒后可继续编辑与维护。')}</span>
        </div>
      )}
      <section className="short-watermark">
        <div className="watermark-reading">
          <div
            className="watermark-orbit"
            style={{ '--water': Math.min(100, percent) + '%' } as React.CSSProperties}
          >
            <span>
              <b>{percent}%</b>
              <small>{t('上下文水位')}</small>
            </span>
          </div>
          <div>
            <p className="eyebrow">{t('最近一次模型输入')}</p>
            <h2>
              {Number(water.tokens).toLocaleString()}{' '}
              <small>/ {Number(water.capacity).toLocaleString()} token</small>
            </h2>
            <div className="watermark-track">
              <i style={{ width: Math.min(100, percent) + '%' }} />
            </div>
            <p>
              {water.source === 'provider' ? t('Provider 精确值') : t('本地估算值')}
              {' · '}
              {measured}
            </p>
          </div>
        </div>
        <div className="watermark-facts">
          <span>
            <small>{t('采样模型')}</small>
            <b>{[water.provider, water.model].filter(Boolean).join('/') || t('跟随主线')}</b>
          </span>
          <span>
            <small>{t('当前短期估算')}</small>
            <b>{Number(water.estimated_short_term_tokens).toLocaleString()} token</b>
          </span>
          <span>
            <small>{t('消息 / 脊柱 / 固定项')}</small>
            <b>
              {data.stats.message_count} / {data.stats.tree_node_count} / {data.stats.pinned_count}
            </b>
          </span>
          <p>
            <ShieldCheck size={13} />
            {t('优先按最近一次精确输入触发压缩；无精确值时回退当前短期估算。')}
          </p>
        </div>
        <button
          className="icon-btn watermark-refresh"
          onClick={() => void reload()}
          title={t('刷新短期记忆')}
          aria-label={t('刷新短期记忆')}
        >
          <RefreshCw size={16} />
        </button>
      </section>

      <div className="short-memory-grid">
        <Panel
          title="记忆脊柱"
          note="越老的记忆层级越高；展开节点可向下查看保留的细节。"
          className="short-tree-panel"
        >
          <div className="short-tree">
            {data.tree.nodes.length ? (
              data.tree.nodes.map((node: Json, treeIndex: number) => (
                <MemoryTreeNode
                  node={node}
                  key={node.t_start + '-' + node.level + '-' + treeIndex}
                />
              ))
            ) : (
              <Empty text="记忆树还是空的；上下文压缩后会在这里形成时间脊柱。" />
            )}
          </div>
        </Panel>
        <Panel
          title="当前消息尾部"
          note={
            spriteId
              ? '这些消息会按顺序进入该精灵的下一次思考。'
              : '这些消息会按顺序直接进入下一次主线思考。'
          }
          className="short-tail-panel"
        >
          <div className="short-message-list" ref={tailRef} onScroll={onTailScroll}>
            {data.messages.length ? (
              data.messages.map((message: Json, messageIndex: number) => (
                <MemoryMessage
                  message={message}
                  index={messageIndex}
                  defaultOpen={messageIndex >= data.messages.length - 3}
                  coworkerName={coworkerName}
                  key={message.timestamp + '-' + message.index}
                />
              ))
            ) : (
              <Empty text="当前没有短期消息；新的输入会从这里开始累积。" />
            )}
          </div>
        </Panel>
      </div>

      <Panel title="固定上下文" note="固定项会在缺失时重新注入上下文，避免关键资料被压缩带走。">
        {(pinError || pinMessage) && (
          <div className={'notice ' + (pinError ? 'error' : 'success')}>
            {pinError || pinMessage}
          </div>
        )}
        {!readOnly && (
          <form className="pin-compose" onSubmit={addPin}>
            <input
              required
              maxLength={80}
              value={pinDraft.label}
              onChange={(event) => setPinDraft({ ...pinDraft, label: event.target.value })}
              placeholder={t('标题，例如：项目约定')}
            />
            <textarea
              required
              value={pinDraft.content}
              onChange={(event) => setPinDraft({ ...pinDraft, content: event.target.value })}
              placeholder={t('需要始终保留在上下文里的内容')}
            />
            <button className="primary" disabled={pinSaving}>
              <Plus size={14} />
              {pinSaving ? t('添加中…') : t('添加固定项')}
            </button>
          </form>
        )}
        <div className="pinned-context-list">
          {data.pinned_items.length ? (
            data.pinned_items.map((item: Json) => (
              <details key={item.pin_id}>
                <summary>
                  <Fingerprint size={15} />
                  <span>
                    <b>{item.label}</b>
                    <small>
                      {item.pin_id}
                      {' · '}
                      {formatDateTime(item.created_at)}
                    </small>
                  </span>
                  {!readOnly && (
                    <button
                      type="button"
                      className="icon-btn pin-delete"
                      title={t('删除固定上下文')}
                      aria-label={t('删除固定上下文 {{label}}', { label: item.label })}
                      onClick={(event) => {
                        event.preventDefault()
                        void removePin(item)
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </summary>
                <pre>{item.content}</pre>
                {item.file_path && (
                  <p>
                    <FileText size={12} />
                    {t('跟随文件：')} {item.file_path}
                  </p>
                )}
              </details>
            ))
          ) : (
            <Empty
              text={
                readOnly ? '该精灵没有保存固定上下文。' : '当前没有固定上下文；可以从上方添加。'
              }
            />
          )}
        </div>
      </Panel>

      {!readOnly && (
        <Panel title="记忆维护" note="压缩会调用模型；回溯在后台从持久日志重建时间脊柱。">
          {(actionError || actionMessage) && (
            <div className={'notice ' + (actionError ? 'error' : 'success')}>
              {actionError || actionMessage}
            </div>
          )}
          <div className="danger-list memory-maintenance">
            <DangerAction
              title="全量压缩短期记忆"
              description="把当前短期消息压缩进记忆树，释放上下文空间。执行期间会产生模型调用。"
              button="开始压缩"
              confirmationName={confirmationName}
              onConfirm={async () => {
                await api(withSpriteQuery('/api/admin/memory/compress', spriteId), {
                  method: 'POST',
                  body: JSON.stringify({ confirm_name: confirmationName }),
                })
                await reload()
              }}
            />
            <article className="danger-card mild">
              <ArchiveRestore size={20} />
              <div>
                <b>{t('回溯记忆树')}</b>
                <p>
                  {data.backfill.running
                    ? t('正在重建：{{done}}/{{total}}', {
                        done: data.backfill.done,
                        total: data.backfill.total || '—',
                      })
                    : t('从持久日志后台重建多尺度记忆树，不阻塞主循环。')}
                </p>
              </div>
              <input
                className="tiny-input"
                aria-label={t('最多回溯叶子数')}
                type="number"
                min="1"
                max="512"
                value={maxLeaves}
                onChange={(event) => setMaxLeaves(Number(event.target.value))}
              />
              <button
                className="ghost"
                disabled={data.backfill.running}
                onClick={() => void startBackfill()}
              >
                {data.backfill.running ? t('回溯中…') : t('开始回溯')}
              </button>
            </article>
          </div>
        </Panel>
      )}
    </div>
  )
}

function Tasks({ spriteId = '', archived = false }: { spriteId?: string; archived?: boolean }) {
  const { data, error, loading, reload } = useLoad(
    () => api<Json>(withSpriteQuery('/api/admin/tasks', spriteId)),
    [spriteId],
  )
  const [draft, setDraft] = useState({ description: '', details: '' })
  const [filter, setFilter] = useState('active')
  const [editing, setEditing] = useState<Json | null>(null)
  const readOnly = Boolean(archived || data?.archived)
  const create = async () => {
    await api(withSpriteQuery('/api/admin/tasks', spriteId), {
      method: 'POST',
      body: JSON.stringify(draft),
    })
    setDraft({ description: '', details: '' })
    await reload()
  }
  if (loading || !data) return <Loading error={error} />
  const counts = data.tasks.reduce(
    (acc: Json, task: Json) => ({ ...acc, [task.status]: (acc[task.status] || 0) + 1 }),
    {},
  )
  const visible = data.tasks.filter(
    (task: Json) =>
      filter === 'all' ||
      (filter === 'active' ? task.status !== 'completed' : task.status === filter),
  )
  const saveEdit = async () => {
    if (!editing) return
    await api(withSpriteQuery('/api/admin/tasks/' + editing.id, spriteId), {
      method: 'PATCH',
      body: JSON.stringify(editing),
    })
    setEditing(null)
    await reload()
  }
  const filters = [
    [
      'active',
      t('进行中 {{count}}', {
        count: Number(counts.pending || 0) + Number(counts.in_progress || 0),
      }),
    ],
    ['completed', t('已完成 {{count}}', { count: counts.completed || 0 })],
    ['all', t('全部 {{count}}', { count: data.tasks.length })],
  ]
  return (
    <Panel
      title="任务板"
      note={
        spriteId
          ? '展示该精灵自己的任务板，与它的 task 工具实时共享。'
          : '任务说明与执行细节会和 Coworker 的 task 工具实时共享。'
      }
    >
      {readOnly && (
        <div className="notice">
          <span>{t('该精灵已归档：任务板为只读视图，唤醒后可继续增删改。')}</span>
        </div>
      )}
      {!readOnly && (
        <div className="task-compose">
          <input
            aria-label={t('任务描述')}
            value={draft.description}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && draft.description.trim()) void create()
            }}
            placeholder={t('要完成什么？')}
          />
          <textarea
            aria-label={t('执行细节')}
            value={draft.details}
            onChange={(event) => setDraft({ ...draft, details: event.target.value })}
            placeholder={t('补充执行细节（可选）')}
          />
          <button
            className="primary"
            disabled={!draft.description.trim()}
            onClick={() => void create()}
          >
            <Plus size={15} />
            {t('添加任务')}
          </button>
        </div>
      )}
      <div className="list-toolbar">
        <div className="task-filters">
          {filters.map(([id, label]) => (
            <button
              key={id}
              className={filter === id ? 'active' : ''}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          className="icon-btn"
          onClick={() => void reload()}
          title={t('刷新任务')}
          aria-label={t('刷新任务')}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      <div className="record-list">
        {visible.length ? (
          visible.map((task: Json) => (
            <article className={'record task-record ' + task.status} key={task.id}>
              <div className="record-main">
                <span className={'status-pill ' + task.status}>
                  {t(TASK_STATUS[task.status] || task.status)}
                </span>
                <b>{task.description}</b>
                {task.details && <p className="record-details">{task.details}</p>}
                <small>
                  {t('更新于 {{time}}', { time: formatDateTime(task.updated_at) })}
                  {' · '}
                  {task.id}
                </small>
              </div>
              {!readOnly && (
                <div className="row-actions">
                  <Select
                    aria-label={t('更新任务“{{description}}”的状态', {
                      description: task.description,
                    })}
                    value={task.status}
                    onChange={async (status) => {
                      await api(withSpriteQuery('/api/admin/tasks/' + task.id, spriteId), {
                        method: 'PATCH',
                        body: JSON.stringify({
                          description: task.description,
                          details: task.details || '',
                          status,
                        }),
                      })
                      await reload()
                    }}
                    options={taskStatusOptions()}
                  />
                  <button
                    className="icon-btn"
                    title={t('编辑任务')}
                    aria-label={t('编辑任务')}
                    onClick={() => setEditing({ ...task })}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    className="danger-icon"
                    title={t('删除任务')}
                    aria-label={t('删除任务“{{description}}”', { description: task.description })}
                    onClick={async () => {
                      if (
                        confirm(t('删除任务“{{description}}”？', { description: task.description }))
                      ) {
                        await api(withSpriteQuery('/api/admin/tasks/' + task.id, spriteId), {
                          method: 'DELETE',
                        })
                        await reload()
                      }
                    }}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              )}
            </article>
          ))
        ) : (
          <Empty
            text={
              data.tasks.length ? '这个分类里没有任务。' : '还没有任务，先写下第一件要推进的事。'
            }
          />
        )}
      </div>
      {editing && (
        <div className="modal-layer">
          <div className="confirm-modal task-modal">
            <ListTodo size={24} />
            <h3>{t('编辑任务')}</h3>
            <Field label="任务描述">
              <input
                autoFocus
                value={editing.description}
                onChange={(event) => setEditing({ ...editing, description: event.target.value })}
              />
            </Field>
            <Field label="执行细节">
              <textarea
                value={editing.details || ''}
                onChange={(event) => setEditing({ ...editing, details: event.target.value })}
                placeholder={t('记录计划、进度或下一步')}
              />
            </Field>
            <Field label="状态">
              <Select
                value={editing.status}
                onChange={(status) => setEditing({ ...editing, status })}
                options={taskStatusOptions()}
              />
            </Field>
            <div className="panel-actions">
              <button className="ghost" onClick={() => setEditing(null)}>
                {t('取消')}
              </button>
              <button
                className="primary"
                disabled={!editing.description.trim()}
                onClick={() => void saveEdit()}
              >
                <Check size={15} />
                {t('保存任务')}
              </button>
            </div>
          </div>
        </div>
      )}
    </Panel>
  )
}

const BUBBLE_WORKSPACE_LABELS: Record<string, string> = {
  shared: '共享工作区',
  worktree: '独立工作树',
  tempdir: '临时工作区',
}

function bubbleActivityLabel(activity: unknown): string {
  const value = String(activity || 'idle')
  if (value === 'idle') return t('待命')
  if (value === 'thinking') return t('思考中')
  if (value === 'summarizing') return t('压缩上下文')
  if (value === 'waiting') return t('等待输入')
  if (value.startsWith('tool:'))
    return t('正在使用 {{tool}}', { tool: value.slice('tool:'.length) })
  return value
}

function bubbleStreamLabel(status: BubbleStreamStatus): string {
  if (status === 'live') return t('实时')
  if (status === 'reconnecting') return t('重连中…')
  return t('连接中…')
}

function Bubbles({
  coworkerName,
  spriteId = '',
  archived = false,
}: {
  coworkerName: string
  spriteId?: string
  archived?: boolean
}) {
  const [scope, setScope] = useState<'bubbles' | 'subconscious'>(thoughtScopeFromLocation)
  const [targetBubbleId, setTargetBubbleId] = useState(bubbleIdFromLocation)
  const basePath = scope === 'bubbles' ? '/api/admin/bubbles' : '/api/admin/subconscious'
  const targetQuery = targetBubbleId ? '&bubble_id=' + encodeURIComponent(targetBubbleId) : ''
  const { data, error, loading, reload, setData } = useLoad(
    () => api<Json>(withSpriteQuery(basePath + '?limit=50' + targetQuery, spriteId)),
    [scope, targetBubbleId, spriteId],
  )
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState('')
  useEffect(() => setMoreError(''), [scope, spriteId])
  const streamStatus = useBubbleEventStream({
    scope,
    bubbleId: targetBubbleId,
    spriteId,
    onSnapshot: (bubbles) =>
      setData((current) =>
        current
          ? { ...current, bubbles: mergeBubbleSnapshot(current.bubbles || [], bubbles, scope) }
          : current,
      ),
    onEvent: (event: BubbleLifecycleEvent) =>
      setData((current) =>
        current
          ? { ...current, bubbles: mergeBubbleEvent(current.bubbles || [], event, scope) }
          : current,
      ),
    onReconnect: () => {
      void reload()
    },
  })
  const selectScope = (next: 'bubbles' | 'subconscious') => {
    const url = new URL(window.location.href)
    if (next === 'bubbles') url.searchParams.delete('thought_scope')
    else url.searchParams.set('thought_scope', next)
    url.searchParams.delete('bubble_id')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    setTargetBubbleId('')
    setScope(next)
  }
  useEffect(() => {
    const sync = () => {
      setScope(thoughtScopeFromLocation())
      setTargetBubbleId(bubbleIdFromLocation())
    }
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])
  if (loading || !data) return <Loading error={error} />
  const loadMore = async () => {
    setLoadingMore(true)
    setMoreError('')
    try {
      const next = await api<Json>(
        withSpriteQuery(basePath + '?limit=50&offset=' + data.bubbles.length, spriteId),
      )
      setData({ ...next, bubbles: [...data.bubbles, ...(next.bubbles || [])] })
    } catch (error) {
      setMoreError(error instanceof Error ? error.message : t('更多历史记录加载失败'))
    } finally {
      setLoadingMore(false)
    }
  }
  return (
    <Panel
      title="并行思考记录"
      note="查看主动 Bubble 和潜意识已落盘的完整思考轨迹，并实时接收状态、活动与 token 更新。"
    >
      <div className="list-toolbar">
        <div className="task-filters">
          <button
            className={scope === 'bubbles' ? 'active' : ''}
            onClick={() => selectScope('bubbles')}
          >
            {t('主动 Bubble')}
          </button>
          <button
            className={scope === 'subconscious' ? 'active' : ''}
            onClick={() => selectScope('subconscious')}
          >
            {t('潜意识')}
          </button>
        </div>
        <div className="bubble-toolbar-actions">
          <span className={'bubble-live ' + streamStatus} title={t('实时事件流')}>
            <i aria-hidden="true" />
            {bubbleStreamLabel(streamStatus)}
          </span>
          <button
            className="icon-btn"
            onClick={() => void reload()}
            title={t('刷新思考记录')}
            aria-label={t('刷新思考记录')}
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </div>
      {targetBubbleId && (
        <div className="notice bubble-target-notice">
          <Orbit size={15} />
          {t('已定位思考记录 {{id}}', { id: targetBubbleId })}
        </div>
      )}
      <div className="bubble-list">
        {data.bubbles.length ? (
          data.bubbles.map((bubble: Json) => {
            const targeted = isTargetBubbleRecord(bubble, targetBubbleId)
            return (
              <BubbleRecord
                bubble={bubble}
                reload={reload}
                scope={scope}
                coworkerName={coworkerName}
                spriteId={spriteId}
                archived={archived}
                defaultOpen={targeted}
                targeted={targeted}
                key={bubble.log_id || bubble.id}
              />
            )
          })
        ) : (
          <Empty
            text={
              targetBubbleId
                ? '没有找到对应的思考记录。'
                : scope === 'bubbles'
                  ? '当前没有 Bubble 记录。'
                  : '当前没有潜意识记录。'
            }
          />
        )}
      </div>
      {moreError && <div className="notice error">{moreError}</div>}
      {data.has_more && (
        <button
          className="bubble-load-more ghost"
          disabled={loadingMore}
          onClick={() => void loadMore()}
        >
          {loadingMore
            ? t('加载中…')
            : t('加载更多（已显示 {{shown}}/{{total}}）', {
                shown: data.bubbles.length,
                total: data.total,
              })}
        </button>
      )}
    </Panel>
  )
}

const BUBBLE_STATUS: Record<string, string> = {
  running: '运行中',
  waiting: '等待输入',
  done: '完成',
  error: '失败',
  cancelled: '已取消',
  timeout: '超时',
  interrupted: '已中断',
}

function bubbleHistoryMessages(events: Json[]) {
  const results = new Map(
    events.filter((event) => event.type === 'tool_result').map((event) => [event.id, event]),
  )
  return events.flatMap((event, index) => {
    const common = { timestamp: event.ts, index, source: '并行思考' }
    if (event.type === 'tool_call' || event.type === 'tool_result') return []
    if (event.type === 'message_in')
      return [
        {
          ...common,
          role: event.participant_id === 'system' ? 'system' : 'user',
          source: event.source || '并行思考',
          content: event.content,
        },
      ]
    if (event.type === 'thinking_start')
      return [
        {
          ...common,
          role: 'system',
          content: t('第 {{count}} 轮开始{{mode}}', {
            count: Number(event.cycle || 0) + 1,
            mode:
              event.thinking === false
                ? t('（快速模式）')
                : event.thinking_effort
                  ? `（${event.thinking_effort}）`
                  : '',
          }),
        },
      ]
    if (event.type === 'llm_response')
      return [
        {
          ...common,
          role: 'assistant',
          source: event.model || '并行思考',
          content: event.content || '',
          reasoning_content: event.reasoning_content,
          usage: event.usage,
          duration_ms: event.duration_ms,
          stop_reason: event.stop_reason,
          tool_calls: (event.tool_calls || []).map((call: Json) => {
            const result = results.get(call.id)
            return result ? { ...call, result: result.content } : call
          }),
        },
      ]
    if (event.__meta__)
      return [
        {
          ...common,
          role: 'system',
          content: t('并行思考结束\n状态：{{status}}\n目标：{{goal}}', {
            status: t(BUBBLE_STATUS[event.status] || event.status || '未知'),
            goal: event.goal || t('未记录'),
          }),
        },
      ]
    if (event.type === 'bubble_snapshot')
      return [
        {
          ...common,
          role: 'system',
          content: [
            t('状态：{{status}}', {
              status: t(BUBBLE_STATUS[event.status] || event.status || '未知'),
            }),
            t('目标：{{goal}}', { goal: event.goal || t('未记录') }),
            event.result && t('结论：{{result}}', { result: event.result }),
            event.error && t('错误：{{error}}', { error: event.error }),
            event.content,
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ]
    const { type, ts: _ts, seq: _seq, ...detail } = event
    return [
      { ...common, role: 'system', source: type || '并行思考', content: memoryDetailText(detail) },
    ]
  })
}

function BubbleRecord({
  bubble,
  reload,
  scope,
  coworkerName,
  spriteId = '',
  archived = false,
  defaultOpen = false,
  targeted = false,
}: {
  bubble: Json
  reload: () => Promise<void>
  scope: 'bubbles' | 'subconscious'
  coworkerName: string
  spriteId?: string
  archived?: boolean
  defaultOpen?: boolean
  targeted?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [events, setEvents] = useState<Json[] | null>(null)
  const [historyError, setHistoryError] = useState('')
  const [promotionOpen, setPromotionOpen] = useState(false)
  const [promotionDraft, setPromotionDraft] = useState({
    name: '',
    role: '',
    system_prompt_overlay: '',
  })
  const [promotionBusy, setPromotionBusy] = useState(false)
  const [promotionError, setPromotionError] = useState('')
  const [promotionNotice, setPromotionNotice] = useState('')
  const promotable = !archived && scope === 'bubbles' && spriteIsPromotable(bubble)
  const promote = async () => {
    setPromotionError('')
    if (!promotionDraft.name.trim() || !promotionDraft.role.trim()) {
      setPromotionError(t('名字和一句话职责不能为空。'))
      return
    }
    setPromotionBusy(true)
    try {
      const result = await api<Json>(
        withSpriteQuery(
          '/api/admin/bubbles/' + encodeURIComponent(String(bubble.id)) + '/promote',
          spriteId,
        ),
        {
          method: 'POST',
          body: JSON.stringify({
            name: promotionDraft.name.trim(),
            role: promotionDraft.role.trim(),
            ...(promotionDraft.system_prompt_overlay.trim()
              ? { system_prompt_overlay: promotionDraft.system_prompt_overlay.trim() }
              : {}),
          }),
        },
      )
      setPromotionNotice(
        t('已升格为精灵 {{name}}', {
          name: result.sprite?.manifest?.name || promotionDraft.name.trim(),
        }),
      )
      setPromotionOpen(false)
      setPromotionDraft({ name: '', role: '', system_prompt_overlay: '' })
      await reload()
    } catch (error) {
      setPromotionError(error instanceof Error ? error.message : t('升格失败'))
    } finally {
      setPromotionBusy(false)
    }
  }
  const recordRef = useRef<HTMLElement>(null)
  const messages = useMemo(() => (events ? bubbleHistoryMessages(events) : null), [events])
  const fetchHistory = useCallback(async () => {
    if (events) return
    setHistoryError('')
    try {
      const result = await api<Json>(
        withSpriteQuery(
          '/api/admin/' + scope + '/' + encodeURIComponent(bubble.log_id || bubble.id) + '/history',
          spriteId,
        ),
      )
      setEvents(result.events || [])
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : t('历史记录加载失败'))
    }
  }, [bubble.id, bubble.log_id, events, scope, spriteId])
  const loadHistory = async () => {
    const next = !open
    setOpen(next)
    if (next) await fetchHistory()
  }
  useEffect(() => {
    if (defaultOpen) void fetchHistory()
  }, [defaultOpen, fetchHistory])
  useEffect(() => {
    if (!targeted) return
    recordRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [targeted])
  const model = [bubble.provider, bubble.model].filter(Boolean).join('/') || t('模型未记录')
  const createdAt = bubble.created_at
    ? t(' · {{time}}', { time: formatDateTime(bubble.created_at) })
    : ''
  const depth = Math.max(1, Number(bubble.depth) || 1)
  const workspaceMode = String(bubble.workspace_mode || '')
  const activity = String(bubble.activity || 'idle')
  const tokens = bubbleTokenTotal(bubble)
  const usage = bubble.token_usage || {}
  const hasRouting = Boolean(
    bubble.participant_id ||
    bubble.conversation_id ||
    bubble.resume_count ||
    bubble.parent_id ||
    tokens > 0,
  )
  return (
    <article
      ref={recordRef}
      style={depth > 1 ? { marginLeft: `${Math.min(depth - 1, 2) * 18}px` } : undefined}
      className={
        'bubble-record ' +
        (depth > 1 ? 'child ' : '') +
        (open ? 'open ' : '') +
        (targeted ? 'targeted' : '')
      }
    >
      <div className="bubble-record-head">
        <div className="record-main">
          <div className="bubble-record-tags">
            <span className={'status-pill ' + bubble.status}>
              {t(BUBBLE_STATUS[bubble.status] || bubble.status)}
            </span>
            {bubble.mode && <span className="bubble-mode">{bubble.mode}</span>}
            {bubble.handoff_transparency && (
              <span className="bubble-handoff-tag">
                <ShieldCheck size={11} />
                {t('透明转交')}
              </span>
            )}
            {workspaceMode && (
              <span
                className={'bubble-workspace ' + workspaceMode}
                title={t('工作区模式 {{mode}}', { mode: workspaceMode })}
              >
                {t(BUBBLE_WORKSPACE_LABELS[workspaceMode] || workspaceMode)}
              </span>
            )}
            {depth > 1 && (
              <span className="bubble-depth" title={t('树层级 {{depth}}', { depth })}>
                {t('层级 {{depth}}', { depth })}
              </span>
            )}
            {activity !== 'idle' && (
              <span className={'bubble-activity ' + (bubble.status || '')}>
                <Activity size={11} />
                {bubbleActivityLabel(activity)}
              </span>
            )}
          </div>
          <b className="bubble-record-title" title={bubble.goal}>
            {bubble.goal}
          </b>
          {hasRouting && (
            <div className="bubble-record-routing">
              {bubble.parent_id && (
                <span title={String(bubble.parent_id)}>
                  <Orbit size={11} />
                  {t('父级 {{id}}', { id: bubble.parent_id })}
                </span>
              )}
              {bubble.participant_id && (
                <span title={bubble.participant_id}>
                  <MessagesSquare size={11} />
                  {t('对象')}
                  <code>{bubble.participant_id}</code>
                </span>
              )}
              {bubble.conversation_id && (
                <span title={bubble.conversation_id}>
                  {t('会话')}
                  <code>{bubble.conversation_id}</code>
                </span>
              )}
              {bubble.resume_count > 0 && (
                <span>
                  <RotateCcw size={11} />
                  {t('续跑 {{count}} 次', { count: bubble.resume_count })}
                </span>
              )}
              {tokens > 0 && (
                <span
                  title={t('输入 {{input}} · 输出 {{output}} · 缓存 {{cached}}', {
                    input: Number(usage.input_tokens || 0),
                    output: Number(usage.output_tokens || 0),
                    cached: Number(usage.cached_tokens || 0),
                  })}
                >
                  <CircleGauge size={11} />
                  {t('累计 {{count}} tokens', { count: tokens })}
                </span>
              )}
            </div>
          )}
          <small className="bubble-record-meta">
            {t('ID {{id}} · {{model}} · 执行 {{cycles}} 轮 · {{seconds}} 秒', {
              id: bubble.id,
              model,
              cycles: bubble.cycles_used,
              seconds: Math.round(bubble.elapsed_seconds || 0),
            })}
            {createdAt}
          </small>
        </div>
        <div className="row-actions">
          <button className="ghost mini" aria-expanded={open} onClick={() => void loadHistory()}>
            {open ? t('收起记录') : t('查看记录')}
          </button>
          {promotable && (
            <button
              className="ghost mini"
              aria-expanded={promotionOpen}
              onClick={() => setPromotionOpen((value) => !value)}
            >
              {t('升格为精灵')}
            </button>
          )}
          {!archived && scope === 'bubbles' && bubble.status === 'running' && (
            <button
              className="danger-outline"
              onClick={async () => {
                if (confirm(t('取消 Bubble {{id}}？已完成的局部结果会保留。', { id: bubble.id }))) {
                  await api(
                    withSpriteQuery('/api/admin/bubbles/' + bubble.id + '/cancel', spriteId),
                    { method: 'POST' },
                  )
                  await reload()
                }
              }}
            >
              {t('取消')}
            </button>
          )}
        </div>
      </div>
      {promotionNotice && (
        <div className="notice success bubble-promote-notice" role="status">
          {promotionNotice}
        </div>
      )}
      {promotionOpen && (
        <form
          className="bubble-promote-form"
          onSubmit={(event) => {
            event.preventDefault()
            void promote()
          }}
        >
          <div className="bubble-promote-copy">
            <b>{t('把这次泡泡的经验沉淀为持久搭档')}</b>
            <small>
              {t('精灵会继承泡泡的上下文、宫殿与独立工作区，并拥有自己的记忆和任务板。')}
            </small>
          </div>
          <label className="field">
            <span>{t('精灵名字')}</span>
            <input
              required
              maxLength={80}
              value={promotionDraft.name}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, name: event.target.value })
              }
              placeholder={t('例如：Reef Diver')}
            />
          </label>
          <label className="field">
            <span>{t('一句话职责')}</span>
            <input
              required
              maxLength={200}
              value={promotionDraft.role}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, role: event.target.value })
              }
              placeholder={t('例如：长期跟踪珊瑚礁数据')}
            />
          </label>
          <label className="field">
            <span>{t('专属定位与边界')}</span>
            <textarea
              value={promotionDraft.system_prompt_overlay}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, system_prompt_overlay: event.target.value })
              }
              placeholder={t('可选：工作风格、汇报方式与行为边界')}
            />
          </label>
          {promotionError && (
            <div className="notice error" role="alert">
              {promotionError}
            </div>
          )}
          <div className="panel-actions">
            <button type="button" className="ghost" onClick={() => setPromotionOpen(false)}>
              {t('取消')}
            </button>
            <button type="submit" className="primary" disabled={promotionBusy}>
              {promotionBusy ? t('升格中…') : t('确认升格')}
            </button>
          </div>
        </form>
      )}
      {open && (
        <div className="bubble-history">
          {historyError ? (
            <div className="notice error">{historyError}</div>
          ) : messages ? (
            <div className="short-message-list">
              {messages.map((message, index) => (
                <MemoryMessage
                  message={message}
                  index={index}
                  defaultOpen={index >= messages.length - 3}
                  coworkerName={coworkerName}
                  key={message.timestamp + '-' + message.index}
                />
              ))}
            </div>
          ) : (
            <div className="bubble-history-loading">{t('正在读取历史记录…')}</div>
          )}
        </div>
      )}
    </article>
  )
}

function Memories({
  spriteId = '',
  subjectName = '',
}: {
  spriteId?: string
  subjectName?: string
}) {
  const [q, setQ] = useState('')
  const [items, setItems] = useState<Json[]>([])
  const [error, setError] = useState('')
  const [editing, setEditing] = useState('')
  const [editText, setEditText] = useState('')
  const [editTags, setEditTags] = useState('')
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [lastQuery, setLastQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const search = async () => {
    const query = q.trim()
    if (!query || loading) return
    setLoading(true)
    setError('')
    setEditing('')
    try {
      const result = await api<Json>(
        withSpriteQuery('/api/admin/memories?q=' + encodeURIComponent(query), spriteId),
      )
      setItems(result.memories || [])
      setLastQuery(query)
      setSearched(true)
    } catch (error) {
      setError(error instanceof Error ? error.message : t('检索失败'))
    } finally {
      setLoading(false)
    }
  }
  const saveMemory = async (item: Json) => {
    const content = editText.trim()
    if (!content || saving) return
    const tags = [
      ...new Set(
        editTags
          .split(/[,，\n]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ]
    setSaving(true)
    setError('')
    try {
      await api(withSpriteQuery('/api/admin/memories/' + item.id, spriteId), {
        method: 'PATCH',
        body: JSON.stringify({ content, tags }),
      })
      setItems((current) =>
        current.map((entry) => (entry.id === item.id ? { ...entry, content, tags } : entry)),
      )
      setEditing('')
      setEditText('')
      setEditTags('')
    } catch (error) {
      setError(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }
  const examples = [t('最近的重要决定'), t('对我的工作偏好'), t('尚未完成的约定')]
  return (
    <Panel
      title="长期记忆"
      note={
        spriteId
          ? '按自然语言检索该精灵自己专属的长期记忆。'
          : '用一段自然语言，找出 Coworker 可能在未来主动想起的内容。'
      }
      className="memory-panel"
    >
      <div className="memory-search-stage">
        <div className="memory-search-mark" aria-hidden="true">
          <Brain size={22} />
          <i />
          <i />
        </div>
        <div className="memory-search-copy">
          <span>{t('语义召回')}</span>
          <h3>
            {spriteId && subjectName
              ? t('{{name}} 记得什么？', { name: subjectName })
              : t('她记得什么？')}
          </h3>
          <p>{t('不必输入精确关键词，可以描述一件事、一个人或某次决定。')}</p>
        </div>
        <div className="memory-query">
          <Search size={18} aria-hidden="true" />
          <input
            aria-label={t('搜索长期记忆')}
            value={q}
            onChange={(event) => setQ(event.target.value)}
            onKeyDown={(event) => event.key === 'Enter' && void search()}
            placeholder={t('例如：我们对发布节奏做过什么决定？')}
          />
          {q && (
            <button
              className="memory-query-clear"
              aria-label={t('清空搜索')}
              title={t('清空')}
              onClick={() => setQ('')}
            >
              <X size={14} />
            </button>
          )}
          <button
            className="memory-query-submit"
            disabled={!q.trim() || loading}
            onClick={() => void search()}
          >
            {loading ? t('正在召回…') : t('召回记忆')}
            <ChevronRight size={15} />
          </button>
        </div>
        <div className="memory-examples">
          <span>{t('试着搜索')}</span>
          {examples.map((example) => (
            <button key={example} onClick={() => setQ(example)}>
              {example}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="notice error memory-notice">{error}</div>}
      {searched && (
        <div className="memory-result-head">
          <div>
            <SlidersHorizontal size={14} />
            <span>{t('与“{{query}}”相关的记忆', { query: lastQuery })}</span>
          </div>
          <b>{t('{{count}} 条结果', { count: items.length })}</b>
        </div>
      )}
      {loading ? (
        <div className="memory-recalling" role="status">
          <span className="state-pulse" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{t('正在沿着语义线索寻找记忆…')}</span>
        </div>
      ) : (
        <div className="memory-results">
          {items.map((item, index) => {
            const score =
              item.score == null ? null : Math.max(0, Math.min(100, Math.round(item.score * 100)))
            const isEditing = editing === item.id
            return (
              <article key={item.id} className={isEditing ? 'editing' : ''}>
                <div className="memory-rank" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </div>
                <div className="memory-card-body">
                  <header>
                    <span>{t(item.category || '未分类')}</span>
                    {score != null ? (
                      <div className="memory-score" title={t('语义相关度 {{score}}%', { score })}>
                        <i>
                          <b style={{ width: score + '%' }} />
                        </i>
                        <small>{t('{{score}}% 相关', { score })}</small>
                      </div>
                    ) : (
                      <small className="memory-id">{item.id}</small>
                    )}
                  </header>
                  {isEditing ? (
                    <div className="memory-editor">
                      <label>
                        <span>{t('记忆内容')}</span>
                        <textarea
                          autoFocus
                          className="memory-edit"
                          value={editText}
                          onChange={(event) => setEditText(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>{t('标签')}</span>
                        <input
                          className="memory-tag-edit"
                          value={editTags}
                          onChange={(event) => setEditTags(event.target.value)}
                          placeholder={t('多个标签用逗号分隔')}
                        />
                      </label>
                    </div>
                  ) : (
                    <p>{item.content}</p>
                  )}
                  <footer>
                    <div className="memory-tags">
                      {(item.tags || []).map((tag: string) => (
                        <i key={tag}>{tag}</i>
                      ))}
                      {!(item.tags || []).length && <span>{t('无标签')}</span>}
                    </div>
                    <div className="memory-actions">
                      {isEditing ? (
                        <>
                          <button
                            className="ghost mini"
                            onClick={() => {
                              setEditing('')
                              setEditText('')
                              setEditTags('')
                            }}
                          >
                            {t('取消')}
                          </button>
                          <button
                            className="primary mini"
                            disabled={!editText.trim() || saving}
                            onClick={() => void saveMemory(item)}
                          >
                            {saving ? t('保存中…') : t('保存修改')}
                          </button>
                        </>
                      ) : (
                        <button
                          className="ghost mini"
                          onClick={() => {
                            setEditing(item.id)
                            setEditText(item.content)
                            setEditTags((item.tags || []).join(', '))
                          }}
                        >
                          <Pencil size={13} />
                          {t('编辑')}
                        </button>
                      )}
                      <button
                        className="danger-icon"
                        title={t('删除这条记忆')}
                        aria-label={t('删除记忆：{{content}}', {
                          content: item.content.slice(0, 40),
                        })}
                        onClick={async () => {
                          if (
                            confirm(
                              t('删除这条记忆？\n\n{{content}}', {
                                content: item.content.slice(0, 100),
                              }),
                            )
                          ) {
                            try {
                              await api(
                                withSpriteQuery('/api/admin/memories/' + item.id, spriteId),
                                { method: 'DELETE' },
                              )
                              setItems((current) => current.filter((entry) => entry.id !== item.id))
                            } catch (error) {
                              setError(error instanceof Error ? error.message : t('删除失败'))
                            }
                          }
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </footer>
                </div>
              </article>
            )
          })}
        </div>
      )}
      {!loading && !searched && (
        <div className="memory-empty">
          <Orbit size={24} />
          <b>{t('从一个模糊线索开始')}</b>
          <p>{t('长期记忆按含义检索。描述得越具体，排在前面的内容通常越接近你想找的那件事。')}</p>
        </div>
      )}
      {!loading && searched && !items.length && (
        <div className="memory-empty searched">
          <Search size={24} />
          <b>{t('没有找到相近的记忆')}</b>
          <p>{t('换一种说法，或加入人物、项目和时间等线索后再试一次。')}</p>
        </div>
      )}
      <p className="memory-footnote">
        <ShieldCheck size={13} />
        {t('编辑会修正未来的回忆内容；删除后无法从这里恢复。')}
      </p>
    </Panel>
  )
}

function Logs({ spriteId = '' }: { spriteId?: string }) {
  const { language } = useAdminI18n()
  const dateLocale = language === 'zh' ? 'zh-CN' : 'en-US'
  const initialQuery = boundedLocationParam('log_q', 500)
  const initialSeqStart = safeLocationParam('log_seq_start', /^\d+$/)
  const initialSeqEnd = safeLocationParam('log_seq_end', /^\d+$/)
  const initialCursor = boundedLocationParam('log_cursor', 512) || null
  const [query, setQuery] = useState(initialQuery)
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery)
  const [type, setType] = useState(logTypeFromLocation)
  const [seqStartDraft, setSeqStartDraft] = useState(initialSeqStart)
  const [seqEndDraft, setSeqEndDraft] = useState(initialSeqEnd)
  const [seqStart, setSeqStart] = useState(initialSeqStart)
  const [seqEnd, setSeqEnd] = useState(initialSeqEnd)
  const [sequenceError, setSequenceError] = useState('')
  const [timeStartDraft, setTimeStartDraft] = useState(() =>
    logTimeInputValue(logTimeFromLocation('log_start')),
  )
  const [timeEndDraft, setTimeEndDraft] = useState(() =>
    logTimeInputValue(logTimeFromLocation('log_end')),
  )
  const [timeStart, setTimeStart] = useState(() => logTimeFromLocation('log_start'))
  const [timeEnd, setTimeEnd] = useState(() => logTimeFromLocation('log_end'))
  const [timeError, setTimeError] = useState('')
  const [cursor, setCursor] = useState<string | null>(initialCursor)
  const [newerCursors, setNewerCursors] = useState<Array<string | null>>([])
  const [page, setPage] = useState<Json | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshKey, setRefreshKey] = useState(0)
  const [contextSeq, setContextSeq] = useState<number | null>(logSeqFromLocation)
  const [contextCursor, setContextCursor] = useState<string | null>(null)
  const [contextNewerCursors, setContextNewerCursors] = useState<Array<string | null>>([])
  const [contextDetail, setContextDetail] = useState<Json | null>(null)
  const [detailError, setDetailError] = useState('')
  const [openSeq, setOpenSeq] = useState<number | null>(null)
  const [details, setDetails] = useState<Record<number, Json>>({})
  const [rowDetailErrors, setRowDetailErrors] = useState<Record<number, string>>({})
  const requestVersion = useRef(0)
  const contextVersion = useRef(0)
  const detailVersion = useRef(0)
  const anchorRef = useRef<HTMLElement>(null)
  const firstFilterReset = useRef(true)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query)
      const url = new URL(window.location.href)
      if (query) url.searchParams.set('log_q', query)
      else url.searchParams.delete('log_q')
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    }, 320)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    const sync = () => setContextSeq(logSeqFromLocation())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])

  useEffect(() => {
    setContextCursor(null)
    setContextNewerCursors([])
    setPage(null)
    if (contextSeq == null) {
      contextVersion.current += 1
      setContextDetail(null)
      setDetailError('')
      return
    }
    const version = ++contextVersion.current
    setDetailError('')
    setContextDetail(null)
    void api<Json>(withSpriteQuery('/api/admin/interactions/' + contextSeq, spriteId))
      .then((detail) => {
        if (version !== contextVersion.current) return
        setContextDetail(detail)
      })
      .catch((reason) => {
        if (version !== contextVersion.current) return
        setDetailError(reason instanceof Error ? reason.message : t('日志详情加载失败'))
      })
  }, [contextSeq, spriteId])

  useEffect(() => {
    if (contextSeq == null || !page || !anchorRef.current) return
    anchorRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [contextSeq, page])

  const applyHistoryFilters = () => {
    const normalize = (value: string) => value.trim().replace(/^0+(?=\d)/, '')
    const start = normalize(seqStartDraft)
    const end = normalize(seqEndDraft)
    if ((start && !/^\d+$/.test(start)) || (end && !/^\d+$/.test(end))) {
      setSequenceError(t('序列号必须是非负整数。'))
      return
    }
    if (
      start &&
      end &&
      (start.length > end.length || (start.length === end.length && start > end))
    ) {
      setSequenceError(t('序列下限不能大于序列上限。'))
      return
    }
    const draftedTimeStart = timeStartDraft.trim()
    const draftedTimeEnd = timeEndDraft.trim()
    if (Boolean(draftedTimeStart) !== Boolean(draftedTimeEnd)) {
      setTimeError(t('日志起止时间必须同时提供'))
      return
    }
    const normalizedTimeStart = draftedTimeStart
      ? pastedLogTimeToInput(draftedTimeStart, 'start')
      : ''
    const normalizedTimeEnd = draftedTimeEnd ? pastedLogTimeToInput(draftedTimeEnd, 'end') : ''
    if ((draftedTimeStart && !normalizedTimeStart) || (draftedTimeEnd && !normalizedTimeEnd)) {
      setTimeError(t('无法识别粘贴的日志时间'))
      return
    }
    const selectedTimeStart = normalizedTimeStart
      ? localDateTimeInputToIso(normalizedTimeStart)
      : ''
    const selectedTimeEnd = normalizedTimeEnd ? localDateTimeInputToIso(normalizedTimeEnd) : ''
    if (selectedTimeStart && selectedTimeEnd) {
      const startTimestamp = timestampMillis(selectedTimeStart)
      const endTimestamp = timestampMillis(selectedTimeEnd)
      if (startTimestamp == null || endTimestamp == null || startTimestamp > endTimestamp) {
        setTimeError(t('日志起始时间不能晚于结束时间'))
        return
      }
      if (endTimestamp - startTimestamp > 86_400_000) {
        setTimeError(t('日志时间范围不能超过 24 小时'))
        return
      }
    }
    setSeqStartDraft(start)
    setSeqEndDraft(end)
    setSeqStart(start)
    setSeqEnd(end)
    setSequenceError('')
    setTimeStartDraft(logTimeInputValue(selectedTimeStart))
    setTimeEndDraft(logTimeInputValue(selectedTimeEnd))
    setTimeStart(selectedTimeStart)
    setTimeEnd(selectedTimeEnd)
    setTimeError('')
    const url = new URL(window.location.href)
    if (selectedTimeStart && selectedTimeEnd) {
      url.searchParams.set('log_start', selectedTimeStart)
      url.searchParams.set('log_end', selectedTimeEnd)
    } else {
      url.searchParams.delete('log_start')
      url.searchParams.delete('log_end')
    }
    if (start) url.searchParams.set('log_seq_start', start)
    else url.searchParams.delete('log_seq_start')
    if (end) url.searchParams.set('log_seq_end', end)
    else url.searchParams.delete('log_seq_end')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }

  const pasteTime =
    (boundary: 'start' | 'end') => (event: ReactClipboardEvent<HTMLInputElement>) => {
      const value = pastedLogTimeToInput(event.clipboardData.getData('text'), boundary)
      event.preventDefault()
      if (!value) {
        setTimeError(t('无法识别粘贴的日志时间'))
        return
      }
      if (boundary === 'start') setTimeStartDraft(editableLogTimeValue(value))
      else setTimeEndDraft(editableLogTimeValue(value))
      setTimeError('')
    }

  useEffect(() => {
    if (firstFilterReset.current) {
      firstFilterReset.current = false
      return
    }
    setCursor(null)
    setNewerCursors([])
    setPage(null)
    const url = new URL(window.location.href)
    url.searchParams.delete('log_cursor')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }, [type, debouncedQuery, seqStart, seqEnd, timeStart, timeEnd])

  useEffect(() => {
    const version = ++requestVersion.current
    const controller = new AbortController()
    const activeCursor = contextSeq == null ? cursor : contextCursor
    const filtersActive =
      contextSeq == null &&
      Boolean(type || debouncedQuery || seqStart || seqEnd || timeStart || timeEnd)
    setLoading(true)
    setError('')
    void loadInteractionHistoryPage({
      cursor: activeCursor,
      filtersActive,
      fetchPage: (pageCursor) => {
        const params = new URLSearchParams({ limit: '100' })
        if (contextSeq != null) {
          params.set('seq_end', String(Math.min(Number.MAX_SAFE_INTEGER, contextSeq + 50)))
        } else {
          if (type) params.set('event_type', type)
          if (debouncedQuery) params.set('q', debouncedQuery)
          if (seqStart) params.set('seq_start', seqStart)
          if (seqEnd) params.set('seq_end', seqEnd)
          if (timeStart) params.set('start_time', timeStart)
          if (timeEnd) params.set('end_time', timeEnd)
        }
        if (pageCursor) params.set('cursor', pageCursor)
        if (spriteId) params.set('sprite', spriteId)
        return api<Json>('/api/admin/interactions?' + params.toString(), {
          signal: controller.signal,
        })
      },
    })
      .then((result) => {
        if (version !== requestVersion.current) return
        setPage(result)
        setOpenSeq(null)
      })
      .catch((reason) => {
        if (version !== requestVersion.current) return
        if (reason instanceof DOMException && reason.name === 'AbortError') return
        setError(reason instanceof Error ? reason.message : t('历史记录加载失败'))
      })
      .finally(() => {
        if (version === requestVersion.current) setLoading(false)
      })
    return () => controller.abort()
  }, [
    contextCursor,
    contextSeq,
    cursor,
    debouncedQuery,
    refreshKey,
    seqEnd,
    seqStart,
    spriteId,
    timeEnd,
    timeStart,
    type,
  ])

  const showOlder = () => {
    const next = typeof page?.next_cursor === 'string' ? page.next_cursor : null
    if (!next || loading) return
    if (contextSeq != null) {
      setContextNewerCursors((items) => [...items, contextCursor])
      setContextCursor(next)
      return
    }
    setNewerCursors((items) => [...items, cursor])
    setCursor(next)
    const url = new URL(window.location.href)
    url.searchParams.set('log_cursor', next)
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }
  const showNewer = () => {
    const cursorStack = contextSeq == null ? newerCursors : contextNewerCursors
    const previous = cursorStack[cursorStack.length - 1]
    if (previous === undefined || loading) return
    if (contextSeq != null) {
      setContextNewerCursors((items) => items.slice(0, -1))
      setContextCursor(previous)
      return
    }
    setNewerCursors((items) => items.slice(0, -1))
    setCursor(previous)
    const url = new URL(window.location.href)
    if (previous) url.searchParams.set('log_cursor', previous)
    else url.searchParams.delete('log_cursor')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }
  const openContext = (seq: number) => {
    if (!Number.isInteger(seq) || seq < 0) return
    const url = new URL(window.location.href)
    url.searchParams.set('log_seq', String(seq))
    window.history.pushState(null, '', `${url.pathname}${url.search}${url.hash}`)
    setContextSeq(seq)
  }
  const toggleDetail = async (seq: number) => {
    if (!Number.isInteger(seq) || seq < 0) return
    if (openSeq === seq) {
      setOpenSeq(null)
      return
    }
    setOpenSeq(seq)
    if (details[seq]) return
    const version = ++detailVersion.current
    try {
      const detail = await api<Json>(withSpriteQuery('/api/admin/interactions/' + seq, spriteId))
      if (version !== detailVersion.current) return
      setDetails((current) => ({ ...current, [seq]: detail }))
      setRowDetailErrors((current) => ({ ...current, [seq]: '' }))
    } catch (reason) {
      if (version !== detailVersion.current) return
      setRowDetailErrors((current) => ({
        ...current,
        [seq]: reason instanceof Error ? reason.message : t('日志详情加载失败'),
      }))
    }
  }
  const closeContext = () => {
    const url = new URL(window.location.href)
    url.searchParams.delete('log_seq')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    setContextSeq(null)
  }
  const clearHistorySearch = () => {
    setQuery('')
    setDebouncedQuery('')
    setType('')
    setSeqStartDraft('')
    setSeqEndDraft('')
    setSeqStart('')
    setSeqEnd('')
    setTimeStartDraft('')
    setTimeEndDraft('')
    setTimeStart('')
    setTimeEnd('')
    setSequenceError('')
    setTimeError('')
    setCursor(null)
    setNewerCursors([])
    setContextSeq(null)
    setContextCursor(null)
    setContextNewerCursors([])
    setOpenSeq(null)
    setPage(null)
    const url = new URL(window.location.href)
    ;[
      'log_start',
      'log_end',
      'log_type',
      'log_seq',
      'log_q',
      'log_seq_start',
      'log_seq_end',
      'log_cursor',
    ].forEach((key) => url.searchParams.delete(key))
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }
  const bubbleHref = (bubble: Json) => {
    const url = new URL(window.location.href)
    url.searchParams.set('section', 'memory')
    url.searchParams.set('memory_tab', 'thoughts')
    if (spriteId) url.searchParams.set('subject', spriteId)
    else url.searchParams.delete('subject')
    if (bubble.scope === 'subconscious') url.searchParams.set('thought_scope', 'subconscious')
    else url.searchParams.delete('thought_scope')
    url.searchParams.set('bubble_id', String(bubble.id))
    ;[
      'runtime_tab',
      'log_start',
      'log_end',
      'log_type',
      'log_q',
      'log_seq_start',
      'log_seq_end',
      'log_cursor',
      'log_seq',
    ].forEach((key) => url.searchParams.delete(key))
    return `${url.pathname}${url.search}${url.hash}`
  }
  const events = [...(page?.events || [])].reverse()
  const hasOlder = Boolean(page?.next_cursor)
  const effectiveCursor = contextSeq == null ? cursor : contextCursor
  const canShowNewer = contextSeq == null ? newerCursors.length > 0 : contextNewerCursors.length > 0
  const loadedLabel = page?.has_more
    ? t('本页 {{count}} 条，可继续向更早的记录回溯。', { count: events.length })
    : t('本页 {{count}} 条，已到最早记录。', { count: events.length })
  const sequenceScope =
    seqStart && seqEnd
      ? t('序列 {{start}} 至 {{end}}', { start: seqStart, end: seqEnd })
      : seqStart
        ? t('序列下限 {{start}}', { start: seqStart })
        : seqEnd
          ? t('序列上限 {{end}}', { end: seqEnd })
          : ''
  const timeScope =
    timeStart && timeEnd
      ? t('{{start}} 至 {{end}}', {
          start: formatDateTime(timeStart, dateLocale),
          end: formatDateTime(timeEnd, dateLocale),
        })
      : ''
  const activeScope = [timeScope, sequenceScope].filter(Boolean).join(' · ')
  const sequenceSummary = page?.sequence
  const sequenceTotal = Number(sequenceSummary?.total)
  const sequenceFirst = Number(sequenceSummary?.first)
  const sequenceLatest = Number(sequenceSummary?.latest)
  const lifetimeSequenceLabel =
    page &&
    Number.isInteger(sequenceTotal) &&
    sequenceTotal > 0 &&
    Number.isInteger(sequenceFirst) &&
    Number.isInteger(sequenceLatest)
      ? t('总序列 {{count}} · #{{first}}–#{{latest}}', {
          count: sequenceTotal.toLocaleString(),
          first: sequenceFirst.toLocaleString(),
          latest: sequenceLatest.toLocaleString(),
        })
      : page
        ? t('总序列 0')
        : ''
  const searchContinuation =
    contextSeq == null &&
    events.length === 0 &&
    hasOlder &&
    (Boolean(type) || Boolean(debouncedQuery) || Boolean(activeScope))
  const filteredResults = shouldShowInteractionContextAction({
    contextSeq,
    type,
    query: debouncedQuery,
    seqStart,
    seqEnd,
    timeStart,
    timeEnd,
  })
  const startPickerValue = pastedLogTimeToInput(timeStartDraft, 'start')
  const endPickerValue = pastedLogTimeToInput(timeEndDraft, 'end')
  const hasHistorySearchState = Boolean(
    contextSeq != null ||
    query ||
    type ||
    seqStartDraft ||
    seqEndDraft ||
    timeStartDraft ||
    timeEndDraft ||
    cursor,
  )
  const continuationLabel = activeScope
    ? t('继续查看范围内更早记录')
    : searchContinuation
      ? t('继续搜索更早日志')
      : t('查看更早记录')
  const emptyHistoryText = searchContinuation
    ? '这个扫描窗口里没有符合条件的记录；继续向更早的日志查找。'
    : filteredResults
      ? '当前筛选条件下没有匹配的日志。'
      : '这里还没有交互日志。'
  return (
    <Panel
      title="生命全史日志"
      note="时间与序列范围都包含端点，结果从范围内最新记录开始分页；时间范围最多 24 小时。"
      action={
        <form
          className="log-filters history-log-filters"
          onSubmit={(event) => {
            event.preventDefault()
            applyHistoryFilters()
          }}
        >
          <Select
            aria-label={t('筛选事件类型')}
            value={type}
            onChange={(selectedType) => {
              setType(selectedType)
              const url = new URL(window.location.href)
              if (selectedType) url.searchParams.set('log_type', selectedType)
              else url.searchParams.delete('log_type')
              window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
            }}
            options={[
              { value: '', label: t('全部事件') },
              ...HISTORY_LOG_EVENT_TYPES.map((eventType) => ({
                value: eventType,
                label: eventType,
              })),
            ]}
          />
          <input
            aria-label={t('过滤日志内容')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('过滤内容')}
          />
          <div className="history-time-range" aria-label={t('日志时间范围')}>
            <label>
              <span>{t('开始')}</span>
              <div className="history-editable-time">
                <input
                  aria-label={t('日志开始时间')}
                  title={t('可直接粘贴日志时间')}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="YYYY-MM-DD HH:mm:ss"
                  value={timeStartDraft}
                  onPaste={pasteTime('start')}
                  onChange={(event) => {
                    setTimeStartDraft(event.target.value)
                    setTimeError('')
                  }}
                />
                <CalendarDays size={13} aria-hidden="true" />
                <input
                  className="history-native-time-picker"
                  aria-label={t('选择日志开始时间')}
                  lang={dateLocale}
                  type="datetime-local"
                  step="any"
                  value={startPickerValue}
                  onChange={(event) => {
                    setTimeStartDraft(editableLogTimeValue(event.target.value))
                    setTimeError('')
                  }}
                />
              </div>
            </label>
            <span className="sequence-separator" aria-hidden="true">
              –
            </span>
            <label>
              <span>{t('结束')}</span>
              <div className="history-editable-time">
                <input
                  aria-label={t('日志结束时间')}
                  title={t('可直接粘贴日志时间')}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="YYYY-MM-DD HH:mm:ss"
                  value={timeEndDraft}
                  onPaste={pasteTime('end')}
                  onChange={(event) => {
                    setTimeEndDraft(event.target.value)
                    setTimeError('')
                  }}
                />
                <CalendarDays size={13} aria-hidden="true" />
                <input
                  className="history-native-time-picker"
                  aria-label={t('选择日志结束时间')}
                  lang={dateLocale}
                  type="datetime-local"
                  step="any"
                  min={startPickerValue || undefined}
                  value={endPickerValue}
                  onChange={(event) => {
                    setTimeEndDraft(editableLogTimeValue(event.target.value))
                    setTimeError('')
                  }}
                />
              </div>
            </label>
          </div>
          <div className="sequence-range" aria-label={t('序列范围')}>
            <label>
              <span>{t('序列下限')}</span>
              <input
                aria-label={t('序列下限')}
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                value={seqStartDraft}
                onChange={(event) => {
                  setSeqStartDraft(event.target.value)
                  setSequenceError('')
                }}
                placeholder="0"
              />
            </label>
            <span className="sequence-separator" aria-hidden="true">
              –
            </span>
            <label>
              <span>{t('序列上限')}</span>
              <input
                aria-label={t('序列上限')}
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                value={seqEndDraft}
                onChange={(event) => {
                  setSeqEndDraft(event.target.value)
                  setSequenceError('')
                }}
                placeholder={t('当前')}
              />
            </label>
          </div>
          <button className="ghost mini sequence-locate" type="submit">
            {t('应用范围')}
          </button>
          {hasHistorySearchState && (
            <button
              className="ghost mini history-clear-filters"
              type="button"
              onClick={clearHistorySearch}
            >
              <X size={13} />
              {t('清除筛选')}
            </button>
          )}
          <button
            className="icon-btn"
            type="button"
            aria-label={t('刷新生命全史日志')}
            title={t('刷新生命全史日志')}
            onClick={() => setRefreshKey((value) => value + 1)}
          >
            <RefreshCw size={15} />
          </button>
        </form>
      }
    >
      {sequenceError && <div className="notice error history-sequence-error">{sequenceError}</div>}
      {timeError && <div className="notice error history-sequence-error">{timeError}</div>}
      <div className="history-navigator">
        <div className="history-position">
          <span className={effectiveCursor ? 'history-marker earlier' : 'history-marker'}>
            <Clock3 size={15} />
          </span>
          <div>
            <b>
              {contextSeq != null
                ? effectiveCursor
                  ? t('从日志 #{{seq}} 继续回溯', { seq: contextSeq })
                  : t('已定位日志 #{{seq}}', { seq: contextSeq })
                : cursor
                  ? t('正在回溯更早的记录')
                  : activeScope
                    ? t('已应用日志范围')
                    : t('最新记录')}
            </b>
            <div className="history-detail-line">
              <small>
                {contextSeq != null
                  ? t('目标日志位于这一页，并按正常生命全史顺序展示上下文。') + ' · ' + loadedLabel
                  : activeScope
                    ? activeScope + ' · ' + loadedLabel
                    : loadedLabel}
              </small>
              {lifetimeSequenceLabel && (
                <span className="history-sequence-total">{lifetimeSequenceLabel}</span>
              )}
            </div>
          </div>
        </div>
        <div className="history-actions">
          {contextSeq != null && (
            <button className="ghost mini" onClick={closeContext}>
              <X size={13} />
              {t('返回筛选结果')}
            </button>
          )}
          <button className="ghost mini" disabled={!canShowNewer || loading} onClick={showNewer}>
            <ChevronRight size={14} />
            {t('较新')}
          </button>
          <button className="ghost mini" disabled={!hasOlder || loading} onClick={showOlder}>
            <ChevronLeft size={14} />
            {contextSeq != null ? t('查看更早记录') : continuationLabel}
          </button>
        </div>
      </div>
      {loading && !page ? (
        <Loading error={error} />
      ) : error ? (
        <Loading error={error} />
      ) : (
        <div className="log-table lifecycle-log-table">
          <div className="log-head" aria-hidden="true">
            <b>{t('时间')}</b>
            <b>{t('事件')}</b>
            <b>{t('内容')}</b>
          </div>
          {events.length ? (
            events.map((event: Json) => {
              const seq = Number(event.seq)
              const anchored = contextSeq === seq
              const rowOpen = openSeq === seq
              const rowDetail = details[seq]
              const rowDetailError = rowDetailErrors[seq]
              const meta = Object.entries(event.meta || {})
                .map(([key, value]) => key + ': ' + value)
                .join(' · ')
              const preview = terminalText(String(event.preview ?? ''))
              return (
                <article
                  ref={anchored ? anchorRef : undefined}
                  key={String(event.seq) + '-' + event.type}
                  className={[anchored ? 'context-anchor' : '', anchored || rowOpen ? 'open' : '']
                    .filter(Boolean)
                    .join(' ')}
                >
                  <time title={String(event.ts || '')}>{formatDateTime(event.ts, dateLocale)}</time>
                  <span className={'event-type ' + event.type}>{event.type}</span>
                  <div className="interaction-row-copy">
                    <code title={preview}>{preview}</code>
                    {meta && <small>{meta}</small>}
                    {event.bubble && (
                      <a className="bubble-log-link" href={bubbleHref(event.bubble)}>
                        <Orbit size={12} />
                        {t('查看 Bubble {{id}}', { id: event.bubble.bubble_id || event.bubble.id })}
                        <ExternalLink size={11} />
                      </a>
                    )}
                  </div>
                  {anchored ? (
                    <span className="context-anchor-label">{t('当前日志')}</span>
                  ) : (
                    Number.isInteger(seq) && (
                      <div className="interaction-row-actions">
                        <button
                          className="ghost mini interaction-detail-toggle"
                          onClick={() => void toggleDetail(seq)}
                        >
                          {t(rowOpen ? '收起' : '详情')}
                        </button>
                        {filteredResults && (
                          <button
                            className="ghost mini interaction-context-toggle"
                            onClick={() => openContext(seq)}
                          >
                            {t('查看上下文')}
                          </button>
                        )}
                      </div>
                    )
                  )}
                  {anchored && (
                    <div className="interaction-detail">
                      {detailError ? (
                        <p className="notice error">{detailError}</p>
                      ) : contextDetail ? (
                        <>
                          <pre>{JSON.stringify(contextDetail.entry, null, 2)}</pre>
                          {contextDetail.truncated && (
                            <small>{t('为了保持页面流畅，这条超长记录已在详情中截断。')}</small>
                          )}
                        </>
                      ) : (
                        <div className="bubble-history-loading">{t('正在读取日志详情…')}</div>
                      )}
                    </div>
                  )}
                  {!anchored && rowOpen && (
                    <div className="interaction-detail">
                      {rowDetailError ? (
                        <p className="notice error">{rowDetailError}</p>
                      ) : rowDetail ? (
                        <>
                          <pre>{JSON.stringify(rowDetail.entry, null, 2)}</pre>
                          {rowDetail.truncated && (
                            <small>{t('为了保持页面流畅，这条超长记录已在详情中截断。')}</small>
                          )}
                        </>
                      ) : (
                        <div className="bubble-history-loading">{t('正在读取日志详情…')}</div>
                      )}
                    </div>
                  )}
                </article>
              )
            })
          ) : (
            <div className="history-empty">
              <Empty text={emptyHistoryText} />
            </div>
          )}
        </div>
      )}
    </Panel>
  )
}

function DangerAction({
  title,
  description,
  button,
  confirmationName,
  onConfirm,
}: {
  title: string
  description: string
  button: string
  confirmationName: string
  onConfirm: () => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [done, setDone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setTyped('')
    setError('')
  }
  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await onConfirm()
      setOpen(false)
      setTyped('')
      setDone(t('操作已提交'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="danger-card">
      <TriangleAlert size={20} />
      <div>
        <b>{t(title)}</b>
        <p>{t(description)}</p>
        {done && <small>{done}</small>}
      </div>
      <button
        className="danger-outline"
        onClick={() => {
          setOpen(true)
          setDone('')
        }}
      >
        {t(button)}
      </button>
      {open && (
        <div className="modal-layer">
          <div className="confirm-modal">
            <TriangleAlert size={28} />
            <h3>{t(title)}</h3>
            <p>{t(description)}</p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <input
                autoFocus
                disabled={busy}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error && <div className="notice error">{error}</div>}
            <div className="panel-actions">
              <button className="ghost" disabled={busy} onClick={close}>
                {t('取消')}
              </button>
              <button
                className="danger-solid"
                disabled={busy || !confirmationName || typed !== confirmationName}
                onClick={() => void submit()}
              >
                {busy ? t('正在执行…') : t(button)}
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  )
}

function Maintenance({ confirmationName }: { confirmationName: string }) {
  const backups = useLoad(() => api<Json>('/api/admin/backups'), [])
  return (
    <div className="page-stack">
      <Panel
        title="应急备份"
        note="摘要恢复会把备份压缩后注入 inbox；完整恢复会替换当前短期上下文。"
      >
        <div className="record-list">
          {backups.data?.backups?.length ? (
            backups.data.backups.map((backup: Json) => (
              <article className="record" key={backup.filename}>
                <div>
                  <b>{backup.filename}</b>
                  <small>
                    {backup.timestamp ? formatDateTime(backup.timestamp) : t('时间未知')}
                    {' · '}
                    {t('{{count}} 条消息', { count: backup.message_count ?? '—' })}
                  </small>
                </div>
                <div className="row-actions">
                  <button
                    className="ghost"
                    onClick={async () => {
                      if (
                        confirm(
                          t('以摘要方式吸收备份 {{filename}}？', { filename: backup.filename }),
                        )
                      ) {
                        await api('/api/admin/backups/restore', {
                          method: 'POST',
                          body: JSON.stringify({ filename: backup.filename, mode: 'summarize' }),
                        })
                      }
                    }}
                  >
                    {t('摘要恢复')}
                  </button>
                  <BackupFullRestore
                    filename={backup.filename}
                    confirmationName={confirmationName}
                  />
                  <BackupDelete
                    filename={backup.filename}
                    confirmationName={confirmationName}
                    onDeleted={() =>
                      backups.setData((current) =>
                        current
                          ? {
                              ...current,
                              backups: current.backups.filter(
                                (item: Json) => item.filename !== backup.filename,
                              ),
                            }
                          : current,
                      )
                    }
                  />
                </div>
              </article>
            ))
          ) : (
            <Empty text="当前没有应急备份。" />
          )}
        </div>
      </Panel>
      <Panel title="维护舱" note="重启会改变运行状态，因此需要明确确认。">
        <div className="danger-list">
          <DangerAction
            title="安全重启 Coworker"
            description="保存完整短期快照并重启进程。正在运行的 Bubble 会被取消，页面连接会短暂断开。"
            button="安全重启"
            confirmationName={confirmationName}
            onConfirm={() =>
              api('/api/admin/restart', {
                method: 'POST',
                body: JSON.stringify({ confirm_name: confirmationName }),
              })
            }
          />
        </div>
      </Panel>
    </div>
  )
}

function BackupFullRestore({
  filename,
  confirmationName,
}: {
  filename: string
  confirmationName: string
}) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setTyped('')
    setError('')
  }
  const restore = async () => {
    setBusy(true)
    setError('')
    try {
      await api('/api/admin/backups/restore', {
        method: 'POST',
        body: JSON.stringify({ filename, mode: 'full', confirm_name: confirmationName }),
      })
      setOpen(false)
      setTyped('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button className="danger-outline" onClick={() => setOpen(true)}>
        {t('完整恢复')}
      </button>
      {open && (
        <div className="modal-layer">
          <div className="confirm-modal">
            <TriangleAlert size={28} />
            <h3>{t('完整恢复备份')}</h3>
            <p>{t('用 {{filename}} 替换当前短期上下文；现有上下文会被覆盖。', { filename })}</p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <input
                autoFocus
                disabled={busy}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error && <div className="notice error">{error}</div>}
            <div className="panel-actions">
              <button className="ghost" disabled={busy} onClick={close}>
                {t('取消')}
              </button>
              <button
                className="danger-solid"
                disabled={busy || !confirmationName || typed !== confirmationName}
                onClick={() => void restore()}
              >
                {busy ? t('正在恢复…') : t('完整恢复')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function BackupDelete({
  filename,
  confirmationName,
  onDeleted,
}: {
  filename: string
  confirmationName: string
  onDeleted: () => void
}) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setTyped('')
    setError('')
  }
  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      await api(`/api/admin/backups/${encodeURIComponent(filename)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirm_name: confirmationName }),
      })
      onDeleted()
      setOpen(false)
      setTyped('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button className="danger-outline" onClick={() => setOpen(true)}>
        {t('删除')}
      </button>
      {open && (
        <div className="modal-layer">
          <div className="confirm-modal">
            <TriangleAlert size={28} />
            <h3>{t('删除应急备份')}</h3>
            <p>{t('永久删除 {{filename}}；删除后无法再从这份备份恢复。', { filename })}</p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <input
                autoFocus
                disabled={busy}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error && <div className="notice error">{error}</div>}
            <div className="panel-actions">
              <button className="ghost" disabled={busy} onClick={close}>
                {t('取消')}
              </button>
              <button
                className="danger-solid"
                disabled={busy || !confirmationName || typed !== confirmationName}
                onClick={() => void remove()}
              >
                {busy ? t('正在删除…') : t('删除')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/**
 * Identity and prompt of the main line or of one sprite, picked at the top:
 * both use the same editor, only where the files live differs. The subject is
 * a URL parameter, so a sprite's page can be linked to from its sprite page.
 */
function Identity({
  onIdentity,
  hostName,
}: {
  onIdentity: (identity: AdminIdentity) => void
  hostName: string
}) {
  const subject = useAdminSubject(hostName)
  const [subjectDirty, setSubjectDirty] = useState(false)
  const pick = (next: string) => {
    // Another subject is another page as far as unsaved edits are concerned.
    if (subjectDirty && !window.confirm(t('当前页面有未保存修改，确定离开？'))) return
    setSubjectDirty(false)
    subject.setSubjectId(next)
  }
  return (
    <div className="page-stack">
      <SubjectBar
        subject={subject}
        onChange={pick}
        extraLinks={
          subject.subjectId
            ? [
                {
                  href: `?section=runtime&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '运行中心',
                },
                {
                  href: `?section=memory&subject=${encodeURIComponent(subject.subjectId)}`,
                  label: '记忆中心',
                },
              ]
            : undefined
        }
      />
      {subject.subjectId ? (
        <SpriteIdentitySubject
          key={subject.subjectId}
          id={subject.subjectId}
          archived={subject.archived}
          onDirtyChange={setSubjectDirty}
        />
      ) : (
        <MainIdentity onIdentity={onIdentity} onDirtyChange={setSubjectDirty} />
      )}
    </div>
  )
}

function MainIdentity({
  onIdentity,
  onDirtyChange,
}: {
  onIdentity: (identity: AdminIdentity) => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const identity = useLoad(() => api<Json>('/api/admin/identity'), [])
  const systemPrompt = useLoad(() => api<PromptTemplateData>('/api/admin/system-prompt'), [])
  const [draft, setDraft] = useState<Json | null>(null)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [promptDirty, setPromptDirty] = useState(false)
  useEffect(() => {
    if (identity.data) setDraft({ ...identity.data })
  }, [identity.data])
  const identityDirty = Boolean(
    identity.data &&
    draft &&
    ['name', 'current_location', 'personality'].some(
      (key) => (draft[key] || '') !== (identity.data?.[key] || ''),
    ),
  )
  const dirtyCallback = useRef(onDirtyChange)
  dirtyCallback.current = onDirtyChange
  useEffect(() => {
    dirtyCallback.current(identityDirty || promptDirty)
  }, [identityDirty, promptDirty])
  if (identity.loading || !draft) return <Loading error={identity.error} />
  const updateIdentityDraft = (patch: Json) => {
    setSaved(false)
    setSaveError('')
    setDraft((current) => (current ? { ...current, ...patch } : current))
  }
  const save = async () => {
    if (!identityDirty || saving) return
    setSaving(true)
    setSaved(false)
    setSaveError('')
    try {
      await api<Json>('/api/admin/identity', { method: 'PUT', body: JSON.stringify(draft) })
      const session = await api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' })
      onIdentity(session)
      setSaved(true)
      await Promise.all([identity.reload(), systemPrompt.reload()])
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }
  const promptData = systemPrompt.data
  return (
    <>
      <Panel
        title="身份信息"
        note="保存会直接写入身份文件，并立即刷新 System Prompt 缓存以保持一致；后续推理将使用新身份。"
      >
        <div className="identity-form">
          <Field label="姓名" hint="留空时，她可以自己决定称呼。">
            <input
              value={draft.name || ''}
              placeholder={t('尚未命名')}
              onChange={(event) => updateIdentityDraft({ name: event.target.value })}
            />
          </Field>
          <Field label="现居地">
            <input
              value={draft.current_location || ''}
              onChange={(event) => updateIdentityDraft({ current_location: event.target.value })}
            />
          </Field>
          <Field label="人格">
            <textarea
              value={draft.personality || ''}
              placeholder={t('描述她如何说话、如何做选择，以及希望保持的边界。')}
              onChange={(event) => updateIdentityDraft({ personality: event.target.value })}
            />
          </Field>
        </div>
        {saveError && (
          <div className="notice error" role="alert">
            <TriangleAlert size={16} />
            <span>{saveError}</span>
          </div>
        )}
        {saved && (
          <div className="notice success">{t('身份档案与 System Prompt 缓存已同步更新。')}</div>
        )}
        <div className="panel-actions">
          <span className={'save-state ' + (identityDirty ? 'dirty' : '')}>
            {t(identityDirty ? '有未保存修改' : '身份档案已同步')}
          </span>
          <button
            className="primary"
            disabled={saving || !identityDirty}
            onClick={() => void save()}
          >
            <Save size={15} />
            {t(saving ? '正在保存…' : '保存档案')}
          </button>
        </div>
      </Panel>
      <Panel
        title="System Prompt 模板"
        note="通过只读分段变量组合 Prompt；自定义正文和方括号标题会原样保留。保存后需要安全重启。"
      >
        {systemPrompt.loading || !promptData ? (
          <Loading error={systemPrompt.error} />
        ) : (
          <PromptTemplateEditor
            data={promptData}
            variant="main"
            descriptions={SYSTEM_PROMPT_VARIABLE_DESCRIPTIONS}
            onDirtyChange={setPromptDirty}
            onSave={async (template) => {
              await api('/api/admin/config', {
                method: 'PATCH',
                body: JSON.stringify({ changes: { agent: { system_prompt_template: template } } }),
              })
              await systemPrompt.reload()
            }}
            onRestoreInherited={async () => {
              await api('/api/admin/config', {
                method: 'PATCH',
                body: JSON.stringify({ clear_overrides: ['agent.system_prompt_template'] }),
              })
              await systemPrompt.reload()
            }}
          />
        )}
      </Panel>
      <Panel
        title="当前 System Prompt"
        note="只读展示 Agent 当前实际使用的缓存版本；不包含工具 Schema、短期上下文或本轮消息。"
        action={
          <button
            className="ghost mini"
            disabled={systemPrompt.loading}
            onClick={() => void systemPrompt.reload()}
          >
            <RefreshCw size={14} />
            {t('重新读取')}
          </button>
        }
      >
        {systemPrompt.loading || !promptData ? (
          <Loading error={systemPrompt.error} />
        ) : (
          <>
            <div className="system-prompt-facts">
              <span>
                <b>{promptData.characters ?? 0}</b>
                {t('字符')}
              </span>
              <span>
                <b>{promptData.lines ?? 0}</b>
                {t('行')}
              </span>
              <em>{t('只读')}</em>
            </div>
            <details className="system-prompt-preview">
              <summary>
                <FileText size={16} />
                <span>{t('展开完整 System Prompt')}</span>
                <small>{t('内容可选择复制，但不能在这里编辑')}</small>
              </summary>
              <pre tabIndex={0}>
                <code>{promptData.content || ''}</code>
              </pre>
            </details>
          </>
        )}
      </Panel>
    </>
  )
}

type PersonAliasView = {
  participant_id: string
  conversation_id?: string | null
  channel: string
  notes: string[]
}
type PersonView = {
  person_id: string
  display_name: string
  notes: string[]
  aliases: PersonAliasView[]
  created_at: string
  updated_at: string
}

function personMatchesQuery(person: PersonView, query: string) {
  return [
    person.display_name,
    person.person_id,
    ...person.aliases.flatMap((alias) => [
      alias.channel,
      alias.participant_id,
      alias.conversation_id || '',
    ]),
  ].some((value) => value.toLocaleLowerCase().includes(query))
}

function PeopleView() {
  const people = useLoad(() => api<{ persons: PersonView[] }>('/api/admin/persons'), [])
  const [draftName, setDraftName] = useState('')
  const [personQuery, setPersonQuery] = useState('')
  const [addingPerson, setAddingPerson] = useState(false)
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cardLoading, setCardLoading] = useState(false)
  const [renderedCard, setRenderedCard] = useState('')
  const [notesDraft, setNotesDraft] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [mergeTargetId, setMergeTargetId] = useState('')

  useEffect(() => {
    const data = people.data
    if (!data) return
    setSelectedPersonId((current) =>
      current && data.persons.some((person) => person.person_id === current)
        ? current
        : (data.persons[0]?.person_id ?? null),
    )
  }, [people.data])

  useEffect(() => {
    const data = people.data
    const query = personQuery.trim().toLocaleLowerCase()
    if (!data || !query) return
    const matches = data.persons.filter((person) => personMatchesQuery(person, query))
    if (!matches.length) return
    setSelectedPersonId((current) =>
      current && matches.some((person) => person.person_id === current)
        ? current
        : matches[0].person_id,
    )
  }, [people.data, personQuery])

  const selectedPerson =
    people.data?.persons.find((person) => person.person_id === selectedPersonId) ?? null

  useEffect(() => {
    if (!selectedPerson) {
      setRenderedCard('')
      setNotesDraft('')
      setCardLoading(false)
      return
    }
    let active = true
    setError(null)
    setCardLoading(true)
    setNotesDraft((selectedPerson.notes ?? []).join('\n'))
    api<{ content: string }>(`/api/admin/persons/${selectedPerson.person_id}/card`)
      .then((card) => {
        if (active) setRenderedCard(card.content)
      })
      .catch((loadError) => {
        if (active) setError(String(loadError))
      })
      .finally(() => {
        if (active) setCardLoading(false)
      })
    return () => {
      active = false
    }
  }, [selectedPerson])

  useEffect(() => {
    setRenamingId(null)
    setDeletingId(null)
    setMergeTargetId('')
  }, [selectedPersonId])

  if (people.loading || !people.data) return <Loading error={people.error} />

  const create = async () => {
    const name = draftName.trim()
    if (!name) return
    setBusy(true)
    setError(null)
    try {
      const created = await api<PersonView>('/api/admin/persons', {
        method: 'POST',
        body: JSON.stringify({ display_name: name }),
      })
      setDraftName('')
      setPersonQuery('')
      setAddingPerson(false)
      setSelectedPersonId(created.person_id)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const startRename = (person: PersonView) => {
    setRenamingId(person.person_id)
    setNameDraft(person.display_name)
  }

  const rename = async (person: PersonView) => {
    const name = nameDraft.trim()
    if (name === person.display_name) {
      setRenamingId(null)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await api<Json>(`/api/admin/persons/${person.person_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ display_name: name }),
      })
      setRenamingId(null)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (person: PersonView) => {
    setBusy(true)
    setError(null)
    try {
      await api<Json>(`/api/admin/persons/${person.person_id}`, { method: 'DELETE' })
      setDeletingId(null)
      setSelectedPersonId(null)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const merge = async (keep: PersonView) => {
    if (!mergeTargetId) return
    setBusy(true)
    setError(null)
    try {
      await api<Json>(`/api/admin/persons/${keep.person_id}/merge`, {
        method: 'POST',
        body: JSON.stringify({ other_person_id: mergeTargetId }),
      })
      setMergeTargetId('')
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const saveNotes = async () => {
    if (!selectedPerson) return
    setBusy(true)
    setError(null)
    try {
      const notes = notesDraft
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
      await api<Json>(`/api/admin/persons/${selectedPerson.person_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ notes }),
      })
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const others = selectedPerson
    ? people.data.persons.filter((person) => person.person_id !== selectedPerson.person_id)
    : []
  const normalizedQuery = personQuery.trim().toLocaleLowerCase()
  const visiblePeople = normalizedQuery
    ? people.data.persons.filter((person) => personMatchesQuery(person, normalizedQuery))
    : people.data.persons
  const notesChanged = selectedPerson
    ? notesDraft !== (selectedPerson.notes ?? []).join('\n')
    : false
  const personName = (person: PersonView) => person.display_name || t('未命名人物')
  const personInitial = (person: PersonView) =>
    Array.from(personName(person))[0]?.toUpperCase() || '?'

  return (
    <div className="page-stack">
      <Panel
        title="人物目录"
        note="人物是跨信道的「关系」：同一真人的多个地址绑定到一个 person_id；画像由搭档在对话中维护。"
        className="people-panel"
        action={
          <button
            className="ghost mini"
            disabled={people.loading}
            onClick={() => void people.reload()}
          >
            <RefreshCw size={14} />
            {t('重新读取')}
          </button>
        }
      >
        {error && <div className="notice error">{error}</div>}
        <div className="people-workbench">
          <aside className="people-directory">
            <div className="people-directory-tools">
              <div className="person-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  aria-label={t('搜索人物')}
                  value={personQuery}
                  onChange={(event) => setPersonQuery(event.target.value)}
                  placeholder={t('搜索人物')}
                />
                {personQuery && (
                  <button
                    type="button"
                    className="person-search-clear"
                    aria-label={t('清空搜索')}
                    title={t('清空')}
                    onClick={() => setPersonQuery('')}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`person-add-toggle${addingPerson ? ' active' : ''}`}
                aria-expanded={addingPerson}
                aria-controls="person-create-form"
                aria-label={t('添加人物')}
                title={t('添加人物')}
                onClick={() => setAddingPerson((open) => !open)}
              >
                <Plus size={16} />
              </button>
            </div>
            {addingPerson && (
              <div className="person-create" id="person-create-form">
                <label htmlFor="person-create-name">{t('添加人物')}</label>
                <div className="person-create-row">
                  <input
                    autoFocus
                    id="person-create-name"
                    value={draftName}
                    onChange={(event) => setDraftName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && draftName.trim()) void create()
                      if (event.key === 'Escape') setAddingPerson(false)
                    }}
                    placeholder={t('输入人物称呼')}
                  />
                  <button
                    className="primary"
                    aria-label={t('新建人物')}
                    title={t('新建人物')}
                    disabled={busy || !draftName.trim()}
                    onClick={() => void create()}
                  >
                    <Check size={15} />
                  </button>
                </div>
              </div>
            )}
            <div className="people-directory-heading">
              <span>{normalizedQuery ? t('搜索结果') : t('人物')}</span>
              <b>
                {normalizedQuery
                  ? `${visiblePeople.length}/${people.data.persons.length}`
                  : people.data.persons.length}
              </b>
            </div>
            {people.data.persons.length === 0 ? (
              <div className="person-directory-empty">
                {t('暂无人物：搭档会在对话中通过 persona 工具建立')}
              </div>
            ) : visiblePeople.length === 0 ? (
              <div className="person-directory-empty searched">
                <Search size={18} />
                <span>{t('没有匹配的人物')}</span>
              </div>
            ) : (
              <div className="person-list">
                {visiblePeople.map((person) => {
                  const selected = person.person_id === selectedPersonId
                  return (
                    <button
                      type="button"
                      className={`person-row${selected ? ' selected' : ''}`}
                      aria-pressed={selected}
                      onClick={() => setSelectedPersonId(person.person_id)}
                      key={person.person_id}
                    >
                      <span className="person-avatar">{personInitial(person)}</span>
                      <span className="person-list-copy">
                        <b>{personName(person)}</b>
                        <small>
                          {person.aliases.length
                            ? t('{{count}} 个联系地址', { count: person.aliases.length })
                            : t('还没有联系地址')}
                        </small>
                      </span>
                      <ChevronRight size={15} />
                    </button>
                  )
                })}
              </div>
            )}
          </aside>
          <section className="person-detail">
            {selectedPerson ? (
              <>
                <header className="person-profile-head">
                  <span className="person-avatar large">{personInitial(selectedPerson)}</span>
                  <div className="person-identity-copy">
                    {renamingId === selectedPerson.person_id ? (
                      <div className="person-name-editor">
                        <input
                          autoFocus
                          aria-label={t('人物名称')}
                          value={nameDraft}
                          onChange={(event) => setNameDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void rename(selectedPerson)
                            if (event.key === 'Escape') setRenamingId(null)
                          }}
                        />
                        <span className="person-name-editor-actions">
                          <button
                            type="button"
                            className="person-name-confirm"
                            aria-label={t('保存')}
                            title={t('保存')}
                            disabled={busy}
                            onClick={() => void rename(selectedPerson)}
                          >
                            <Check size={16} />
                          </button>
                          <button
                            type="button"
                            className="person-name-cancel"
                            aria-label={t('取消')}
                            title={t('取消')}
                            disabled={busy}
                            onClick={() => setRenamingId(null)}
                          >
                            <X size={15} />
                          </button>
                        </span>
                      </div>
                    ) : (
                      <div className="person-name-display">
                        <h3>{personName(selectedPerson)}</h3>
                        <button
                          className="ghost mini"
                          disabled={busy}
                          onClick={() => startRename(selectedPerson)}
                        >
                          <Pencil size={13} />
                          {t('编辑名称')}
                        </button>
                      </div>
                    )}
                    <code className="person-id">{selectedPerson.person_id}</code>
                  </div>
                </header>
                <section className="person-detail-section">
                  <header>
                    <div>
                      <b>{t('联系地址')}</b>
                      <small>{t('来自不同信道、但属于同一个人的身份')}</small>
                    </div>
                    <span>{selectedPerson.aliases.length}</span>
                  </header>
                  {selectedPerson.aliases.length > 0 ? (
                    <div className="person-aliases">
                      {selectedPerson.aliases.map((alias, index) => (
                        <span
                          className="alias-chip"
                          key={index}
                          title={[
                            alias.conversation_id ? `conversation: ${alias.conversation_id}` : '',
                            ...(alias.notes ?? []),
                          ]
                            .filter(Boolean)
                            .join('\n')}
                        >
                          <em>{alias.channel || t('信道')}</em>
                          <code>
                            {alias.participant_id}
                            {alias.conversation_id ? ` · ${alias.conversation_id}` : ''}
                          </code>
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className="person-section-empty">
                      {t('还没有联系地址；搭档可以在对话中绑定。')}
                    </p>
                  )}
                </section>
                <section className="person-detail-section person-card-section">
                  <header>
                    <div>
                      <b>{t('人物画像')}</b>
                      <small>{t('画像由人物备注和联系地址共同组成')}</small>
                    </div>
                    <FileText size={16} />
                  </header>
                  <div className={`person-card-preview${cardLoading ? ' loading' : ''}`}>
                    {cardLoading ? <Loading /> : <pre>{renderedCard || t('暂无记录')}</pre>}
                  </div>
                  <Field label={t('个性化备注（每行一条）')}>
                    <LineNumberTextarea
                      rows={7}
                      value={notesDraft}
                      onChange={(event) => setNotesDraft(event.target.value)}
                      placeholder={t('每行一条备注：称呼、关系、背景、偏好…')}
                    />
                  </Field>
                  <div className="person-note-actions">
                    <small>{t('保存后会立即更新人物画像')}</small>
                    <button
                      className="primary"
                      disabled={busy || !notesChanged}
                      onClick={() => void saveNotes()}
                    >
                      <Save size={15} />
                      {t('保存备注')}
                    </button>
                  </div>
                </section>
                <details className="person-maintenance">
                  <summary>
                    <SlidersHorizontal size={15} />
                    <span>
                      <b>{t('整理人物资料')}</b>
                      <small>{t('合并重复人物或删除当前人物')}</small>
                    </span>
                    <ChevronRight size={14} />
                  </summary>
                  <div>
                    {others.length > 0 && (
                      <section>
                        <label>{t('把重复人物并入当前人物')}</label>
                        <div>
                          <Select
                            className="person-merge-select"
                            aria-label={t('把重复人物并入当前人物')}
                            value={mergeTargetId}
                            onChange={setMergeTargetId}
                            options={[
                              { value: '', label: t('选择要并入的人物…') },
                              ...others.map((other) => ({
                                value: other.person_id,
                                label: personName(other),
                              })),
                            ]}
                          />
                          <button
                            className="ghost"
                            disabled={busy || !mergeTargetId}
                            onClick={() => void merge(selectedPerson)}
                          >
                            {t('合并资料')}
                          </button>
                        </div>
                        <small>
                          {t('当前 person_id 会保留，另一个人物的地址和备注会合并进来。')}
                        </small>
                      </section>
                    )}
                    <section className="person-delete-zone">
                      <label>{t('删除当前人物')}</label>
                      <button
                        className={
                          deletingId === selectedPerson.person_id
                            ? 'danger-solid'
                            : 'danger-outline'
                        }
                        disabled={busy}
                        onClick={() => {
                          if (deletingId === selectedPerson.person_id) void remove(selectedPerson)
                          else setDeletingId(selectedPerson.person_id)
                        }}
                      >
                        <Trash2 size={14} />
                        {deletingId === selectedPerson.person_id ? t('确认删除？') : t('删除人物')}
                      </button>
                    </section>
                  </div>
                </details>
              </>
            ) : (
              <div className="person-detail-empty">
                <Users size={28} />
                <b>{t('选择一个人物')}</b>
                <p>{t('在左侧选择人物后，这里会显示名称、联系地址和画像。')}</p>
              </div>
            )}
          </section>
        </div>
      </Panel>
    </div>
  )
}

type ContentKind = 'skills' | 'palaces' | 'subconscious'
const CONTENT_KIND: Record<ContentKind, { label: string; filename: string; description: string }> =
  {
    skills: { label: 'Skill', filename: 'SKILL.md', description: '可调用的工作方法与操作流程' },
    palaces: { label: 'Palace', filename: 'PALACE.md', description: '按情境挂载的领域知识入口' },
    subconscious: { label: '潜意识', filename: 'MODE.md', description: '后台触发的观察与思考模式' },
  }

const CONTENT_SOURCE_GUIDE: Record<ContentKind, { required: string; tip: string }> = {
  skills: { required: 'name · description', tip: '正文写清触发条件、执行步骤和完成标准' },
  palaces: {
    required: 'name · when_to_attach',
    tip: '技能与标签使用 YAML 数组，例如 [product, testing]',
  },
  subconscious: {
    required: 'name · trigger · purpose',
    tip: 'trigger 可用 periodic、garden、cold_floor 或 manual',
  },
}

function contentTemplate(kind: ContentKind) {
  if (kind === 'palaces')
    return (
      '---\nname: ""\nwhen_to_attach: ""\ncritical_skills: []\nrelated_skills: []\nmemory_tags: []\n---\n\n# ' +
      t('领域说明') +
      '\n\n'
    )
  if (kind === 'subconscious')
    return (
      '---\nname: ""\nenabled: true\ntrigger: periodic\ncontext_builder: short_term\nevery_n_cycles: 40\nevery_seconds: 1800\nevery_n_tool_calls: 0\nmax_cycles: 5\ngoal: ""\npurpose: ""\n---\n\n# ' +
      t('思考方式') +
      '\n\n'
    )
  return '---\nname: ""\ndescription: ""\nversion: 1.0.0\n---\n\n# ' + t('使用说明') + '\n\n'
}

function draftMeta(raw: string) {
  const parts = raw.startsWith('---') ? raw.split('---', 3) : []
  const frontmatter = parts[1] || ''
  const read = (key: string) =>
    frontmatter
      .match(new RegExp(`^${key}:\\s*(.*)$`, 'm'))?.[1]
      ?.trim()
      .replace(/^['"]|['"]$/g, '') || ''
  const description = read('description')
  const whenToAttach = read('when_to_attach')
  const purpose = read('purpose')
  const goal = read('goal')
  return {
    name: read('name'),
    description,
    whenToAttach,
    purpose,
    trigger: read('trigger'),
    summary: description || whenToAttach || purpose || goal,
    lines: raw ? raw.split('\n').length : 0,
  }
}

function ContentManager() {
  const [kind, setKind] = useState<ContentKind>('skills')
  const [selected, setSelected] = useState('')
  const [raw, setRaw] = useState('')
  const [originalRaw, setOriginalRaw] = useState('')
  const [newId, setNewId] = useState('')
  const [query, setQuery] = useState('')
  const [message, setMessage] = useState('')
  const [actionError, setActionError] = useState('')
  const [activeFile, setActiveFile] = useState('')
  const [fileList, setFileList] = useState<Json[]>([])
  const [newFile, setNewFile] = useState('')
  const [addingFile, setAddingFile] = useState(false)
  const { data, error, loading, reload } = useLoad(
    () => api<Json>('/api/admin/content/' + kind),
    [kind],
  )
  const dirty = raw !== originalRaw
  useNavigationGuard('content', dirty)
  const meta = useMemo(() => draftMeta(raw), [raw])
  const items = useMemo(
    () =>
      (data?.items || []).filter((item: Json) =>
        (item.id + ' ' + item.name + ' ' + item.summary)
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      ),
    [data, query],
  )
  const kindLabel = t(CONTENT_KIND[kind].label)
  const kindDescription = t(CONTENT_KIND[kind].description)

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty) event.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const canLeave = () => !dirty || confirm(t('当前内容尚未保存，确定放弃修改？'))
  const choose = (id: string) => {
    if (id === selected || !canLeave()) return
    const item = data?.items.find((entry: Json) => entry.id === id)
    const primary = CONTENT_KIND[kind].filename
    setSelected(id)
    setNewId('')
    setActiveFile(primary)
    setFileList(item?.files || [])
    setRaw(item?.raw || '')
    setOriginalRaw(item?.raw || '')
    setMessage('')
    setActionError('')
    setAddingFile(false)
  }
  const changeKind = (next: ContentKind) => {
    if (next === kind || !canLeave()) return
    setKind(next)
    setSelected('')
    setNewId('')
    setActiveFile('')
    setFileList([])
    setRaw('')
    setOriginalRaw('')
    setQuery('')
    setMessage('')
    setActionError('')
  }
  const startNew = () => {
    if (!canLeave()) return
    setSelected('')
    setNewId('')
    setActiveFile(CONTENT_KIND[kind].filename)
    setFileList([])
    setRaw(contentTemplate(kind))
    setOriginalRaw('')
    setMessage('')
    setActionError('')
  }
  const reloadFiles = async (id = selected) => {
    if (!id) return
    const result = await api<Json>(
      '/api/admin/content/' + kind + '/' + encodeURIComponent(id) + '/files',
    )
    setFileList(result.files || [])
  }
  const selectFile = async (path: string) => {
    if (!selected || path === activeFile || !canLeave()) return
    setActionError('')
    setMessage('')
    try {
      if (path === CONTENT_KIND[kind].filename) {
        const item = data?.items.find((entry: Json) => entry.id === selected)
        setRaw(item?.raw || '')
        setOriginalRaw(item?.raw || '')
      } else {
        const result = await api<Json>(
          '/api/admin/content/' +
            kind +
            '/' +
            encodeURIComponent(selected) +
            '/files/' +
            path.split('/').map(encodeURIComponent).join('/'),
        )
        setRaw(result.content || '')
        setOriginalRaw(result.content || '')
      }
      setActiveFile(path)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('文件读取失败'))
    }
  }
  const save = async () => {
    const id = selected || newId.trim()
    if (!id) return
    setActionError('')
    setMessage('')
    try {
      const isPrimary = !activeFile || activeFile === CONTENT_KIND[kind].filename
      const path = isPrimary
        ? '/api/admin/content/' + kind + '/' + encodeURIComponent(id)
        : '/api/admin/content/' +
          kind +
          '/' +
          encodeURIComponent(id) +
          '/files/' +
          activeFile.split('/').map(encodeURIComponent).join('/')
      await api(path, {
        method: 'PUT',
        body: JSON.stringify(isPrimary ? { raw } : { content: raw }),
      })
      setSelected(id)
      setNewId('')
      setActiveFile(activeFile || CONTENT_KIND[kind].filename)
      setOriginalRaw(raw)
      setMessage(
        t(isPrimary ? '已保存并重新加载，新的能力定义现在已生效。' : '文件已保存到能力目录。'),
      )
      await reload()
      await reloadFiles(id)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('保存失败'))
    }
  }
  const createFile = async () => {
    const path = newFile.trim().replace(/\\/g, '/')
    if (!selected || !path || !canLeave()) return
    setActionError('')
    try {
      await api(
        '/api/admin/content/' +
          kind +
          '/' +
          encodeURIComponent(selected) +
          '/files/' +
          path.split('/').map(encodeURIComponent).join('/'),
        { method: 'PUT', body: JSON.stringify({ content: '' }) },
      )
      await reloadFiles()
      setNewFile('')
      setAddingFile(false)
      setActiveFile(path)
      setRaw('')
      setOriginalRaw('')
      setMessage(t('文件已创建，可以开始编辑。'))
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('文件创建失败'))
    }
  }
  const deleteFile = async () => {
    if (!selected || !activeFile || activeFile === CONTENT_KIND[kind].filename) return
    if (!confirm(t('删除 {{path}}？', { path: selected + '/' + activeFile }))) return
    await api(
      '/api/admin/content/' +
        kind +
        '/' +
        encodeURIComponent(selected) +
        '/files/' +
        activeFile.split('/').map(encodeURIComponent).join('/'),
      { method: 'DELETE' },
    )
    await reloadFiles()
    const item = data?.items.find((entry: Json) => entry.id === selected)
    const primary = CONTENT_KIND[kind].filename
    setActiveFile(primary)
    setRaw(item?.raw || '')
    setOriginalRaw(item?.raw || '')
    setMessage(t('文件已删除。'))
  }
  const activeItem = data?.items.find((item: Json) => item.id === selected)
  const hasDraft = Boolean(raw || selected || newId)
  const itemCount = data?.items?.length || 0
  const idValid = /^[A-Za-z0-9._-]+$/.test(newId.trim())
  const idTaken = Boolean(
    data?.items?.some((item: Json) => String(item.id).toLowerCase() === newId.trim().toLowerCase()),
  )
  const requiredSourceReady =
    kind === 'skills'
      ? meta.description
      : kind === 'palaces'
        ? meta.whenToAttach
        : meta.trigger && meta.purpose
  const newSourceReady = Boolean(idValid && !idTaken && meta.name && requiredSourceReady)
  const editorTitle = selected
    ? activeItem?.name || selected
    : hasDraft
      ? t('新建 {{label}}', { label: kindLabel })
      : itemCount
        ? t('选择一项能力内容')
        : t('{{label}} 能力目录', { label: kindLabel })
  const editorNote = hasDraft
    ? activeFile && activeFile !== CONTENT_KIND[kind].filename
      ? t('正在编辑 {{file}}', { file: activeFile })
      : meta.summary || kindDescription
    : itemCount
      ? t('从左侧选择现有内容，或创建一项新的能力定义。')
      : t('创建第一项能力定义后，会显示在这里。')

  return (
    <div className="content-workspace">
      <section className="capability-strip">
        {(Object.entries(CONTENT_KIND) as Array<[ContentKind, typeof CONTENT_KIND.skills]>).map(
          ([id, info]) => (
            <button className={kind === id ? 'active' : ''} key={id} onClick={() => changeKind(id)}>
              <span>{t(info.label)}</span>
              <b>{id === kind ? (data?.items?.length ?? '—') : ''}</b>
              <small>{t(info.description)}</small>
            </button>
          ),
        )}
      </section>
      <div className="content-layout">
        <aside className="content-index">
          <div className="content-index-head">
            <div>
              <span>{t('{{label}} 能力目录', { label: kindLabel })}</span>
              <b>{t('{{count}} 项能力', { count: itemCount })}</b>
            </div>
            <button
              className="icon-btn"
              title={t('刷新能力目录')}
              aria-label={t('刷新能力目录')}
              onClick={() => void reload()}
            >
              <RefreshCw size={14} />
            </button>
          </div>
          <label className="content-search">
            <Search size={14} />
            <input
              aria-label={t('搜索能力内容')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('搜索名称或用途')}
            />
          </label>
          {loading ? (
            <Loading />
          ) : error ? (
            <Loading error={error} />
          ) : (
            <div className="content-items">
              {items.length ? (
                items.map((item: Json) => (
                  <button
                    className={selected === item.id ? 'active' : ''}
                    key={item.id}
                    onClick={() => choose(item.id)}
                  >
                    <span className={'content-health ' + (item.valid ? 'valid' : 'invalid')} />
                    <span className="content-item-copy">
                      <b>{item.name || item.id}</b>
                      <small>{item.summary || item.warning || t('尚未填写用途说明')}</small>
                    </span>
                    {item.metadata?.protected && <ShieldCheck size={13} />}
                  </button>
                ))
              ) : (
                <div className="content-no-result">
                  {query ? t('没有匹配的能力内容') : t('这个分类还是空的')}
                </div>
              )}
            </div>
          )}
          <button className="new-content" onClick={startNew}>
            <Plus size={14} />
            {t('新建 {{label}}', { label: kindLabel })}
          </button>
        </aside>
        {selected && (
          <aside className="content-files">
            <header>
              <div>
                <FolderOpen size={15} />
                <span>{selected}</span>
              </div>
              <button
                className="icon-btn"
                title={t('新建文件')}
                aria-label={t('新建文件')}
                onClick={() => setAddingFile(!addingFile)}
              >
                <Plus size={14} />
              </button>
            </header>
            {addingFile && (
              <div className="file-create">
                <input
                  autoFocus
                  value={newFile}
                  onChange={(event) => setNewFile(event.target.value)}
                  onKeyDown={(event) => event.key === 'Enter' && void createFile()}
                  placeholder="scripts/check.py"
                />
                <button disabled={!newFile.trim()} onClick={() => void createFile()}>
                  <Check size={13} />
                </button>
              </div>
            )}
            <div className="file-tree">
              {fileList.map((file) => (
                <button
                  key={file.path}
                  className={activeFile === file.path ? 'active' : ''}
                  disabled={!file.editable}
                  title={file.editable ? file.path : t('该文件不支持在线编辑')}
                  onClick={() => void selectFile(file.path)}
                >
                  {file.primary ? <FileText size={14} /> : <FileCode2 size={14} />}
                  <span>
                    <b>{file.path}</b>
                    <small>
                      {file.editable
                        ? Number(file.size_bytes).toLocaleString() + ' B'
                        : t('仅展示')}
                    </small>
                  </span>
                  {file.primary && <i>{t('主')}</i>}
                </button>
              ))}
            </div>
            <footer>{t('仅编辑 UTF-8 文本，不会执行脚本')}</footer>
          </aside>
        )}
        <Panel title={editorTitle} note={editorNote} className="content-editor">
          {hasDraft ? (
            <>
              {!selected && (
                <section className="source-create-card">
                  <div className="source-create-mark">
                    <FileCode2 size={20} />
                  </div>
                  <div>
                    <span>{t('新建源定义')}</span>
                    <h3>{t('创建 {{label}}', { label: kindLabel })}</h3>
                    <p>{t('模板已准备好。填写目录 ID，然后直接编辑定义文件。')}</p>
                  </div>
                  <label>
                    <span>{t('目录 ID')}</span>
                    <input
                      autoFocus
                      className={newId && (!idValid || idTaken) ? 'invalid' : ''}
                      value={newId}
                      onChange={(event) => {
                        setNewId(event.target.value)
                        setMessage('')
                      }}
                      placeholder={
                        kind === 'skills'
                          ? 'release-check'
                          : kind === 'palaces'
                            ? 'product-testing'
                            : 'architecture-review'
                      }
                    />
                    <small>
                      {idTaken
                        ? t('这个 ID 已存在')
                        : !newId || idValid
                          ? t('字母、数字、点、短横线或下划线')
                          : t('ID 含有不支持的字符')}
                    </small>
                  </label>
                </section>
              )}
              {activeItem && !activeItem.valid && (
                <div className="notice error">
                  <TriangleAlert size={16} />
                  {activeItem.warning}
                </div>
              )}
              <div className="source-workbench">
                <div className="source-toolbar">
                  <div className="editor-file">
                    <span
                      className={'source-status ' + (dirty ? 'dirty' : '')}
                      title={dirty ? t('有未保存修改') : t('内容已同步')}
                    />
                    <FileText size={14} />
                    <code>
                      <b>{selected || newId || t('目录-id')}</b>
                      <i>/</i>
                      {activeFile || CONTENT_KIND[kind].filename}
                    </code>
                  </div>
                  <div className="source-readout">
                    <span>YAML + MD</span>
                    <span>UTF-8</span>
                    <b>{t('{{count}} 行', { count: meta.lines })}</b>
                    <b>
                      {t('{{count}} 个空白行', {
                        count: raw ? raw.split('\n').filter((line) => !line.trim()).length : 0,
                      })}
                    </b>
                    <b>{new Blob([raw]).size.toLocaleString()} B</b>
                  </div>
                </div>
                <div className="source-schema">
                  <span>{t('必填字段')}</span>
                  <code>{CONTENT_SOURCE_GUIDE[kind].required}</code>
                  <i /> <p>{t(CONTENT_SOURCE_GUIDE[kind].tip)}</p>
                  <kbd>Ctrl S</kbd>
                </div>
                <LineNumberTextarea
                  wrapperClassName="source-line-number-field"
                  showSummary={false}
                  className="source-editor"
                  value={raw}
                  onChange={(event) => {
                    setRaw(event.target.value)
                    setMessage('')
                  }}
                  onKeyDown={(event) => {
                    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                      event.preventDefault()
                      if ((selected || newSourceReady) && raw.trim()) void save()
                    }
                  }}
                  spellCheck={false}
                  aria-label={t('能力内容源码')}
                />
              </div>
              {actionError && (
                <div className="notice error">
                  <TriangleAlert size={16} />
                  {actionError}
                </div>
              )}
              {message && (
                <div className="notice success">
                  <Check size={16} />
                  {message}
                </div>
              )}
              <div className="panel-actions">
                <span className={'save-state ' + (dirty ? 'dirty' : '')}>
                  {selected
                    ? dirty
                      ? t('有未保存修改')
                      : t('内容已同步')
                    : newSourceReady
                      ? t('定义已就绪')
                      : !idValid || idTaken
                        ? t('填写有效的目录 ID')
                        : t('补全源码中的必填字段')}
                </span>
                <button
                  className="primary"
                  disabled={selected ? !dirty : !newSourceReady || !dirty}
                  onClick={() => void save()}
                >
                  <Save size={15} />
                  {selected
                    ? activeFile && activeFile !== CONTENT_KIND[kind].filename
                      ? t('保存文件')
                      : t('保存并加载')
                    : t('创建并加载')}
                </button>
                {selected && activeFile !== CONTENT_KIND[kind].filename && (
                  <button className="danger-outline" onClick={() => void deleteFile()}>
                    <Trash2 size={14} />
                    {t('删除文件')}
                  </button>
                )}
                {selected && activeFile === CONTENT_KIND[kind].filename && (
                  <button
                    className="danger-outline"
                    onClick={async () => {
                      if (
                        confirm(
                          t(
                            '删除 {{kind}}/{{id}} 整个能力目录？其中的 scripts、references 和其他附属文件也会一并删除。',
                            { kind, id: selected },
                          ),
                        )
                      ) {
                        await api(
                          '/api/admin/content/' + kind + '/' + encodeURIComponent(selected),
                          { method: 'DELETE' },
                        )
                        setSelected('')
                        setActiveFile('')
                        setFileList([])
                        setRaw('')
                        setOriginalRaw('')
                        setMessage('')
                        await reload()
                      }
                    }}
                  >
                    <Trash2 size={14} />
                    {t('删除能力')}
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="content-welcome">
              <div className="welcome-orbit">
                <Sparkles size={28} />
                <i />
                <i />
              </div>
              <button className="ghost" onClick={startNew}>
                <Plus size={14} />
                {itemCount ? t('新建 {{label}}', { label: kindLabel }) : t('创建第一项内容')}
              </button>
            </div>
          )}
        </Panel>
      </div>
    </div>
  )
}

const TRAFFIC_DIRECTIONS: Record<string, string> = {
  inbound: '入站',
  outbound: '出站',
}
const TRAFFIC_STATUSES: Record<string, string> = {
  received: '已接收',
  sent: '已发送',
  denied: '已拒绝',
  failed: '失败',
  duplicate: '重复忽略',
}
const TRAFFIC_SOURCES: Record<string, string> = {
  access_policy: '访问策略',
  agent: 'Agent',
  desktop: 'Desktop',
  coworker_desktop: '桌面端',
  rest: 'REST',
  websocket: 'WebSocket',
  wecom: 'WeCom',
  weixin: '微信 Claw',
  telegram: 'Telegram',
  main: '主线',
  sprite: '精灵',
  bubble: '泡泡',
  internal: '内部协同',
}
const TRAFFIC_REASONS: Record<string, string> = {
  policy: '策略拒绝',
  rejection_notice: '拒绝通知',
  message_id: '消息 ID 重复',
  no_channel: '无匹配信道',
  participant_validation: '通信地址校验',
  delivery: '投递失败',
  empty: '空消息',
}

function trafficActorLabel(entry: Json): {
  role: string
  kind: 'main' | 'sprite' | 'bubble' | 'none'
  name: string
  detail: string
} {
  const actor = String(entry.actor || '').trim()
  const actorName = String(entry.actor_name || '').trim()
  const role = entry.direction === 'outbound' ? t('发') : t('收')
  if (!actor) return { role, kind: 'none', name: '—', detail: '' }
  if (actor === 'main') {
    return {
      role,
      kind: 'main',
      name: actorName ? t('主线 · {{name}}', { name: actorName }) : t('主线'),
      detail: 'main',
    }
  }
  if (actor.startsWith('sprite:')) {
    const id = actor.slice('sprite:'.length)
    return {
      role,
      kind: 'sprite',
      name: actorName
        ? t('精灵 · {{name}}', { name: actorName })
        : t('精灵 · {{name}}', { name: id }),
      detail: actor,
    }
  }
  if (actor.startsWith('bubble:')) {
    const id = actor.slice('bubble:'.length)
    return { role, kind: 'bubble', name: t('泡泡 · {{id}}', { id }), detail: actor }
  }
  return { role, kind: 'none', name: actorName || actor, detail: actor }
}

function ChannelTrafficPanel({ data, error }: { data: Json | null; error: string }) {
  const [query, setQuery] = useState('')
  const [direction, setDirection] = useState('')
  const [status, setStatus] = useState('')
  const [actorFilter, setActorFilter] = useState('')
  const entries = useMemo(() => (data?.entries || []) as Json[], [data?.entries])
  const actorOptions = useMemo<SelectEntry[]>(() => {
    const spriteActors = new Map<string, string>()
    let hasBubble = false
    for (const entry of entries) {
      const actor = String(entry.actor || '').trim()
      if (actor.startsWith('sprite:')) {
        if (!spriteActors.has(actor)) {
          spriteActors.set(actor, String(entry.actor_name || actor.slice('sprite:'.length)))
        }
      } else if (actor.startsWith('bubble:')) {
        hasBubble = true
      }
    }
    const base: SelectEntry[] = [
      { value: '', label: t('全部搭档端') },
      { value: 'main', label: t('主线') },
    ]
    if (spriteActors.size > 0) {
      base.push({
        label: t('精灵'),
        options: [
          { value: 'sprite', label: t('全部精灵') },
          ...[...spriteActors.entries()].map(([value, label]) => ({ value, label })),
        ],
      })
    }
    if (hasBubble) base.push({ value: 'bubble', label: t('泡泡') })
    return base
  }, [entries])
  const filtered = entries.filter((entry: Json) => {
    if (direction && entry.direction !== direction) return false
    if (status && entry.status !== status) return false
    if (actorFilter) {
      const actor = String(entry.actor || '')
      if (actorFilter === 'sprite') {
        if (!actor.startsWith('sprite:')) return false
      } else if (actorFilter === 'bubble') {
        if (!actor.startsWith('bubble:')) return false
      } else if (actor !== actorFilter) return false
    }
    return (
      !query ||
      `${entry.channel} ${entry.participant_id} ${entry.actor || ''} ${entry.actor_name || ''} ${entry.source} ${entry.reason}`
        .toLowerCase()
        .includes(query.toLowerCase())
    )
  })
  return (
    <Panel
      title="消息流量"
      note="记录所有信道的收发结果、搭档端归属与策略拒绝；只保存元数据，不保存消息正文、附件内容或凭据。"
      className="channel-traffic-panel"
    >
      <div className="traffic-filters">
        <label>
          <Search size={14} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('搜索信道、对象、搭档端或来源')}
          />
        </label>
        <Select
          aria-label={t('方向')}
          value={direction}
          onChange={setDirection}
          options={[
            { value: '', label: t('全部方向') },
            { value: 'inbound', label: t('入站') },
            { value: 'outbound', label: t('出站') },
          ]}
        />
        <Select
          aria-label={t('搭档端')}
          value={actorFilter}
          onChange={setActorFilter}
          options={actorOptions}
        />
        <Select
          aria-label={t('状态')}
          value={status}
          onChange={setStatus}
          options={[
            { value: '', label: t('全部状态') },
            ...Object.entries(TRAFFIC_STATUSES).map(([value, label]) => ({
              value,
              label: t(label),
            })),
          ]}
        />
        <span>{t('{{count}} 条记录', { count: filtered.length })}</span>
      </div>
      {!data ? (
        <Loading error={error} />
      ) : filtered.length ? (
        <div className="traffic-table">
          <div className="traffic-row traffic-head">
            <span>{t('时间')}</span>
            <span>{t('方向')}</span>
            <span>{t('搭档端（发 / 收）')}</span>
            <span>{t('信道')}</span>
            <span>{t('对端地址')}</span>
            <span>{t('结果')}</span>
            <span>{t('来源 / 原因')}</span>
          </div>
          {filtered.map((entry: Json, index: number) => {
            const actorInfo = trafficActorLabel(entry)
            return (
              <article
                className={`traffic-row ${entry.status || 'unknown'}`}
                key={`${entry.ts}-${index}`}
              >
                <time title={formatDateTime(entry.ts)}>
                  <b>
                    {formatTime(entry.ts, [], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </b>
                  <small>{formatDate(entry.ts)}</small>
                </time>
                <span className={`traffic-direction ${entry.direction || ''}`}>
                  {t(TRAFFIC_DIRECTIONS[entry.direction] || entry.direction || '未知')}
                </span>
                <span className={`traffic-actor ${actorInfo.kind}`} title={actorInfo.detail}>
                  {actorInfo.kind !== 'none' && (
                    <em className="traffic-actor-role">{actorInfo.role}</em>
                  )}
                  <span>{actorInfo.name}</span>
                </span>
                <code>{entry.channel || '—'}</code>
                <code title={entry.participant_id}>{entry.participant_id || '—'}</code>
                <b className="traffic-result">
                  {t(TRAFFIC_STATUSES[entry.status] || entry.status || '未知')}
                </b>
                <small className="traffic-source">
                  {t(TRAFFIC_SOURCES[entry.source] || entry.source || '未知')}
                  {entry.reason ? ` · ${t(TRAFFIC_REASONS[entry.reason] || entry.reason)}` : ''}
                </small>
              </article>
            )
          })}
        </div>
      ) : (
        <Empty text="没有符合当前筛选条件的消息流量记录。" />
      )}
    </Panel>
  )
}

function Audit() {
  const audit = useLoad(() => api<Json>('/api/admin/audit?limit=300'), [])
  const diagnostics = useLoad(() => api<Json>('/api/admin/diagnostics/tasks'), [])
  const traffic = useLoad(() => api<Json>('/api/admin/channel-traffic?limit=500'), [])
  const [tab, setTab] = useState<'audit' | 'runtime' | 'traffic'>('audit')
  const [query, setQuery] = useState('')
  const reloadTraffic = traffic.reload
  const [result, setResult] = useState('')
  useEffect(() => {
    if (tab !== 'traffic') return
    const timer = window.setInterval(() => void reloadTraffic(), 5_000)
    return () => window.clearInterval(timer)
  }, [tab, reloadTraffic])
  const entries = audit.data?.entries || []
  const today = localDateKey()
  const todayCount = entries.filter((entry: Json) => localDateKey(entry.ts) === today).length
  const failed = entries.filter((entry: Json) => entry.result !== 'ok').length
  const sources = new Set(entries.map((entry: Json) => entry.source).filter(Boolean)).size
  const filtered = entries.filter((entry: Json) => {
    const matchesResult =
      !result || (result === 'ok' ? entry.result === 'ok' : entry.result !== 'ok')
    return (
      matchesResult && (!query || JSON.stringify(entry).toLowerCase().includes(query.toLowerCase()))
    )
  })
  const refresh = () =>
    tab === 'audit' ? audit.reload() : tab === 'runtime' ? diagnostics.reload() : traffic.reload()
  return (
    <div className="audit-workspace">
      <section className="audit-vitals">
        <article>
          <ShieldCheck size={17} />
          <span>{t('今日操作')}</span>
          <b>{todayCount}</b>
          <small>{t('最近保留 {{count}} 条', { count: entries.length })}</small>
        </article>
        <article className={failed ? 'alert' : ''}>
          <TriangleAlert size={17} />
          <span>{t('异常结果')}</span>
          <b>{failed}</b>
          <small>{failed ? t('需要检查失败记录') : t('没有操作失败')}</small>
        </article>
        <article>
          <TerminalSquare size={17} />
          <span>{t('活跃任务')}</span>
          <b>{diagnostics.data?.pending ?? '—'}</b>
          <small>{t('事件循环中的等待任务')}</small>
        </article>
        <article>
          <Fingerprint size={17} />
          <span>{t('操作来源')}</span>
          <b>{sources}</b>
          <small>{t('不同客户端地址')}</small>
        </article>
      </section>
      <div className="audit-switcher">
        <div>
          <button className={tab === 'audit' ? 'active' : ''} onClick={() => setTab('audit')}>
            <ShieldCheck size={15} />
            {t('操作时间线')}
          </button>
          <button className={tab === 'traffic' ? 'active' : ''} onClick={() => setTab('traffic')}>
            <MessagesSquare size={15} />
            {t('消息流量')}
          </button>
          <button className={tab === 'runtime' ? 'active' : ''} onClick={() => setTab('runtime')}>
            <Activity size={15} />
            {t('运行诊断')}
          </button>
        </div>
        <button
          className="icon-btn"
          title={t('刷新当前视图')}
          aria-label={t('刷新当前视图')}
          onClick={() => void refresh()}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      {tab === 'audit' ? (
        <Panel
          title="管理员操作时间线"
          note="只记录操作元数据，不包含令牌、密钥和完整正文。"
          className="audit-panel"
        >
          <div className="audit-filters">
            <label>
              <Search size={14} />
              <input
                aria-label={t('搜索审计记录')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('搜索操作、目标或来源')}
              />
            </label>
            <Select
              aria-label={t('筛选审计结果')}
              value={result}
              onChange={setResult}
              options={[
                { value: '', label: t('全部结果') },
                { value: 'ok', label: t('仅成功') },
                { value: 'failed', label: t('仅异常') },
              ]}
            />
            <span>{t('{{count}} 条记录', { count: filtered.length })}</span>
          </div>
          {!audit.data ? (
            <Loading error={audit.error} />
          ) : filtered.length ? (
            <div className="audit-timeline">
              {filtered.map((entry: Json, index: number) => {
                const actionParts = String(entry.action || 'unknown').split('.')
                const area = actionParts.shift() || 'system'
                const action = actionParts.join(' · ') || entry.action
                return (
                  <article
                    key={entry.ts + '-' + index}
                    className={entry.result === 'ok' ? 'ok' : 'failed'}
                  >
                    <div className="audit-rail">
                      <i />
                    </div>
                    <time>
                      <b>{formatTime(entry.ts, [], { hour: '2-digit', minute: '2-digit' })}</b>
                      <span>{formatDate(entry.ts)}</span>
                    </time>
                    <div className="audit-event">
                      <header>
                        <span>{area}</span>
                        <b>{action}</b>
                        <i>{entry.result === 'ok' ? t('成功') : entry.result}</i>
                      </header>
                      <code>{entry.target || '—'}</code>
                      {entry.detail && <p>{entry.detail}</p>}
                      <footer>
                        {t('来源')} {entry.source || 'unknown'}
                      </footer>
                    </div>
                  </article>
                )
              })}
            </div>
          ) : (
            <Empty text="没有符合当前筛选条件的审计记录。" />
          )}
        </Panel>
      ) : tab === 'runtime' ? (
        <Panel
          title="事件循环诊断"
          note="pending 通常表示任务正在等待消息或定时器，并不等同于故障。"
          className="runtime-diagnostics"
        >
          {!diagnostics.data ? (
            <Loading error={diagnostics.error} />
          ) : (
            <>
              <div className="runtime-callout">
                <Activity size={20} />
                <div>
                  <b>{t('{{count}} 个任务正在等待', { count: diagnostics.data.pending })}</b>
                  <span>
                    {t('共采样 {{count}} 个后台任务；展开条目查看完整快照。', {
                      count: diagnostics.data.total,
                    })}
                  </span>
                </div>
              </div>
              <div className="runtime-task-grid">
                {diagnostics.data.tasks.map((task: Json, index: number) => (
                  <details
                    key={(task.name || 'task') + '-' + index}
                    className={task.current ? 'current' : task.done ? 'done' : ''}
                  >
                    <summary>
                      <span className="task-signal">
                        <i />
                      </span>
                      <div>
                        <b>{task.name || 'task-' + index}</b>
                        <code>{task.coro || 'unknown coroutine'}</code>
                      </div>
                      <span className="task-state">
                        {task.current ? t('当前请求') : task.done ? t('已完成') : t('等待中')}
                      </span>
                    </summary>
                    <div className="task-waiting">
                      <span>{t('等待位置')}</span>
                      <code>
                        {task.waiting_at || t('暂无等待位置；任务可能尚未开始或正在等待底层 I/O')}
                      </code>
                      <pre>{JSON.stringify(task, null, 2)}</pre>
                    </div>
                  </details>
                ))}
              </div>
            </>
          )}
        </Panel>
      ) : (
        <ChannelTrafficPanel data={traffic.data} error={traffic.error} />
      )}
    </div>
  )
}

function RelayPanels() {
  const relay = useLoad<Json>(() => api('/api/admin/relay'), [])
  const [relayUrl, setRelayUrl] = useState('')
  const [pairingCode, setPairingCode] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [communicationToken, setCommunicationToken] = useState('')
  const [busy, setBusy] = useState('')
  const reloadRelay = relay.reload
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  useEffect(() => {
    const timer = window.setInterval(() => void reloadRelay(), 10_000)
    return () => window.clearInterval(timer)
  }, [reloadRelay])
  useEffect(() => {
    if (relay.data && !relay.data.instance_id) {
      setShowToken(false)
      setCommunicationToken('')
    }
  }, [relay.data])
  const action = async (
    name: string,
    operation: () => Promise<unknown>,
    success: string,
    afterSuccess?: () => void,
  ) => {
    setBusy(name)
    setNotice(null)
    try {
      await operation()
      afterSuccess?.()
      setNotice({ kind: 'success', text: t(success) })
      await relay.reload()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : t('操作失败') })
    } finally {
      setBusy('')
    }
  }
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setNotice({ kind: 'success', text: t('{{label}}已复制', { label: t(label) }) })
    } catch {
      setNotice({ kind: 'error', text: t('无法访问剪贴板，请手动复制。') })
    }
  }
  const loadToken = async () => {
    const result = await api<Json>('/api/admin/relay/token')
    const token = String(result.communication_token || '')
    setCommunicationToken(token)
    return token
  }
  const copyDesktopConfig = async () => {
    setBusy('copy-config')
    try {
      const token = communicationToken || (await loadToken())
      await copy(
        `Base URL: ${String(relay.data?.public_base_url || '')}\nBearer Token: ${token}`,
        'Desktop 配置',
      )
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : t('操作失败') })
    } finally {
      setBusy('')
    }
  }
  if (relay.loading && !relay.data) return <Loading error={relay.error} />
  const data = relay.data || {}
  const configured = Boolean(data.instance_id)
  const connected = data.status === 'connected'
  const connecting = data.status === 'connecting'
  const tokenCompatible = data.communication_token_compatible !== false
  const statusTitle = connected
    ? '已安全连接'
    : connecting
      ? '正在建立安全连接'
      : configured
        ? '连接已中断'
        : '尚未配对'
  const statusBadge = connected
    ? '已连接'
    : connecting
      ? '连接中'
      : configured
        ? '已断开'
        : '未配置'
  const statusDetail = connected
    ? '新版 Desktop 可以使用下方配置连接这台 Coworker。'
    : connecting
      ? '正在认证 Relay 并建立加密出站隧道。'
      : configured
        ? '内置 Relay Client 会自动重连；你也可以查看错误或手动重连。'
        : '准备 Relay 地址和 10 分钟内有效的一次性配对码即可开始。'
  return (
    <>
      <Panel
        title="配对与连接"
        note="通过自托管中继（Relay）让新版 Desktop 从公网安全连接这台 Coworker。"
        action={
          configured ? (
            <button
              className="ghost mini"
              disabled={relay.loading || Boolean(busy)}
              onClick={() => void relay.reload()}
            >
              <RefreshCw size={13} />
              {t(relay.loading ? '正在刷新…' : '刷新状态')}
            </button>
          ) : undefined
        }
      >
        <section
          className={`relay-hero ${connected ? 'connected' : configured ? 'waiting' : 'idle'}`}
        >
          <div className="relay-signal">
            <CloudUpload size={26} />
            <i />
          </div>
          <div>
            <span>{t('远程访问状态')}</span>
            <h3>{t(statusTitle)}</h3>
            <p>{t(statusDetail)}</p>
          </div>
          <b
            className={`relay-status-badge ${connected ? 'ok' : connecting ? 'pending' : configured ? 'error' : ''}`}
          >
            {t(statusBadge)}
          </b>
        </section>
        {!configured ? (
          <>
            <ol className="relay-steps" aria-label={t('连接步骤')}>
              <li>
                <span>1</span>
                <div>
                  <b>{t('部署 Relay')}</b>
                  <small>{t('在公网主机初始化并启动 coworker-relay。')}</small>
                </div>
              </li>
              <li>
                <span>2</span>
                <div>
                  <b>{t('创建配对码')}</b>
                  <small>
                    <code>coworker-relay instance create --name home</code>
                  </small>
                </div>
              </li>
              <li>
                <span>3</span>
                <div>
                  <b>{t('连接 Coworker')}</b>
                  <small>{t('在下方粘贴 Relay 地址和一次性配对码。')}</small>
                </div>
              </li>
            </ol>
            <form
              className="relay-enroll"
              onSubmit={(event) => {
                event.preventDefault()
                void action(
                  'connect',
                  () =>
                    api('/api/admin/relay/connect', {
                      method: 'POST',
                      body: JSON.stringify({
                        relay_url: relayUrl.trim().replace(/\/+$/, ''),
                        pairing_code: pairingCode.trim(),
                      }),
                    }),
                  'Relay 配对成功',
                  () => {
                    setRelayUrl('')
                    setPairingCode('')
                  },
                )
              }}
            >
              <header>
                <div>
                  <h3>{t('连接此 Coworker')}</h3>
                  <p>{t('配对只需完成一次；之后 Coworker 会自动维护出站连接。')}</p>
                </div>
                <ShieldCheck size={22} />
              </header>
              <label>
                <span>{t('Relay 地址')}</span>
                <input
                  type="url"
                  required
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="http://203.0.113.10:8443"
                  value={relayUrl}
                  onBlur={() => setRelayUrl((value) => value.trim().replace(/\/+$/, ''))}
                  onChange={(event) => setRelayUrl(event.target.value)}
                />
                <small>{t('示例：http://203.0.113.10:8443；不要填写 /i/... 实例路径。')}</small>
              </label>
              <label>
                <span>{t('一次性配对码')}</span>
                <input
                  required
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="pair_…"
                  value={pairingCode}
                  onChange={(event) => setPairingCode(event.target.value)}
                />
                <small>
                  {t('在 Relay 主机运行 instance create 后获得，10 分钟内仅可使用一次。')}
                </small>
              </label>
              {data.communication_token_compatible === false && (
                <div className="notice error" role="alert">
                  <TriangleAlert size={18} />
                  <span>
                    {t(
                      '当前通信 Token 不符合 Relay 的高熵格式。请先轮换；现有直连 Desktop 随后也必须更新 Token。',
                    )}
                  </span>
                  <button
                    type="button"
                    className="ghost"
                    disabled={Boolean(busy)}
                    onClick={() => {
                      if (
                        window.confirm(
                          t('轮换通信 Token？现有 Desktop 必须改用新 Token 后才能重新连接。'),
                        )
                      ) {
                        void action(
                          'rotate-token',
                          () => api('/api/admin/relay/rotate-token', { method: 'POST' }),
                          '通信 Token 已轮换，请更新 Desktop 配置',
                        )
                      }
                    }}
                  >
                    {t('轮换为 Relay 通信 Token')}
                  </button>
                </div>
              )}
              <footer>
                <button
                  className="primary"
                  disabled={
                    Boolean(busy) || !tokenCompatible || !relayUrl.trim() || !pairingCode.trim()
                  }
                >
                  <CloudUpload size={15} />
                  {t(busy === 'connect' ? '正在配对并连接…' : '配对并连接')}
                </button>
                <small>{t('不会开放 Coworker 的内网端口。')}</small>
              </footer>
            </form>
          </>
        ) : (
          <>
            <section className="relay-desktop-config">
              <header>
                <div>
                  <span>{t('下一步')}</span>
                  <h3>{t('在新版 Desktop 中连接')}</h3>
                  <p>
                    {t(
                      '只需填写 Base URL 和 Token；Desktop 会自动识别 Relay 并强制使用端到端加密。',
                    )}
                  </p>
                </div>
                <button
                  className="primary"
                  disabled={Boolean(busy) || !data.public_base_url}
                  onClick={() => void copyDesktopConfig()}
                >
                  <KeyRound size={15} />
                  {t(busy === 'copy-config' ? '正在准备配置…' : '复制完整配置')}
                </button>
              </header>
              <div className="relay-credentials">
                <article>
                  <span>{t('Base URL')}</span>
                  <div>
                    <code>{String(data.public_base_url || '')}</code>
                    <button
                      className="ghost mini"
                      disabled={!data.public_base_url}
                      onClick={() => void copy(String(data.public_base_url || ''), 'Base URL')}
                    >
                      {t('复制到剪贴板')}
                    </button>
                  </div>
                </article>
                <article>
                  <span>{t('Bearer Token')}</span>
                  <div>
                    <code className={showToken ? '' : 'masked'}>
                      {showToken ? communicationToken : '••••••••••••••••••••••••'}
                    </code>
                    <span className="relay-inline-actions">
                      <button
                        className="ghost mini"
                        disabled={busy === 'token'}
                        onClick={() => {
                          if (showToken) {
                            setShowToken(false)
                            setCommunicationToken('')
                            return
                          }
                          setBusy('token')
                          void loadToken()
                            .then(() => setShowToken(true))
                            .catch((error) =>
                              setNotice({
                                kind: 'error',
                                text: error instanceof Error ? error.message : t('操作失败'),
                              }),
                            )
                            .finally(() => setBusy(''))
                        }}
                      >
                        {t(showToken ? '隐藏' : '显示')}
                      </button>
                      <button
                        className="ghost mini"
                        disabled={busy === 'token'}
                        onClick={() => {
                          setBusy('token')
                          void (
                            communicationToken ? Promise.resolve(communicationToken) : loadToken()
                          )
                            .then((token) => copy(token, 'Bearer Token'))
                            .catch((error) =>
                              setNotice({
                                kind: 'error',
                                text: error instanceof Error ? error.message : t('操作失败'),
                              }),
                            )
                            .finally(() => setBusy(''))
                        }}
                      >
                        {t('复制到剪贴板')}
                      </button>
                    </span>
                  </div>
                </article>
              </div>
              <small className="relay-secret-note">
                <ShieldCheck size={13} />
                {t('完整配置包含通信 Token，请只粘贴到你信任的 Desktop。')}
              </small>
            </section>
            {data.last_error && (
              <div className="notice error" role="alert">
                {String(data.last_error)}
              </div>
            )}
            {data.auth_key_synced === false && (
              <div className="notice error" role="alert">
                <TriangleAlert size={18} />
                {t('入口认证公钥尚未同步；Relay 不会接受新的 Desktop 连接。请先尝试重新连接。')}
              </div>
            )}
          </>
        )}
        {notice && (
          <div
            className={`notice ${notice.kind}`}
            role={notice.kind === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </div>
        )}
        {relay.error && (
          <div className="notice error" role="alert">
            <span>{relay.error}</span>
            <button className="ghost mini" onClick={() => void relay.reload()}>
              {t('重试')}
            </button>
          </div>
        )}
      </Panel>
      {configured && (
        <Panel title="连接健康与维护" note="日常无需操作；连接中断时 Coworker 会自动重试。">
          <div className="relay-health-grid">
            <article>
              <span>{t('Relay 地址')}</span>
              <code>{String(data.relay_url || '')}</code>
            </article>
            <article>
              <span>{t('实例 ID')}</span>
              <code>{String(data.instance_id || '')}</code>
            </article>
            <article>
              <span>{t('端到端协议')}</span>
              <b>{data.e2ee ? `E2EE v${String(data.protocol_version || 1)}` : t('未启用')}</b>
              <small>{t('认证 epoch {{epoch}}', { epoch: Number(data.auth_epoch || 0) })}</small>
            </article>
            <article>
              <span>{t('活动 Desktop 会话')}</span>
              <b>{Number(data.active_sessions || 0)}</b>
            </article>
            <article>
              <span>{t('最后心跳')}</span>
              <b>{data.last_heartbeat ? formatDateTime(String(data.last_heartbeat)) : t('尚无')}</b>
            </article>
            <article>
              <span>{t('隧道延迟')}</span>
              <b>{data.latency_ms == null ? '—' : `${Math.round(Number(data.latency_ms))} ms`}</b>
            </article>
          </div>
          <div className="relay-maintenance-actions">
            <button
              className="ghost"
              disabled={Boolean(busy) || !connected}
              onClick={() =>
                void action(
                  'test',
                  () => api('/api/admin/relay/test', { method: 'POST' }),
                  'Relay 端到端连接测试成功',
                )
              }
            >
              <ShieldCheck size={15} />
              {t(busy === 'test' ? '正在测试…' : '测试端到端连接')}
            </button>
            <button
              className="ghost"
              disabled={Boolean(busy)}
              onClick={() =>
                void action(
                  'reconnect',
                  () => api('/api/admin/relay/reconnect', { method: 'POST' }),
                  '已请求重新连接',
                )
              }
            >
              <RefreshCw size={15} />
              {t(busy === 'reconnect' ? '正在重新连接…' : '重新连接')}
            </button>
          </div>
          <details className="relay-sensitive-actions">
            <summary>
              <TriangleAlert size={15} />
              <span>
                <b>{t('凭据与连接管理')}</b>
                <small>{t('这些操作会让现有 Desktop 断开或需要重新配置。')}</small>
              </span>
            </summary>
            <div>
              <button
                className="danger-outline"
                disabled={Boolean(busy)}
                onClick={() => {
                  if (
                    window.confirm(
                      t('轮换通信 Token？现有 Desktop 必须改用新 Token 后才能重新连接。'),
                    )
                  ) {
                    void action(
                      'rotate-token',
                      () => api('/api/admin/relay/rotate-token', { method: 'POST' }),
                      '通信 Token 已轮换，请更新 Desktop 配置',
                    )
                  }
                }}
              >
                {t(busy === 'rotate-token' ? '正在轮换…' : '轮换通信 Token')}
              </button>
              <button
                className="danger-solid"
                disabled={Boolean(busy)}
                onClick={() => {
                  if (
                    window.confirm(
                      t(
                        '断开 Relay 并删除本地实例密钥？Relay 上的实例仍需使用 coworker-relay 撤销。',
                      ),
                    )
                  ) {
                    void action(
                      'disconnect',
                      () => api('/api/admin/relay', { method: 'DELETE' }),
                      'Relay 已断开',
                    )
                  }
                }}
              >
                {t(busy === 'disconnect' ? '正在断开…' : '断开并删除本地凭据')}
              </button>
            </div>
          </details>
        </Panel>
      )}
    </>
  )
}

function RelayAccess() {
  const [tab, setTab] = useState<'relay' | 'tunnel'>('relay')
  return (
    <div className="page-stack relay-access">
      <div className="remote-access-tabs" role="tablist" aria-label={t('远程访问方式')}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'relay'}
          className={tab === 'relay' ? 'active' : ''}
          onClick={() => setTab('relay')}
        >
          {t('自托管中继（Relay）')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tunnel'}
          className={tab === 'tunnel' ? 'active' : ''}
          onClick={() => setTab('tunnel')}
        >
          {t('公网访问（Cloudflare Tunnel）')}
        </button>
      </div>
      {tab === 'relay' ? <RelayPanels /> : <TunnelAccess />}
    </div>
  )
}

const TUNNEL_PHASE_LABELS: Record<string, string> = {
  stopped: '未启用',
  starting: '启动中',
  running: '已连接',
  failed: '失败',
}

function TunnelAccess() {
  const tunnel = useLoad<Json>(() => api('/api/admin/tunnel'), [])
  const [mode, setMode] = useState<'quick' | 'named'>('named')
  const [token, setToken] = useState('')
  const [publicUrl, setPublicUrl] = useState('')
  const [emails, setEmails] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const reloadTunnel = tunnel.reload
  const [qr, setQr] = useState('')
  useEffect(() => {
    const timer = window.setInterval(() => void reloadTunnel(), 10_000)
    return () => window.clearInterval(timer)
  }, [reloadTunnel])
  const data = tunnel.data || {}
  const url = String(data.url || '')
  const hydrated = useRef(false)
  useEffect(() => {
    if (hydrated.current || !tunnel.data) return
    hydrated.current = true
    const savedMode = String(tunnel.data.mode || 'off')
    if (savedMode === 'quick' || savedMode === 'named') setMode(savedMode)
    setPublicUrl(String(tunnel.data.public_url || ''))
    const savedEmails = tunnel.data.quick_allowed_emails
    if (Array.isArray(savedEmails)) setEmails(savedEmails.map((item) => String(item)).join(', '))
  }, [tunnel.data])
  useEffect(() => {
    let cancelled = false
    let objectUrl = ''
    if (!url) {
      setQr('')
      return
    }
    void fetch('/api/admin/tunnel/qr.png', {
      headers: { Authorization: `Bearer ${storedToken()}` },
    })
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => {
        if (cancelled || !blob) return
        objectUrl = URL.createObjectURL(blob)
        setQr(objectUrl)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url])
  const action = async (name: string, operation: () => Promise<unknown>, success: string) => {
    setBusy(name)
    setNotice(null)
    try {
      await operation()
      setNotice({ kind: 'success', text: t(success) })
      await tunnel.reload()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : t('操作失败') })
    } finally {
      setBusy('')
    }
  }
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setNotice({ kind: 'success', text: t('{{label}}已复制', { label: t(label) }) })
    } catch {
      setNotice({ kind: 'error', text: t('无法访问剪贴板，请手动复制。') })
    }
  }
  const copyDesktopConfig = async () => {
    setBusy('copy-config')
    try {
      const result = await api<Json>('/api/admin/communication-token')
      const communicationToken = String(result.communication_token || '')
      await copy(`Base URL: ${url}\nBearer Token: ${communicationToken}`, 'Desktop 配置')
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : t('操作失败') })
    } finally {
      setBusy('')
    }
  }
  const prerequisites = (data.prerequisites || {}) as Json
  const tokenReady = prerequisites.communication_token === true
  const setupReady = prerequisites.setup_complete !== false
  const phase = String(data.phase || 'stopped')
  const running = phase === 'running' || phase === 'starting'
  const connected = phase === 'running'
  const binary = (data.binary || {}) as Json
  const binaryFound = binary.found === true
  const configured = data.configured === true || phase !== 'stopped'
  const tokenConfigured = data.token_configured === true
  const savedPublicUrl = String(data.public_url || '')
  const activeMode = String(data.mode || mode)
  const health = (data.health || {}) as Json
  const badge = TUNNEL_PHASE_LABELS[phase] || phase
  const headline = !setupReady
    ? '启用隧道前必须完成初始化。'
    : !tokenReady
      ? '请先显式设置 API__COMMUNICATION_TOKEN。'
      : connected
        ? '隧道已连接'
        : phase === 'starting' && Boolean(data.error)
          ? '连接失败，正在重试'
          : phase === 'starting'
            ? '正在建立连接'
            : phase === 'failed'
              ? '隧道连接失败'
              : configured
                ? '隧道已停止'
                : '还没有启用隧道'
  const canSubmit = Boolean(
    !busy &&
    tokenReady &&
    setupReady &&
    binaryFound &&
    (mode === 'quick' ||
      ((token.trim() || tokenConfigured) && (publicUrl.trim() || savedPublicUrl))),
  )
  const connectForm = (
    <form
      className="relay-enroll tunnel-form"
      onSubmit={(event) => {
        event.preventDefault()
        const allowed = emails
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
        void action(
          'connect',
          () =>
            api('/api/admin/tunnel/connect', {
              method: 'POST',
              body: JSON.stringify({
                mode,
                token: mode === 'named' ? token.trim() : '',
                public_url: mode === 'named' ? publicUrl.trim().replace(/\/+$/, '') : '',
                allowed_emails: mode === 'quick' ? allowed : [],
              }),
            }),
          mode === 'named' ? '隧道已连接' : '临时隧道已启动',
        )
      }}
    >
      <header>
        <div>
          <h3>{t(connected ? '修改隧道配置' : '选择隧道模式')}</h3>
          <p>{t('named 使用固定域名；quick 无需账号，但地址每次启动都会变化。')}</p>
        </div>
        <ShieldCheck size={22} />
      </header>
      <div className="tunnel-mode-switch" role="group" aria-label={t('隧道模式')}>
        <button
          type="button"
          className={mode === 'named' ? 'active' : ''}
          onClick={() => setMode('named')}
        >
          <b>{t('配置的隧道（named）')}</b>
          <small>{t('固定域名，聊天、日志和 Desktop 可用')}</small>
        </button>
        <button
          type="button"
          className={mode === 'quick' ? 'active' : ''}
          onClick={() => setMode('quick')}
        >
          <b>{t('临时（quick）')}</b>
          <small>{t('无需账号，仅建议排障时使用')}</small>
        </button>
      </div>
      {mode === 'quick' && (
        <div className="notice amber">
          <TriangleAlert size={16} />
          <span>
            {t('临时隧道只适合临时使用：不支持聊天、运行日志和 Desktop，地址每次启动都会变化。')}
          </span>
        </div>
      )}
      {mode === 'named' ? (
        <div className="tunnel-form-grid">
          <label>
            <span>{t('隧道令牌')}</span>
            <input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder={tokenConfigured ? t('已保存；留空沿用') : 'eyJ…'}
            />
            <small>
              {tokenConfigured
                ? t('已保存令牌；留空则继续使用。')
                : t('Cloudflare Zero Trust 面板生成的隧道令牌，只保存在本机配置中。')}
            </small>
          </label>
          <label>
            <span>{t('公网地址')}</span>
            <input
              type="url"
              value={publicUrl}
              onChange={(event) => setPublicUrl(event.target.value)}
              placeholder="https://coworker.example.com"
            />
            <small>{t('与 Cloudflare 控制台里的 Public Hostname 保持一致。')}</small>
          </label>
        </div>
      ) : (
        <label>
          <span>{t('邮箱白名单（可选，逗号分隔）')}</span>
          <input
            value={emails}
            onChange={(event) => setEmails(event.target.value)}
            placeholder="you@example.com"
          />
          <small>{t('留空表示任何拿到链接的人都能打开登录页；建议配置邮箱验证。')}</small>
        </label>
      )}
      <footer>
        <button className="primary" disabled={!canSubmit || running}>
          <CloudUpload size={15} />
          {t(busy === 'connect' ? '正在连接…' : running ? '重新连接' : '连接隧道')}
        </button>
        <small>{t('不会开放 Coworker 的内网端口。')}</small>
      </footer>
    </form>
  )
  const actions = (
    <div className="relay-maintenance-actions">
      <button
        className="ghost"
        disabled={Boolean(busy) || !url}
        onClick={() =>
          void action(
            'test',
            () => api('/api/admin/tunnel/test', { method: 'POST' }),
            '隧道连接测试成功',
          )
        }
      >
        <ShieldCheck size={15} />
        {t('测试连接')}
      </button>
      {connected && activeMode === 'named' && (
        <button className="ghost" disabled={Boolean(busy)} onClick={() => void copyDesktopConfig()}>
          <KeyRound size={15} />
          {t('复制 Desktop 配置')}
        </button>
      )}
      <button
        className="ghost"
        disabled={Boolean(busy) || !configured}
        onClick={() =>
          void action(
            'reconnect',
            () => api('/api/admin/tunnel/reconnect', { method: 'POST' }),
            '已请求重新连接',
          )
        }
      >
        <RefreshCw size={15} />
        {t('重新连接')}
      </button>
      <button
        className="danger-outline"
        disabled={Boolean(busy) || !configured}
        onClick={() => {
          if (window.confirm(t('断开隧道？'))) {
            void action(
              'disconnect',
              () => api('/api/admin/tunnel', { method: 'DELETE' }),
              '隧道已断开',
            )
          }
        }}
      >
        {t('断开隧道')}
      </button>
    </div>
  )
  return (
    <Panel
      title="公网访问（Cloudflare Tunnel）"
      note="通过 cloudflared 出站隧道，让手机或外部客户端访问这台 Coworker。"
      action={
        <button
          className="ghost mini"
          disabled={tunnel.loading || Boolean(busy)}
          onClick={() => void tunnel.reload()}
        >
          <RefreshCw size={13} />
          {t(tunnel.loading ? '正在刷新…' : '刷新状态')}
        </button>
      }
    >
      <section
        className={`relay-hero ${connected ? 'connected' : configured ? 'waiting' : 'idle'}`}
      >
        <div className="relay-signal">
          <CloudUpload size={26} />
          <i />
        </div>
        <div>
          <span>{t('隧道状态')}</span>
          <h3>{t(headline)}</h3>
          <p>
            {url ||
              (phase === 'starting' && Boolean(data.error)
                ? t('连接失败，正在重试')
                : phase === 'starting'
                  ? t('正在向 Cloudflare 建立连接，通常只需几秒。')
                  : savedPublicUrl || t('通过 cloudflared 出站隧道访问；不会开放入站端口。'))}
          </p>
        </div>
        <b
          className={`relay-status-badge ${connected ? 'ok' : phase === 'failed' ? 'error' : configured ? 'pending' : ''}`}
        >
          {t(badge)}
        </b>
      </section>
      {Boolean(data.error) && (
        <div className="notice error" role="alert">
          <TriangleAlert size={18} />
          <span>{String(data.error)}</span>
        </div>
      )}
      {!binaryFound && (
        <div className="notice amber" role="alert">
          <TriangleAlert size={18} />
          <span>
            {t(
              '未检测到 cloudflared。容器镜像已内置；源码安装请使用 winget、brew 或 Cloudflare 官方软件源安装后重试。',
            )}
          </span>
        </div>
      )}
      {(!setupReady || !tokenReady) && (
        <div className="notice amber" role="alert">
          <TriangleAlert size={18} />
          <span>{t(headline)}</span>
          {!tokenReady && setupReady && (
            <a className="ghost mini" href="/admin#settings">
              {t('去配置令牌')}
            </a>
          )}
        </div>
      )}
      {url ? (
        <div className="tunnel-live">
          <div className="relay-credentials">
            <article>
              <span>{t('隧道地址')}</span>
              <div>
                <code>{url}</code>
                <button className="ghost mini" onClick={() => void copy(url, '隧道地址')}>
                  {t('复制到剪贴板')}
                </button>
                <a className="ghost mini" href={url} target="_blank" rel="noreferrer">
                  {t('在新标签打开')}
                </a>
              </div>
            </article>
            {qr && (
              <article>
                <span>{t('扫码打开')}</span>
                <div>
                  <img
                    className="tunnel-qr"
                    src={qr}
                    alt={t('隧道二维码')}
                    width={180}
                    height={180}
                  />
                </div>
              </article>
            )}
          </div>
          <div className="tunnel-side">
            {connected ? (
              <div className="tunnel-facts">
                <span>
                  {t('协议')} <b>{String(data.protocol || '')}</b>
                </span>
                <span>
                  {t('上次探测')}{' '}
                  <b>
                    {health.last_probe_at
                      ? formatDateTime(String(health.last_probe_at))
                      : t('尚无')}
                  </b>
                </span>
                <span>
                  {t('延迟')}{' '}
                  <b>
                    {health.latency_ms == null
                      ? '—'
                      : `${Math.round(Number(health.latency_ms))} ms`}
                  </b>
                </span>
              </div>
            ) : (
              <div className="notice amber">
                <TriangleAlert size={16} />
                <span>{t('已获取隧道地址，正在确认公网可达性…')}</span>
              </div>
            )}
            {actions}
          </div>
        </div>
      ) : (
        configured && actions
      )}
      {connected ? (
        <details className="tunnel-advanced">
          <summary>
            <span>
              <b>{t('修改配置并重新连接')}</b>
              <small>{t('重新连接会复用已保存的令牌与地址。')}</small>
            </span>
          </summary>
          {connectForm}
        </details>
      ) : (
        connectForm
      )}
      <details className="tunnel-matrix">
        <summary>
          <span>
            <b>{t('能力与限制')}</b>
            <small>{t('两种模式的可用范围不同；quick 模式只适合临时使用。')}</small>
          </span>
        </summary>
        <div className="relay-health-grid">
          <article>
            <span>{t('管理端')}</span>
            <b>{t('两种模式都可用')}</b>
          </article>
          <article>
            <span>{t('聊天与运行日志')}</span>
            <b>{t('仅 named')}</b>
          </article>
          <article>
            <span>{t('Desktop 直连')}</span>
            <b>{t('仅 named，且不要启用 Access')}</b>
          </article>
          <article>
            <span>{t('大文件与长任务')}</span>
            <b>{t('不建议经隧道执行')}</b>
          </article>
        </div>
        <small className="relay-secret-note">
          <ShieldCheck size={13} />
          {t('Cloudflare 在边缘能看到明文；需要端到端加密时请使用 Relay。')}
        </small>
        {binaryFound && (
          <small className="relay-secret-note">
            {t('已检测到 cloudflared')} · {String(binary.version || '—')} ·{' '}
            {String(binary.path || '')}
          </small>
        )}
      </details>
      {notice && (
        <div
          className={`notice ${notice.kind}`}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </div>
      )}
      {tunnel.error && (
        <div className="notice error" role="alert">
          <span>{tunnel.error}</span>
          <button className="ghost mini" onClick={() => void tunnel.reload()}>
            {t('重试')}
          </button>
        </div>
      )}
    </Panel>
  )
}

export default function AdminApp() {
  const { language } = useAdminI18n()
  const [ready, setReady] = useState(false)
  const [sessionChecked, setSessionChecked] = useState(false)
  const [bootstrap, setBootstrap] = useState<Json | null>(null)
  const [identity, setIdentity] = useState<AdminIdentity>({ name: '', confirmation_name: '' })
  const [section, setSection] = useState<Section>(sectionFromLocation)
  const [lifeState, setLifeState] = useState<LifeState>('quiet')
  const dirtyOwners = useRef(new Set<string>())
  const sectionRef = useRef(section)
  const lastSectionByWorkspace = useRef<Record<Workspace, Section>>({
    ...DEFAULT_SECTION_BY_WORKSPACE,
  })
  const acceptedLocation = useRef(
    `${window.location.pathname}${window.location.search}${window.location.hash}`,
  )
  const reportNavigationDirty = useCallback((owner: string, dirty: boolean) => {
    if (dirty) dirtyOwners.current.add(owner)
    else dirtyOwners.current.delete(owner)
  }, [])
  const confirmNavigation = useCallback(
    () => dirtyOwners.current.size === 0 || window.confirm(t('当前页面有未保存修改，确定离开？')),
    [],
  )
  useEffect(() => {
    if (!storedToken()) {
      setSessionChecked(true)
      return
    }
    api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' })
      .then((result) => {
        setIdentity(result)
        setReady(true)
      })
      .catch(() => clearAdminToken())
      .finally(() => setSessionChecked(true))
  }, [])
  useEffect(() => {
    if (!ready) return
    api<Json>('/api/admin/bootstrap')
      .then((result) => {
        setServerTimezone(result.server_timezone)
        setBootstrap(result)
      })
      .catch(() => setBootstrap({ required: false }))
  }, [ready])
  useEffect(() => {
    const syncSection = () => {
      const next = sectionFromLocation()
      if (next !== sectionRef.current && !confirmNavigation()) {
        window.history.pushState({}, '', acceptedLocation.current)
        return
      }
      sectionRef.current = next
      acceptedLocation.current = `${window.location.pathname}${window.location.search}${window.location.hash}`
      setSection(next)
    }
    window.addEventListener('popstate', syncSection)
    return () => window.removeEventListener('popstate', syncSection)
  }, [confirmNavigation])
  useEffect(() => {
    const warnAboutUnsavedChanges = (event: BeforeUnloadEvent) => {
      if (dirtyOwners.current.size > 0) event.preventDefault()
    }
    window.addEventListener('beforeunload', warnAboutUnsavedChanges)
    return () => window.removeEventListener('beforeunload', warnAboutUnsavedChanges)
  }, [])
  useEffect(() => {
    if (!ready) return
    let active = true
    const refreshPresence = async () => {
      try {
        const result = await api<Json>('/api/admin/overview')
        if (!active) return
        const running = Boolean(result.status?.is_running)
        setLifeState(
          !running
            ? 'quiet'
            : result.status?.paused
              ? 'paused'
              : result.status?.error_state
                ? 'degraded'
                : result.status?.is_sleeping
                  ? 'resting'
                  : 'live',
        )
      } catch {
        if (active) setLifeState('quiet')
      }
    }
    void refreshPresence()
    const timer = window.setInterval(() => void refreshPresence(), 30_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [ready])
  const current = useMemo(() => NAV.find((x) => x.id === section) || NAV[0], [section])
  const currentWorkspace = useMemo(() => workspaceForSection(section), [section])
  useEffect(() => {
    lastSectionByWorkspace.current[currentWorkspace.id] = section
  }, [currentWorkspace.id, section])
  const navigate = useCallback(
    (next: Section) => {
      if (next === sectionRef.current || !confirmNavigation()) return
      const href = sectionHref(next)
      window.history.pushState({}, '', href)
      sectionRef.current = next
      lastSectionByWorkspace.current[workspaceForSection(next).id] = next
      acceptedLocation.current = href
      setSection(next)
      window.scrollTo(0, 0)
    },
    [confirmNavigation],
  )
  const openRuntimeLogs = useCallback(
    (startTime = '', endTime = '', eventType = '') => {
      if (!confirmNavigation()) return
      const url = new URL(window.location.href)
      url.searchParams.set('section', 'runtime')
      url.searchParams.set('runtime_tab', 'logs')
      if (startTime && endTime) {
        url.searchParams.set('log_start', toAbsoluteIso(startTime))
        url.searchParams.set('log_end', toAbsoluteIso(endTime))
      } else {
        url.searchParams.delete('log_start')
        url.searchParams.delete('log_end')
      }
      if (eventType) url.searchParams.set('log_type', eventType)
      else url.searchParams.delete('log_type')
      ;['log_seq', 'log_q', 'log_seq_start', 'log_seq_end', 'log_cursor'].forEach((key) =>
        url.searchParams.delete(key),
      )
      const currentSubject = url.searchParams.get('subject') || ''
      if (currentSubject === 'all' || currentSubject === 'main') {
        url.searchParams.delete('subject')
      }
      url.searchParams.delete('group')
      url.searchParams.delete('source')
      const href = `${url.pathname}${url.search}${url.hash}`
      window.history.pushState({}, '', href)
      sectionRef.current = 'runtime'
      lastSectionByWorkspace.current.operations = 'runtime'
      acceptedLocation.current = href
      setSection('runtime')
      window.scrollTo(0, 0)
    },
    [confirmNavigation],
  )
  const onSectionLinkClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>, next: Section) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return
      event.preventDefault()
      navigate(next)
    },
    [navigate],
  )
  const name = identity.name || ''
  const confirmationName = identity.confirmation_name || ''
  const lifeLabel = t(
    lifeState === 'live'
      ? '生命信号在线'
      : lifeState === 'resting'
        ? '安静休息中'
        : lifeState === 'paused'
          ? '已暂停响应'
          : lifeState === 'degraded'
            ? '请求异常退避中'
            : '等待生命信号',
  )
  if (!sessionChecked)
    return (
      <>
        <AdminLanguageSwitch className="admin-language-toggle-floating" />
        <main className="admin-login">
          <div className="state-box">
            <span className="state-pulse">
              <i />
              <i />
              <i />
            </span>
            <span>{t('正在确认本地值守状态…')}</span>
          </div>
        </main>
      </>
    )
  if (!ready)
    return (
      <Login
        onReady={(result) => {
          setIdentity(result)
          setReady(true)
        }}
      />
    )
  if (!bootstrap)
    return (
      <>
        <AdminLanguageSwitch className="admin-language-toggle-floating" />
        <main className="admin-login">
          <div className="state-box">
            <span className="state-pulse">
              <i />
              <i />
              <i />
            </span>
            <span>{t('正在读取初始化状态…')}</span>
          </div>
        </main>
      </>
    )
  if (bootstrap.required)
    return (
      <FirstRun
        data={bootstrap}
        onComplete={() => {
          setBootstrap({ required: false })
          location.reload()
        }}
      />
    )
  return (
    <NavigationGuardContext.Provider value={reportNavigationDirty}>
      <main className={`admin-shell life-${lifeState}`} data-language={language}>
        <aside className="admin-sidebar">
          <a className="admin-brand" href="/">
            <div className="brand-mark">
              <Orbit size={22} />
              <i />
            </div>
            <div>
              <b>{name || 'Coworker'}</b>
              <span>{t('生命值守台')}</span>
            </div>
          </a>
          <nav className="workspace-nav" aria-label={t('照看室导航')}>
            {WORKSPACES.map((workspace) => {
              const WorkspaceIcon = workspace.icon
              const active = workspace.id === currentWorkspace.id
              return (
                <div
                  className={`workspace-group${active ? ' active' : ''}`}
                  role="group"
                  aria-label={t(workspace.label)}
                  key={workspace.id}
                >
                  <div className="workspace-group-label" title={t(workspace.description)}>
                    <WorkspaceIcon size={13} />
                    <span>{t(workspace.label)}</span>
                  </div>
                  <div className="workspace-section-list">
                    {workspace.sections.map((sectionId) => {
                      const item = NAV.find((candidate) => candidate.id === sectionId)!
                      const ItemIcon = item.icon
                      const selected = section === item.id
                      return (
                        <a
                          className={`workspace-section-link${selected ? ' active' : ''}`}
                          href={sectionHref(item.id)}
                          onClick={(event) => onSectionLinkClick(event, item.id)}
                          aria-current={selected ? 'page' : undefined}
                          title={t(item.description)}
                          key={item.id}
                        >
                          <ItemIcon size={15} />
                          <span>{t(item.label)}</span>
                        </a>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </nav>
          <nav className="mobile-workspace-nav" aria-label={t('照看室导航')}>
            {WORKSPACES.map((workspace) => {
              const active = workspace.id === currentWorkspace.id
              const target = active ? section : lastSectionByWorkspace.current[workspace.id]
              const WorkspaceIcon = workspace.icon
              return (
                <a
                  className={`mobile-workspace-link${active ? ' active' : ''}`}
                  href={sectionHref(target)}
                  onClick={(event) => onSectionLinkClick(event, target)}
                  title={t(workspace.description)}
                  aria-label={t(workspace.label)}
                  aria-current={active ? 'page' : undefined}
                  key={workspace.id}
                >
                  <WorkspaceIcon size={18} />
                  <span>{t(workspace.mobileLabel)}</span>
                </a>
              )
            })}
          </nav>
          <div className="sidebar-foot">
            <span className="sidebar-presence">
              <i />
              {lifeLabel}
            </span>
            <button
              type="button"
              onClick={() => {
                if (!confirmNavigation()) return
                dirtyOwners.current.clear()
                clearAdminToken()
                location.reload()
              }}
            >
              <LogOut size={16} />
              <span>{t('退出本次值守')}</span>
            </button>
          </div>
        </aside>
        <section className="admin-main">
          <header className="admin-topbar">
            <div className="topbar-title">
              <p className="eyebrow">{t(currentWorkspace.label)}</p>
              <h1>{t(current.label)}</h1>
              <span>{t(current.description)}</span>
              <label className="workspace-picker">
                <span className="sr-only">{t('切换管理页面')}</span>
                <Select
                  aria-label={t('切换管理页面')}
                  value={section}
                  onChange={(next) => navigate(next as Section)}
                  options={WORKSPACES.map((workspace) => ({
                    label: t(workspace.label),
                    options: workspace.sections.map((sectionId) => ({
                      value: sectionId,
                      label: t(NAV.find((item) => item.id === sectionId)?.label || sectionId),
                    })),
                  }))}
                />
              </label>
            </div>
            <div className="topbar-actions">
              <AdminLanguageSwitch />
              <div className="shell-life" aria-label={lifeLabel}>
                <span>
                  <i />
                  {lifeLabel}
                </span>
              </div>
              <a href="/">
                {t('查看生命体主页')} <ChevronRight size={14} />
              </a>
            </div>
          </header>
          <div className="admin-content">
            {section === 'overview' && <Overview name={name} onNavigate={onSectionLinkClick} />}
            {section === 'usage' && (
              <UsageAnalyticsPage
                hostName={name}
                onOpenLogs={openRuntimeLogs}
                pricingHref={modelPricingHref()}
              />
            )}
            {section === 'models' && <Models hostName={name} />}
            {section === 'settings' && <Settings />}
            {section === 'memory' && (
              <MemoryCenter coworkerName={name} confirmationName={confirmationName} />
            )}
            {section === 'runtime' && (
              <Runtime hostName={name} confirmationName={confirmationName} />
            )}
            {section === 'identity' && (
              <Identity onIdentity={setIdentity} hostName={identity.name} />
            )}
            {section === 'sprites' && <SpritesPage />}
            {section === 'people' && <PeopleView />}
            {section === 'content' && <ContentManager />}
            {section === 'relay' && <RelayAccess />}
            {section === 'audit' && <Audit />}
          </div>
        </section>
      </main>
    </NavigationGuardContext.Provider>
  )
}
