import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { FilterBar } from '../../../ui/src/patterns/FilterBar.js'
import { SearchField } from '../../../ui/src/primitives/SearchField.js'

function Fixture() {
  const [query, setQuery] = useState('')
  const [published, setPublished] = useState(0)
  const [enterPresses, setEnterPresses] = useState(0)
  const [submitted, setSubmitted] = useState('')
  const [scope, setScope] = useState('all')
  const [reverse, setReverse] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const options = [
    { value: 'all', label: 'All' },
    { value: 'teams', label: 'Teams' },
    { value: 'retired', label: 'Retired', disabled: true },
  ]
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          setSubmitted(String(new FormData(event.currentTarget).get('query')))
        }}
      >
        <SearchField
          ref={input}
          name="query"
          aria-label="Filter people"
          value={query}
          onChange={(value) => {
            setQuery(value)
            setPublished((count) => count + 1)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') setEnterPresses((count) => count + 1)
          }}
          decoration={{
            className: 'people-search',
            icon: <span aria-hidden="true">?</span>,
            clear: { label: 'Clear search', className: 'people-search-clear', icon: '×' },
          }}
        />
        <button type="submit">Submit search</button>
      </form>
      <button type="button" onClick={() => input.current?.focus()}>
        Focus search
      </button>
      <output id="query">{query}</output>
      <output id="published">{published}</output>
      <output id="enter">{enterPresses}</output>
      <output id="submitted">{submitted}</output>
      <FilterBar
        label="Choose scope"
        className="scope-filter"
        activeClassName="active"
        appearance="inherit"
        value={scope}
        options={reverse ? [options[1]!, options[0]!, options[2]!] : options}
        onChange={(value) => {
          setScope(value)
          setReverse((current) => !current)
        }}
      />
    </>
  )
}

createRoot(document.getElementById('fixture')!).render(<Fixture />)
