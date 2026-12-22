import type { AriaAttributes, Key, ReactNode } from 'react'
import { useScrollableRegion } from '../hooks/scrollableRegion.js'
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
