import { ac } from './adminStyles'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { Tag, Button, SearchField, ShortcutKeys } from '@coworker/ui/primitives'
import { NoticeBanner, useConfirm } from '@coworker/ui/patterns'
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
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { LineNumberTextarea } from './LineNumberTextarea'
import { usePageChrome, HubTabs, type HubTab } from './pageChrome'
import { useLoad, api, Loading } from './primitives'

type ContentKind = 'skills' | 'palaces' | 'subconscious'

const CONTENT_KIND: Record<ContentKind, { label: string; filename: string; description: string }> =
  {
    skills: {
      label: 'Skill',
      filename: 'SKILL.md',
      description: 'content.callable_working_methods_and_operating',
    },
    palaces: {
      label: 'Palace',
      filename: 'PALACE.md',
      description: 'content.domain_knowledge_entry_points_attached_by',
    },
    subconscious: {
      label: 'common.subconscious',
      filename: 'MODE.md',
      description: 'content.background_triggered_observation_and_thinking',
    },
  }

const CONTENT_SOURCE_GUIDE: Record<ContentKind, { required: string; tip: string }> = {
  skills: {
    required: 'name · description',
    tip: 'content.describe_trigger_conditions_execution_steps_and',
  },
  palaces: {
    required: 'name · when_to_attach',
    tip: 'content.use_yaml_arrays_for_skills_and_tags_for_example',
  },
  subconscious: {
    required: 'name · trigger · purpose',
    tip: 'content.trigger_may_be_periodic_garden_cold_floor_or',
  },
}

const CONTENT_KINDS = Object.keys(CONTENT_KIND) as ContentKind[]

function contentTemplate(kind: ContentKind, t: TranslateFn) {
  if (kind === 'palaces')
    return (
      '---\nname: ""\nwhen_to_attach: ""\ncritical_skills: []\nrelated_skills: []\nmemory_tags: []\n---\n\n# ' +
      t('content.domain_overview') +
      '\n\n'
    )
  if (kind === 'subconscious')
    return (
      '---\nname: ""\nenabled: true\ntrigger: periodic\ncontext_builder: short_term\nevery_n_cycles: 40\nevery_seconds: 1800\nevery_n_tool_calls: 0\nmax_cycles: 5\ngoal: ""\npurpose: ""\n---\n\n# ' +
      t('content.thinking_approach') +
      '\n\n'
    )
  return '---\nname: ""\ndescription: ""\nversion: 1.0.0\n---\n\n# ' + t('content.usage') + '\n\n'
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
  const { language, t } = useAdminI18n()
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
      title: t('content.this_content_has_unsaved_changes_discard_them'),
      tone: 'primary',
      confirmLabel: t('common.discard_changes'),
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
      setRaw(contentTemplate(kind, t))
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
      setActionError(error instanceof Error ? error.message : t('content.could_not_read_file'))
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
        t(
          isPrimary
            ? 'content.saved_and_reloaded_the_new_capability'
            : 'content.file_saved_to_the_capability_directory',
        ),
      )
      await reload()
      await reloadFiles(id)
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('common.save_failed'))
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
      setMessage(t('content.file_created_you_can_start_editing'))
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('content.could_not_create_file'))
    }
  }
  const deleteFile = () => {
    if (!selected || !activeFile || activeFile === CONTENT_KIND[kind].filename) return
    void (async () => {
      const ok = await request({
        title: t('content.delete_path', { path: selected + '/' + activeFile }),
        tone: 'danger',
        confirmLabel: t('common.delete'),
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
      setMessage(t('content.file_deleted'))
    })()
  }
  const deleteAbility = () => {
    if (!selected || activeFile !== CONTENT_KIND[kind].filename) return
    void (async () => {
      const ok = await request({
        title: t('content.delete_the_entire_kind_id_capability_directory', { kind, id: selected }),
        tone: 'danger',
        confirmLabel: t('common.delete'),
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
      ? t('content.new_label', { label: kindLabel })
      : itemCount
        ? t('content.choose_a_capability_item')
        : t('content.label_capability_directory', { label: kindLabel })
  const editorNote = hasDraft
    ? activeFile && activeFile !== CONTENT_KIND[kind].filename
      ? t('content.editing_file', { file: activeFile })
      : meta.summary || kindDescription
    : itemCount
      ? t('content.choose_existing_content_on_the_left_or_create_a')
      : t('content.create_the_first_capability_definition_to_see')
  const primaryFile = CONTENT_KIND[kind].filename
  const isPrimaryFile = !activeFile || activeFile === primaryFile
  const saveDisabled = selected ? !dirty : !newSourceReady || !dirty
  const saveLabel = selected
    ? isPrimaryFile
      ? t('content.save_load')
      : t('content.save_file')
    : t('content.create_load')
  const saveState = selected
    ? dirty
      ? t('common.unsaved_changes')
      : t('content.content_is_synced')
    : newSourceReady
      ? t('content.definition_ready')
      : !idValid || idTaken
        ? t('content.enter_a_valid_directory_id')
        : t('content.complete_the_required_fields_in_the_source')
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
        label={t('common.capability_content')}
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
          className={ac('ghost')}
          aria-label={t('content.refresh_capability_directory')}
          title={t('content.refresh_capability_directory')}
          onClick={() => handlers.current.refresh()}
        >
          <RefreshCw size={14} />
        </Button>
        <Button
          variant="primary"
          size="sm"
          className={ac('primary')}
          onClick={() => handlers.current.create()}
        >
          <Plus size={14} />
          {t('content.new_label', { label: t(CONTENT_KIND[kind].label) })}
        </Button>
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized action labels
    [kind, language],
  )
  usePageChrome({ description: kindDescription, tabs, actions }, [kindDescription, tabs, actions])

  return (
    <div className={ac('content-workbench')}>
      <aside
        className={ac('content-rail')}
        aria-label={t('content.label_capability_directory', { label: kindLabel })}
      >
        <SearchField
          className={ac('content-search')}
          aria-label={t('content.search_capability_content')}
          value={query}
          onChange={setQuery}
          placeholder={t('content.search_name_or_purpose')}
          decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
        />
        {loading ? (
          <Loading />
        ) : error ? (
          <Loading error={error} />
        ) : (
          <div className={ac('content-items')}>
            {items.length ? (
              items.map((item: Json) => (
                <button
                  className={ac(selected === item.id ? 'active' : '')}
                  key={item.id}
                  onClick={() => choose(item.id)}
                >
                  <span className={ac('content-item-copy')}>
                    <span className={ac('content-item-title')}>
                      <span
                        className={ac(
                          'content-health ' + (item.valid === false ? 'invalid' : 'valid'),
                        )}
                      />
                      <b>{item.name || item.id}</b>
                    </span>
                    <small>
                      {item.summary || item.warning || t('content.purpose_not_filled_in')}
                    </small>
                  </span>
                  {item.metadata?.protected && <ShieldCheck size={13} aria-hidden="true" />}
                </button>
              ))
            ) : (
              <div className={ac('content-no-result')}>
                {query
                  ? t('content.no_matching_capability_content')
                  : t('content.this_category_is_still_empty')}
              </div>
            )}
          </div>
        )}
      </aside>
      {selected && (
        <aside className={ac('content-files')}>
          <header>
            <div>
              <FolderOpen size={15} aria-hidden="true" />
              <span>{selected}</span>
            </div>
            <button
              className={ac('icon-btn')}
              title={t('content.new_file')}
              aria-label={t('content.new_file')}
              onClick={() => setAddingFile(!addingFile)}
            >
              <Plus size={14} />
            </button>
          </header>
          {addingFile && (
            <div className={ac('file-create')}>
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
                aria-label={t('content.new_file')}
                disabled={!newFile.trim()}
                onClick={() => void createFile()}
              >
                <Check size={13} />
              </button>
            </div>
          )}
          <div className={ac('file-tree')}>
            {fileList.map((file) => (
              <button
                key={file.path}
                className={ac(activeFile === file.path ? 'active' : '')}
                disabled={!file.editable}
                title={file.editable ? file.path : t('content.this_file_cannot_be_edited_online')}
                onClick={() => void selectFile(file.path)}
              >
                <span>
                  <b>{file.path}</b>
                  <small>
                    {file.editable
                      ? Number(file.size_bytes).toLocaleString() + ' B'
                      : t('content.view_only')}
                  </small>
                </span>
                {file.primary && <i>{t('content.primary')}</i>}
              </button>
            ))}
          </div>
          <footer>{t('content.only_utf_8_text_is_editable_scripts_are_never')}</footer>
        </aside>
      )}
      <section className={ac('content-editor')} aria-label={editorTitle}>
        {hasDraft ? (
          <>
            <h2 className={ac('content-editor-heading')}>{editorTitle}</h2>
            <header className={ac('content-editor-head')}>
              <div className={ac('content-editor-path')}>
                <span
                  className={ac('source-status ' + (dirty ? 'dirty' : ''))}
                  title={dirty ? t('common.unsaved_changes') : t('content.content_is_synced')}
                />
                <code>
                  <b>{selected || newId || t('content.directory_id_2')}</b>
                  <i>/</i>
                  {activeFile || primaryFile}
                </code>
                {isPrimaryFile && <Tag tone={'accent'}>{t('content.primary')}</Tag>}
              </div>
              <div className={ac('content-editor-facts')}>
                <span>YAML + MD</span>
                <span>UTF-8</span>
                <b>{t('common.count_lines', { count: meta.lines })}</b>
                <b>{t('content.count_blank_lines', { count: blankLines })}</b>
                <b>{new Blob([raw]).size.toLocaleString()} B</b>
              </div>
              <button
                type="button"
                className={ac('content-editor-close')}
                aria-label={t('common.off')}
                title={t('common.off')}
                onClick={closeEditor}
              >
                <X size={15} />
              </button>
            </header>
            {!selected && (
              <section className={ac('source-create-card')}>
                <div className={ac('source-create-mark')}>
                  <FileCode2 size={20} />
                </div>
                <div>
                  <span>{t('content.new_source_definition')}</span>
                  <h3>{t('content.create_label', { label: kindLabel })}</h3>
                  <p>{t('content.the_template_is_ready_set_a_directory_id_then')}</p>
                </div>
                <label>
                  <span>{t('content.directory_id')}</span>
                  <input
                    autoFocus
                    className={ac(newId && (!idValid || idTaken) ? 'invalid' : '')}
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
                      ? t('content.this_id_already_exists')
                      : !newId || idValid
                        ? t('content.letters_numbers_dots_hyphens_or_underscores')
                        : t('content.the_id_contains_unsupported_characters')}
                  </small>
                </label>
              </section>
            )}
            {activeItem?.valid === false && (
              <NoticeBanner tone="danger" role="alert">
                <TriangleAlert size={16} />
                {activeItem.warning}
              </NoticeBanner>
            )}
            <div className={ac('source-schema')}>
              <span>{t('content.required_fields')}</span>
              <code>{CONTENT_SOURCE_GUIDE[kind].required}</code>
              <i aria-hidden="true" />
              <p>{t(CONTENT_SOURCE_GUIDE[kind].tip)}</p>
              <ShortcutKeys>Ctrl S</ShortcutKeys>
            </div>
            <div className={ac('content-editor-body')}>
              <LineNumberTextarea
                wrapperClassName={ac('source-line-number-field')}
                showSummary={false}
                className={ac('source-editor')}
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
                aria-label={t('content.capability_source')}
              />
            </div>
            {actionError && (
              <NoticeBanner tone="danger" role="alert">
                <TriangleAlert size={16} />
                {actionError}
              </NoticeBanner>
            )}
            {message && (
              <NoticeBanner tone="success" role="status">
                <Check size={16} />
                {message}
              </NoticeBanner>
            )}
            <footer className={ac('content-editor-foot')}>
              <Tag shape="pill" tone={saveStateTone} dot>
                {saveState}
              </Tag>
              <div className={ac('content-editor-actions')}>
                {selected && !isPrimaryFile && (
                  <Button
                    variant="danger"
                    className={ac('danger-outline')}
                    onClick={() => void deleteFile()}
                  >
                    <Trash2 size={14} />
                    {t('content.delete_file')}
                  </Button>
                )}
                {selected && isPrimaryFile && (
                  <Button
                    variant="danger"
                    className={ac('danger-outline')}
                    onClick={() => void deleteAbility()}
                  >
                    <Trash2 size={14} />
                    {t('content.delete_capability')}
                  </Button>
                )}
                <Button
                  variant="primary"
                  className={ac('primary')}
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
          <div className={ac('content-welcome')}>
            <div className={ac('welcome-orbit')}>
              <Sparkles size={28} />
              <i />
              <i />
            </div>
            <h3>{editorTitle}</h3>
            <p>{editorNote}</p>
            <Button variant="outline" className={ac('ghost')} onClick={startNew}>
              <Plus size={14} />
              {itemCount
                ? t('content.new_label', { label: kindLabel })
                : t('content.create_the_first_item')}
            </Button>
          </div>
        )}
      </section>
    </div>
  )
}
