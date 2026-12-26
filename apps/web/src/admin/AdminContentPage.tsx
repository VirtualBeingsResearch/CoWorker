import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { Button, SearchField, ShortcutKeys } from '@coworker/ui/primitives'
import { useConfirm } from '@coworker/ui/patterns'
import { useState, useMemo, useEffect, useRef } from 'react'
import {
  RefreshCw,
  Search,
  ShieldCheck,
  Plus,
  FolderOpen,
  Check,
  FileCode2,
  TriangleAlert,
  Save,
  Trash2,
  Sparkles,
  X,
} from 'lucide-react'
import { useNavigationGuard } from './useAdminNavigation'
import type { Json } from './settings/types'
import { t, useAdminI18n } from '../i18n/admin'
import { LineNumberTextarea } from './LineNumberTextarea'
import { usePageChrome, HubTabs, type HubTab } from './pageChrome'
import { useLoad, api, Loading } from './primitives'

type ContentKind = 'skills' | 'palaces' | 'subconscious'

const CONTENT_KIND: Record<ContentKind, { label: string; filename: string; description: string }> =
  {
    skills: { label: 'Skill', filename: 'SKILL.md', description: '可调用的工作方法与操作流程' },
    palaces: { label: 'Palace', filename: 'PALACE.md', description: '按情境挂载的领域知识入口' },
    subconscious: { label: '潜意识', filename: 'MODE.md', description: '后台触发的观察与思考模式' },
  }

const CONTENT_SOURCE_GUIDE: Record<ContentKind, { required: string; tip: string }> = {
  skills: { required: 'name · description', tip: '正文写清触发条件、执行步骤和完成标准' },
  palaces: {
    required: 'name · when_to_attach',
    tip: '技能与标签使用 YAML 数组，例如 [product, testing]',
  },
  subconscious: {
    required: 'name · trigger · purpose',
    tip: 'trigger 可用 periodic、garden、cold_floor 或 manual',
  },
}

const CONTENT_KINDS = Object.keys(CONTENT_KIND) as ContentKind[]

function contentTemplate(kind: ContentKind) {
  if (kind === 'palaces')
    return (
      '---\nname: ""\nwhen_to_attach: ""\ncritical_skills: []\nrelated_skills: []\nmemory_tags: []\n---\n\n# ' +
      t('领域说明') +
      '\n\n'
    )
  if (kind === 'subconscious')
    return (
      '---\nname: ""\nenabled: true\ntrigger: periodic\ncontext_builder: short_term\nevery_n_cycles: 40\nevery_seconds: 1800\nevery_n_tool_calls: 0\nmax_cycles: 5\ngoal: ""\npurpose: ""\n---\n\n# ' +
      t('思考方式') +
      '\n\n'
    )
  return '---\nname: ""\ndescription: ""\nversion: 1.0.0\n---\n\n# ' + t('使用说明') + '\n\n'
}

/**
 * The primary definition file always belongs in the middle column, even when a
 * proxy response omits it from the listing; selecting it reads the item's raw text.
 */
function contentFiles(kind: ContentKind, files: Json[] | undefined, raw: string): Json[] {
  const list = Array.isArray(files) ? files : []
  const primary = CONTENT_KIND[kind].filename
  if (list.some((file) => file?.path === primary)) return list
  return [
    { path: primary, primary: true, editable: true, size_bytes: new Blob([raw]).size },
    ...list,
  ]
}

function draftMeta(raw: string) {
  const parts = raw.startsWith('---') ? raw.split('---', 3) : []
  const frontmatter = parts[1] || ''
  const read = (key: string) =>
    frontmatter
      .match(new RegExp(`^${key}:\\s*(.*)$`, 'm'))?.[1]
      ?.trim()
      .replace(/^['"]|['"]$/g, '') || ''
  const description = read('description')
  const whenToAttach = read('when_to_attach')
  const purpose = read('purpose')
  const goal = read('goal')
  return {
    name: read('name'),
    description,
    whenToAttach,
    purpose,
    trigger: read('trigger'),
    summary: description || whenToAttach || purpose || goal,
    lines: raw ? raw.split('\n').length : 0,
  }
}

export function ContentManager() {
  const { language } = useAdminI18n()
  const { guards: guardComposition } = useCompositionGuard()
  const [kind, setKind] = useState<ContentKind>('skills')
  const [selected, setSelected] = useState('')
  const [raw, setRaw] = useState('')
  const [originalRaw, setOriginalRaw] = useState('')
  const [newId, setNewId] = useState('')
  const [query, setQuery] = useState('')
  const [message, setMessage] = useState('')
  const [actionError, setActionError] = useState('')
  const [activeFile, setActiveFile] = useState('')
  const [fileList, setFileList] = useState<Json[]>([])
  const [newFile, setNewFile] = useState('')
  const [addingFile, setAddingFile] = useState(false)
  const [suppressAutoSelect, setSuppressAutoSelect] = useState(false)
  // Keep the previous directory's response out of the new kind's view while it reloads.
  const contentLoad = useLoad(
    async () => ({ kind, value: await api<Json>('/api/admin/content/' + kind) }),
    [kind],
  )
  const data = contentLoad.data?.kind === kind ? contentLoad.data.value : null
  const { error, loading, reload } = contentLoad
  // The tab row counts every kind, so the two inactive directories are read too.
  const counts = useLoad(async () => {
    const others = CONTENT_KINDS.filter((id) => id !== kind)
    const pairs = await Promise.all(
      others.map(
        async (id) =>
          [id, ((await api<Json>('/api/admin/content/' + id)).items || []).length] as const,
      ),
    )
    return Object.fromEntries(pairs) as Partial<Record<ContentKind, number>>
  }, [kind])
  const dirty = raw !== originalRaw
  useNavigationGuard('content', dirty)
  const meta = useMemo(() => draftMeta(raw), [raw])
  const items = useMemo(
    () =>
      (data?.items || []).filter((item: Json) =>
        (item.id + ' ' + item.name + ' ' + item.summary)
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      ),
    [data, query],
  )
  const kindLabel = t(CONTENT_KIND[kind].label)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes the localized description
  const kindDescription = useMemo(() => t(CONTENT_KIND[kind].description), [kind, language])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty) event.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  // Master-detail opens on the first entry; an explicit close (or a fresh draft) opts out.
  useEffect(() => {
    if (suppressAutoSelect || selected || newId || raw || loading || !data) return
    const first = (data.items || [])[0]
    if (!first) return
    setSelected(first.id)
    setActiveFile(CONTENT_KIND[kind].filename)
    setFileList(contentFiles(kind, first.files, first.raw || ''))
    setRaw(first.raw || '')
    setOriginalRaw(first.raw || '')
  }, [data, loading, suppressAutoSelect, selected, newId, raw, kind])

  const request = useConfirm()
  const canLeave = async () =>
    !dirty ||
    (await request({
      title: t('当前内容尚未保存，确定放弃修改？'),
      tone: 'primary',
      confirmLabel: t('放弃修改'),
    }))
  const showItem = (id: string, item: Json | undefined) => {
    const primary = CONTENT_KIND[kind].filename
    setSelected(id)
    setNewId('')
    setActiveFile(primary)
    setFileList(contentFiles(kind, item?.files, item?.raw || ''))
    setRaw(item?.raw || '')
    setOriginalRaw(item?.raw || '')
    setMessage('')
    setActionError('')
    setAddingFile(false)
    setSuppressAutoSelect(false)
  }
  const choose = (id: string) => {
    if (id === selected) return
    void (async () => {
      if (!(await canLeave())) return
      showItem(
        id,
        data?.items.find((entry: Json) => entry.id === id),
      )
    })()
  }
  const changeKind = (next: ContentKind) => {
    if (next === kind) return
    void (async () => {
      if (!(await canLeave())) return
      setKind(next)
      setSelected('')
      setNewId('')
      setActiveFile('')
      setFileList([])
      setRaw('')
      setOriginalRaw('')
      setQuery('')
      setMessage('')
      setActionError('')
      setSuppressAutoSelect(false)
    })()
  }
  const startNew = () => {
    void (async () => {
      if (!(await canLeave())) return
      setSelected('')
      setNewId('')
      setActiveFile(CONTENT_KIND[kind].filename)
      setFileList([])
      setRaw(contentTemplate(kind))
      setOriginalRaw('')
      setMessage('')
      setActionError('')
      setSuppressAutoSelect(false)
    })()
  }
  const closeEditor = () => {
    void (async () => {
      if (!(await canLeave())) return
      setSelected('')
      setNewId('')
      setActiveFile('')
      setFileList([])
      setRaw('')
      setOriginalRaw('')
      setMessage('')
      setActionError('')
      setAddingFile(false)
      setSuppressAutoSelect(true)
    })()
  }
  const reloadFiles = async (id = selected, fallbackRaw = raw) => {
    if (!id) return
    const result = await api<Json>(
      '/api/admin/content/' + kind + '/' + encodeURIComponent(id) + '/files',
    )
    setFileList(contentFiles(kind, result.files, fallbackRaw))
  }
  const selectFile = async (path: string) => {
    if (!selected || path === activeFile || !(await canLeave())) return
    setActionError('')
    setMessage('')
    try {
      if (path === CONTENT_KIND[kind].filename) {
        const item = data?.items.find((entry: Json) => entry.id === selected)
        setRaw(item?.raw || '')
        setOriginalRaw(item?.raw || '')
      } else {
        const result = await api<Json>(
          '/api/admin/content/' +
            kind +
            '/' +
            encodeURIComponent(selected) +
            '/files/' +
            path.split('/').map(encodeURIComponent).join('/'),
        )
        setRaw(result.content || '')
        setOriginalRaw(result.content || '')
      }
      setActiveFile(path)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('文件读取失败'))
    }
  }
  const save = async () => {
    const id = selected || newId.trim()
    if (!id) return
    setActionError('')
    setMessage('')
    try {
      const isPrimary = !activeFile || activeFile === CONTENT_KIND[kind].filename
      const path = isPrimary
        ? '/api/admin/content/' + kind + '/' + encodeURIComponent(id)
        : '/api/admin/content/' +
          kind +
          '/' +
          encodeURIComponent(id) +
          '/files/' +
          activeFile.split('/').map(encodeURIComponent).join('/')
      await api(path, {
        method: 'PUT',
        body: JSON.stringify(isPrimary ? { raw } : { content: raw }),
      })
      setSelected(id)
      setNewId('')
      setActiveFile(activeFile || CONTENT_KIND[kind].filename)
      setOriginalRaw(raw)
      setMessage(
        t(isPrimary ? '已保存并重新加载，新的能力定义现在已生效。' : '文件已保存到能力目录。'),
      )
      await reload()
      await reloadFiles(id)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('保存失败'))
    }
  }
  const createFile = async () => {
    const path = newFile.trim().replace(/\\/g, '/')
    if (!selected || !path || !(await canLeave())) return
    setActionError('')
    try {
      await api(
        '/api/admin/content/' +
          kind +
          '/' +
          encodeURIComponent(selected) +
          '/files/' +
          path.split('/').map(encodeURIComponent).join('/'),
        { method: 'PUT', body: JSON.stringify({ content: '' }) },
      )
      await reloadFiles()
      setNewFile('')
      setAddingFile(false)
      setActiveFile(path)
      setRaw('')
      setOriginalRaw('')
      setMessage(t('文件已创建，可以开始编辑。'))
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('文件创建失败'))
    }
  }
  const deleteFile = () => {
    if (!selected || !activeFile || activeFile === CONTENT_KIND[kind].filename) return
    void (async () => {
      const ok = await request({
        title: t('删除 {{path}}？', { path: selected + '/' + activeFile }),
        tone: 'danger',
        confirmLabel: t('删除'),
      })
      if (!ok) return
      await api(
        '/api/admin/content/' +
          kind +
          '/' +
          encodeURIComponent(selected) +
          '/files/' +
          activeFile.split('/').map(encodeURIComponent).join('/'),
        { method: 'DELETE' },
      )
      const item = data?.items.find((entry: Json) => entry.id === selected)
      await reloadFiles(selected, item?.raw || '')
      const primary = CONTENT_KIND[kind].filename
      setActiveFile(primary)
      setRaw(item?.raw || '')
      setOriginalRaw(item?.raw || '')
      setMessage(t('文件已删除。'))
    })()
  }
  const deleteAbility = () => {
    if (!selected || activeFile !== CONTENT_KIND[kind].filename) return
    void (async () => {
      const ok = await request({
        title: t(
          '删除 {{kind}}/{{id}} 整个能力目录？其中的 scripts、references 和其他附属文件也会一并删除。',
          { kind, id: selected },
        ),
        tone: 'danger',
        confirmLabel: t('删除'),
      })
      if (!ok) return
      await api('/api/admin/content/' + kind + '/' + encodeURIComponent(selected), {
        method: 'DELETE',
      })
      setSelected('')
      setActiveFile('')
      setFileList([])
      setRaw('')
      setOriginalRaw('')
      setMessage('')
      setSuppressAutoSelect(false)
      await reload()
    })()
  }
  const activeItem = data?.items.find((item: Json) => item.id === selected)
  const hasDraft = Boolean(raw || selected || newId)
  const itemCount = data?.items?.length || 0
  const idValid = /^[A-Za-z0-9._-]+$/.test(newId.trim())
  const idTaken = Boolean(
    data?.items?.some((item: Json) => String(item.id).toLowerCase() === newId.trim().toLowerCase()),
  )
  const requiredSourceReady =
    kind === 'skills'
      ? meta.description
      : kind === 'palaces'
        ? meta.whenToAttach
        : meta.trigger && meta.purpose
  const newSourceReady = Boolean(idValid && !idTaken && meta.name && requiredSourceReady)
  const editorTitle = selected
    ? activeItem?.name || selected
    : hasDraft
      ? t('新建 {{label}}', { label: kindLabel })
      : itemCount
        ? t('选择一项能力内容')
        : t('{{label}} 能力目录', { label: kindLabel })
  const editorNote = hasDraft
    ? activeFile && activeFile !== CONTENT_KIND[kind].filename
      ? t('正在编辑 {{file}}', { file: activeFile })
      : meta.summary || kindDescription
    : itemCount
      ? t('从左侧选择现有内容，或创建一项新的能力定义。')
      : t('创建第一项能力定义后，会显示在这里。')
  const primaryFile = CONTENT_KIND[kind].filename
  const isPrimaryFile = !activeFile || activeFile === primaryFile
  const saveDisabled = selected ? !dirty : !newSourceReady || !dirty
  const saveLabel = selected ? (isPrimaryFile ? t('保存并加载') : t('保存文件')) : t('创建并加载')
  const saveState = selected
    ? dirty
      ? t('有未保存修改')
      : t('内容已同步')
    : newSourceReady
      ? t('定义已就绪')
      : !idValid || idTaken
        ? t('填写有效的目录 ID')
        : t('补全源码中的必填字段')
  const saveStateTone = selected
    ? dirty
      ? 'warning'
      : 'success'
    : newSourceReady
      ? 'success'
      : 'warning'
  const blankLines = raw ? raw.split('\n').filter((line) => !line.trim()).length : 0

  const tabItems = useMemo<HubTab<ContentKind>[]>(
    () =>
      CONTENT_KINDS.map((id) => ({
        id,
        label: t(CONTENT_KIND[id].label),
        count: id === kind ? itemCount : counts.data?.[id],
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized tab labels
    [kind, itemCount, counts.data, language],
  )
  // The chrome handlers read the latest render through a ref so the published
  // React nodes stay stable and the shell does not update on every render.
  const handlers = useRef({
    create: () => {},
    refresh: () => {},
    changeKind: (_next: ContentKind) => {},
  })
  handlers.current = { create: startNew, refresh: () => void reload(), changeKind }
  const tabs = useMemo(
    () => (
      <HubTabs
        label={t('能力内容')}
        value={kind}
        onChange={(next) => handlers.current.changeKind(next)}
        items={tabItems}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized tab labels
    [kind, tabItems, language],
  )
  const actions = useMemo(
    () => (
      <>
        <Button
          variant="outline"
          size="sm"
          className="ghost"
          aria-label={t('刷新能力目录')}
          title={t('刷新能力目录')}
          onClick={() => handlers.current.refresh()}
        >
          <RefreshCw size={14} />
        </Button>
        <Button
          variant="primary"
          size="sm"
          className="primary"
          onClick={() => handlers.current.create()}
        >
          <Plus size={14} />
          {t('新建 {{label}}', { label: t(CONTENT_KIND[kind].label) })}
        </Button>
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized action labels
    [kind, language],
  )
  usePageChrome({ description: kindDescription, tabs, actions }, [kindDescription, tabs, actions])

  return (
    <div className="content-workbench">
      <aside className="content-rail" aria-label={t('{{label}} 能力目录', { label: kindLabel })}>
        <SearchField
          className="content-search"
          aria-label={t('搜索能力内容')}
          value={query}
          onChange={setQuery}
          placeholder={t('搜索名称或用途')}
          decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
        />
        {loading ? (
          <Loading />
        ) : error ? (
          <Loading error={error} />
        ) : (
          <div className="content-items">
            {items.length ? (
              items.map((item: Json) => (
                <button
                  className={selected === item.id ? 'active' : ''}
                  key={item.id}
                  onClick={() => choose(item.id)}
                >
                  <span className="content-item-copy">
                    <span className="content-item-title">
                      <span
                        className={'content-health ' + (item.valid === false ? 'invalid' : 'valid')}
                      />
                      <b>{item.name || item.id}</b>
                    </span>
                    <small>{item.summary || item.warning || t('尚未填写用途说明')}</small>
                  </span>
                  {item.metadata?.protected && <ShieldCheck size={13} aria-hidden="true" />}
                </button>
              ))
            ) : (
              <div className="content-no-result">
                {query ? t('没有匹配的能力内容') : t('这个分类还是空的')}
              </div>
            )}
          </div>
        )}
      </aside>
      {selected && (
        <aside className="content-files">
          <header>
            <div>
              <FolderOpen size={15} aria-hidden="true" />
              <span>{selected}</span>
            </div>
            <button
              className="icon-btn"
              title={t('新建文件')}
              aria-label={t('新建文件')}
              onClick={() => setAddingFile(!addingFile)}
            >
              <Plus size={14} />
            </button>
          </header>
          {addingFile && (
            <div className="file-create">
              <input
                autoFocus
                value={newFile}
                onChange={(event) => setNewFile(event.target.value)}
                onKeyDown={(event) =>
                  event.key === 'Enter' && !guardComposition(event.nativeEvent) && void createFile()
                }
                placeholder="scripts/check.py"
              />
              <button
                aria-label={t('新建文件')}
                disabled={!newFile.trim()}
                onClick={() => void createFile()}
              >
                <Check size={13} />
              </button>
            </div>
          )}
          <div className="file-tree">
            {fileList.map((file) => (
              <button
                key={file.path}
                className={activeFile === file.path ? 'active' : ''}
                disabled={!file.editable}
                title={file.editable ? file.path : t('该文件不支持在线编辑')}
                onClick={() => void selectFile(file.path)}
              >
                <span>
                  <b>{file.path}</b>
                  <small>
                    {file.editable ? Number(file.size_bytes).toLocaleString() + ' B' : t('仅展示')}
                  </small>
                </span>
                {file.primary && <i>{t('主')}</i>}
              </button>
            ))}
          </div>
          <footer>{t('仅编辑 UTF-8 文本，不会执行脚本')}</footer>
        </aside>
      )}
      <section className="content-editor" aria-label={editorTitle}>
        {hasDraft ? (
          <>
            <h2 className="content-editor-heading">{editorTitle}</h2>
            <header className="content-editor-head">
              <div className="content-editor-path">
                <span
                  className={'source-status ' + (dirty ? 'dirty' : '')}
                  title={dirty ? t('有未保存修改') : t('内容已同步')}
                />
                <code>
                  <b>{selected || newId || t('目录-id')}</b>
                  <i>/</i>
                  {activeFile || primaryFile}
                </code>
                {isPrimaryFile && (
                  <span className="hub-tag" data-tone="accent">
                    {t('主')}
                  </span>
                )}
              </div>
              <div className="content-editor-facts">
                <span>YAML + MD</span>
                <span>UTF-8</span>
                <b>{t('{{count}} 行', { count: meta.lines })}</b>
                <b>{t('{{count}} 个空白行', { count: blankLines })}</b>
                <b>{new Blob([raw]).size.toLocaleString()} B</b>
              </div>
              <button
                type="button"
                className="content-editor-close"
                aria-label={t('关闭')}
                title={t('关闭')}
                onClick={closeEditor}
              >
                <X size={15} />
              </button>
            </header>
            {!selected && (
              <section className="source-create-card">
                <div className="source-create-mark">
                  <FileCode2 size={20} />
                </div>
                <div>
                  <span>{t('新建源定义')}</span>
                  <h3>{t('创建 {{label}}', { label: kindLabel })}</h3>
                  <p>{t('模板已准备好。填写目录 ID，然后直接编辑定义文件。')}</p>
                </div>
                <label>
                  <span>{t('目录 ID')}</span>
                  <input
                    autoFocus
                    className={newId && (!idValid || idTaken) ? 'invalid' : ''}
                    value={newId}
                    onChange={(event) => {
                      setNewId(event.target.value)
                      setMessage('')
                    }}
                    placeholder={
                      kind === 'skills'
                        ? 'release-check'
                        : kind === 'palaces'
                          ? 'product-testing'
                          : 'architecture-review'
                    }
                  />
                  <small>
                    {idTaken
                      ? t('这个 ID 已存在')
                      : !newId || idValid
                        ? t('字母、数字、点、短横线或下划线')
                        : t('ID 含有不支持的字符')}
                  </small>
                </label>
              </section>
            )}
            {activeItem?.valid === false && (
              <div className="notice error">
                <TriangleAlert size={16} />
                {activeItem.warning}
              </div>
            )}
            <div className="source-schema">
              <span>{t('必填字段')}</span>
              <code>{CONTENT_SOURCE_GUIDE[kind].required}</code>
              <i aria-hidden="true" />
              <p>{t(CONTENT_SOURCE_GUIDE[kind].tip)}</p>
              <ShortcutKeys>Ctrl S</ShortcutKeys>
            </div>
            <div className="content-editor-body">
              <LineNumberTextarea
                wrapperClassName="source-line-number-field"
                showSummary={false}
                className="source-editor"
                value={raw}
                onChange={(event) => {
                  setRaw(event.target.value)
                  setMessage('')
                }}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault()
                    if ((selected || newSourceReady) && raw.trim()) void save()
                  }
                }}
                spellCheck={false}
                aria-keyshortcuts="Control+S Meta+S"
                aria-label={t('能力内容源码')}
              />
            </div>
            {actionError && (
              <div className="notice error">
                <TriangleAlert size={16} />
                {actionError}
              </div>
            )}
            {message && (
              <div className="notice success">
                <Check size={16} />
                {message}
              </div>
            )}
            <footer className="content-editor-foot">
              <span className="hub-pill" data-tone={saveStateTone}>
                <i />
                {saveState}
              </span>
              <div className="content-editor-actions">
                {selected && !isPrimaryFile && (
                  <Button
                    variant="danger"
                    className="danger-outline"
                    onClick={() => void deleteFile()}
                  >
                    <Trash2 size={14} />
                    {t('删除文件')}
                  </Button>
                )}
                {selected && isPrimaryFile && (
                  <Button
                    variant="danger"
                    className="danger-outline"
                    onClick={() => void deleteAbility()}
                  >
                    <Trash2 size={14} />
                    {t('删除能力')}
                  </Button>
                )}
                <Button
                  variant="primary"
                  className="primary"
                  disabled={saveDisabled}
                  onClick={() => void save()}
                >
                  <Save size={15} />
                  {saveLabel}
                </Button>
              </div>
            </footer>
          </>
        ) : (
          <div className="content-welcome">
            <div className="welcome-orbit">
              <Sparkles size={28} />
              <i />
              <i />
            </div>
            <h3>{editorTitle}</h3>
            <p>{editorNote}</p>
            <Button variant="outline" className="ghost" onClick={startNew}>
              <Plus size={14} />
              {itemCount ? t('新建 {{label}}', { label: kindLabel }) : t('创建第一项内容')}
            </Button>
          </div>
        )}
      </section>
    </div>
  )
}
