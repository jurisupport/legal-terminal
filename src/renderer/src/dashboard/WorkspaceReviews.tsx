import { useEffect, useRef } from 'react'
import type { DeckBoardCard } from '../../../shared/deckBridge'

export default function WorkspaceReviews({ items, onSelect }: {
  items: DeckBoardCard[]
  onSelect: (item: DeckBoardCard) => void
}): JSX.Element {
  const panel = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const outside = (event: PointerEvent): void => {
      const el = panel.current
      if (el?.open && !el.contains(event.target as Node)) el.open = false
    }
    const escape = (event: KeyboardEvent): void => {
      const el = panel.current
      if (event.key !== 'Escape' || !el?.open) return
      el.open = false
      el.querySelector('summary')?.focus()
      event.stopPropagation()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [])
  const reviews = items.filter(item => item.lane === 'review')
  return (
    <details ref={panel} className="workspace-reviews">
      <summary>확인 필요 <span>{reviews.length}</span></summary>
      <ul aria-label="확인 필요 세션">
        {reviews.map(item => (
          <li key={item.key}>
            <button type="button" onClick={() => {
              if (panel.current) panel.current.open = false
              onSelect(item)
            }}>
              <strong>{item.title}</strong>
              <small>{item.caseLabel} · {item.statusBadge}</small>
            </button>
          </li>
        ))}
      </ul>
    </details>
  )
}
