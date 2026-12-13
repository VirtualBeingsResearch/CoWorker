/**
 * Shared main-line / sprite subject switcher used by Identity, Runtime, and
 * MemoryCenter. Syncs the chosen sprite id with the URL `subject` parameter
 * so switching sections or reloading keeps the same subject in view.
 */
import { useMemo } from 'react';
import { Sparkles } from 'lucide-react';
import { Select, type SelectEntry } from '@coworker/ui/primitives';
import { api, useLoad, useUrlParam } from './primitives';
import { SPRITE_ID_PATTERN, sortSprites, type SpriteListItem } from './sprites';
import { t } from '../i18n/admin';

/** Appends `?sprite=<id>` (or `&sprite=<id>`) to an admin API path when scoped to a sprite. */
export function withSpriteQuery(pathname: string, spriteId?: string | null): string {
  const id = (spriteId || '').trim();
  if (!id) return pathname;
  const sep = pathname.includes('?') ? '&' : '?';
  return `${pathname}${sep}sprite=${encodeURIComponent(id)}`;
}

export type AdminSubjectState = {
  /** Empty string for the main line, otherwise the selected sprite's id. */
  subjectId: string;
  setSubjectId: (next: string) => void;
  sprites: SpriteListItem[];
  selectedSprite: SpriteListItem | null;
  archived: boolean;
  unavailable: boolean;
  /** Display name of the active subject (sprite name or host name). */
  subjectName: string;
  options: SelectEntry[];
};

export function useAdminSubject(hostName: string): AdminSubjectState {
  const [urlSubject, setUrlSubject] = useUrlParam('subject', SPRITE_ID_PATTERN);
  const spritesLoad = useLoad(() => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites').catch(() => ({ sprites: [] })), []);
  const sprites = useMemo(() => sortSprites(spritesLoad.data?.sprites || []), [spritesLoad.data?.sprites]);
  const selectedSprite = useMemo(
    () => (urlSubject ? sprites.find(item => item.manifest.id === urlSubject) ?? null : null),
    [sprites, urlSubject],
  );
  // A missing sprite is not permission to fall back to the host's records.
  const subjectId = urlSubject;
  const unavailable = Boolean(urlSubject && !spritesLoad.loading && !selectedSprite);
  const options = useMemo<SelectEntry[]>(() => {
    const entries: SelectEntry[] = [
      { value: '', label: hostName ? t('主线 · {{name}}', { name: hostName }) : t('主线') },
    ];
    if (sprites.length > 0) {
      entries.push({
        label: t('精灵'),
        options: sprites.map(item => ({
          value: item.manifest.id,
          label: item.manifest.status === 'archived'
            ? t('{{name}}（已归档）', { name: item.manifest.name })
            : item.manifest.name,
        })),
      });
    }
    if (urlSubject && !selectedSprite) entries.push({ value: urlSubject, label: urlSubject, disabled: true });
    return entries;
  }, [hostName, sprites, urlSubject, selectedSprite]);
  return {
    subjectId,
    setSubjectId: setUrlSubject,
    sprites,
    selectedSprite,
    archived: selectedSprite?.manifest.status === 'archived',
    unavailable,
    subjectName: selectedSprite?.manifest.name || hostName,
    options,
  };
}

export function SubjectBar({
  subject,
  onChange,
  extraLinks,
}: {
  subject: AdminSubjectState;
  /** Optional custom change handler (e.g. unsaved-changes confirmation). */
  onChange?: (next: string) => void;
  extraLinks?: Array<{ href: string; label: string }>;
}) {
  const handleChange = onChange ?? subject.setSubjectId;
  return <><div className="subject-bar">
    <div className="subject-picker">
      <span>{t('当前对象')}</span>
      <Select aria-label={t('选择对象')} value={subject.subjectId} onChange={handleChange} options={subject.options} />
    </div>
    <div className="row-actions">
      {subject.subjectId && !subject.unavailable && extraLinks?.map(link => (
        <a key={link.href} className="ghost mini" href={link.href}>{t(link.label)}</a>
      ))}
      {subject.subjectId && !subject.unavailable && <a className="ghost mini" href={`?section=sprites&sprite=${encodeURIComponent(subject.subjectId)}`}><Sparkles size={13} />{t('打开精灵页')}</a>}
    </div>
  </div>{subject.unavailable && <p className="notice error" role="alert">{t('web.hub.sprite_unavailable')}</p>}</>;
}
