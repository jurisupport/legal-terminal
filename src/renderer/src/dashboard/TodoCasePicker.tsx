import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { JsCase } from '../env'
import { matchesSearch } from '../search/sessionSearch'
import { caseLabel, caseParties } from './useTodoCases'

interface Props {
  label: string
  cases: JsCase[]
  value: string
  onChange: (id: string) => void
  clearLabel?: string
}

export default function TodoCasePicker({ label, cases, value, onChange, clearLabel }: Props): JSX.Element {
  const listId = useId()
  const [query, setQuery] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const activeRow = useRef<HTMLSpanElement>(null)
  const open = query !== null
  const selectedIndex = value ? cases.findIndex((c) => c.id === value) : -1
  const selected = cases[selectedIndex]
  const text = selected ? caseLabel(selected) || selected.id : value
  const results = useMemo(() => {
    if (!query?.trim()) return cases
    return cases.filter((c) => matchesSearch([caseLabel(c) || c.id], query))
  }, [cases, query])
  const current = Math.min(active, results.length - 1)
  useEffect(() => {
    if (open) activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [open, current, query])

  function showCases(): void {
    if (open) return
    setQuery('')
    setActive(Math.max(0, selectedIndex))
  }

  function choose(id: string): void {
    onChange(id)
    setQuery(null)
  }

  return (
    <span className="todo-case-picker">
      <input
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-autocomplete="list"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && current >= 0 ? `${listId}-${current}` : undefined}
        autoComplete="off"
        placeholder="사건명·당사자명·사건번호 검색"
        title={text || clearLabel}
        value={query ?? text}
        onFocus={(e) => e.currentTarget.select()}
        onClick={showCases}
        onChange={(e) => { setQuery(e.target.value); setActive(0) }}
        onBlur={() => setQuery(null)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) {
              showCases()
            } else {
              setActive(Math.max(0, Math.min(results.length - 1, current + (e.key === 'ArrowDown' ? 1 : -1))))
            }
          } else if (open && (e.key === 'Enter' || e.key === 'Escape')) {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Escape') setQuery(null)
            else if (results[current]) choose(results[current].id)
          }
        }}
      />
      {value && clearLabel && (
        <button type="button" className="todo-case-clear" aria-label={`${label} 선택 해제`} title={clearLabel}
          onMouseDown={(e) => e.preventDefault()} onClick={() => choose('')}>×</button>
      )}
      {open && (
        <span role="listbox" id={listId} aria-label={label} className="todo-case-results"
          onMouseDown={(e) => e.preventDefault()}>
          {!results.length && <span className="muted" role="status">일치하는 사건이 없습니다.</span>}
          {results.map((c, index) => (
            <span
              key={c.id}
              role="option"
              id={`${listId}-${index}`}
              aria-selected={c.id === value}
              ref={index === current ? activeRow : null}
              className={index === current ? 'active' : ''}
              onClick={(e) => { e.preventDefault(); choose(c.id) }}
            >
              <strong>{[c.caseName, c.caseNumber].filter(Boolean).join(' · ') || '사건명 미등록'}</strong>
              <span>{[caseParties(c), c.court].filter(Boolean).join(' · ') || (!c.caseName && !c.caseNumber ? c.id : '')}</span>
            </span>
          ))}
        </span>
      )}
    </span>
  )
}
