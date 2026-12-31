import { dc } from '../demoStyles'
import { Bot, Database, Hammer, Timer } from 'lucide-react'
import { DataList, KeyValueList, MetricCard, StatGrid } from '@coworker/ui/patterns'
import { useText } from '../text'
import { Demo } from '../ui'

export function DataSection() {
  const text = useText()
  return (
    <>
      <Demo
        title={['StatGrid 与 MetricCard', 'StatGrid and MetricCard']}
        caption={[
          '指标卡可带图标与备注；href 版本渲染为链接。',
          'Metric cards take an icon and a note; the href variant renders as a link.',
        ]}
      >
        <StatGrid>
          <MetricCard
            icon={<Database size={15} aria-hidden="true" />}
            label={text('总令牌', 'Total tokens')}
            value="12.4k"
            note={text('输入 8.1k / 输出 4.3k', 'input 8.1k / output 4.3k')}
          />
          <MetricCard
            icon={<Bot size={15} aria-hidden="true" />}
            label={text('大模型请求', 'Model requests')}
            value="42"
          />
          <MetricCard
            icon={<Hammer size={15} aria-hidden="true" />}
            label={text('工具调用', 'Tool calls')}
            value="17"
          />
          <MetricCard
            icon={<Timer size={15} aria-hidden="true" />}
            label={text('平均思考', 'Avg. thinking')}
            value="6.2s"
            note={text('18 轮推理', '18 reasoning turns')}
          />
        </StatGrid>
      </Demo>
      <Demo
        title={['KeyValueList 行内对齐', 'KeyValueList inline']}
        caption={[
          '键与值两列对齐，适合紧凑的属性清单。',
          'Terms and values align in two columns; a compact property sheet.',
        ]}
      >
        <KeyValueList
          layout="inline"
          entries={[
            { id: 'host', term: text('宿主', 'Host'), value: 'dsh-0.2.2' },
            { id: 'relay', term: text('中继', 'Relay'), value: 'wss://relay.example' },
            { id: 'latency', term: text('往返延迟', 'Round trip'), value: '38ms' },
          ]}
        />
      </Demo>
      <Demo
        title={['KeyValueList 卡片化', 'KeyValueList cards']}
        caption={[
          '每个条目一张卡片，适合展示较长的值（如模型 ID）。',
          'One card per entry; suited to longer values such as model IDs.',
        ]}
      >
        <KeyValueList
          layout="cards"
          entries={[
            {
              id: 'model',
              term: text('当前模型', 'Current model'),
              value: 'demo-model-large',
              valueTitle: 'demo-model-large',
            },
            { id: 'ctx', term: text('上下文窗口', 'Context window'), value: '128k' },
          ]}
        />
      </Demo>
      <Demo
        title={['DataList', 'DataList']}
        caption={[
          '具名原生列表；条目 ID 保持稳定，行内容由调用方决定。',
          'A named native list; entry IDs stay stable and the caller decides the row content.',
        ]}
      >
        <DataList
          aria-label={text('人物目录')}
          items={[
            { id: 'p1', name: 'Ava', detail: text('昨天 3 条消息', '3 messages yesterday') },
            { id: 'p2', name: 'Min', detail: text('上周活跃', 'Active last week') },
            { id: 'p3', name: 'Sol', detail: text('新人物', 'New person') },
          ]}
          itemKey={(person) => person.id}
          renderItem={(person) => (
            <div className={dc('demo-person-row')}>
              <strong>{person.name}</strong>
              <span className={dc('demo-caption')}>{person.detail}</span>
            </div>
          )}
        />
      </Demo>
    </>
  )
}
