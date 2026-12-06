import * as React from 'react'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState } from '../../types.js'
import { Badge, Button, TextInput, colors } from '../ui.js'
import { ConceptMapGrid, GettingStartedChecklist } from './GuideView.js'
import type { Translate } from './shared.js'

const TOTAL_STEPS = 3

/**
 * Interactive first-run walkthrough:
 * 1. Set the human's display name (pre-filled when re-triggered from Settings).
 * 2. Quick visual map of core concepts (main/sprite, group/channel/space, ownership/network).
 * 3. Live getting-started checklist with direct actions and an explicit skip option.
 */
export function OnboardingCard(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onOpenSettings: () => void
  onCreateRoom: () => void
}): React.ReactElement {
  const { t, state, actions, onOpenSettings, onCreateRoom } = props
  const [step, setStep] = React.useState<0 | 1 | 2>(0)
  const [name, setName] = React.useState(() => state.userProfile.name)
  const [busy, setBusy] = React.useState<'save' | 'skip' | 'skipChecklist' | null>(null)

  const finish = async (
    kind: 'save' | 'skip' | 'skipChecklist',
    options?: { dismissChecklist?: boolean; after?: () => void },
  ): Promise<void> => {
    if (busy) return
    setBusy(kind)
    try {
      const value =
        kind === 'skip' && step === 0
          ? state.userProfile.name
          : name.trim() || state.userProfile.name
      await actions.setUserProfileName(value, true, options?.dismissChecklist)
      options?.after?.()
    } catch {
      // The shared error banner reports the transport failure.
    } finally {
      setBusy(null)
    }
  }

  const advanceFromName = (): void => {
    if (busy) return
    setStep(1)
  }

  const maxWidth = step === 0 ? 460 : 720

  return React.createElement(
    'div',
    {
      className: 'cw-scroll',
      style: {
        flex: 1,
        minHeight: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        boxSizing: 'border-box',
        overflow: 'auto',
      },
    },
    React.createElement(
      'section',
      {
        className: 'cw-card',
        style: {
          width: '100%',
          maxWidth,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          padding: 22,
          margin: 'auto 0',
        },
      },
      React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            },
          },
          React.createElement(
            Badge,
            { tone: 'brand' },
            t('onboarding.stepBadge', { current: step + 1, total: TOTAL_STEPS }),
          ),
          React.createElement(
            Button,
            {
              small: true,
              variant: 'ghost',
              disabled: busy !== null,
              onClick: () => void finish('skip'),
            },
            t('onboarding.skip'),
          ),
        ),
        React.createElement(
          'div',
          { className: 'cw-guide-step-pills', 'aria-hidden': true },
          [0, 1, 2].map((index) =>
            React.createElement('span', {
              key: index,
              className: `cw-guide-step-pill${index <= step ? ' is-active' : ''}`,
            }),
          ),
        ),
      ),
      step === 0
        ? React.createElement(
            React.Fragment,
            null,
            React.createElement(
              'div',
              { style: { fontSize: 18, fontWeight: 600, lineHeight: '26px' } },
              t('onboarding.title'),
            ),
            React.createElement(
              'div',
              { style: { fontSize: 13, lineHeight: '20px', color: colors.labelSecondary } },
              t('onboarding.subtitle'),
            ),
            React.createElement(TextInput, {
              value: name,
              autoFocus: true,
              placeholder: t('onboarding.placeholder'),
              onChange: (event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value),
              onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  advanceFromName()
                }
              },
            }),
            React.createElement(
              'div',
              {
                style: {
                  display: 'flex',
                  gap: 8,
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  marginTop: 4,
                },
              },
              React.createElement(
                Button,
                {
                  small: true,
                  variant: 'ghost',
                  disabled: busy !== null,
                  onClick: () => void finish('save'),
                },
                t('onboarding.save'),
              ),
              React.createElement(
                Button,
                {
                  small: true,
                  primary: true,
                  disabled: busy !== null,
                  onClick: advanceFromName,
                },
                t('onboarding.next'),
              ),
            ),
          )
        : step === 1
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement(
                'div',
                null,
                React.createElement(
                  'div',
                  { style: { fontSize: 17, fontWeight: 600, lineHeight: '24px' } },
                  t('onboarding.conceptsTitle'),
                ),
                React.createElement(
                  'div',
                  {
                    style: {
                      fontSize: 12,
                      lineHeight: '19px',
                      color: colors.labelSecondary,
                      marginTop: 3,
                    },
                  },
                  t('onboarding.conceptsSubtitle'),
                ),
              ),
              React.createElement(ConceptMapGrid, { t }),
              React.createElement(
                'div',
                {
                  style: {
                    display: 'flex',
                    gap: 8,
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginTop: 4,
                  },
                },
                React.createElement(
                  Button,
                  { small: true, variant: 'ghost', onClick: () => setStep(0) },
                  t('onboarding.back'),
                ),
                React.createElement(
                  Button,
                  { small: true, primary: true, onClick: () => setStep(2) },
                  t('onboarding.next'),
                ),
              ),
            )
          : React.createElement(
              React.Fragment,
              null,
              React.createElement(
                'div',
                null,
                React.createElement(
                  'div',
                  { style: { fontSize: 17, fontWeight: 600, lineHeight: '24px' } },
                  t('onboarding.checklistTitle'),
                ),
                React.createElement(
                  'div',
                  {
                    style: {
                      fontSize: 12,
                      lineHeight: '19px',
                      color: colors.labelSecondary,
                      marginTop: 3,
                    },
                  },
                  t('onboarding.checklistSubtitle'),
                ),
              ),
              React.createElement(GettingStartedChecklist, {
                t,
                state: {
                  ...state,
                  userProfile: {
                    ...state.userProfile,
                    name: name.trim() || state.userProfile.name,
                  },
                },
                actions,
                compact: true,
                hideSkip: true,
                onEditProfile: () => setStep(0),
                onOpenSettings: () => void finish('save', { after: onOpenSettings }),
                onCreateRoom: () => void finish('save', { after: onCreateRoom }),
              }),
              React.createElement(
                'div',
                {
                  style: {
                    display: 'flex',
                    gap: 8,
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    marginTop: 4,
                  },
                },
                React.createElement(
                  Button,
                  {
                    small: true,
                    variant: 'ghost',
                    disabled: busy !== null,
                    onClick: () => setStep(1),
                  },
                  t('onboarding.back'),
                ),
                React.createElement(
                  'div',
                  { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  React.createElement(
                    Button,
                    {
                      small: true,
                      variant: 'outline',
                      disabled: busy !== null,
                      onClick: () => void finish('skipChecklist', { dismissChecklist: true }),
                    },
                    t('onboarding.skipChecklistAndFinish'),
                  ),
                  React.createElement(
                    Button,
                    {
                      small: true,
                      primary: true,
                      disabled: busy !== null,
                      onClick: () => void finish('save', { dismissChecklist: false }),
                    },
                    t('onboarding.finish'),
                  ),
                ),
              ),
            ),
    ),
  )
}
