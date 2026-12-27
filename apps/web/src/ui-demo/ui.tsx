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
    <section className="demo-section" id={id}>
      <h2 className="demo-section-title">{text(title[0], title[1])}</h2>
      {note && <p className="demo-section-note">{text(note[0], note[1])}</p>}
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
    <div className="demo-example">
      <h3 className="demo-example-title">{text(title[0], title[1])}</h3>
      <div
        className={
          flow === 'row'
            ? 'demo-stage'
            : flow === 'col'
              ? 'demo-stage demo-stage-col'
              : 'demo-stage demo-stage-fill'
        }
      >
        {children}
      </div>
      {caption && <p className="demo-caption">{text(caption[0], caption[1])}</p>}
    </div>
  )
}

export function Row({ children }: { children: ReactNode }) {
  return <div className="demo-row">{children}</div>
}
