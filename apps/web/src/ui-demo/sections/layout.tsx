import { dc } from '../demoStyles'
import { useState } from 'react'
import { KeyValueList, MasterDetailLayout, MasterDetailPane } from '@coworker/ui/patterns'
import { useText } from '../text'
import { Demo } from '../ui'

export function LayoutSection() {
  const text = useText()
  const [selected, setSelected] = useState('ava')
  const people = [
    {
      id: 'ava',
      name: 'Ava',
      role: text('长期协作者', 'Long-term collaborator'),
      channel: text('网页', 'Web'),
    },
    {
      id: 'min',
      name: 'Min',
      role: text('项目干系人', 'Project stakeholder'),
      channel: text('DSH', 'DSH'),
    },
    { id: 'sol', name: 'Sol', role: text('新人物', 'New person'), channel: text('邮件', 'Mail') },
  ]
  const person = people.find((entry) => entry.id === selected) ?? people[0]
  return (
    <Demo
      title={['MasterDetailLayout', 'MasterDetailLayout']}
      caption={[
        '双栏网格与可收缩列由组件提供；断点、滚动与窄屏返回由页面决定。',
        'The two-pane grid and collapsible track come from the component; breakpoints, scrolling and narrow-screen returns stay with the page.',
      ]}
      flow="col"
    >
      <MasterDetailLayout as="section" className={dc('demo-master-detail')}>
        <MasterDetailPane as="aside" className={dc('demo-master-list')}>
          {people.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={dc(entry.id === selected ? 'demo-master-row active' : 'demo-master-row')}
              aria-pressed={entry.id === selected}
              onClick={() => setSelected(entry.id)}
            >
              {entry.name}
            </button>
          ))}
        </MasterDetailPane>
        <MasterDetailPane className={dc('demo-detail-body')}>
          <KeyValueList
            layout="inline"
            entries={[
              { id: 'name', term: text('名称', 'Name'), value: person.name },
              { id: 'role', term: text('角色', 'Role'), value: person.role },
              { id: 'channel', term: text('常用通道', 'Preferred channel'), value: person.channel },
            ]}
          />
        </MasterDetailPane>
      </MasterDetailLayout>
    </Demo>
  )
}
