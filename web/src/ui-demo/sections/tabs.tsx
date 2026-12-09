import { useState } from 'react';
import { SegmentedControl, SegmentedTabPanel, SegmentedTabs } from '@coworker/ui/primitives';
import { useText } from '../text';
import { Demo, Row } from '../ui';

export function TabsSection() {
  const text = useText();
  const [mode, setMode] = useState<'overview' | 'detail'>('overview');
  const [pill, setPill] = useState<'write' | 'preview'>('write');
  const [frequency, setFrequency] = useState<'auto' | 'daily' | 'hourly'>('auto');
  return (
    <>
      <Demo
        title={['SegmentedControl', 'SegmentedControl']}
        caption={['同一组有限选项用原生单选按钮表达，支持描述文字与禁用项。', 'Finite options in one group use native radios, with descriptions and disabled entries.']}
      >
        <Row>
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
          <SegmentedControl
            label={text('视图密度')}
            value="compact"
            onChange={() => {}}
            options={[
              { value: 'compact', label: text('紧凑', 'Compact') },
              { value: 'cozy', label: text('舒适', 'Cozy') },
            ]}
          />
        </Row>
      </Demo>
      <Demo
        title={['SegmentedTabs 默认外观', 'SegmentedTabs default appearance']}
        caption={['标签关联面板，方向键、Home、End 可用；默认在焦点移动时自动激活。', 'Tabs associate panels with arrow, Home and End keys; automatic activation follows focus by default.']}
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
            <p className="demo-caption">{text('总览面板内容。', 'Overview panel content.')}</p>
          </SegmentedTabPanel>
          <SegmentedTabPanel tabsId="demo-tabs" value="detail" active={mode === 'detail'} focusable>
            <p className="demo-caption">{text('明细面板内容（面板可聚焦）。', 'Detail panel content (focusable panel).')}</p>
          </SegmentedTabPanel>
        </Row>
      </Demo>
      <Demo
        title={['调用方接管外观', 'Caller-owned appearance']}
        caption={[
          '传入 className 后组件不再附加默认容器样式，页面用 .demo-pill-tabs 定义胶囊外观，选中态挂在 active 类上。',
          "Passing a className drops the default container styles; the page defines the pill look in .demo-pill-tabs and the selected state uses the active class.",
        ]}
      >
        <SegmentedTabs
          tabsId="demo-pill-tabs"
          className="demo-pill-tabs"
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
    </>
  );
}
