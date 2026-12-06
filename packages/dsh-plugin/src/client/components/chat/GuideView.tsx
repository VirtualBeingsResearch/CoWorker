import * as React from 'react'
import {
  IconCheckCircleOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState } from '../../types.js'
import {
  Badge,
  Button,
  ChannelIcon,
  NetworkIcon,
  ShieldCheckIcon,
  SpaceIcon,
  colors,
} from '../ui.js'
import { computeChecklistStatus, type ChecklistItemStatus } from './guide.js'
import type { Translate } from './shared.js'

interface ConceptCardSpec {
  id: string
  icon: React.ReactNode
  titleKey: string
  items: ReadonlyArray<{ labelKey: string; descKey: string }>
}

const CONCEPT_CARDS: readonly ConceptCardSpec[] = [
  {
    id: 'roles',
    icon: React.createElement(IconSparkleRegular, { size: 14 }),
    titleKey: 'guide.concepts.roles.title',
    items: [
      { labelKey: 'guide.concepts.roles.mainLabel', descKey: 'guide.concepts.roles.mainDesc' },
      { labelKey: 'guide.concepts.roles.spriteLabel', descKey: 'guide.concepts.roles.spriteDesc' },
      { labelKey: 'guide.concepts.roles.nodeLabel', descKey: 'guide.concepts.roles.nodeDesc' },
    ],
  },
  {
    id: 'rooms',
    icon: React.createElement(IconUsersOutlineRegular, { size: 14 }),
    titleKey: 'guide.concepts.rooms.title',
    items: [
      { labelKey: 'guide.concepts.rooms.groupLabel', descKey: 'guide.concepts.rooms.groupDesc' },
      {
        labelKey: 'guide.concepts.rooms.channelLabel',
        descKey: 'guide.concepts.rooms.channelDesc',
      },
      { labelKey: 'guide.concepts.rooms.spaceLabel', descKey: 'guide.concepts.rooms.spaceDesc' },
    ],
  },
  {
    id: 'ownership',
    icon: React.createElement(ShieldCheckIcon, { size: 14 }),
    titleKey: 'guide.concepts.ownership.title',
    items: [
      {
        labelKey: 'guide.concepts.ownership.hostLabel',
        descKey: 'guide.concepts.ownership.hostDesc',
      },
      {
        labelKey: 'guide.concepts.ownership.mentionLabel',
        descKey: 'guide.concepts.ownership.mentionDesc',
      },
      {
        labelKey: 'guide.concepts.ownership.inviteLabel',
        descKey: 'guide.concepts.ownership.inviteDesc',
      },
    ],
  },
  {
    id: 'network',
    icon: React.createElement(NetworkIcon, { size: 14 }),
    titleKey: 'guide.concepts.network.title',
    items: [
      {
        labelKey: 'guide.concepts.network.directLabel',
        descKey: 'guide.concepts.network.directDesc',
      },
      {
        labelKey: 'guide.concepts.network.bridgeLabel',
        descKey: 'guide.concepts.network.bridgeDesc',
      },
      {
        labelKey: 'guide.concepts.network.migrationLabel',
        descKey: 'guide.concepts.network.migrationDesc',
      },
    ],
  },
]

/** Visual map explaining teammates, rooms, ownership, mentions, and federation. */
export function ConceptMapGrid(props: { t: Translate; compact?: boolean }): React.ReactElement {
  const { t, compact } = props
  const cards = compact ? CONCEPT_CARDS.slice(0, 3) : CONCEPT_CARDS
  return React.createElement(
    'div',
    { className: 'cw-guide-grid' },
    cards.map((card) =>
      React.createElement(
        'div',
        { key: card.id, className: 'cw-guide-concept-card' },
        React.createElement(
          'div',
          { className: 'cw-guide-concept-head' },
          React.createElement('span', { className: 'cw-guide-concept-icon' }, card.icon),
          React.createElement('span', null, t(card.titleKey)),
        ),
        React.createElement(
          'div',
          { className: 'cw-guide-concept-list' },
          card.items.map((item) =>
            React.createElement(
              'div',
              { key: item.labelKey, className: 'cw-guide-concept-item' },
              React.createElement('strong', null, t(item.labelKey)),
              ' · ',
              t(item.descKey),
            ),
          ),
        ),
      ),
    ),
  )
}

/** Interactive getting-started checklist that auto-detects progress and can be skipped. */
export function GettingStartedChecklist(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onOpenSettings: () => void
  onCreateRoom?: () => void
  onEditProfile?: () => void
  compact?: boolean
  hideSkip?: boolean
}): React.ReactElement {
  const { t, state, actions, onOpenSettings, onCreateRoom, onEditProfile, compact, hideSkip } =
    props
  const [busy, setBusy] = React.useState(false)
  const items = computeChecklistStatus(state)
  const doneCount = items.filter((item) => item.done).length
  const hasCoworkers = state.coworkers.length > 0

  const skipChecklist = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await actions.setChecklistDismissed(true)
    } catch {
      // Reported by the store error banner.
    } finally {
      setBusy(false)
    }
  }

  const actionFor = (
    item: ChecklistItemStatus,
  ): { label: string; onClick: () => void; disabled?: boolean } | null => {
    if (item.done) return null
    switch (item.id) {
      case 'profile':
        return {
          label: t('guide.checklist.action.profile'),
          onClick: onEditProfile ?? onOpenSettings,
        }
      case 'coworker':
        return {
          label: hasCoworkers
            ? t('guide.checklist.action.connectCoworker')
            : t('guide.checklist.action.addCoworker'),
          onClick: onOpenSettings,
        }
      case 'room':
        return {
          label: t('guide.checklist.action.createRoom'),
          onClick: () => {
            if (onCreateRoom && hasCoworkers) {
              onCreateRoom()
            } else {
              onOpenSettings()
            }
          },
        }
      case 'federation':
        return {
          label: t('guide.checklist.action.federation'),
          onClick: onOpenSettings,
        }
    }
  }

  return React.createElement(
    'section',
    {
      className: 'cw-card',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? 8 : 10,
        padding: compact ? 12 : 16,
      },
    },
    React.createElement(
      'div',
      { className: 'cw-guide-section-head' },
      React.createElement(
        'div',
        { style: { minWidth: 0 } },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          React.createElement(
            'span',
            { className: 'cw-guide-section-title' },
            t('guide.checklist.title'),
          ),
          React.createElement(
            Badge,
            { tone: doneCount === items.length ? 'success' : 'brand' },
            t('guide.checklist.progress', { done: doneCount, total: items.length }),
          ),
        ),
        !compact
          ? React.createElement(
              'div',
              { className: 'cw-guide-section-subtitle' },
              t('guide.checklist.subtitle'),
            )
          : null,
      ),
      !hideSkip
        ? React.createElement(
            Button,
            {
              small: true,
              variant: 'ghost',
              disabled: busy,
              onClick: () => void skipChecklist(),
            },
            t('guide.checklist.skip'),
          )
        : null,
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      items.map((item) => {
        const action = actionFor(item)
        return React.createElement(
          'div',
          {
            key: item.id,
            className: `cw-guide-checklist-item${item.done ? ' is-done' : ''}`,
          },
          item.done
            ? React.createElement(
                'span',
                { style: { color: colors.success, display: 'inline-flex', flex: '0 0 auto' } },
                React.createElement(IconCheckCircleOutlineRegular, { size: 16 }),
              )
            : React.createElement('span', { className: 'cw-guide-step-dot', 'aria-hidden': true }),
          React.createElement(
            'div',
            { style: { flex: 1, minWidth: 160 } },
            React.createElement(
              'div',
              {
                style: {
                  fontSize: 12,
                  fontWeight: 500,
                  color: colors.label,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  flexWrap: 'wrap',
                },
              },
              React.createElement('span', null, t(`guide.checklist.${item.id}.title`)),
              item.optional
                ? React.createElement(Badge, { tone: 'neutral' }, t('guide.checklist.optional'))
                : null,
            ),
            React.createElement(
              'div',
              { style: { fontSize: 11, lineHeight: '16px', color: colors.labelSecondary } },
              t(`guide.checklist.${item.id}.desc`),
            ),
          ),
          action
            ? React.createElement(
                Button,
                {
                  small: true,
                  variant: item.id === 'coworker' || item.id === 'room' ? 'outline' : 'ghost',
                  onClick: action.onClick,
                },
                action.label,
              )
            : React.createElement(Badge, { tone: 'success' }, t('guide.checklist.done')),
        )
      }),
    ),
  )
}

/** Always-accessible Getting Started Guide page reachable from the sidebar and settings. */
export function GuideView(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onOpenSettings: () => void
  onCreateRoom: () => void
}): React.ReactElement {
  const { t, state, actions, onOpenSettings, onCreateRoom } = props
  const [busy, setBusy] = React.useState<'restore' | 'restart' | null>(null)
  const dismissed = state.userProfile.checklistDismissed === true

  const restoreChecklist = async (): Promise<void> => {
    if (busy) return
    setBusy('restore')
    try {
      await actions.setChecklistDismissed(false)
    } catch {
      // Reported by the store error banner.
    } finally {
      setBusy(null)
    }
  }

  const restartWalkthrough = async (): Promise<void> => {
    if (busy) return
    setBusy('restart')
    try {
      await actions.restartGuide()
    } catch {
      // Reported by the store error banner.
    } finally {
      setBusy(null)
    }
  }

  return React.createElement(
    'div',
    { className: 'cw-guide-page' },
    React.createElement(
      'section',
      {
        className: 'cw-card',
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          padding: 16,
        },
      },
      React.createElement(
        'div',
        { style: { flex: '1 1 260px', minWidth: 0 } },
        React.createElement(
          'div',
          { style: { fontSize: 16, fontWeight: 600, lineHeight: '24px' } },
          t('guide.hero.title'),
        ),
        React.createElement(
          'div',
          {
            style: { fontSize: 12, lineHeight: '19px', color: colors.labelSecondary, marginTop: 4 },
          },
          t('guide.hero.subtitle'),
        ),
      ),
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        React.createElement(
          Button,
          {
            small: true,
            icon: React.createElement(IconRefreshOutlineRegular, { size: 14 }),
            disabled: busy !== null,
            onClick: () => void restartWalkthrough(),
          },
          t('guide.restartWalkthrough'),
        ),
        React.createElement(
          Button,
          {
            small: true,
            primary: true,
            icon: React.createElement(IconSettingsOutlineRegular, { size: 14 }),
            onClick: onOpenSettings,
          },
          t('settings.openCoworker'),
        ),
      ),
    ),
    dismissed
      ? React.createElement(
          'section',
          {
            className: 'cw-card',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              padding: '10px 14px',
            },
          },
          React.createElement(
            'div',
            { style: { fontSize: 12, color: colors.labelSecondary } },
            t('guide.checklist.dismissedHint'),
          ),
          React.createElement(
            Button,
            {
              small: true,
              variant: 'outline',
              disabled: busy !== null,
              onClick: () => void restoreChecklist(),
            },
            t('guide.checklist.restore'),
          ),
        )
      : React.createElement(GettingStartedChecklist, {
          t,
          state,
          actions,
          onOpenSettings,
          onCreateRoom,
        }),
    React.createElement(
      'section',
      { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      React.createElement(
        'div',
        null,
        React.createElement(
          'div',
          { className: 'cw-guide-section-title' },
          t('guide.concepts.title'),
        ),
        React.createElement(
          'div',
          { className: 'cw-guide-section-subtitle' },
          t('guide.concepts.subtitle'),
        ),
      ),
      React.createElement(ConceptMapGrid, { t }),
    ),
    React.createElement(
      'section',
      {
        className: 'cw-card',
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
          padding: 14,
        },
      },
      React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flex: '1 1 240px',
            minWidth: 0,
            fontSize: 12,
            lineHeight: '18px',
            color: colors.labelSecondary,
          },
        },
        React.createElement(ChannelIcon, { size: 14 }),
        React.createElement(SpaceIcon, { size: 14 }),
        React.createElement('span', null, t('guide.footerTip')),
      ),
      state.coworkers.length > 0
        ? React.createElement(
            Button,
            { small: true, onClick: onCreateRoom },
            t('guide.checklist.action.createRoom'),
          )
        : null,
    ),
  )
}
