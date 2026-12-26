import type { ReactNode } from 'react'
import { Button } from '../primitives/Button.js'
import { Chevron } from '../icons/index.js'
import css from './Pagination.module.css'

export type PaginationProps =
  | {
      mode?: 'pages'
      page: number
      totalPages: number
      onPageChange: (page: number) => void
      prevLabel: string
      nextLabel: string
      summary?: ReactNode
      className?: string
    }
  | {
      mode: 'loadMore'
      hasMore: boolean
      loading: boolean
      onLoadMore: () => void
      loadMoreLabel: string
      loadingLabel: string
      summary?: ReactNode
      className?: string
    }

/** Footer controls for paged or incrementally loaded lists. */
export function Pagination(props: PaginationProps) {
  if (props.mode === 'loadMore') {
    const { hasMore, loading, onLoadMore, loadMoreLabel, loadingLabel, summary, className } = props
    return (
      <div className={[css.bar, className].filter(Boolean).join(' ')} data-cw-pagination>
        <span className={css.summary} role="status">
          {summary}
        </span>
        {hasMore && (
          <Button type="button" variant="outline" size="sm" disabled={loading} onClick={onLoadMore}>
            {loading ? loadingLabel : loadMoreLabel}
          </Button>
        )}
      </div>
    )
  }
  const { page, totalPages, onPageChange, prevLabel, nextLabel, summary, className } = props
  return (
    <div className={[css.bar, className].filter(Boolean).join(' ')} data-cw-pagination>
      <span className={css.summary} role="status">
        {summary}
      </span>
      <div className={css.pages}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <Chevron className={css.mirror} />
          {prevLabel}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          {nextLabel}
          <Chevron />
        </Button>
      </div>
    </div>
  )
}
