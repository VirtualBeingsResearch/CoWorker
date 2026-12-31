import { dc } from '../demoStyles'
import { useState } from 'react'
import {
  SegmentedControl,
  SegmentedTabPanel,
  SegmentedTabs,
  TabPanel,
  Tabs,
} from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function TabsSection() {
  const text = useText()
  const [mode, setMode] = useState<'overview' | 'detail'>('overview')
  const [pill, setPill] = useState<'write' | 'preview'>('write')
  const [frequency, setFrequency] = useState<'auto' | 'daily' | 'hourly'>('auto')
  const [underline, setUnderline] = useState<'logs' | 'usage'>('logs')
  return (
    <>
      <Demo
        title={['SegmentedControl', 'SegmentedControl']}
        caption={[
          '同一组有限选项用原生单选按钮表达，支持描述文字与禁用项。',
          'Finite options in one group use native radios, with descriptions and disabled entries.',
        ]}
      >
        <Row>
          <div className={dc('demo-labeled-sample')}>
            <SegmentedControl
              label={text('同步频率')}
              value={frequency}
              onChange={setFrequency}
              options={[
                { value: 'auto', label: text('自动', 'Auto') },
                { value: 'daily', label: text('每天', 'Daily') },
                { value: 'hourly', label: text('每小时', 'Hourly'), disabled: true },
              ]}
            />
            <p className={dc('demo-caption')}>{text('同步频率', 'Sync frequency')}</p>
          </div>
          <div className={dc('demo-labeled-sample')}>
            <SegmentedControl
              label={text('视图密度')}
              value="compact"
              onChange={() => {}}
              options={[
                { value: 'compact', label: text('紧凑', 'Compact') },
                { value: 'cozy', label: text('舒适', 'Cozy') },
              ]}
            />
            <p className={dc('demo-caption')}>{text('视图密度', 'View density')}</p>
          </div>
        </Row>
      </Demo>
      <Demo
        title={['SegmentedTabs 默认外观', 'SegmentedTabs default appearance']}
        caption={[
          '标签关联面板，方向键、Home、End 可用；默认在焦点移动时自动激活。',
          'Tabs associate panels with arrow, Home and End keys; automatic activation follows focus by default.',
        ]}
      >
        <Row>
          <SegmentedTabs
            tabsId="demo-tabs"
            label={text('示例面板')}
            value={mode}
            onChange={setMode}
            options={[
              { value: 'overview', label: text('总览', 'Overview') },
              { value: 'detail', label: text('明细', 'Detail') },
            ]}
          />
          <SegmentedTabPanel tabsId="demo-tabs" value="overview" active={mode === 'overview'}>
            <p className={dc('demo-caption')}>
              {text('总览面板内容。', 'Overview panel content.')}
            </p>
          </SegmentedTabPanel>
          <SegmentedTabPanel tabsId="demo-tabs" value="detail" active={mode === 'detail'} focusable>
            <p className={dc('demo-caption')}>
              {text('明细面板内容（面板可聚焦）。', 'Detail panel content (focusable panel).')}
            </p>
          </SegmentedTabPanel>
        </Row>
      </Demo>
      <Demo
        title={['调用方接管外观', 'Caller-owned appearance']}
        caption={[
          '传入 className 会与默认样式叠加，但默认值都是零特异性，页面 CSS 原样书写即可覆盖；选中项还带 active 类供页面使用。',
          'A className merges with the defaults, which are zero-specificity: plain page CSS overrides them, and the selected tab also carries an active class.',
        ]}
      >
        <SegmentedTabs
          tabsId="demo-pill-tabs"
          className={dc('demo-pill-tabs')}
          label={text('模板模式')}
          value={pill}
          onChange={setPill}
          activation="manual"
          options={[
            { value: 'write', label: text('编辑', 'Edit') },
            { value: 'preview', label: text('预览', 'Preview') },
          ]}
        />
      </Demo>
      <Demo
        title={['Tabs / TabPanel', 'Tabs / TabPanel']}
        caption={[
          '下划线标签页与 SegmentedTabs 共享同一套键盘交互；TabPanel 保持面板 ID 稳定。',
          'Underline tabs share the SegmentedTabs keyboard model; TabPanel keeps stable panel ids.',
        ]}
        flow="col"
      >
        <Tabs
          tabsId="demo-underline-tabs"
          label={text('用量视图')}
          value={underline}
          onChange={setUnderline}
          options={[
            { value: 'logs', label: text('调用日志', 'Call logs'), count: 12 },
            { value: 'usage', label: text('用量统计', 'Usage'), disabled: false },
          ]}
        />
        <TabPanel tabsId="demo-underline-tabs" value="logs" active={underline === 'logs'}>
          <p className={dc('demo-caption')}>{text('调用日志内容', 'Call log content')}</p>
        </TabPanel>
        <TabPanel tabsId="demo-underline-tabs" value="usage" active={underline === 'usage'}>
          <p className={dc('demo-caption')}>{text('用量统计内容', 'Usage content')}</p>
        </TabPanel>
      </Demo>
    </>
  )
}
