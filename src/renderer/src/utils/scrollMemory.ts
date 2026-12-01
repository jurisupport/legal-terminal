import { useCallback, useLayoutEffect, useRef, type RefObject, type UIEvent } from 'react'

export interface SavedScrollPosition {
  top: number
  left: number
}

const defaultScrollStore = new Map<string, SavedScrollPosition>()

export function getSavedScroll(
  key: string,
  store: Map<string, SavedScrollPosition> = defaultScrollStore
): SavedScrollPosition | undefined {
  return store.get(key)
}

export function setSavedScroll(
  key: string,
  pos: SavedScrollPosition,
  store: Map<string, SavedScrollPosition> = defaultScrollStore
): void {
  store.set(key, pos)
}

export function clearSavedScroll(
  keyOrPrefix: string,
  opts?: { prefix?: boolean; store?: Map<string, SavedScrollPosition> }
): void {
  const store = opts?.store ?? defaultScrollStore
  if (!opts?.prefix) {
    store.delete(keyOrPrefix)
    return
  }
  for (const k of [...store.keys()]) {
    if (k.startsWith(keyOrPrefix)) store.delete(k)
  }
}

/**
 * 스크롤 가능한 컨테이너가 언마운트·숨김·탭 전환을 거쳐도 원래 scrollTop/scrollLeft를
 * 깜빡임 없이 복원한다. 사용자가 휠·클릭·터치·키보드로 스크롤을 시작하면 즉시 복원을 멈춘다.
 */
export function useScrollMemory(
  ref: RefObject<HTMLElement | null>,
  key: string | null | undefined,
  options?: {
    store?: Map<string, SavedScrollPosition>
    /** 비동기 목록이 뒤늦게 높이를 채울 때를 대비한 안정화 대기 시간(ms). 기본 120ms. */
    settleMs?: number
    /** true일 때만 복원 실행(display: none → visible 전환 대응). 기본 true. */
    active?: boolean
    /** 높이가 바뀔 때 재적용 트리거용 선택적 키(예: 아이템 수). */
    contentSignature?: number | string
  }
): {
  onScroll: (event: UIEvent<HTMLElement>) => void
  reset: () => void
} {
  const store = options?.store ?? defaultScrollStore
  const settleMs = options?.settleMs ?? 120
  const active = options?.active ?? true
  const restoringRef = useRef(false)
  const keyRef = useRef(key)
  keyRef.current = key

  const onScroll = useCallback(
    (event: UIEvent<HTMLElement>) => {
      if (restoringRef.current) return
      const currentKey = keyRef.current
      if (!currentKey) return
      const el = event.currentTarget
      // display: none 직후 숨겨진 요소의 0 값으로 덮어쓰지 않는다.
      if (el.clientHeight === 0 && el.scrollHeight === 0) return
      store.set(currentKey, { top: el.scrollTop, left: el.scrollLeft })
    },
    [store]
  )

  const reset = useCallback(() => {
    const currentKey = keyRef.current
    if (currentKey) store.delete(currentKey)
    if (ref.current) {
      ref.current.scrollTop = 0
      ref.current.scrollLeft = 0
    }
  }, [ref, store])

  useLayoutEffect(() => {
    if (!active || !key) return
    const el = ref.current
    if (!el) return
    const saved = store.get(key)
    if (!saved || (saved.top <= 0 && saved.left <= 0)) {
      // 이 키에 저장된 위치가 없으면 이전 뷰의 잔여 스크롤을 0으로 정리
      el.scrollTop = 0
      el.scrollLeft = 0
      return
    }

    let stopped = false
    restoringRef.current = true

    const apply = (): void => {
      if (stopped || !ref.current) return
      if (saved.top > 0) ref.current.scrollTop = saved.top
      if (saved.left > 0) ref.current.scrollLeft = saved.left
    }

    const finish = (): void => {
      stopped = true
      restoringRef.current = false
    }

    apply()
    let raf2 = 0
    let timer = 0
    const raf1 = window.requestAnimationFrame(() => {
      apply()
      raf2 = window.requestAnimationFrame(() => {
        apply()
        if (settleMs > 0) {
          timer = window.setTimeout(() => {
            apply()
            restoringRef.current = false
          }, settleMs)
        } else {
          restoringRef.current = false
        }
      })
    })

    el.addEventListener('wheel', finish, { passive: true, once: true })
    el.addEventListener('pointerdown', finish, { passive: true, once: true })
    el.addEventListener('touchstart', finish, { passive: true, once: true })
    el.addEventListener('keydown', finish, { passive: true, once: true })

    return () => {
      finish()
      window.cancelAnimationFrame(raf1)
      if (raf2) window.cancelAnimationFrame(raf2)
      if (timer) window.clearTimeout(timer)
      el.removeEventListener('wheel', finish)
      el.removeEventListener('pointerdown', finish)
      el.removeEventListener('touchstart', finish)
      el.removeEventListener('keydown', finish)
    }
  }, [active, key, options?.contentSignature, ref, settleMs, store])

  return { onScroll, reset }
}
