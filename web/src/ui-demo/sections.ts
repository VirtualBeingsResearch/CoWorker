import type { ComponentType } from 'react'
import { ButtonsSection } from './sections/buttons'
import { FieldsSection } from './sections/fields'
import { StatusSection } from './sections/status'
import { SelectsSection } from './sections/selects'
import { ComboboxSection } from './sections/combobox'
import { TabsSection } from './sections/tabs'
import { FiltersSection } from './sections/filters'
import { OverlaysSection } from './sections/overlays'
import { MenusSection } from './sections/menus'
import { DialogsSection } from './sections/dialogs'
import { ToastsSection } from './sections/toasts'
import { DataSection } from './sections/data'
import { TablesSection } from './sections/tables'
import { ChatSection } from './sections/chat'
import { AttachmentsSection } from './sections/attachments'
import { CodeSection } from './sections/code'
import { LayoutSection } from './sections/layout'
import { SettingsSectionDemo } from './sections/settings'
import { FocusSection } from './sections/focus'
import { FoundationsSection } from './sections/foundations'

export type DemoGroupId = 'basics' | 'choices' | 'overlays' | 'data' | 'chat' | 'code' | 'pages'

export type DemoSectionDef = {
  id: string
  group: DemoGroupId
  title: [string, string]
  note?: [string, string]
  Component: ComponentType
}

export const DEMO_GROUPS: { id: DemoGroupId; title: [string, string] }[] = [
  { id: 'basics', title: ['基础控件', 'Basics'] },
  { id: 'choices', title: ['选择控件', 'Choices'] },
  { id: 'overlays', title: ['浮层', 'Overlays'] },
  { id: 'data', title: ['数据展示', 'Data'] },
  { id: 'chat', title: ['对话', 'Chat'] },
  { id: 'code', title: ['代码与布局', 'Code and layout'] },
  { id: 'pages', title: ['页面组合', 'Page patterns'] },
]

export const DEMO_SECTIONS: DemoSectionDef[] = [
  {
    id: 'foundations',
    group: 'basics',
    title: ['共享基础与图标', 'Foundations and icons'],
    note: [
      '头像、骨架屏、加载指示、共享图标与宿主注入的文案。',
      'Avatars, skeletons, spinners, shared icons and host-provided text.',
    ],
    Component: FoundationsSection,
  },
  { id: 'buttons', group: 'basics', title: ['按钮', 'Buttons'], Component: ButtonsSection },
  { id: 'fields', group: 'basics', title: ['输入控件', 'Fields'], Component: FieldsSection },
  {
    id: 'status',
    group: 'basics',
    title: ['状态与空态', 'Status and states'],
    note: [
      '只读标注、状态点、快捷键和空态/加载态。',
      'Read-only labels, dots, shortcuts and empty/loading states.',
    ],
    Component: StatusSection,
  },
  {
    id: 'selects',
    group: 'choices',
    title: ['选择列表', 'Select'],
    note: ['受控、分组、搜索与必填校验。', 'Controlled, grouped, searchable and required.'],
    Component: SelectsSection,
  },
  {
    id: 'combobox',
    group: 'choices',
    title: ['自由输入组合框', 'EditableCombobox'],
    Component: ComboboxSection,
  },
  {
    id: 'tabs',
    group: 'choices',
    title: ['分段控件与标签页', 'Segmented controls'],
    Component: TabsSection,
  },
  {
    id: 'filters',
    group: 'choices',
    title: ['筛选与搜索', 'Filters and search'],
    Component: FiltersSection,
  },
  {
    id: 'overlays',
    group: 'overlays',
    title: ['提示与预览', 'Tooltips and hover cards'],
    Component: OverlaysSection,
  },
  { id: 'menus', group: 'overlays', title: ['菜单', 'Menus'], Component: MenusSection },
  { id: 'dialogs', group: 'overlays', title: ['对话框', 'Dialogs'], Component: DialogsSection },
  { id: 'toasts', group: 'overlays', title: ['轻提示', 'Toasts'], Component: ToastsSection },
  {
    id: 'data',
    group: 'data',
    title: ['指标与目录', 'Metrics and directories'],
    Component: DataSection,
  },
  {
    id: 'tables',
    group: 'data',
    title: ['表格与时间线', 'Tables and timelines'],
    Component: TablesSection,
  },
  { id: 'chat', group: 'chat', title: ['对话组合', 'Chat composition'], Component: ChatSection },
  {
    id: 'attachments',
    group: 'chat',
    title: ['附件与文件选择', 'Attachments and file fields'],
    Component: AttachmentsSection,
  },
  { id: 'code', group: 'code', title: ['代码展示', 'Code display'], Component: CodeSection },
  { id: 'layout', group: 'code', title: ['双栏布局', 'Master-detail'], Component: LayoutSection },
  {
    id: 'settings',
    group: 'pages',
    title: ['设置页', 'Settings page'],
    Component: SettingsSectionDemo,
  },
  {
    id: 'focus',
    group: 'pages',
    title: ['焦点与浮层挂载', 'Focus and portals'],
    Component: FocusSection,
  },
]
