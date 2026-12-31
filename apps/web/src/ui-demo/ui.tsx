import { dc } from './demoStyles'
import type { ReactNode } from 'react'
import { useText } from './text'

export function DemoSection({
  id,
  title,
  note,
  children,
}: {
  id: string
  title: [string, string]
  note?: [string, string]
  children: ReactNode
}) {
  const text = useText()
  return (
    <section className={dc('demo-section')} id={id}>
      <h2 className={dc('demo-section-title')}>{text(title[0], title[1])}</h2>
      {note && <p className={dc('demo-section-note')}>{text(note[0], note[1])}</p>}
      {children}
    </section>
  )
}

export function Demo({
  title,
  caption,
  children,
  flow = 'row',
}: {
  title: [string, string]
  caption?: [string, string]
  children: ReactNode
  flow?: 'row' | 'col' | 'fill'
}) {
  const text = useText()
  return (
    <div className={dc('demo-example')}>
      <h3 className={dc('demo-example-title')}>{text(title[0], title[1])}</h3>
      <div
        className={dc(
          flow === 'row'
            ? 'demo-stage'
            : flow === 'col'
              ? 'demo-stage demo-stage-col'
              : 'demo-stage demo-stage-fill',
        )}
      >
        {children}
      </div>
      {caption && <p className={dc('demo-caption')}>{text(caption[0], caption[1])}</p>}
    </div>
  )
}

export function Row({ children }: { children: ReactNode }) {
  return <div className={dc('demo-row')}>{children}</div>
}
