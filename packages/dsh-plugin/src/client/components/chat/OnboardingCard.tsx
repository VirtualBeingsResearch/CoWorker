import * as React from 'react'
import type { CoworkerStore } from '../../store.js'
import { Button, TextInput } from '../ui.js'
import type { Translate } from './shared.js'

/** First-run prompt that records the name used for the human in every chat. */
export function OnboardingCard(props: {
  t: Translate
  actions: CoworkerStore
}): React.ReactElement {
  const { t, actions } = props
  const [name, setName] = React.useState('')
  const [busy, setBusy] = React.useState<'save' | 'skip' | null>(null)

  const save = async (value: string): Promise<void> => {
    if (busy) return
    setBusy('save')
    try {
      await actions.setUserProfileName(value, true)
    } catch {
      // The shared error banner reports the transport failure.
    } finally {
      setBusy(null)
    }
  }

  const skip = async (): Promise<void> => {
    if (busy) return
    setBusy('skip')
    try {
      await actions.setUserProfileName('', true)
    } catch {
      // The shared error banner reports the transport failure.
    } finally {
      setBusy(null)
    }
  }

  return React.createElement(
    'div',
    {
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
          maxWidth: 430,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          padding: 22,
        },
      },
      React.createElement(
        'div',
        { style: { fontSize: 18, fontWeight: 600, lineHeight: '26px' } },
        t('onboarding.title'),
      ),
      React.createElement(
        'div',
        { style: { fontSize: 13, lineHeight: '20px', opacity: 0.78 } },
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
            void save(name)
          }
        },
      }),
      React.createElement(
        'div',
        { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 } },
        React.createElement(
          Button,
          { small: true, variant: 'ghost', disabled: busy !== null, onClick: () => void skip() },
          t('onboarding.skip'),
        ),
        React.createElement(
          Button,
          { small: true, primary: true, disabled: busy !== null, onClick: () => void save(name) },
          t('onboarding.save'),
        ),
      ),
    ),
  )
}
