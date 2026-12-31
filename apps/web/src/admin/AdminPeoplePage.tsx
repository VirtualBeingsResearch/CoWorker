import { ac } from './adminStyles'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { useCallback, useMemo, useState } from 'react'
import { Check, Plus, RefreshCw, Search, X } from 'lucide-react'
import { Button, Input, SearchField, Select } from '@coworker/ui/primitives'
import { NoticeBanner, DataList, MasterDetailLayout, MasterDetailPane } from '@coworker/ui/patterns'
import type { Json } from './settings/types'
import { useAdminI18n } from '../i18n/admin'
import { LineNumberTextarea } from './LineNumberTextarea'
import { useDateTime } from '../lib/DateTimeContext'
import { useLoad, api, Loading, Field } from './primitives'
import { usePageChrome, type HubChrome } from './pageChrome'

type PersonAliasView = {
  participant_id: string
  conversation_id?: string | null
  channel: string
  notes: string[]
}

type PersonView = {
  person_id: string
  display_name: string
  notes: string[]
  aliases: PersonAliasView[]
  created_at: string
  updated_at: string
}

function keyedAliases(aliases: PersonAliasView[]) {
  const occurrences = new Map<string, number>()
  return aliases.map((alias) => {
    const identity = JSON.stringify([
      alias.channel,
      alias.participant_id,
      alias.conversation_id ?? null,
    ])
    const occurrence = occurrences.get(identity) ?? 0
    occurrences.set(identity, occurrence + 1)
    return { alias, key: `${identity}:${occurrence}` }
  })
}

function personMatchesQuery(person: PersonView, query: string) {
  return [
    person.display_name,
    person.person_id,
    ...person.aliases.flatMap((alias) => [
      alias.channel,
      alias.participant_id,
      alias.conversation_id || '',
    ]),
  ].some((value) => value.toLocaleLowerCase().includes(query))
}

/** The distinct channel prefixes this person is reachable on. */
function personChannels(person: PersonView): string[] {
  return [
    ...new Set(
      person.aliases
        .map((alias) => alias.channel || alias.participant_id.split(':')[0] || '')
        .filter(Boolean),
    ),
  ]
}

export function PeopleView() {
  const { formatDateTime } = useDateTime()
  const { guards: guardComposition } = useCompositionGuard()
  const { language, t } = useAdminI18n()
  const people = useLoad(() => api<{ persons: PersonView[] }>('/api/admin/persons'), [])
  const { loading: peopleLoading, reload: reloadPeople } = people
  const [draftName, setDraftName] = useState('')
  const [personQuery, setPersonQuery] = useState('')
  const [addingPerson, setAddingPerson] = useState(false)
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notesEdit, setNotesEdit] = useState<{ personId: string; text: string } | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [mergeTargetId, setMergeTargetId] = useState('')
  const [merging, setMerging] = useState(false)

  const persons = people.data?.persons ?? []
  const normalizedQuery = personQuery.trim().toLocaleLowerCase()
  const visiblePeople = normalizedQuery
    ? persons.filter((person) => personMatchesQuery(person, normalizedQuery))
    : persons
  const selectionPool = visiblePeople.length ? visiblePeople : persons
  const selectedPerson =
    selectionPool.find((person) => person.person_id === selectedPersonId) ??
    selectionPool[0] ??
    null
  const card = useLoad(
    async () =>
      selectedPerson
        ? {
            person: selectedPerson,
            ...(await api<{ content: string }>(
              `/api/admin/persons/${selectedPerson.person_id}/card`,
            )),
          }
        : null,
    [selectedPerson],
  )
  const currentCard = card.data?.person === selectedPerson ? card.data : null
  const cardLoading = card.loading || (!currentCard && !card.error)
  const savedNotes = (selectedPerson?.notes ?? []).join('\n')
  const notesDraft =
    notesEdit && notesEdit.personId === selectedPerson?.person_id ? notesEdit.text : savedNotes

  const openCreate = useCallback(() => {
    setAddingPerson((open) => !open)
    setRenamingId(null)
    setDeletingId(null)
    setMerging(false)
    setError(null)
  }, [])

  const chrome = useMemo<HubChrome>(
    () => ({
      description: t('people.a_person_is_a_cross_channel_relationship'),
      actions: (
        <>
          <Button
            variant="primary"
            onClick={openCreate}
            aria-expanded={addingPerson}
            aria-controls="person-create-form"
          >
            <Plus size={14} aria-hidden="true" />
            {t('people.new_person')}
          </Button>
          <Button variant="outline" disabled={peopleLoading} onClick={() => void reloadPeople()}>
            <RefreshCw size={14} aria-hidden="true" />
            {t('common.reload')}
          </Button>
        </>
      ),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized chrome copy
    [addingPerson, language, openCreate, peopleLoading, reloadPeople],
  )
  usePageChrome(chrome, [chrome])

  const selectPerson = (next: string | null) => {
    if (next !== selectedPerson?.person_id) {
      setRenamingId(null)
      setDeletingId(null)
      setMergeTargetId('')
      setMerging(false)
      setNotesEdit(null)
      setError(null)
    }
    setSelectedPersonId(next)
  }

  const changeQuery = (value: string) => {
    const query = value.trim().toLocaleLowerCase()
    const matches = query ? persons.filter((person) => personMatchesQuery(person, query)) : persons
    if (selectedPerson && matches.length && !matches.includes(selectedPerson))
      selectPerson(matches[0].person_id)
    setPersonQuery(value)
  }

  if (!people.data) return <Loading error={people.error} />

  const create = async () => {
    const name = draftName.trim()
    if (!name) return
    setBusy(true)
    setError(null)
    try {
      const created = await api<PersonView>('/api/admin/persons', {
        method: 'POST',
        body: JSON.stringify({ display_name: name }),
      })
      setDraftName('')
      setPersonQuery('')
      setAddingPerson(false)
      selectPerson(created.person_id)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const startRename = (person: PersonView) => {
    setRenamingId(person.person_id)
    setNameDraft(person.display_name)
    setMerging(false)
  }

  const rename = async (person: PersonView) => {
    const name = nameDraft.trim()
    if (name === person.display_name) {
      setRenamingId(null)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await api<Json>(`/api/admin/persons/${person.person_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ display_name: name }),
      })
      setRenamingId(null)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (person: PersonView) => {
    setBusy(true)
    setError(null)
    try {
      await api<Json>(`/api/admin/persons/${person.person_id}`, { method: 'DELETE' })
      setDeletingId(null)
      selectPerson(null)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const merge = async (keep: PersonView) => {
    if (!mergeTargetId) return
    setBusy(true)
    setError(null)
    try {
      await api<Json>(`/api/admin/persons/${keep.person_id}/merge`, {
        method: 'POST',
        body: JSON.stringify({ other_person_id: mergeTargetId }),
      })
      setMergeTargetId('')
      setMerging(false)
      await people.reload()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const saveNotes = async () => {
    if (!selectedPerson) return
    setBusy(true)
    setError(null)
    try {
      const notes = notesDraft
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
      await api<Json>(`/api/admin/persons/${selectedPerson.person_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ notes }),
      })
      await people.reload()
      setNotesEdit((current) =>
        current?.personId === selectedPerson.person_id && current.text === notesDraft
          ? null
          : current,
      )
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  const others = selectedPerson
    ? people.data.persons.filter((person) => person.person_id !== selectedPerson.person_id)
    : []
  const notesChanged = notesDraft !== savedNotes
  const personName = (person: PersonView) => person.display_name || t('people.unnamed_person')
  const personInitial = (person: PersonView) =>
    Array.from(personName(person))[0]?.toUpperCase() || '?'
  const aliasRows = selectedPerson ? keyedAliases(selectedPerson.aliases) : []

  return (
    <MasterDetailLayout className={ac('people-workbench')}>
      <MasterDetailPane as="aside" className={ac('people-directory')}>
        <div className={ac('people-directory-tools')}>
          <SearchField
            aria-label={t('people.search_people')}
            value={personQuery}
            onChange={changeQuery}
            placeholder={t('people.search_people')}
            decoration={{
              className: ac('person-search'),
              icon: <Search size={15} aria-hidden="true" />,
              clear: {
                label: t('common.clear_search'),
                title: t('common.clear'),
                icon: <X size={13} aria-hidden="true" />,
              },
            }}
          />
        </div>
        {addingPerson && (
          <div className={ac('person-create')} id="person-create-form">
            <label htmlFor="person-create-name">{t('people.add_person')}</label>
            <div className={ac('person-create-row')}>
              <Input
                autoFocus
                id="person-create-name"
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                onKeyDown={(event) => {
                  if (guardComposition(event.nativeEvent)) return
                  if (event.key === 'Enter' && draftName.trim()) void create()
                  if (event.key === 'Escape') setAddingPerson(false)
                }}
                placeholder={t('people.enter_a_name')}
              />
              <Button
                variant="primary"
                className={ac('primary')}
                aria-label={t('people.new_person')}
                title={t('people.new_person')}
                disabled={busy || !draftName.trim()}
                onClick={() => void create()}
              >
                <Check size={15} />
              </Button>
            </div>
          </div>
        )}
        {people.data.persons.length === 0 ? (
          <div className={ac('person-directory-empty')}>
            {t('people.no_people_yet_the_agent_creates_them_with_the')}
          </div>
        ) : visiblePeople.length === 0 ? (
          <div className={ac('person-directory-empty searched')}>
            <Search size={18} />
            <span>{t('people.no_matching_people')}</span>
          </div>
        ) : (
          <DataList
            className={ac('person-list')}
            aria-label={t('common.people')}
            items={visiblePeople}
            itemKey={(person) => person.person_id}
            renderItem={(person) => {
              const selected = person === selectedPerson
              const channels = personChannels(person)
              return (
                <button
                  type="button"
                  className={ac(`person-row${selected ? ' selected' : ''}`)}
                  aria-pressed={selected}
                  onClick={() => selectPerson(person.person_id)}
                >
                  <span className={ac('person-avatar')} aria-hidden="true">
                    {personInitial(person)}
                  </span>
                  <span className={ac('person-list-copy')}>
                    <b>{personName(person)}</b>
                    <small>
                      {channels.length
                        ? channels.join(' · ')
                        : t('people.no_contact_addresses_yet')}
                    </small>
                  </span>
                  <span className={ac('person-channel-count')}>
                    <b>{channels.length}</b>
                    {t('common.channel')}
                  </span>
                </button>
              )
            }}
          />
        )}
      </MasterDetailPane>
      <MasterDetailPane as="section" className={ac('person-detail')}>
        {selectedPerson ? (
          <>
            <header className={ac('person-profile-head')}>
              <span className={ac('person-avatar large')} aria-hidden="true">
                {personInitial(selectedPerson)}
              </span>
              <div className={ac('person-identity-copy')}>
                {renamingId === selectedPerson.person_id ? (
                  <div className={ac('person-name-editor')}>
                    <input
                      autoFocus
                      aria-label={t('people.person_name')}
                      value={nameDraft}
                      onChange={(event) => setNameDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (guardComposition(event.nativeEvent)) return
                        if (event.key === 'Enter') void rename(selectedPerson)
                        if (event.key === 'Escape') setRenamingId(null)
                      }}
                    />
                    <span className={ac('person-name-editor-actions')}>
                      <button
                        type="button"
                        className={ac('person-name-confirm')}
                        aria-label={t('common.save')}
                        title={t('common.save')}
                        disabled={busy}
                        onClick={() => void rename(selectedPerson)}
                      >
                        <Check size={16} />
                      </button>
                      <button
                        type="button"
                        className={ac('person-name-cancel')}
                        aria-label={t('common.cancel')}
                        title={t('common.cancel')}
                        disabled={busy}
                        onClick={() => setRenamingId(null)}
                      >
                        <X size={15} />
                      </button>
                    </span>
                  </div>
                ) : (
                  <div className={ac('person-name-display')}>
                    <h2>{personName(selectedPerson)}</h2>
                  </div>
                )}
                <small className={ac('person-meta-line')}>
                  <code>{selectedPerson.person_id}</code>
                  <span aria-hidden="true">·</span>
                  <span>
                    {t('common.updated_time', { time: formatDateTime(selectedPerson.updated_at) })}
                  </span>
                </small>
              </div>
              <div className={ac('person-head-actions')}>
                <button
                  type="button"
                  className={ac('ghost mini')}
                  disabled={busy}
                  onClick={() => startRename(selectedPerson)}
                >
                  {t('people.rename')}
                </button>
                {others.length > 0 && (
                  <button
                    type="button"
                    className={ac(merging ? 'ghost mini active' : 'ghost mini')}
                    aria-expanded={merging}
                    aria-controls="person-merge-panel"
                    disabled={busy}
                    onClick={() => setMerging((open) => !open)}
                  >
                    {t('people.merge_persons')}
                  </button>
                )}
                <button
                  type="button"
                  className={ac(
                    deletingId === selectedPerson.person_id
                      ? 'danger-solid mini'
                      : 'danger-outline mini',
                  )}
                  disabled={busy}
                  onClick={() => {
                    if (deletingId === selectedPerson.person_id) void remove(selectedPerson)
                    else setDeletingId(selectedPerson.person_id)
                  }}
                >
                  {deletingId === selectedPerson.person_id
                    ? t('people.confirm_delete')
                    : t('common.delete')}
                </button>
              </div>
            </header>

            {(error || card.error) && (
              <NoticeBanner tone="danger" role="alert">
                {error || card.error}
              </NoticeBanner>
            )}

            {merging && others.length > 0 && (
              <div className={ac('person-merge-panel')} id="person-merge-panel">
                <div className={ac('person-merge-row')}>
                  <Select
                    className={ac('person-merge-select')}
                    aria-label={t('people.merge_a_duplicate_into_this_person')}
                    value={mergeTargetId}
                    onChange={setMergeTargetId}
                    options={[
                      { value: '', label: t('people.choose_a_person_to_merge') },
                      ...others.map((other) => ({
                        value: other.person_id,
                        label: personName(other),
                      })),
                    ]}
                  />
                  <Button
                    variant="outline"
                    className={ac('ghost')}
                    disabled={busy || !mergeTargetId}
                    onClick={() => void merge(selectedPerson)}
                  >
                    {t('people.merge_data')}
                  </Button>
                </div>
                <small>{t('people.the_current_person_id_is_kept_the_other_persons')}</small>
              </div>
            )}

            <section className={ac('person-card')}>
              <header>
                <h3>
                  {t('people.cross_channel_identity_bindings')}{' '}
                  <span className={ac('person-card-count')}>({selectedPerson.aliases.length})</span>
                </h3>
                <small className={ac('person-card-hint')}>
                  {t('people.identities_from_different_channels_that_belong')}
                </small>
              </header>
              {aliasRows.length > 0 ? (
                <div className={ac('person-alias-rows')}>
                  {aliasRows.map(({ alias, key }) => {
                    const hint = (alias.notes ?? []).join(' · ') || alias.conversation_id || ''
                    return (
                      <div
                        className={ac('person-alias-row')}
                        key={key}
                        title={[
                          alias.conversation_id ? `conversation: ${alias.conversation_id}` : '',
                          ...(alias.notes ?? []),
                        ]
                          .filter(Boolean)
                          .join('\n')}
                      >
                        <span className={ac('person-alias-channel')}>
                          {alias.channel || t('common.channel')}
                        </span>
                        <code className={ac('person-alias-address')}>{alias.participant_id}</code>
                        {hint && <span className={ac('person-alias-hint')}>{hint}</span>}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className={ac('person-section-empty')}>
                  {t('people.no_contact_addresses_yet_the_agent_can_bind_one')}
                </p>
              )}
            </section>

            <section className={ac('person-card')}>
              <header>
                <h3>
                  {t('people.persona_profile_maintained_by_your_partner')}{' '}
                  <code className={ac('person-card-file')}>card.md</code>
                </h3>
                <small className={ac('person-card-hint')}>
                  {t('people.updated_automatically_by_your_partner')}
                </small>
              </header>
              <div className={ac(`person-card-preview${cardLoading ? ' loading' : ''}`)}>
                {cardLoading ? (
                  <Loading />
                ) : (
                  <pre>{currentCard?.content || t('people.nothing_recorded_yet')}</pre>
                )}
              </div>
            </section>

            <section className={ac('person-card person-notes-card')}>
              <header>
                <h3>{t('people.notes')}</h3>
                <button
                  type="button"
                  className={ac('primary mini')}
                  disabled={busy || !notesChanged}
                  onClick={() => void saveNotes()}
                >
                  {t('people.save_notes')}
                </button>
              </header>
              <div className={ac('person-note-field')}>
                <Field label={t('people.notes_one_per_line')}>
                  <LineNumberTextarea
                    rows={6}
                    showSummary={false}
                    wrapperClassName={ac('person-note-editor')}
                    value={notesDraft}
                    onChange={(event) =>
                      setNotesEdit({ personId: selectedPerson.person_id, text: event.target.value })
                    }
                    placeholder={t('people.one_note_per_line_name_relationship_background')}
                  />
                </Field>
              </div>
              <small className={ac('person-note-hint')}>
                {t('people.saving_immediately_updates_the_persona_card')}
              </small>
            </section>
          </>
        ) : (
          <div className={ac('person-detail-empty')}>
            <b>{t('people.select_a_person')}</b>
            <p>{t('people.select_a_person_on_the_left_to_see_their_name')}</p>
          </div>
        )}
      </MasterDetailPane>
    </MasterDetailLayout>
  )
}
