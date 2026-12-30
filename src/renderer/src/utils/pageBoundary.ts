function coveredTop(pane: Element): number {
  if (!pane.matches('.agent-timeline, .csv-wrap')) return 0
  const rect = pane.getBoundingClientRect()
  const y = rect.top + parseFloat(getComputedStyle(pane).paddingTop) + 1
  const header = document.elementFromPoint(rect.left + rect.width / 2, y)?.closest('.agent-msg.user, .csv-table th')
  return header && pane.contains(header) ? header.getBoundingClientRect().bottom - rect.top : 0
}

function hasInnerScroller(target: EventTarget | null, pane: Element): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== pane; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(el).overflowY)) return true
  }
  return false
}

// The D200 sends one vertical wheel event per page. Its estimate uses OS window
// dimensions, so measure the actual movement, including short final pages.
export function watchPageBoundary(viewport: HTMLElement | null): (() => void) | undefined {
  if (!viewport) return
  const frame = viewport instanceof HTMLIFrameElement ? viewport : null
  const pane = frame ? frame.contentDocument?.scrollingElement : viewport
  if (!pane) return
  const scrollTarget = frame ? pane.ownerDocument : viewport
  let dismiss: (() => void) | undefined

  const wheel = (event: Event): void => {
    const input = event as WheelEvent
    dismiss?.()
    if (input.ctrlKey || input.metaKey || input.altKey || input.shiftKey || input.deltaX || !input.deltaY) return
    const height = pane.clientHeight
    const unit = input.deltaMode === WheelEvent.DOM_DELTA_PAGE ? height :
      input.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1
    const distance = Math.abs(input.deltaY) * unit
    if (distance < Math.max(120, height / 2) || pane.scrollHeight <= height) return

    const down = input.deltaY > 0
    const start = pane.scrollTop
    if (down ? start + height >= pane.scrollHeight - 1 : start <= 0) return
    const chat = pane.matches('.agent-timeline')
    if (chat && hasInnerScroller(input.target, pane)) return
    const edge = down ? height : coveredTop(pane)
    if (chat && input.cancelable) {
      // The top of the overlap is hidden by the old question when paging up,
      // but by the *new* question when paging down. Measure it before paint.
      input.preventDefault()
      if (down) pane.scrollTop = start + Math.min(distance, height)
      const pinned = down ? coveredTop(pane) : edge
      const visible = pinned < height ? height - pinned : height
      const limit = Math.max(1, Math.floor(visible - Math.min(40, visible / 4)))
      const step = Math.min(distance, limit)
      pane.scrollTop = start + (down ? step : -step)
    }
    const marker = document.createElement('div')
    marker.className = 'page-boundary'
    marker.dataset.direction = down ? 'down' : 'up'
    marker.setAttribute('aria-hidden', 'true')
    const controller = new AbortController()
    const { signal } = controller
    // Hidden or busy windows can take longer than 250 ms to deliver their
    // first scroll event. Start the no-movement timeout after the next paint.
    let timer: number | undefined
    const frameId = window.requestAnimationFrame(() => {
      if (!marker.isConnected) timer = window.setTimeout(clear, 250)
    })

    function clear(): void {
      controller.abort()
      window.cancelAnimationFrame(frameId)
      window.clearTimeout(timer)
      marker.remove()
      dismiss = undefined
    }

    dismiss = clear
    window.addEventListener('resize', clear, { signal })
    window.addEventListener('pointerdown', clear, { signal, capture: true })
    window.addEventListener('keydown', clear, { signal, capture: true })
    scrollTarget.addEventListener('scroll', () => {
      const delta = pane.scrollTop - start
      if (!delta && !marker.isConnected) return
      if (!delta || (delta > 0) !== down || !viewport.isConnected) return clear()
      const rect = viewport.getBoundingClientRect()
      const y = Math.max(down ? coveredTop(pane) : 0, Math.min(height, edge - delta))
      marker.style.top = rect.top + viewport.clientTop + y + 'px'
      marker.style.left = rect.left + viewport.clientLeft + 'px'
      marker.style.width = pane.clientWidth + 'px'
      if (!marker.isConnected) {
        document.body.append(marker)
        window.clearTimeout(timer)
        timer = window.setTimeout(clear, 1650)
        // Ignore a prior scrollend queued before this wheel actually moved the pane.
        scrollTarget.addEventListener('scrollend', () => {
          scrollTarget.addEventListener('scroll', clear, { signal })
        }, { once: true, signal })
      }
    }, { signal })
  }

  // Capture before Chromium's compositor applies the scroll. A passive listener
  // can already see the new offset, even on the first wheel input.
  scrollTarget.addEventListener('wheel', wheel, { capture: true, passive: false })
  return () => {
    dismiss?.()
    scrollTarget.removeEventListener('wheel', wheel, true)
  }
}
