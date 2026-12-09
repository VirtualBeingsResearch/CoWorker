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
const themeSelector = /\[data-cw-(?:theme\s*=|color[\s=\]])|prefers-color-scheme/i
const neutralBorder = /--(?:cw-alias-(?:card-)?border|admin-line|border)\b/

function excessWeight(property: string, value: string) {
  const explicit =
    property === 'font-weight'
      ? value
      : /(?:^|\s)(\d+(?:\.\d+)?|bold(?:er)?)(?=\s)/.exec(value)?.[1]
  return explicit !== undefined && (Number(explicit) > 500 || /^bold/.test(explicit))
}

// Split selector lists and compounds while preserving quoted text, escaped tokens, and function arguments.
function splitSelector(source: string, separator: RegExp) {
  let depth = 0
  let start = 0
  const parts: string[] = []
  for (const { 0: mark, index } of source.matchAll(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\],+>~|\s]/g,
  )) {
    if (mark === '(' || mark === '[') depth++
    else if (mark === ')' || mark === ']') depth--
    else if (!depth && mark.length === 1 && separator.test(mark)) {
      const part = source.slice(start, index).trim()
      if (part) parts.push(part)
      start = index + 1
    }
  }
  const last = source.slice(start).trim()
  if (last) parts.push(last)
  return parts
}

function simpleSelectors(compound: string) {
  const parts: { key: string; argument: string }[] = []
  const tokens = /(?:[.#]?(?:[\w-]|\\.)+|::?[\w-]+|\[|[&*])/gy
  let i = 0
  while (i < compound.length) {
    tokens.lastIndex = i
    const token = tokens.exec(compound)?.[0]
    if (!token) {
      i++
      continue
    }
    i += token.length
    let argument = ''
    if (token === '[' || compound[i] === '(') {
      const start = token === '[' ? i - 1 : i
      let depth = 0
      for (const { 0: mark, index } of compound
        .slice(start)
        .matchAll(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]]/g)) {
        if (mark === '(' || mark === '[') depth++
        else if ((mark === ')' || mark === ']') && --depth === 0) {
          argument = compound.slice(start + 1, start + index)
          i = start + index + 1
          break
        }
      }
    }
    parts.push({ key: token, argument })
  }
  return parts
}

const compounds = (selector: string) => splitSelector(selector, /[+>~|\s]/)
const selectorList = (source: string) => splitSelector(source, /,/)
const bucketedPseudo =
  /^:(?:focus|focus-visible|link|visited|any-link|root|host)$|^::(?:placeholder|file-selector-button|part|slotted|details-content|-webkit-scrollbar-(?:thumb|track|track-piece|button|corner))$/
const selectorArguments = /^:(?:is|where|not|has|host|global|local)$/

function hasKey(compound: string, scoping = false): boolean {
  return simpleSelectors(compound).some(({ key, argument }) => {
    if (/^[.#[]/.test(key)) return true
    if (!scoping && (/^[\w-]/.test(key) || bucketedPseudo.test(key))) return true
    if (!/^:(?:is|where|global|local)$/.test(key)) return false
    const branches = selectorList(argument)
    return (
      !!branches.length &&
      branches.every((branch) => {
        const parts = compounds(branch)
        return scoping ? parts.some((part) => hasKey(part, true)) : hasKey(parts.at(-1) ?? '')
      })
    )
  })
}

function subjectHasCost(compound: string): boolean {
  return simpleSelectors(compound).some(
    ({ key, argument }) =>
      /^:(?:not|empty|has)$/.test(key) ||
      (/^:(?:is|where|global|local)$/.test(key) &&
        selectorList(argument).some((selector) =>
          subjectHasCost(compounds(selector).at(-1) ?? ''),
        )),
  )
}

function hasOutsideSubject(selector: string, inAncestor = false): boolean {
  const parts = compounds(selector)
  return parts.some((part, index) => {
    const ancestor = inAncestor || index < parts.length - 1
    return simpleSelectors(part).some(
      ({ key, argument }) =>
        (key === ':has' && ancestor) ||
        (key !== ':has' &&
          selectorArguments.test(key) &&
          selectorList(argument).some((branch) => hasOutsideSubject(branch, ancestor))),
    )
  })
}

const focusColor = 'var(--cw-focus-ring-color, var(--cw-alias-state-business-primary))'
const focusWidth = 'var(--cw-focus-ring-width)'

function badFocusPaint(property: string, value: string) {
  if (value === 'none' || (property === 'outline' && value === '0')) return false
  const normalized = value.replace(/,\s*/g, ', ').replace(/\s+/g, ' ')
  if (property === 'outline-color') return normalized !== focusColor
  if (property === 'outline-width') return normalized !== focusWidth
  if (property === 'outline') return normalized !== `${focusWidth} solid ${focusColor}`
  if (property === 'box-shadow') {
    // A focus shadow is a zero-blur ring or an inset accent rail.
    return ![
      `0 0 0 ${focusWidth} ${focusColor}`,
      `inset 0 0 0 ${focusWidth} ${focusColor}`,
      `inset ${focusWidth} 0 ${focusColor}`,
    ].includes(normalized)
  }
  return false
}

function violations(file: string, source: string) {
  const issues: string[] = []
  for (const { head, context, declarations } of blocks(source)) {
    const location = [file, ...context, head].join(' > ')
    const issue = (rule: string, detail = '') => issues.push(`${rule}: ${location}${detail}`)
    if (themeSelector.test(head)) issue('color')
    if (
      !head.startsWith('@') &&
      !context.some((parent) => /^@(?:-\w+-)?keyframes\b/.test(parent))
    ) {
      for (const selector of selectorList(head)) {
        const parts = compounds(selector)
        const subject = parts.at(-1) ?? ''
        if (hasOutsideSubject(selector)) issue('ancestor-has', ` > ${selector}`)
        if (!hasKey(subject) && subjectHasCost(subject)) issue('unkeyed-subject', ` > ${selector}`)
        if (!hasKey(subject) && !parts.some((part) => hasKey(part, true)))
          issue('unscoped-selector', ` > ${selector}`)
      }
    }
    if (
      /:hover\b/.test(head) &&
      !context.some((ancestor) =>
        /^@media\s*\(hover:\s*hover\)(?:\s+and\s+[^,]+)?$/i.test(ancestor),
      )
    )
      issue('hover')
    for (const [property, value] of declarations) {
      const detail = ` > ${property}: ${value}`
      if (/:focus(?:-visible|-within)?\b/.test(head) && badFocusPaint(property, value))
        issue('focus', detail)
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
    '--web-cube-shell: #262936',
    '--web-cube-cream: #f9f2df',
    '--web-cube-yellow: #f2c76b',
    '--web-cube-red: #df7769',
    '--web-cube-orange: #e99b55',
    '--web-cube-green: #57b18b',
    '--web-cube-blue: #689ee0',
  ].map((declaration) => `color: ${web}web-foundation.css > :root > ${declaration}`),
  // The flip card's analytics palette is independent of the live activity color.
  ...[
    '--status-canvas: light-dark(#eef1f7, #141925)',
    '--status-surface: light-dark(#fcfdff, #1c2333)',
    '--status-ink: light-dark(#202638, #edf0fa)',
    '--status-muted: light-dark(#546076, #aab5cd)',
    '--status-line: light-dark(#d7dfec, #38445d)',
    '--status-accent: light-dark(#475eff, #96a5ff)',
    '--status-scope-summary: light-dark(#56c8e8, #6fd2ec)',
    '--status-scope-vision: light-dark(#5a9de8, #8ab8f2)',
    '--status-scope-bubble: light-dark(#2fb2d8, #55c4e4)',
    '--status-scope-subconscious: light-dark(#b3a7ee, #c3b7f4)',
    '--status-scope-long-term: light-dark(#8583c4, #a09ed8)',
    '--status-scope-mem0: light-dark(#a488de, #b8a0ea)',
  ].map((declaration) => `color: ${web}status/identity-card.css > .shell > ${declaration}`),
  // CSS @property initial values must be computationally independent of tokens.
  `color: ${web}status/identity-card.css > @property --active-color > initial-value: oklch(76% 0.14 28)`,
  // Thick accent rails encode hierarchy or severity even when their fallback is neutral.
  `hairline: ${web}components/RuntimeLedger.css > :where(.ledger) .sk-row > border-left: 3px solid var(--sk-accent, var(--border))`,
  `hairline: ${web}components/ChatDock.css > :where(.chat-overlay) .msg.ai.bubble-reply > border-left: 3px solid color-mix(in oklch, var(--tool-bubble) 72%, var(--border))`,
  `hairline: ${web}admin/styles/memory-and-logs.css > .tree-node-detail > p > border-left: 2px solid color-mix(in oklch, var(--admin-vital) 42%, var(--admin-line))`,
  `hairline: ${web}admin/styles/runtime.css > .bubble-record.child > border-left: 2px solid color-mix(in oklch, var(--admin-sky) 42%, var(--admin-line))`,
  `hairline: ${web}admin/styles/usage-analytics.css > .usage-attention article > border-left: 3px solid var(--admin-line)`,
  // The cube's decorative bevels scale with the piece and sticker sizes.
  `radius: ${web}status/status-cube.css > .status-cube-face > border-radius: 5%`,
  `radius: ${web}status/status-cube.css > .status-cube-face[data-sticker]::after > border-radius: 9%`,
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
      `${web}web-foundation.css`,
      `${web}status/identity-card.css`,
      `${web}components/ChatDock.css`,
      `${web}admin/attention/room-audit.css`,
      `${web}admin/styles/usage-analytics.css`,
    ]),
  )
  for (const retired of ['styles.css', 'admin/admin.css', 'admin/attention/attention.css'])
    expect(webCss).not.toContain(`${web}${retired}`)
  expect(componentCss.length).toBeGreaterThan(0)
  expect(pluginModules.length).toBeGreaterThan(0)
})

it('enforces page and component styles and uses each exception exactly once', () => {
  expect(new Set(exceptions).size).toBe(exceptions.length)
  const issues = guardedCss.flatMap((file) => violations(file, read(file)))
  const focus = `${ui}styles/focus.css`
  expect(violations(focus, read(focus))).toEqual([])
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

it('rejects unkeyed selector subjects and relational selectors on ancestors', () => {
  const failures = violations(
    'fixture.module.css',
    `
    * { color: inherit; }
    body * { color: inherit; }
    .scope > :not(.named) { color: inherit; }
    .scope > :empty { color: inherit; }
    .scope > :global(:has(.icon)) { color: inherit; }
    .scope:has(.dirty) > .bar { color: inherit; }
    :where(.scope:has(.dirty) > .bar) { color: inherit; }
    .scope > .row:has(> .icon) { color: inherit; }
    :global(.scope) :local(.row):not([hidden]) { color: inherit; }
    .scope [data-name='a:b, c > :has(.dirty)'] { color: inherit; }
    .scope * { color: inherit; }
  `,
  )
  expect(failures.map((issue) => issue.split(': ')[0])).toEqual([
    'unscoped-selector',
    'unscoped-selector',
    'unkeyed-subject',
    'unkeyed-subject',
    'unkeyed-subject',
    'ancestor-has',
    'ancestor-has',
  ])
})

it('requires focus paint to use both ring tokens', () => {
  const failures = violations(
    'fixture.css',
    `
    .one:focus-visible { outline: 2px solid ${focusColor}; }
    .two:focus { box-shadow: 0 0 0 ${focusWidth} var(--cw-alias-state-business-primary); }
    .three:focus-within { outline-color: var(--cw-alias-state-business-primary); }
    .four:focus-visible { outline: ${focusWidth} solid ${focusColor}; }
    .five:focus { box-shadow: 0 0 0 ${focusWidth} ${focusColor}; }
    .six:focus-visible { outline: none; }
  `,
  )
  expect(failures).toHaveLength(3)
  expect(failures.every((issue) => issue.startsWith('focus:'))).toBe(true)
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
