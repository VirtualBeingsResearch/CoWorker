import { useCompositionGuard } from '@coworker/ui/keyboard-composition';
import { useState } from 'react';
import { RefreshCw, Search, X, Plus, Check, ChevronRight, Pencil, FileText, Save, SlidersHorizontal, Trash2, Users } from 'lucide-react';
import { Button, Input, SearchField, Select } from '@coworker/ui/primitives';
import { DataList, MasterDetailLayout, MasterDetailPane } from '@coworker/ui/patterns';
import type { Json } from './settings/types';
import { t } from '../i18n/admin';
import { LineNumberTextarea } from './LineNumberTextarea';
import { useLoad, api, Loading, Panel, Field } from './primitives';

type PersonAliasView = {
  participant_id: string;
  conversation_id?: string | null;
  channel: string;
  notes: string[];
};

type PersonView = {
  person_id: string;
  display_name: string;
  notes: string[];
  aliases: PersonAliasView[];
  created_at: string;
  updated_at: string;
};

function keyedAliases(aliases: PersonAliasView[]) {
  const occurrences = new Map<string, number>();
  return aliases.map(alias => {
    const identity = JSON.stringify([alias.channel, alias.participant_id, alias.conversation_id ?? null]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return { alias, key: `${identity}:${occurrence}` };
  });
}

function personMatchesQuery(person: PersonView, query: string) {
  return [
    person.display_name,
    person.person_id,
    ...person.aliases.flatMap(alias => [alias.channel, alias.participant_id, alias.conversation_id || '']),
  ].some(value => value.toLocaleLowerCase().includes(query));
}

export function PeopleView() {
  const { guards: guardComposition } = useCompositionGuard();
  const people = useLoad(() => api<{ persons: PersonView[] }>('/api/admin/persons'), []);
  const [draftName, setDraftName] = useState('');
  const [personQuery, setPersonQuery] = useState('');
  const [addingPerson, setAddingPerson] = useState(false);
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notesEdit, setNotesEdit] = useState<{ personId: string; text: string } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState('');

  const persons = people.data?.persons ?? [];
  const normalizedQuery = personQuery.trim().toLocaleLowerCase();
  const visiblePeople = normalizedQuery
    ? persons.filter(person => personMatchesQuery(person, normalizedQuery))
    : persons;
  const selectionPool = visiblePeople.length ? visiblePeople : persons;
  const selectedPerson = selectionPool.find(person => person.person_id === selectedPersonId) ?? selectionPool[0] ?? null;
  const card = useLoad(async () => selectedPerson ? {
    person: selectedPerson,
    ...await api<{ content: string }>(`/api/admin/persons/${selectedPerson.person_id}/card`),
  } : null, [selectedPerson]);
  const currentCard = card.data?.person === selectedPerson ? card.data : null;
  const cardLoading = card.loading || (!currentCard && !card.error);
  const savedNotes = (selectedPerson?.notes ?? []).join('\n');
  const notesDraft = notesEdit && notesEdit.personId === selectedPerson?.person_id ? notesEdit.text : savedNotes;

  const selectPerson = (next: string | null) => {
    if (next !== selectedPerson?.person_id) {
      setRenamingId(null);
      setDeletingId(null);
      setMergeTargetId('');
      setNotesEdit(null);
      setError(null);
    }
    setSelectedPersonId(next);
  };

  const changeQuery = (value: string) => {
    const query = value.trim().toLocaleLowerCase();
    const matches = query ? persons.filter(person => personMatchesQuery(person, query)) : persons;
    if (selectedPerson && matches.length && !matches.includes(selectedPerson)) selectPerson(matches[0].person_id);
    setPersonQuery(value);
  };

  if (!people.data) return <Loading error={people.error} />;

  const create = async () => {
    const name = draftName.trim();
    if (!name) return;
    setBusy(true); setError(null);
    try {
      const created = await api<PersonView>('/api/admin/persons', { method: 'POST', body: JSON.stringify({ display_name: name }) });
      setDraftName('');
      setPersonQuery('');
      setAddingPerson(false);
      selectPerson(created.person_id);
      await people.reload();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  const startRename = (person: PersonView) => {
    setRenamingId(person.person_id);
    setNameDraft(person.display_name);
  };

  const rename = async (person: PersonView) => {
    const name = nameDraft.trim();
    if (name === person.display_name) {
      setRenamingId(null);
      return;
    }
    setBusy(true); setError(null);
    try {
      await api<Json>(`/api/admin/persons/${person.person_id}`, { method: 'PATCH', body: JSON.stringify({ display_name: name }) });
      setRenamingId(null);
      await people.reload();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  const remove = async (person: PersonView) => {
    setBusy(true); setError(null);
    try {
      await api<Json>(`/api/admin/persons/${person.person_id}`, { method: 'DELETE' });
      setDeletingId(null);
      selectPerson(null);
      await people.reload();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  const merge = async (keep: PersonView) => {
    if (!mergeTargetId) return;
    setBusy(true); setError(null);
    try {
      await api<Json>(`/api/admin/persons/${keep.person_id}/merge`, { method: 'POST', body: JSON.stringify({ other_person_id: mergeTargetId }) });
      setMergeTargetId('');
      await people.reload();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  const saveNotes = async () => {
    if (!selectedPerson) return;
    setBusy(true); setError(null);
    try {
      const notes = notesDraft.split('\n').map(s => s.trim()).filter(Boolean);
      await api<Json>(`/api/admin/persons/${selectedPerson.person_id}`, { method: 'PATCH', body: JSON.stringify({ notes }) });
      await people.reload();
      setNotesEdit(current => current?.personId === selectedPerson.person_id && current.text === notesDraft ? null : current);
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  const others = selectedPerson
    ? people.data.persons.filter(person => person.person_id !== selectedPerson.person_id)
    : [];
  const notesChanged = notesDraft !== savedNotes;
  const personName = (person: PersonView) => person.display_name || t('未命名人物');
  const personInitial = (person: PersonView) => Array.from(personName(person))[0]?.toUpperCase() || '?';

  return <div className="page-stack">
    <Panel title="人物目录" note="人物是跨信道的「关系」：同一真人的多个地址绑定到一个 person_id；画像由搭档在对话中维护。" className="people-panel" action={<Button variant="outline" size="sm" className="ghost mini" disabled={people.loading} onClick={() => void people.reload()}><RefreshCw size={14} />{t('重新读取')}</Button>}>
      {(error || people.error || card.error) && <div className="notice error">{error || people.error || card.error}</div>}
      <MasterDetailLayout className="people-workbench">
        <MasterDetailPane as="aside" className="people-directory">
          <div className="people-directory-tools">
            <SearchField
              aria-label={t('搜索人物')}
              value={personQuery}
              onChange={changeQuery}
              placeholder={t('搜索人物')}
              decoration={{
                className: 'person-search',
                icon: <Search size={15} aria-hidden="true" />,
                clear: {
                  label: t('清空搜索'),
                  title: t('清空'),
                  className: 'person-search-clear',
                  icon: <X size={13} aria-hidden="true" />,
                },
              }}
            />
            <button type="button" className={`person-add-toggle${addingPerson ? ' active' : ''}`} aria-expanded={addingPerson} aria-controls="person-create-form" aria-label={t('添加人物')} title={t('添加人物')} onClick={() => setAddingPerson(open => !open)}><Plus size={16} /></button>
          </div>
          {addingPerson && <div className="person-create" id="person-create-form">
            <label htmlFor="person-create-name">{t('添加人物')}</label>
            <div className="person-create-row"><Input autoFocus id="person-create-name" value={draftName} onChange={event => setDraftName(event.target.value)} onKeyDown={event => { if (guardComposition(event.nativeEvent)) return; if (event.key === 'Enter' && draftName.trim()) void create(); if (event.key === 'Escape') setAddingPerson(false); }} placeholder={t('输入人物称呼')} /><Button variant="primary" className="primary" aria-label={t('新建人物')} title={t('新建人物')} disabled={busy || !draftName.trim()} onClick={() => void create()}><Check size={15} /></Button></div>
          </div>}
          <div className="people-directory-heading"><span>{normalizedQuery ? t('搜索结果') : t('人物')}</span><b>{normalizedQuery ? `${visiblePeople.length}/${people.data.persons.length}` : people.data.persons.length}</b></div>
          {people.data.persons.length === 0 ? (
            <div className="person-directory-empty">{t('暂无人物：搭档会在对话中通过 persona 工具建立')}</div>
          ) : visiblePeople.length === 0 ? (
            <div className="person-directory-empty searched"><Search size={18} /><span>{t('没有匹配的人物')}</span></div>
          ) : (
            <DataList
              className="person-list"
              aria-label={t('人物')}
              items={visiblePeople}
              itemKey={person => person.person_id}
              renderItem={person => {
                const selected = person === selectedPerson;
                return <button type="button" className={`person-row${selected ? ' selected' : ''}`} aria-pressed={selected} onClick={() => selectPerson(person.person_id)}>
                  <span className="person-avatar">{personInitial(person)}</span>
                  <span className="person-list-copy"><b>{personName(person)}</b><small>{person.aliases.length ? t('{{count}} 个联系地址', { count: person.aliases.length }) : t('还没有联系地址')}</small></span>
                  <ChevronRight size={15} />
                </button>;
              }}
            />
          )}
        </MasterDetailPane>
        <MasterDetailPane as="section" className="person-detail">
          {selectedPerson ? <>
            <header className="person-profile-head">
              <span className="person-avatar large">{personInitial(selectedPerson)}</span>
              <div className="person-identity-copy">
                {renamingId === selectedPerson.person_id ? <div className="person-name-editor">
                  <input autoFocus aria-label={t('人物名称')} value={nameDraft} onChange={event => setNameDraft(event.target.value)} onKeyDown={event => { if (guardComposition(event.nativeEvent)) return; if (event.key === 'Enter') void rename(selectedPerson); if (event.key === 'Escape') setRenamingId(null); }} />
                  <span className="person-name-editor-actions">
                    <button type="button" className="person-name-confirm" aria-label={t('保存')} title={t('保存')} disabled={busy} onClick={() => void rename(selectedPerson)}><Check size={16} /></button>
                    <button type="button" className="person-name-cancel" aria-label={t('取消')} title={t('取消')} disabled={busy} onClick={() => setRenamingId(null)}><X size={15} /></button>
                  </span>
                </div> : <div className="person-name-display"><h3>{personName(selectedPerson)}</h3><Button variant="outline" size="sm" className="ghost mini" disabled={busy} onClick={() => startRename(selectedPerson)}><Pencil size={13} />{t('编辑名称')}</Button></div>}
                <code className="person-id">{selectedPerson.person_id}</code>
              </div>
            </header>
            <section className="person-detail-section">
              <header><div><b>{t('联系地址')}</b><small>{t('来自不同信道、但属于同一个人的身份')}</small></div><span>{selectedPerson.aliases.length}</span></header>
              {selectedPerson.aliases.length > 0 ? <div className="person-aliases">{keyedAliases(selectedPerson.aliases).map(({ alias, key }) => <span className="alias-chip" key={key} title={[alias.conversation_id ? `conversation: ${alias.conversation_id}` : '', ...(alias.notes ?? [])].filter(Boolean).join('\n')}><em>{alias.channel || t('信道')}</em><code>{alias.participant_id}{alias.conversation_id ? ` · ${alias.conversation_id}` : ''}</code></span>)}</div> : <p className="person-section-empty">{t('还没有联系地址；搭档可以在对话中绑定。')}</p>}
            </section>
            <section className="person-detail-section person-card-section">
              <header><div><b>{t('人物画像')}</b><small>{t('画像由人物备注和联系地址共同组成')}</small></div><FileText size={16} /></header>
              <div className={`person-card-preview${cardLoading ? ' loading' : ''}`}>{cardLoading ? <Loading /> : <pre>{currentCard?.content || t('暂无记录')}</pre>}</div>
              <Field label={t('个性化备注（每行一条）')}><LineNumberTextarea rows={7} value={notesDraft} onChange={event => setNotesEdit({ personId: selectedPerson.person_id, text: event.target.value })} placeholder={t('每行一条备注：称呼、关系、背景、偏好…')} /></Field>
              <div className="person-note-actions"><small>{t('保存后会立即更新人物画像')}</small><Button variant="primary" className="primary" disabled={busy || !notesChanged} onClick={() => void saveNotes()}><Save size={15} />{t('保存备注')}</Button></div>
            </section>
            <details className="person-maintenance">
              <summary><SlidersHorizontal size={15} /><span><b>{t('整理人物资料')}</b><small>{t('合并重复人物或删除当前人物')}</small></span><ChevronRight size={14} /></summary>
              <div>
                {others.length > 0 && <section><label>{t('把重复人物并入当前人物')}</label><div><Select className="person-merge-select" aria-label={t('把重复人物并入当前人物')} value={mergeTargetId} onChange={setMergeTargetId} options={[{ value: '', label: t('选择要并入的人物…') }, ...others.map(other => ({ value: other.person_id, label: personName(other) }))]} /><Button variant="outline" className="ghost" disabled={busy || !mergeTargetId} onClick={() => void merge(selectedPerson)}>{t('合并资料')}</Button></div><small>{t('当前 person_id 会保留，另一个人物的地址和备注会合并进来。')}</small></section>}
                <section className="person-delete-zone"><label>{t('删除当前人物')}</label><button className={deletingId === selectedPerson.person_id ? 'danger-solid' : 'danger-outline'} disabled={busy} onClick={() => { if (deletingId === selectedPerson.person_id) void remove(selectedPerson); else setDeletingId(selectedPerson.person_id); }}><Trash2 size={14} />{deletingId === selectedPerson.person_id ? t('确认删除？') : t('删除人物')}</button></section>
              </div>
            </details>
          </> : <div className="person-detail-empty"><Users size={28} /><b>{t('选择一个人物')}</b><p>{t('在左侧选择人物后，这里会显示名称、联系地址和画像。')}</p></div>}
        </MasterDetailPane>
      </MasterDetailLayout>
    </Panel>
  </div>;
}
