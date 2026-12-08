import { useEffect, useRef, useState, type AriaAttributes, type Key, type ReactNode } from 'react'
import css from './DataTable.module.css'

export type DataTableColumn<Row> = {
  id: string
  header: ReactNode
  cell: (row: Row) => ReactNode
  cellProps?: (row: Row) => { className?: string; title?: string }
  rowHeader?: boolean
  sort?: AriaAttributes['aria-sort']
}

type DataTableProps<Row> = {
  rows: readonly Row[]
  columns: readonly DataTableColumn<Row>[]
  rowKey: (row: Row) => Key
  empty: ReactNode
  className?: string
  scrollClassName?: string
} & ({ label: string; labelledBy?: never } | { label?: never; labelledBy: string })

export function DataTable<Row>({
  rows,
  columns,
  rowKey,
  empty,
  label,
  labelledBy,
  className,
  scrollClassName,
}: DataTableProps<Row>) {
  const viewport = useRef<HTMLDivElement>(null)
  const table = useRef<HTMLTableElement>(null)
  const [overflows, setOverflows] = useState(false)

  useEffect(() => {
    const scroller = viewport.current
    const content = table.current
    if (!scroller || !content) return
    const measure = () => setOverflows(scroller.scrollWidth > scroller.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={viewport}
      className={[css.scroll, scrollClassName].filter(Boolean).join(' ')}
      role={overflows ? 'region' : undefined}
      aria-label={overflows ? label : undefined}
      aria-labelledby={overflows ? labelledBy : undefined}
      tabIndex={overflows ? 0 : undefined}
    >
      <table
        ref={table}
        className={[css.table, className].filter(Boolean).join(' ')}
        aria-label={label}
        aria-labelledby={labelledBy}
      >
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.id} scope="col" aria-sort={column.sort}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length ? (
            rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((column) => {
                  const props = column.cellProps?.(row)
                  const value = column.cell(row)
                  return column.rowHeader ? (
                    <th key={column.id} scope="row" {...props}>
                      {value}
                    </th>
                  ) : (
                    <td key={column.id} {...props}>
                      {value}
                    </td>
                  )
                })}
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={columns.length}>{empty}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
