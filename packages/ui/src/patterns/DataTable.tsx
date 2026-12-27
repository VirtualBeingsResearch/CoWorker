import type { AriaAttributes, Key, ReactNode } from 'react'
import { useScrollableRegion } from '../hooks/scrollableRegion.js'
import { Skeleton } from '../primitives/Skeleton.js'
import { ChevronDown, ChevronUp } from '../icons/index.js'
import css from './DataTable.module.css'

const INTERACTIVE_ROW_CHILD =
  'button, a[href], input, select, textarea, summary, [role="button"], [role="link"]'

export type DataTableColumn<Row> = {
  id: string
  header: ReactNode
  cell: (row: Row) => ReactNode
  cellProps?: (row: Row) => { className?: string; title?: string }
  rowHeader?: boolean
  sort?: AriaAttributes['aria-sort']
  /** Renders the header as a sort button wired to `onSort`. */
  sortable?: boolean
  /** Runs when a sortable header is activated. */
  onSort?: () => void
}

type DataTableProps<Row> = {
  rows: readonly Row[]
  columns: readonly DataTableColumn<Row>[]
  rowKey: (row: Row) => Key
  empty: ReactNode
  className?: string
  scrollClassName?: string
  /** Highlights the row with this key as the current selection. */
  selectedRowKey?: Key
  /** Activates a row by click or Enter; the row becomes focusable. */
  onRowClick?: (row: Row) => void
  /** Replaces body rows with skeleton placeholders while loading. */
  loading?: boolean
  /** Skeleton row count; defaults to 4. */
  loadingRows?: number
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
  selectedRowKey,
  onRowClick,
  loading,
  loadingRows = 4,
}: DataTableProps<Row>) {
  const { viewport, content } = useScrollableRegion(
    labelledBy === undefined ? { label } : { labelledBy },
  )

  return (
    <div ref={viewport} className={[css.scroll, scrollClassName].filter(Boolean).join(' ')}>
      <table
        ref={content}
        className={[css.table, className].filter(Boolean).join(' ')}
        aria-label={label}
        aria-labelledby={labelledBy}
        aria-busy={loading || undefined}
      >
        <thead>
          <tr>
            {columns.map((column) => {
              if (!column.sortable || !column.onSort) {
                return (
                  <th key={column.id} scope="col" aria-sort={column.sort}>
                    {column.header}
                  </th>
                )
              }
              const ascending = column.sort === 'ascending'
              const descending = column.sort === 'descending'
              return (
                <th key={column.id} scope="col" aria-sort={column.sort}>
                  <button
                    type="button"
                    className={css.sort}
                    onClick={column.onSort}
                    aria-label={typeof column.header === 'string' ? column.header : undefined}
                  >
                    {column.header}
                    {ascending ? (
                      <ChevronUp size={14} />
                    ) : descending ? (
                      <ChevronDown size={14} />
                    ) : (
                      <ChevronDown size={14} className={css.sortIdle} />
                    )}
                  </button>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {loading ? (
            Array.from({ length: loadingRows }, (_, index) => (
              <tr key={`loading-${index}`} aria-hidden="true">
                {columns.map((column) => (
                  <td key={column.id}>
                    <Skeleton rows={1} />
                  </td>
                ))}
              </tr>
            ))
          ) : rows.length ? (
            rows.map((row) => {
              const key = rowKey(row)
              const selectable = Boolean(onRowClick)
              return (
                <tr
                  key={key}
                  data-cw-selected={key === selectedRowKey || undefined}
                  data-cw-clickable={selectable || undefined}
                  tabIndex={selectable ? 0 : undefined}
                  onClick={
                    selectable
                      ? (event) => {
                          if (
                            event.target !== event.currentTarget &&
                            (event.target as Element | null)?.closest(INTERACTIVE_ROW_CHILD)
                          )
                            return
                          onRowClick?.(row)
                        }
                      : undefined
                  }
                  onKeyDown={
                    selectable
                      ? (event) => {
                          if (event.target !== event.currentTarget) return
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onRowClick?.(row)
                          }
                        }
                      : undefined
                  }
                >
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
              )
            })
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
