import { Activity, BarChart3, Bot, Brain, CloudUpload, Database, FileCog, Fingerprint, HeartPulse, Network, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, Users } from 'lucide-react';

export type Section = 'overview' | 'usage' | 'memory' | 'models' | 'settings' | 'runtime' | 'identity' | 'people' | 'sprites' | 'attention' | 'content' | 'relay' | 'audit';
export type Workspace = 'overview' | 'operations' | 'configuration' | 'relationships' | 'advanced';
export const NAV: Array<{ id: Section; label: string; description: string; workspace: Workspace; icon: typeof Activity }> = [
  { id: 'overview', label: '生命总览', description: '状态、模型用量和关键运行指标', workspace: 'overview', icon: HeartPulse },
  { id: 'usage', label: '运行分析', description: 'Token、工具、技能与自主执行结果', workspace: 'overview', icon: BarChart3 },
  { id: 'runtime', label: '运行中心', description: '任务、触发器、运行账本与维护', workspace: 'operations', icon: Activity },
  { id: 'memory', label: '记忆中心', description: '短期上下文、长期召回与并行思考记录', workspace: 'operations', icon: Database },
  { id: 'audit', label: '诊断与审计', description: '事件循环健康与管理员操作记录', workspace: 'operations', icon: ShieldCheck },
  { id: 'models', label: '模型编排', description: '主线模型、摘要与失败降级链', workspace: 'configuration', icon: Brain },
  { id: 'settings', label: '运行设置', description: '连接、记忆与循环参数', workspace: 'configuration', icon: Settings2 },
  { id: 'identity', label: '身份档案', description: '主线与精灵的姓名、人格和提示词', workspace: 'relationships', icon: Fingerprint },
  { id: 'sprites', label: '精灵', description: '持久化精灵、直聊与独立记忆', workspace: 'relationships', icon: Bot },
  { id: 'people', label: '通信录', description: '人物与跨信道身份', workspace: 'relationships', icon: Users },
  { id: 'attention', label: 'IM 网络与好友', description: '节点、托管房间、中继队列与注意力策略', workspace: 'relationships', icon: Network },
  { id: 'content', label: '能力内容', description: 'Skill、Palace 与潜意识模式', workspace: 'advanced', icon: FileCog },
  { id: 'relay', label: '远程访问', description: '安全连接自托管 Relay 或 Cloudflare Tunnel', workspace: 'advanced', icon: CloudUpload },
];
export const WORKSPACES: Array<{ id: Workspace; label: string; mobileLabel: string; description: string; icon: typeof Activity; sections: Section[] }> = [
  { id: 'overview', label: '观测', mobileLabel: '总览', description: '状态、用量和关键指标', icon: HeartPulse, sections: ['overview', 'usage'] },
  { id: 'operations', label: '运维', mobileLabel: '运维', description: '任务、记忆与运行诊断', icon: Activity, sections: ['runtime', 'memory', 'audit'] },
  { id: 'configuration', label: '配置', mobileLabel: '配置', description: '模型连接与运行参数', icon: SlidersHorizontal, sections: ['models', 'settings'] },
  { id: 'relationships', label: '关系', mobileLabel: '人物', description: '身份、精灵与群聊信道', icon: Users, sections: ['identity', 'sprites', 'people', 'attention'] },
  { id: 'advanced', label: '扩展', mobileLabel: '高级', description: '能力与远程接入', icon: Sparkles, sections: ['content', 'relay'] },
];
export const DEFAULT_SECTION_BY_WORKSPACE: Record<Workspace, Section> = {
  overview: 'overview',
  operations: 'runtime',
  configuration: 'models',
  relationships: 'identity',
  advanced: 'content',
};

export function sectionFromLocation(location = window.location.href): Section {
  const requested = new URL(location).searchParams.get('section');
  return NAV.some(item => item.id === requested) ? requested as Section : 'overview';
}

export function workspaceForSection(section: Section) {
  const navItem = NAV.find(item => item.id === section) || NAV[0];
  return WORKSPACES.find(workspace => workspace.id === navItem.workspace) || WORKSPACES[0];
}

export function sectionHref(next: Section, location = window.location.href) {
  const url = new URL(location);
  const current = sectionFromLocation(location);
  if (next === 'overview') url.searchParams.delete('section');
  else url.searchParams.set('section', next);
  if (next !== 'settings' || current !== 'settings') {
    url.searchParams.delete('group');
    url.searchParams.delete('source');
  }
  if (next !== 'runtime' || current !== 'runtime') {
    url.searchParams.delete('runtime_tab');
    url.searchParams.delete('log_start');
    url.searchParams.delete('log_end');
    url.searchParams.delete('log_type');
    url.searchParams.delete('log_seq');
    url.searchParams.delete('log_q');
    url.searchParams.delete('log_seq_start');
    url.searchParams.delete('log_seq_end');
    url.searchParams.delete('log_cursor');
  }
  if (next === 'runtime' && url.searchParams.get('runtime_tab') === 'maintenance') {
    url.searchParams.delete('runtime_tab');
  }
  if (next !== 'memory' || current !== 'memory') {
    url.searchParams.delete('memory_tab');
    url.searchParams.delete('thought_scope');
    url.searchParams.delete('bubble_id');
  }
  if (next !== 'usage') {
    const rawSubject = url.searchParams.get('subject') || '';
    if (rawSubject === 'all' || rawSubject === 'main') {
      url.searchParams.delete('subject');
    }
  }
  if (next !== 'attention') {
    url.searchParams.delete('attention_tab');
    url.searchParams.delete('attention_owner');
    url.searchParams.delete('attention_room');
  }
  url.hash = '';
  return `${url.pathname}${url.search}${url.hash}`;
}

export function modelPricingHref(location = window.location.href) {
  const url = new URL(location);
  url.searchParams.set('section', 'settings');
  url.searchParams.set('group', 'llm');
  url.searchParams.delete('source');
  url.hash = 'model-pricing';
  return `${url.pathname}${url.search}${url.hash}`;
}
