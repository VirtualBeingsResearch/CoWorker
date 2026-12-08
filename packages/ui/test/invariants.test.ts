import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'

const repo = new URL('../../../', import.meta.url)
const ui = 'packages/ui/src/'
const plugin = 'packages/dsh-plugin/src/client/'
const web = 'web/src/'

function read(file: string) {
  return readFileSync(new URL(file, repo), 'utf8')
}

function files(directory: string) {
  return readdirSync(new URL(directory, repo), { recursive: true, encoding: 'utf8' }).map(
    (name) => directory + name.replaceAll('\\', '/'),
  )
}

const uiFiles = files(ui)
const componentCss = uiFiles.filter((file) => file.endsWith('.module.css'))
const pluginModules = files(plugin).filter((file) => file.endsWith('.module.css'))
const webCss = files(web).filter((file) => file.endsWith('.css'))
const guardedCss = [...componentCss, ...pluginModules, ...webCss]

type Block = { head: string; context: string[]; declarations: [string, string][] }

// Only delimiters outside a string, comment, function, or attribute selector affect blocks.
function blocks(source: string) {
  const result: Block[] = []
  const stack: Block[] = []
  const css = source.replace(
    /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g,
    (token) => (token.startsWith('/*') ? ' ' : token),
  )
  let start = 0
  let depth = 0
  for (const token of css.matchAll(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{};]/g,
  )) {
    const [mark] = token
    if (mark === '(' || mark === '[') depth++
    if (mark === ')' || mark === ']') depth--
    if (depth || !/[{};]/.test(mark) || mark.length !== 1) continue
    const text = css.slice(start, token.index).trim()
    start = token.index + 1
    if (mark === '{') {
      const block = { head: text, context: stack.map(({ head }) => head), declarations: [] }
      result.push(block)
      stack.push(block)
    } else {
      const colon = text.indexOf(':')
      if (colon !== -1) {
        stack.at(-1)?.declarations.push([
          text.slice(0, colon).trim(),
          text
            .slice(colon + 1)
            .trim()
            .replace(/\s*!important$/i, ''),
        ])
      }
      if (mark === '}') stack.pop()
    }
  }
  return result
}

const allowedRadiusPart =
  /^(?:0|inherit|(?:50|100)%|999px|calc\(.+\)|var\(--cw-radius-(?:xs|sm|md|lg|xl|panel)\))$/
const colorLiteral = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i
const themeSelector = /\[data-cw-(?:theme|color)[\s=\]]|prefers-color-scheme/i
const neutralBorder = /--(?:cw-alias-(?:card-)?border|admin-line|border)\b/

function excessWeight(property: string, value: string) {
  const explicit =
    property === 'font-weight'
      ? value
      : /(?:^|\s)(\d+(?:\.\d+)?|bold(?:er)?)(?=\s)/.exec(value)?.[1]
  return explicit !== undefined && (Number(explicit) > 500 || /^bold/.test(explicit))
}

function violations(file: string, source: string) {
  const issues: string[] = []
  for (const { head, context, declarations } of blocks(source)) {
    const location = [file, ...context, head].join(' > ')
    const issue = (rule: string, detail = '') => issues.push(`${rule}: ${location}${detail}`)
    if (themeSelector.test(head)) issue('color')
    if (
      /:hover\b/.test(head) &&
      !context.some((ancestor) =>
        /^@media\s*\(hover:\s*hover\)(?:\s+and\s+[^,]+)?$/i.test(ancestor),
      )
    )
      issue('hover')
    for (const [property, value] of declarations) {
      const detail = ` > ${property}: ${value}`
      if (colorLiteral.test(value.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '')))
        issue('color', detail)
      if (/^border(?:-[\w-]+)?-radius$/.test(property)) {
        const parts = value.match(/(?:calc|var)\([^)]*\)|[^\s/]+/g) ?? []
        if (!parts.length || parts.some((part) => !allowedRadiusPart.test(part)))
          issue('radius', detail)
        if (
          parts.some((part) => /^(?:50%|100%|999px)$/.test(part)) &&
          !declarations.some(([key, shape]) => key === 'corner-shape' && shape === 'round')
        )
          issue('round', detail)
      }
      if (
        /^border(?:-[\w-]+)?$/.test(property) &&
        /\bsolid\b/.test(value) &&
        neutralBorder.test(value) &&
        !value.includes('var(--cw-hairline-width)')
      )
        issue('hairline', detail)
      if (
        property === 'box-shadow' &&
        /var\(--cw-elevation-/.test(value) &&
        !declarations.some(([key, width]) => key === 'border' && width === '0')
      )
        issue('elevation', detail)
      if (/^font(?:-weight)?$/.test(property) && excessWeight(property, value))
        issue('weight', detail)
    }
  }
  return issues
}

// Every exception authorizes one declaration at an exact source location and value.
const exceptions = [
  // Web palette and fixed data/art colors, read through custom properties by consumers.
  ...[
    '--peach: light-dark(#8c472e, #f7b596)',
    '--lavender: light-dark(#6947a5, #d3bcff)',
    '--sky: light-dark(#17628f, #99d0ff)',
    '--lime: light-dark(#296233, #a6dbac)',
    '--on-lime: light-dark(#ffffff, #17341e)',
    '--amber: light-dark(#78580d, #f0cf84)',
    '--teal: light-dark(#176659, #97ded0)',
    '--web-chart-violet: #8c7ed0',
    '--web-chart-teal: #5a8f84',
    '--web-chart-green: #80a94d',
    '--web-chart-peach: #cb866d',
    '--web-chart-unknown: #a8b0ae',
    '--web-id-foil: linear-gradient(115deg, transparent 5%, oklch(80% 0.20 320 / 0.11) 18%, oklch(82% 0.16 200 / 0.09) 34%, oklch(80% 0.18 100 / 0.10) 50%, oklch(78% 0.22 28 / 0.09) 66%, oklch(80% 0.18 260 / 0.11) 82%, transparent 95%)',
    '--web-shadow-ink: #000',
    '--web-qr-paper: #fff',
    '--web-qr-edge: #f4f7f5',
  ].map((declaration) => `color: ${web}styles.css > :root > ${declaration}`),
  // CSS @property initial values must be computationally independent of tokens.
  `color: ${web}styles.css > @property --active-color > initial-value: oklch(76% 0.14 28)`,
  // Thick accent rails encode hierarchy or severity even when their fallback is neutral.
  `hairline: ${web}styles.css > .sk-row > border-left: 3px solid var(--sk-accent, var(--border))`,
  `hairline: ${web}styles.css > .msg.ai.bubble-reply > border-left: 3px solid color-mix(in oklch, var(--tool-bubble) 72%, var(--border))`,
  `hairline: ${web}admin/styles/memory-and-logs.css > .tree-node-detail > p > border-left: 2px solid color-mix(in oklch, var(--admin-vital) 42%, var(--admin-line))`,
  `hairline: ${web}admin/styles/runtime.css > .bubble-record.child > border-left: 2px solid color-mix(in oklch, var(--admin-sky) 42%, var(--admin-line))`,
  `hairline: ${web}admin/styles/usage-analytics.css > .usage-attention article > border-left: 3px solid var(--admin-line)`,
  // Decorative asymmetry in the animated orbit and watermark artwork.
  ...[
    ['access.css', '.login-sigil i', '44% 56% 58% 42%'],
    ['access.css', '@keyframes admin-orbit > to', '56% 44% 39% 61%'],
    ['access.css', '.bootstrap-rail::after', '45% 55% 52% 48%'],
    ['access.css', '.restart-orbit i', '45% 55%'],
    ['memory-and-logs.css', '.short-watermark::after', '45% 55% 51% 49%'],
    ['memory-and-logs.css', '.memory-search-stage::after', '44% 56% 48% 52%'],
    ['memory-and-logs.css', '.memory-search-mark i', '44% 56% 53% 47%'],
    ['overview.css', '.overview-first-cycle-mark i', '46% 54%'],
    // Preserve the shape of miniature chart swatches and stacked bars.
    ['usage-analytics.css', '.usage-quality-legend i', '2px'],
    ['usage-analytics.css', '.usage-trend-legend i', '2px'],
    ['usage-analytics.css', '.usage-trend-stack', '4px 4px 2px 2px'],
  ].map(
    ([file, selector, value]) =>
      `radius: ${web}admin/styles/${file} > ${selector} > border-radius: ${value}`,
  ),
]

function resolveExceptions(issues: string[], allowed: string[]) {
  const unused = [...allowed]
  const unexpected = issues.filter((issue) => {
    const index = unused.indexOf(issue)
    if (index < 0) return true
    unused.splice(index, 1)
    return false
  })
  return { unexpected, unused }
}

it('discovers Web stylesheets beyond the shared controls', () => {
  expect(webCss).toEqual(
    expect.arrayContaining([
      `${web}styles.css`,
      `${web}admin/attention/attention.css`,
      `${web}admin/styles/usage-analytics.css`,
    ]),
  )
  expect(componentCss.length).toBeGreaterThan(0)
  expect(pluginModules.length).toBeGreaterThan(0)
})

it('enforces page and component styles and uses each exception exactly once', () => {
  expect(new Set(exceptions).size).toBe(exceptions.length)
  const issues = guardedCss.flatMap((file) => violations(file, read(file)))
  const { unexpected, unused } = resolveExceptions(issues, exceptions)
  expect({ unexpected, unused }).toEqual({ unexpected: [], unused: [] })
})

it('allows tokenized declarations, gated hover, and a compound radius', () => {
  expect(
    violations(
      'sample.css',
      `
    @import './base.css';
    .panel { background: color-mix(in oklch, var(--cw-alias-bg) 90%, transparent); border: 0; box-shadow: var(--cw-elevation-overlay); }
    .tag { border: var(--cw-hairline-width) solid var(--admin-line); border-radius: var(--cw-radius-md) 0 999px 0; corner-shape: round; font: italic 500 12px sans-serif; }
    @media (width < 600px) { @media (hover: hover) { .tag:hover { color: var(--cw-alias-text) } } }
  `,
    ),
  ).toEqual([])
})

it('rejects literals, off-scale declarations, touch hover, and excessive shorthand weights', () => {
  expect(
    violations(
      'sample.css',
      `
    [data-cw-color='dark'] { color: #abc; }
    .tag { border-top-left-radius: 7px; border-radius: 999px; border: 1px solid var(--admin-line); box-shadow: var(--cw-elevation-overlay); font: italic 650 12px sans-serif; font-weight: bold; }
    @media (hover: hover), (pointer: coarse) { .tag:hover { color: rgb(0 0 0) } }
  `,
    ).map((issue) => issue.split(':')[0]),
  ).toEqual([
    'color',
    'color',
    'radius',
    'round',
    'hairline',
    'elevation',
    'weight',
    'weight',
    'hover',
    'color',
  ])
})

it('binds exceptions to the exact selector, property, value, context, and occurrence', () => {
  const file = `${web}admin/styles/usage-analytics.css`
  const rule = '.usage-trend-stack { border-radius: 4px 4px 2px 2px; }'
  const allowed = exceptions.filter((entry) => entry.includes(' > .usage-trend-stack > '))
  expect(allowed).toHaveLength(1)
  expect(resolveExceptions(violations(file, rule), allowed)).toEqual({ unexpected: [], unused: [] })
  expect(resolveExceptions(violations(file, rule + rule), allowed).unexpected).toHaveLength(1)
  for (const changed of [
    rule.replace('.usage-trend-stack', '.another-stack'),
    rule.replace('border-radius', 'border-end-start-radius'),
    rule.replace('2px 2px', '3px 3px'),
    `@media (width < 600px) { ${rule} }`,
  ]) {
    const result = resolveExceptions(violations(file, changed), allowed)
    expect(result.unexpected).toHaveLength(1)
    expect(result.unused).toEqual(allowed)
  }
})

it('defines the same semantic aliases for standalone Web and the DSH slot', () => {
  const names = (css: string) =>
    [...css.matchAll(/(--cw-alias-[\w-]+)\s*:/g)].map((match) => match[1]).sort()
  const theme = read(`${ui}styles/web.css`)
  expect(names(theme)).toEqual(names(read(`${ui}styles/dsh-host.css`)))
  const [, dark = ''] = theme.split("[data-cw-color='dark']")
  const palettes = [...theme.matchAll(/--cw-alias-[\w-]+:\s*var\((--cw-palette-[\w-]+)\)/g)]
  expect(palettes.length).toBeGreaterThan(0)
  for (const [, token] of palettes) expect(dark).toContain(`${token}:`)
})

it('keeps primitive and hook modules independent of patterns and product code', () => {
  for (const file of uiFiles.filter((name) => /\.[cm]?tsx?$/.test(name))) {
    const source = read(file)
    expect(source, file).not.toMatch(
      /from\s+['"](?:@coworker\/(?!ui\b)|@virtualbeings\/|[^'"]*\/i18n\/)/,
    )
    if (/^(primitives|hooks)\//.test(file.slice(ui.length)))
      expect(source, file).not.toMatch(/from\s+['"][^'"]*patterns\//)
  }
})
