import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SchemaForm, type SchemaFormLabels } from '../src/patterns/SchemaForm.js'

const labels: SchemaFormLabels = {
  hotReload: '热更新生效',
  appliesNow: '立即生效',
  restartBadge: '需重启',
  restartRequired: '修改后需安全重启',
  partialHotReload: '部分修改立即生效',
  showSecret: '显示',
  hideSecret: '隐藏',
  clearSecret: '清除',
  secretConfigured: (last4) => `已配置 ${last4}`,
  secretUnset: '未配置',
  secretKeepPlaceholder: (last4) => `保持 ${last4}`,
  addListItem: '添加',
  removeListItem: (value) => `移除 ${value}`,
  emptyList: '',
  invalidJson: 'JSON 无效',
  enabled: '已开启',
  disabled: '已关闭',
}

function renderCard(hotReloads: readonly (boolean | undefined)[]) {
  return renderToStaticMarkup(
    createElement(SchemaForm, {
      cards: [
        {
          id: 'c1',
          titleKey: 'card.title',
          fields: hotReloads.map((hotReload, index) => ({
            key: `f${index}`,
            type: 'integer' as const,
            labelKey: `field.${index}`,
            ...(hotReload === undefined ? {} : { hotReload }),
            defaultValue: 10,
          })),
        },
      ],
      values: Object.fromEntries(hotReloads.map((_, index) => [`f${index}`, 10])),
      onChange: () => undefined,
      resolveText: (key) => key,
      labels,
    }),
  )
}

describe('SchemaForm apply-mode badges', () => {
  it('keeps uniform cards clean with only the card-level badge', () => {
    const allHot = renderCard([true, true])
    expect(allHot).toContain('热更新生效')
    expect(allHot).not.toContain('>立即生效</span>')
    expect(allHot).not.toContain('>需重启</span>')
    expect(allHot).toContain('10')

    const allCold = renderCard([false, false])
    expect(allCold).toContain('修改后需安全重启')
    expect(allCold).not.toContain('>需重启</span>')
  })

  it('labels every field when a card mixes immediate and restart-required changes', () => {
    const html = renderCard([true, false, undefined])
    expect(html).toContain('部分修改立即生效')
    expect(html).toContain('>立即生效</span>')
    expect(html).toContain('>需重启</span>')
    // Third field (undefined hotReload) defaults to false -> restart badge too.
    expect(html.match(/>立即生效<\/span>/g)).toHaveLength(1)
    expect(html.match(/>需重启<\/span>/g)).toHaveLength(2)
  })
})

describe('effectBadgesForKeys helper', () => {
  it('returns badges only for mixed sets', async () => {
    const { effectBadgesForKeys } = await import('../src/patterns/effectBadges.js')
    const isHot = (k: string) => k === 'a'
    const mixed = effectBadgesForKeys(['a', 'b'], isHot)
    expect(mixed('a')).toBe('hot')
    expect(mixed('b')).toBe('restart')
    expect(effectBadgesForKeys(['a'], isHot)('a')).toBeUndefined()
    expect(effectBadgesForKeys(['b'], isHot)('b')).toBeUndefined()
    expect(effectBadgesForKeys([], isHot)('a')).toBeUndefined()
  })
})

describe('formatDefaultValue', () => {
  it('formats booleans, localized choices, and blank strings without rendering empty lists', async () => {
    const { formatDefaultValue } = await import('../src/patterns/defaultValue.js')
    const labels = { enabled: '已开启', disabled: '已关闭', empty: '（留空）' }
    expect(formatDefaultValue({ value: true, labels })).toBe('已开启')
    expect(formatDefaultValue({ value: false, labels })).toBe('已关闭')
    expect(
      formatDefaultValue({
        value: 'admin',
        choices: [{ value: 'admin', label: '管理员' }],
        labels,
      }),
    ).toBe('管理员')
    expect(formatDefaultValue({ value: '', labels })).toBe('（留空）')
    expect(formatDefaultValue({ value: [], labels })).toBeUndefined()
  })
})
