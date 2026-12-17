import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'node:fs'

const root = new URL('../src/', import.meta.url)
const clients = [
  new URL('../../../web/src/', import.meta.url),
  new URL('../../dsh-plugin/src/client/', import.meta.url),
  new URL('../../platform-ui/src/', import.meta.url),
]

function sourceFiles(directory: URL) {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.[cm]?tsx?$/.test(path))
    .map((path) => path.replaceAll('\\', '/'))
}

function visitBindings(name: ts.BindingName, collect: (local: string, source: string) => void) {
  if (ts.isIdentifier(name)) collect(name.text, name.text)
  else if (ts.isObjectBindingPattern(name)) {
    for (const entry of name.elements) {
      if (ts.isIdentifier(entry.name)) {
        collect(entry.name.text, entry.propertyName?.getText() ?? entry.name.text)
      }
    }
  }
}

const parentSetter = /^(?:set[A-Z]\w*|onDirtyChange)$/
const draftSetter = /^set\w*Draft(?:[A-Z]\w*)?$/

function effectStateWrites(effect: ts.CallExpression) {
  const callback = effect.arguments[0]
  if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) return []
  const dependencyList = effect.arguments[1]
  const initialOnly =
    dependencyList && ts.isArrayLiteralExpression(dependencyList) && !dependencyList.elements.length
  const setters = new Set<string>()
  const props = new Set<string>()
  const draftSetters = new Set<string>()
  for (let parent: ts.Node | undefined = effect.parent; parent; parent = parent.parent) {
    if (
      !ts.isFunctionDeclaration(parent) &&
      !ts.isArrowFunction(parent) &&
      !ts.isFunctionExpression(parent)
    )
      continue
    for (const parameter of parent.parameters) {
      visitBindings(parameter.name, (local, source) => {
        if (parentSetter.test(source)) setters.add(local)
        else if (ts.isIdentifier(parameter.name)) props.add(local)
      })
    }
    if (parent.body && ts.isBlock(parent.body)) {
      for (const statement of parent.body.statements) {
        if (!ts.isVariableStatement(statement)) continue
        for (const { name, initializer } of statement.declarationList.declarations) {
          if (!ts.isArrayBindingPattern(name) || !initializer || !ts.isCallExpression(initializer))
            continue
          if (!/^(?:React\.)?useState$/.test(initializer.expression.getText())) continue
          const setter = name.elements[1]
          if (
            setter &&
            ts.isBindingElement(setter) &&
            ts.isIdentifier(setter.name) &&
            draftSetter.test(setter.name.text)
          )
            draftSetters.add(setter.name.text)
        }
      }
    }
    break
  }

  const violations: { node: ts.CallExpression; label: string }[] = []
  function inspectWrite(node: ts.Node) {
    // Subscriptions, promises, and timer callbacks run in response to external events.
    if (ts.isFunctionLike(node)) return
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const direct = ts.isIdentifier(callee) ? callee.text : undefined
      const property =
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        props.has(callee.expression.text)
          ? callee.name.text
          : undefined
      if ((direct && setters.has(direct)) || (property && parentSetter.test(property))) {
        violations.push({
          node,
          label: 'update parent state in an event handler or lift state ownership',
        })
      } else if (initialOnly && direct && draftSetters.has(direct)) {
        violations.push({
          node,
          label: 'initialize drafts during render instead of in a mount effect',
        })
      }
    }
    if (
      ts.isReturnStatement(node) &&
      node.expression &&
      (ts.isArrowFunction(node.expression) || ts.isFunctionExpression(node.expression))
    ) {
      // A returned function is effect cleanup, not an external-event callback.
      inspectWrite(node.expression.body)
      return
    }
    ts.forEachChild(node, inspectWrite)
  }
  if (
    !ts.isBlock(callback.body) &&
    (ts.isArrowFunction(callback.body) || ts.isFunctionExpression(callback.body))
  ) {
    inspectWrite(callback.body.body)
  } else {
    inspectWrite(callback.body)
  }
  return violations
}

function inlineComponent(tag: ts.JsxTagNameExpression) {
  if (!ts.isIdentifier(tag) || !/^[A-Z]/.test(tag.text)) return false
  for (let node: ts.Node | undefined = tag.parent; node; node = node.parent) {
    if (!ts.isBlock(node) || !ts.isFunctionLike(node.parent)) continue
    const owner = node.parent
    const declaredName =
      owner.name ?? (ts.isVariableDeclaration(owner.parent) ? owner.parent.name : undefined)
    // Slot installation can define components once and register them with long-lived render callbacks.
    if (!declaredName || !ts.isIdentifier(declaredName) || !/^[A-Z]/.test(declaredName.text))
      continue
    for (const statement of node.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === tag.text) return true
      if (!ts.isVariableStatement(statement)) continue
      if (
        statement.declarationList.declarations.some(
          ({ name, initializer }) =>
            ts.isIdentifier(name) &&
            name.text === tag.text &&
            initializer &&
            (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)),
        )
      )
        return true
    }
  }
  return false
}

function inspect(source: ts.SourceFile, shared = true) {
  const violations: string[] = []
  function report(node: ts.Node, label: string) {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    violations.push(`${source.fileName}:${line + 1} ${label}`)
  }
  function visit(node: ts.Node, inEffect = false, inHook = false) {
    let label: string | undefined
    if (ts.isFunctionDeclaration(node) && node.name && /^use[A-Z]/.test(node.name.text)) {
      inHook = true
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      if (shared && (callee === 'crypto.randomUUID' || callee === 'globalThis.crypto.randomUUID')) {
        label = 'use useId or a local sequence for UI identities'
      }
      if (inEffect && !inHook && /\.(?:getBoundingClientRect|getClientRects)$/.test(callee)) {
        label = 'move pixel measurements into a dedicated hook'
      }
      if (/^(?:React\.)?use(?:Layout)?Effect$/.test(callee)) {
        inEffect = true
        for (const failure of effectStateWrites(node)) report(failure.node, failure.label)
      }
    }
    if (
      inEffect &&
      !inHook &&
      ts.isPropertyAccessExpression(node) &&
      /^(?:scroll|client|offset)(?:Height|Width)$/.test(node.name.text)
    ) {
      label = 'move pixel measurements into a dedicated hook'
    }
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      inlineComponent(node.tagName)
    ) {
      label = 'define rendered components outside the enclosing render function'
    }
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'role') {
      const role = node.initializer
      if (role && ts.isStringLiteral(role) && ['menu', 'listbox'].includes(role.text)) {
        let withinSurface = false
        for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
          if (ts.isJsxOpeningElement(current) || ts.isJsxSelfClosingElement(current)) {
            withinSurface ||= current.tagName.getText(source) === 'MenuSurface'
          } else if (ts.isJsxElement(current)) {
            withinSurface ||= current.openingElement.tagName.getText(source) === 'MenuSurface'
          }
        }
        if (!withinSurface) label = `render role="${role.text}" within MenuSurface`
      }
    }
    if (label) report(node, label)
    ts.forEachChild(node, (child) => visit(child, inEffect, inHook))
  }
  visit(source)
  return violations
}

describe('shared UI component boundaries', () => {
  it('keeps pixel measurements in hooks and uses shared menu surfaces and local IDs', () => {
    function scan(directory: URL, shared: boolean) {
      return sourceFiles(directory).flatMap((file) => {
        const url = new URL(file, directory)
        return inspect(
          ts.createSourceFile(
            url.pathname,
            readFileSync(url, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
          ),
          shared,
        )
      })
    }
    expect([
      ...scan(root, true),
      ...clients.flatMap((directory) => scan(directory, false)),
    ]).toEqual([])
  })

  it('detects components declared during render', () => {
    const sample = `
      function Stable() { return <span />; }
      function Parent() {
        function Inline() { return <span />; }
        const InlineArrow = () => <span />;
        return <><Stable /><Inline /><InlineArrow /></>;
      }
    `
    expect(
      inspect(ts.createSourceFile('Sample.tsx', sample, ts.ScriptTarget.Latest, true)),
    ).toEqual([
      'Sample.tsx:6 define rendered components outside the enclosing render function',
      'Sample.tsx:6 define rendered components outside the enclosing render function',
    ])
  })

  it('detects synchronous prop setters and mount-time draft copies while allowing external callbacks', () => {
    const sample = `
      function Profile({ data, onDirtyChange: reportDirty }) {
        const [draft, setDraft] = useState('');
        useEffect(() => { setDraft(data.name); }, []);
        useEffect(() => reportDirty(draft !== data.name), [draft, data]);
      }
      function ParentState(props) {
        useLayoutEffect(() => props.setSelection(props.items[0]), [props]);
      }
      function useMetrics(target) {
        const [width, setWidth] = useState(0);
        useLayoutEffect(() => { setWidth(target.getBoundingClientRect().width); }, [target]);
      }
      function External({ subscribe, setValue }) {
        useEffect(() => subscribe(value => setValue(value)), [subscribe, setValue]);
        useEffect(() => { fetch('/value').then(value => setValue(value)); }, [setValue]);
      }
    `
    const findings = inspect(
      ts.createSourceFile('Sample.tsx', sample, ts.ScriptTarget.Latest, true),
      false,
    )
    expect(findings.map((finding) => finding.replace(/^Sample\.tsx:\d+ /, ''))).toEqual([
      'initialize drafts during render instead of in a mount effect',
      'update parent state in an event handler or lift state ownership',
      'update parent state in an event handler or lift state ownership',
    ])
  })

  it('rejects ordinary component measurement effects, menu divs, and secure-context-only UUIDs', () => {
    const bad = `useLayoutEffect(() => node.getBoundingClientRect(), []);\nuseEffect(() => node.scrollHeight, []);\nconst badMenu = <div role="menu" />;\ncrypto.randomUUID();`
    expect(
      inspect(ts.createSourceFile('Sample.tsx', bad, ts.ScriptTarget.Latest, true)),
    ).toHaveLength(4)
  })
})
