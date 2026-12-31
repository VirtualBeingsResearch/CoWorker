import { dc } from './demoStyles'
import { DEMO_GROUPS, DEMO_SECTIONS } from './sections'
import { SegmentedControl, Select } from '@coworker/ui/primitives'
import { DemoSection } from './ui'
import {
  usePreferences,
  type DemoHost,
  type DemoScheme,
  type DemoTheme,
  type DemoWidth,
} from './preferences'
import { useText } from './text'

export function DemoApp() {
  const text = useText()
  const preferences = usePreferences()
  return (
    <div className={dc('demo-shell')}>
      <nav className={dc('demo-sidebar')} aria-label={text('组件目录')}>
        <h1 className={dc('demo-sidebar-title')}>
          {text('共享组件演示站', 'Shared component showcase')}
        </h1>
        <p className={dc('demo-sidebar-note')}>
          {text(
            '覆盖 @coworker/ui 全部导出，供修正与优化时检视。',
            'Covers every @coworker/ui export for inspection while polishing.',
          )}
        </p>
        {DEMO_GROUPS.map((group) => {
          const sections = DEMO_SECTIONS.filter((section) => section.group === group.id)
          if (!sections.length) return null
          return (
            <div key={group.id} className={dc('demo-nav-group')}>
              <p className={dc('demo-nav-group-title')}>{text(group.title[0], group.title[1])}</p>
              {sections.map((section) => (
                <a key={section.id} className={dc('demo-nav-link')} href={`#${section.id}`}>
                  {text(section.title[0], section.title[1])}
                </a>
              ))}
            </div>
          )
        })}
      </nav>
      <main className={dc('demo-main')}>
        <div className={dc('demo-toolbar')}>
          <div className={dc('demo-toolbar-group')}>
            <span className={dc('demo-toolbar-label')}>{text('主题', 'Theme')}</span>
            <SegmentedControl<DemoTheme>
              label={text('预览主题')}
              value={preferences.theme}
              onChange={preferences.setTheme}
              options={[
                { value: 'web', label: text('Web', 'Web') },
                { value: 'dsh', label: text('DSH', 'DSH') },
              ]}
            />
          </div>
          <div className={dc('demo-toolbar-group')}>
            <span className={dc('demo-toolbar-label')}>{text('外观', 'Appearance')}</span>
            <SegmentedControl<DemoScheme>
              label={text('外观偏好')}
              value={preferences.scheme}
              onChange={preferences.setScheme}
              options={[
                { value: 'system', label: text('跟随系统', 'System') },
                { value: 'light', label: text('浅色', 'Light') },
                { value: 'dark', label: text('深色', 'Dark') },
              ]}
            />
          </div>
          {preferences.theme === 'dsh' && (
            <div className={dc('demo-toolbar-group')}>
              <span className={dc('demo-toolbar-label')}>{text('宿主 Token', 'Host tokens')}</span>
              <SegmentedControl<DemoHost>
                label={text('宿主配色来源')}
                value={preferences.host}
                onChange={preferences.setHost}
                options={[
                  { value: 'custom', label: text('宿主 Token', 'Host tokens') },
                  { value: 'system', label: text('系统回退', 'System fallback') },
                ]}
              />
            </div>
          )}
          <div className={dc('demo-toolbar-group')}>
            <span className={dc('demo-toolbar-label')}>{text('语言', 'Language')}</span>
            <SegmentedControl<'zh' | 'en'>
              label={text('演示语言')}
              value={preferences.lang}
              onChange={preferences.setLang}
              options={[
                { value: 'zh', label: text('中文', '中文') },
                { value: 'en', label: text('EN', 'EN') },
              ]}
            />
          </div>
          <div className={dc('demo-toolbar-group')}>
            <span className={dc('demo-toolbar-label')}>{text('画布', 'Canvas')}</span>
            <Select
              aria-label={text('画布宽度')}
              value={preferences.width}
              onChange={(value) => preferences.setWidth(value as DemoWidth)}
              options={[
                { value: 'full', label: text('全宽', 'Full') },
                { value: 'page', label: text('页面宽', 'Page') },
                { value: 'narrow', label: text('窄幅', 'Narrow') },
              ]}
            />
          </div>
        </div>
        <div
          className={dc(
            `demo-content ${preferences.width === 'page' ? 'demo-width-page' : preferences.width === 'narrow' ? 'demo-width-narrow' : ''}`,
          )}
        >
          {DEMO_SECTIONS.map((section) => (
            <DemoSection key={section.id} id={section.id} title={section.title} note={section.note}>
              <section.Component />
            </DemoSection>
          ))}
        </div>
      </main>
    </div>
  )
}
