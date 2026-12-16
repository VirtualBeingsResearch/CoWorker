import { useState } from 'react'
import {
  I18nProvider,
  THEME_STORAGE_KEY,
  installWebTheme,
  readTheme,
  useFileDrop,
  useI18n,
  useTr,
} from '@coworker/ui'
import { Avatar, Button, Field, Input, Skeleton, Spinner, Tag } from '@coworker/ui/primitives'
import { CallBar, MediaDevicePicker, ParticipantGrid } from '@coworker/ui/patterns'
import {
  Alert,
  ArchiveIcon,
  ArrowUpIcon,
  Backref,
  Bell,
  Board,
  BoxIcon,
  BubbleIcon,
  CamIcon,
  CamOffIcon,
  Camera,
  Chat,
  Check,
  Chevron,
  ChevronDown,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  Clock,
  ClockIcon,
  Close,
  CloseIcon,
  Columns,
  Comment,
  Copy,
  CopyIcon,
  Doc,
  Download,
  Drag,
  EmojiIcon,
  Eye,
  File,
  Folder,
  FolderIcon,
  GearIcon,
  Globe,
  GridIcon,
  HangUp,
  HangupIcon,
  Home,
  Host,
  Inbox,
  InboxIcon,
  Link,
  List,
  Lock,
  MembersIcon,
  Mic,
  MicIcon,
  MicOffIcon,
  MoreIcon,
  Move,
  Out,
  PaperclipIcon,
  Pencil,
  PinIcon,
  Plus,
  PlusIcon,
  Proposal,
  ReadIcon,
  Retry,
  Screen,
  ScreenIcon,
  Search,
  SearchIcon,
  SendIcon,
  Settings,
  ShieldIcon,
  SidebarIcon,
  Signal,
  SignalIcon,
  SpaceIcon,
  SpeakerIcon,
  Table,
  Tag as TagIcon,
  TopicIcon,
  Trash,
  Upload,
  User,
  WaveIcon,
} from '@coworker/ui/icons'
import { useText } from '../text'
import { Demo, Row } from '../ui'

const ICONS = {
  Alert,
  ArchiveIcon,
  ArrowUpIcon,
  Backref,
  Bell,
  Board,
  BoxIcon,
  BubbleIcon,
  CamIcon,
  CamOffIcon,
  Camera,
  Chat,
  Check,
  Chevron,
  ChevronDown,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  Clock,
  ClockIcon,
  Close,
  CloseIcon,
  Columns,
  Comment,
  Copy,
  CopyIcon,
  Doc,
  Download,
  Drag,
  EmojiIcon,
  Eye,
  File,
  Folder,
  FolderIcon,
  GearIcon,
  Globe,
  GridIcon,
  HangUp,
  HangupIcon,
  Home,
  Host,
  Inbox,
  InboxIcon,
  Link,
  List,
  Lock,
  MembersIcon,
  Mic,
  MicIcon,
  MicOffIcon,
  MoreIcon,
  Move,
  Out,
  PaperclipIcon,
  Pencil,
  PinIcon,
  Plus,
  PlusIcon,
  Proposal,
  ReadIcon,
  Retry,
  Screen,
  ScreenIcon,
  Search,
  SearchIcon,
  SendIcon,
  Settings,
  ShieldIcon,
  SidebarIcon,
  Signal,
  SignalIcon,
  SpaceIcon,
  Table,
  TagIcon,
  TopicIcon,
  Trash,
  Upload,
  User,
  WaveIcon,
}

function TranslatedLabel() {
  const tr = useTr()
  const { locale } = useI18n()
  return <span data-demo-locale={locale}>{tr('demo.i18n.label')}</span>
}

function DropSample() {
  const text = useText()
  const [dropped, setDropped] = useState<string[]>([])
  const drop = useFileDrop({
    onDropFiles: (files) => setDropped(files.map((file) => file.name)),
  })
  return (
    <div
      {...drop.handlers}
      data-demo-dropping={drop.active || undefined}
      style={{
        padding: 12,
        border: '1px dashed var(--cw-alias-border)',
        borderRadius: 'var(--cw-radius-md)',
      }}
    >
      {dropped.length ? dropped.join(', ') : text('把文件拖到这里', 'Drop files here')}
    </div>
  )
}

export function FoundationsSection() {
  const text = useText()
  return (
    <>
      <Demo
        title={['头像、骨架屏与加载指示', 'Avatar, skeleton and spinner']}
        caption={[
          '头像只由姓名和 id 决定；骨架屏与加载指示都不改变布局。',
          'Avatars depend only on the name and id; skeletons and spinners keep their layout.',
        ]}
      >
        <Row>
          <Avatar name="Nick" id="acc_1" />
          <Avatar name="Coworker" id="acc_2" size={40} />
          <div style={{ width: 180 }}>
            <Skeleton rows={3} />
          </div>
          <Spinner label={text('正在加载', 'Loading')} />
        </Row>
      </Demo>
      <Demo
        title={['共享图标', 'Shared icons']}
        caption={[
          '平台与 DSH 的线框图标合并为同一层，统一尺寸与可访问性。',
          'Platform and DSH line icons share one layer with the same sizing and accessibility.',
        ]}
        flow="col"
      >
        <div className="demo-icon-grid">
          {Object.entries(ICONS).map(([name, Icon]) => (
            <div className="demo-icon-cell" key={name}>
              <Icon size={18} />
              <span>{name}</span>
            </div>
          ))}
        </div>
      </Demo>
      <Demo
        title={['宿主文案注入', 'Host-provided text']}
        caption={[
          '共享组件不持有文案；翻译函数和语言由宿主通过 I18nProvider 注入。',
          'Shared components own no copy; the host injects the translator and locale through I18nProvider.',
        ]}
      >
        <I18nProvider
          locale="en"
          tr={(key) => (key === 'demo.i18n.label' ? 'Hello from the host' : key)}
        >
          <Tag tone="accent">
            <TranslatedLabel />
          </Tag>
        </I18nProvider>
      </Demo>
      <Demo
        title={['表单字段', 'Form field']}
        caption={[
          'Field 为控件注入 id 和提示关联，保持无障碍名称稳定。',
          'Field injects the control id and hint association so accessible names stay stable.',
        ]}
      >
        <Field
          label={text('显示名称', 'Display name')}
          hint={text('显示在个人资料中', 'Shown in profiles')}
        >
          {(props) => <Input {...props} defaultValue="Coworker" />}
        </Field>
      </Demo>
      <Demo
        title={['拖放文件', 'File drop']}
        caption={[
          'useFileDrop 暴露状态与事件处理器，不接管全局拖放。',
          'useFileDrop exposes state and handlers without claiming global drag and drop.',
        ]}
      >
        <DropSample />
      </Demo>
      <Demo
        title={['设备选择', 'Media devices']}
        caption={[
          'MediaDevicePicker 只接收标签与选择回调；语音面板把它映射为通话设备文案。',
          'MediaDevicePicker takes labels and a selection callback; the voice panel maps them to call-device copy.',
        ]}
      >
        <MediaDevicePicker
          canSpeak
          selected={{}}
          disabled={false}
          changing={false}
          choose={() => undefined}
          labels={{
            title: text('设备', 'Devices'),
            microphone: text('麦克风', 'Microphone'),
            camera: text('摄像头', 'Camera'),
            speaker: text('扬声器', 'Speaker'),
            defaultDevice: text('系统默认', 'System default'),
            unnamedDevice: (index) => text(`设备 ${index}`, `Device ${index}`),
            unavailable: text('不可用', 'Unavailable'),
            listFailed: text('无法读取设备列表', 'Could not list devices'),
            loading: text('正在读取设备', 'Reading devices'),
            changing: text('正在切换设备', 'Changing devices'),
            permissionHelp: text('需要授予设备权限', 'Device permission is required'),
            outputUnsupported: text('此浏览器不支持扬声器选择', 'Speaker selection is unsupported'),
          }}
        />
      </Demo>
      <Demo
        title={['主题运行时', 'Theme runtime']}
        caption={[
          '宿主通过 installWebTheme 应用主题；偏好以 THEME_STORAGE_KEY 持久化，readTheme 读取当前值。',
          'Hosts apply themes through installWebTheme; readTheme reads the preference stored under THEME_STORAGE_KEY.',
        ]}
      >
        <p className="demo-caption">
          {THEME_STORAGE_KEY}: {readTheme(window)} · {typeof installWebTheme}
        </p>
      </Demo>
      <Demo
        title={['通话控制条与参与者网格', 'Call bar and participant grid']}
        caption={[
          'CallBar 与 ParticipantGrid 只接收标签和控件；语音面板以既有类名组合它们。',
          'CallBar and ParticipantGrid take labels and controls; the voice panel composes them with its existing class names.',
        ]}
      >
        <CallBar
          ariaLabel={text('正在进行的通话', 'Active call')}
          roomLabel={text('正在进行的通话', 'Active call')}
          roomTitle={text('设计评审', 'Design review')}
          onOpenRoom={() => undefined}
          controls={
            <Button size="sm" variant="danger">
              {text('离开', 'Leave')}
            </Button>
          }
        />
        <ParticipantGrid label={text('参与者', 'Participants')}>
          <li>Alice</li>
          <li>Bob</li>
        </ParticipantGrid>
      </Demo>
    </>
  )
}
