import { useCallback, useEffect, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import PdfJsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline'
import { parseRecordOutline, type ParsedRecord } from './recordOutline'
import { appToast } from '../ui/AppFeedback'
import {
  IconChevronLeft,
  IconChevronRight,
  IconClaude,
  IconCrop,
  IconDownload,
  IconFitPage,
  IconFitWidth,
  IconHand,
  IconMinus,
  IconPlus,
  IconRotateLeft,
  IconRotateRight
} from '../icons/Icons'

export type PdfZoomMode = 'fit_page' | 'fit_width' | 'custom'
export interface PdfViewStatus {
  path: string
  page: number
  pages: number
  zoomPct: number
  zoomMode: PdfZoomMode
  rotation: number
  cropOn: boolean
  cropRatio: number
}
const CROP_OPTIONS = [0.05, 0.1, 0.15, 0.2, 0.25]
// 인접 페이지 프리렌더 비트맵 캐시 크기. 4장이면 앞뒤로 연속 넘김 시 재렌더 없이 순환된다.
const PAGE_BITMAP_CACHE_MAX = 4
interface PageBitmapEntry {
  bitmap: ImageBitmap
  visW: number
  visH: number
}
const WHEEL_SCROLL_SENSITIVITY = 0.45
const WHEEL_PAGE_TURN_THRESHOLD_PX = 90
const WHEEL_PAGE_TURN_LOCK_MS = 450
const isRemotePath = (p: string): boolean => p.startsWith('ssh://')
const isLocalCloudPath = (p: string): boolean =>
  p.includes('/OneDrive/') || p.includes('/Library/CloudStorage/OneDrive')
type PasswordPrompt = { reason: 'need' | 'incorrect' }
const PDF_PAN_EXCLUDE_SELECTOR =
  'input, textarea, button, select, a, [contenteditable="true"], .pdf-password, .textLayer span, .textLayer br'

function cleanPdfError(e: unknown): string {
  return (e instanceof Error ? e.message : String(e))
    .replace(/^Error invoking remote method '[^']+':\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

function resolveDefault(pdfZoom?: string): { mode: PdfZoomMode; scale: number } {
  if (pdfZoom === 'fit_width') return { mode: 'fit_width', scale: 1 }
  if (pdfZoom === 'fit_page' || !pdfZoom) return { mode: 'fit_page', scale: 1 }
  const n = parseInt(pdfZoom, 10)
  if (!Number.isNaN(n)) return { mode: 'custom', scale: n / 100 }
  return { mode: 'fit_page', scale: 1 }
}

function wheelDeltaPixels(e: WheelEvent): { x: number; y: number } {
  const unit =
    e.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 40
      : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? window.innerHeight
        : 1
  return { x: e.deltaX * unit, y: e.deltaY * unit }
}

/**
 * 전자소송기록 PDF 뷰어 (viewer-windows pdf_frame.py 포팅).
 * 배율: 쪽맞춤/폭맞춤/프리셋·회전·Ctrl 줌. 입력: 휠=페이지넘김, Ctrl+휠=줌,
 * ↑↓=스크롤(끝에서 페이지넘김), ←→/PageUp·Down=페이지, 드래그=팬. 여백 자르기(crop).
 */
export default function PdfViewer({
  path,
  onOutline,
  jumpTo,
  onNextDoc,
  onPrevDoc,
  cropOn,
  cropRatio,
  onCropOn,
  onCropRatio,
  onAskDoc,
  initialStatus,
  onStatus
}: {
  path: string
  onOutline?: (path: string, parsed: ParsedRecord) => void
  jumpTo?: { path: string; page: number; nonce: number }
  onNextDoc?: () => void // 마지막 페이지에서 다음 문서로
  onPrevDoc?: () => void // 첫 페이지에서 이전 문서로
  cropOn: boolean // 여백 자르기 (앱 전역 유지)
  cropRatio: number
  onCropOn: (v: boolean) => void
  onCropRatio: (r: number) => void
  onAskDoc?: () => void // 이 문서에 대해 Claude에 묻기 (선택 없이)
  initialStatus?: PdfViewStatus
  onStatus?: (status: PdfViewStatus) => void
}): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<PDFDocumentProxy | null>(null)
  const taskRef = useRef<RenderTask | null>(null)
  const numPagesRef = useRef(0)
  const pageRef = useRef(1)
  const modeRef = useRef<PdfZoomMode>('fit_page')
  const effScaleRef = useRef(1) // 현재 화면에 그려진 실효 배율 (맞춤 모드 포함)
  const nextDocRef = useRef<(() => void) | undefined>(onNextDoc)
  const prevDocRef = useRef<(() => void) | undefined>(onPrevDoc)
  const initialStatusRef = useRef<PdfViewStatus | undefined>(initialStatus)
  const passwordCallbackRef = useRef<((password: string) => void) | null>(null)
  const cancelLoadRef = useRef<(() => void) | null>(null)
  const wrapSizeRef = useRef('')
  const pageCacheRef = useRef<Map<string, PageBitmapEntry>>(new Map())

  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(1)
  const [mode, setMode] = useState<PdfZoomMode>('fit_page')
  const [customScale, setCustomScale] = useState(1.0)
  const [rotation, setRotation] = useState(0)
  const [panMode, setPanMode] = useState(true)
  const [effPct, setEffPct] = useState(100)
  const [wrapTick, setWrapTick] = useState(0)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadCancelled, setLoadCancelled] = useState(false)
  const [loadingSeconds, setLoadingSeconds] = useState(0)
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPrompt | null>(null)
  const [passwordValue, setPasswordValue] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)

  const scrollToPageStart = useCallback((): void => {
    const wrap = wrapRef.current
    if (!wrap) return
    wrap.scrollTop = 0
  }, [])

  const clearPageCache = useCallback((): void => {
    pageCacheRef.current.forEach((entry) => entry.bitmap.close())
    pageCacheRef.current.clear()
  }, [])

  numPagesRef.current = numPages
  pageRef.current = page
  modeRef.current = mode
  nextDocRef.current = onNextDoc
  prevDocRef.current = onPrevDoc
  initialStatusRef.current = initialStatus

  useEffect(() => {
    onStatus?.({
      path,
      page,
      pages: numPages,
      zoomPct: effPct,
      zoomMode: mode,
      rotation,
      cropOn,
      cropRatio
    })
  }, [cropOn, cropRatio, effPct, mode, numPages, onStatus, page, path, rotation])

  // 마지막/첫 페이지 경계에서 다음/이전 문서로 이동. 버튼 클릭 후에도 키보드가 먹도록 뷰어에 포커스 복원.
  // 로딩 중(numPages=0)엔 무시 — 새 문서가 뜨기 전 입력이 다음다음 문서로 건너뛰는 것 방지.
  const goPrev = useCallback(() => {
    wrapRef.current?.focus()
    if (numPagesRef.current === 0) return
    if (pageRef.current <= 1) prevDocRef.current?.()
    else {
      scrollToPageStart()
      setPage((p) => Math.max(1, p - 1))
    }
  }, [scrollToPageStart])
  const goNext = useCallback(() => {
    wrapRef.current?.focus()
    if (numPagesRef.current === 0) return
    if (pageRef.current >= numPagesRef.current) nextDocRef.current?.()
    else {
      scrollToPageStart()
      setPage((p) => Math.min(numPagesRef.current, p + 1))
    }
  }, [scrollToPageStart])

  useEffect(() => {
    window.lt.settings.get().then((s) => {
      const d = resolveDefault(s.pdfZoom)
      setMode(d.mode)
      setCustomScale(d.scale)
    })
  }, [])

  useEffect(() => {
    if (!isRemotePath(path) || loadCancelled) return
    let alive = true
    let lastSig = ''
    const tick = (): void => {
      window.lt.fs
        .stat(path)
        .then((s) => {
          if (!alive || !s.ok || !cancelLoadRef.current) return
          const sig = `${s.size}:${s.mtimeMs ?? 0}`
          if (lastSig && sig !== lastSig) setReloadNonce((n) => n + 1)
          lastSig = sig
        })
        .catch(() => {})
    }
    tick()
    const timer = setInterval(tick, 2500)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [path, loadCancelled])

  // 문서 로드
  useEffect(() => {
    let cancelled = false
    const initialPage =
      initialStatusRef.current?.path === path && Number.isFinite(initialStatusRef.current.page)
        ? Math.max(1, Math.floor(initialStatusRef.current.page))
        : 1
    const initialRotation =
      initialStatusRef.current?.path === path && Number.isFinite(initialStatusRef.current.rotation)
        ? ((Math.floor(initialStatusRef.current.rotation / 90) * 90) % 360 + 360) % 360
        : 0
    clearPageCache() // 캐시 키에 경로가 없으므로 문서가 바뀌면 반드시 비운다
    setErr('')
    setLoading(true)
    setLoadCancelled(false)
    setNumPages(0)
    setPage(initialPage)
    setRotation(initialRotation)
    setPasswordPrompt(null)
    setPasswordValue('')
    setPasswordBusy(false)
    passwordCallbackRef.current = null
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null
    let worker: pdfjs.PDFWorker | null = null
    let workerPort: Worker | null = null
    const cancel = (): void => {
      if (cancelled) return
      cancelled = true
      cancelLoadRef.current = null
      taskRef.current?.cancel()
      void loadingTask?.destroy().catch(() => {})
      worker?.destroy()
      workerPort?.terminate()
      docRef.current = null
      passwordCallbackRef.current = null
      clearPageCache()
    }
    cancelLoadRef.current = cancel
    window.lt.fs
      .readBytes(path)
      .then(async (ab) => {
        // ponytail: IPC 읽기는 계속될 수 있다. 전송 중단이 필요하면 요청별 IPC 취소를 연결한다.
        if (cancelled) return
        workerPort = new PdfJsWorker({ name: 'pdfjs-worker' })
        worker = new pdfjs.PDFWorker({
          port: workerPort
        } as unknown as ConstructorParameters<typeof pdfjs.PDFWorker>[0])
        const baseHref = typeof window !== 'undefined' ? window.location?.href : undefined
        const cMapUrl = baseHref ? new URL('./pdfjs/cmaps/', baseHref).href : undefined
        const standardFontDataUrl = baseHref ? new URL('./pdfjs/standard_fonts/', baseHref).href : undefined
        loadingTask = pdfjs.getDocument({
          data: new Uint8Array(ab),
          worker,
          ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
          ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
          useWorkerFetch: false
        })
        loadingTask.onPassword = (updatePassword: (password: string) => void, reason: number) => {
          if (cancelled) return
          passwordCallbackRef.current = (password: string): void => {
            setPasswordBusy(true)
            updatePassword(password)
          }
          setPasswordPrompt({
            reason:
              reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? 'incorrect' : 'need'
          })
          setPasswordBusy(false)
          setLoading(false)
        }
        const doc = await loadingTask.promise
        if (cancelled) {
          void doc.destroy().catch(() => {})
          return
        }
        docRef.current = doc
        passwordCallbackRef.current = null
        setPasswordPrompt(null)
        setPasswordBusy(false)
        setPage((current) => Math.min(current, doc.numPages))
        setNumPages(doc.numPages)
        setLoading(false)
        if (onOutline) {
          parseRecordOutline(doc)
            .then((parsed) => {
              if (!cancelled) onOutline(path, parsed)
            })
            .catch(() => {})
        }
      })
      .catch((e) => {
        if (!cancelled) {
          cancel()
          setErr(cleanPdfError(e))
          setLoading(false)
          setPasswordPrompt(null)
          setPasswordBusy(false)
          passwordCallbackRef.current = null
        }
      })
    return cancel
  }, [path, reloadNonce]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!loading || (!isRemotePath(path) && !isLocalCloudPath(path))) {
      setLoadingSeconds(0)
      return
    }
    setLoadingSeconds(0)
    const timer = setInterval(() => setLoadingSeconds((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [loading, path])

  // 현재 페이지 렌더 (배율/회전/여백자르기 반영) + 인접 페이지 프리렌더.
  // 페이지 넘김 시 프리렌더된 비트맵을 즉시 붙여 디코드/렌더 대기를 없앤다.
  useEffect(() => {
    const doc = docRef.current
    const canvas = canvasRef.current
    if (!doc || !canvas || numPages === 0) return
    let cancelled = false
    const prefetchTasks: RenderTask[] = []
    const dpr = window.devicePixelRatio || 1
    const r = cropOn ? cropRatio : 0
    // 같은 렌더 파라미터에서만 캐시 재사용 (fit 모드는 컨테이너 크기에 따라 배율이 달라짐)
    const sig = `${mode}:${customScale}:${rotation}:${r}:${dpr}:${wrapSizeRef.current}`

    interface PageLayout {
      viewport: pdfjs.PageViewport
      scale: number
      cropX: number
      cropY: number
      visW: number
      visH: number
    }
    const layoutFor = (pg: PDFPageProxy): PageLayout | null => {
      const base = pg.getViewport({ scale: 1, rotation })
      const contentW = base.width * (1 - 2 * r)
      const contentH = base.height * (1 - 2 * r)
      let scale = customScale
      if (mode === 'fit_width' || mode === 'fit_page') {
        const wrap = wrapRef.current
        let availW = contentW
        let availH = contentH
        if (wrap) {
          const style = window.getComputedStyle(wrap)
          availW = wrap.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
          availH = wrap.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
          if (availW <= 0 || availH <= 0) return null
        }
        const sW = availW / contentW
        const sH = availH / contentH
        scale = mode === 'fit_width' ? sW : Math.min(sW, sH)
      }
      scale = Math.max(0.1, Math.min(scale, 6))
      const viewport = pg.getViewport({ scale, rotation })
      const cropX = viewport.width * r
      const cropY = viewport.height * r
      return {
        viewport,
        scale,
        cropX,
        cropY,
        visW: Math.floor(viewport.width - 2 * cropX),
        visH: Math.floor(viewport.height - 2 * cropY)
      }
    }

    const cachePut = (key: string, entry: PageBitmapEntry): void => {
      const cache = pageCacheRef.current
      cache.get(key)?.bitmap.close()
      cache.delete(key)
      cache.set(key, entry)
      while (cache.size > PAGE_BITMAP_CACHE_MAX) {
        const oldest = cache.keys().next().value as string
        cache.get(oldest)?.bitmap.close()
        cache.delete(oldest)
      }
    }

    const prefetch = async (n: number): Promise<void> => {
      if (cancelled || n < 1 || n > numPagesRef.current) return
      const key = `${n}|${sig}`
      if (pageCacheRef.current.has(key)) return
      const pg = await doc.getPage(n)
      if (cancelled) return
      const layout = layoutFor(pg)
      if (!layout || layout.visW <= 0 || layout.visH <= 0) return
      const off = new OffscreenCanvas(Math.floor(layout.visW * dpr), Math.floor(layout.visH * dpr))
      const ctx = off.getContext('2d')
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (r > 0) ctx.translate(-layout.cropX, -layout.cropY)
      const task = pg.render({
        canvasContext: ctx as unknown as CanvasRenderingContext2D,
        viewport: layout.viewport
      })
      prefetchTasks.push(task)
      try {
        await task.promise
      } catch {
        return // 취소 무시
      }
      if (cancelled) return
      cachePut(key, { bitmap: off.transferToImageBitmap(), visW: layout.visW, visH: layout.visH })
    }

    ;(async () => {
      const pg = await doc.getPage(page)
      if (cancelled) return
      const layout = layoutFor(pg)
      if (!layout) return
      const { viewport, scale, cropX, cropY, visW, visH } = layout
      effScaleRef.current = scale
      setEffPct(Math.round(scale * 100))

      const ctx = canvas.getContext('2d')
      if (!ctx) return
      taskRef.current?.cancel()

      const key = `${page}|${sig}`
      const cache = pageCacheRef.current
      const cached = cache.get(key)
      if (cached) {
        cache.delete(key) // LRU 갱신
        cache.set(key, cached)
        canvas.width = cached.bitmap.width
        canvas.height = cached.bitmap.height
        canvas.style.width = `${cached.visW}px`
        canvas.style.height = `${cached.visH}px`
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.drawImage(cached.bitmap, 0, 0)
      } else {
        canvas.width = Math.floor(visW * dpr)
        canvas.height = Math.floor(visH * dpr)
        canvas.style.width = `${visW}px`
        canvas.style.height = `${visH}px`
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        if (r > 0) ctx.translate(-cropX, -cropY) // 여백만큼 이동시켜 잘라냄

        const task = pg.render({ canvasContext: ctx, viewport })
        taskRef.current = task
        let rendered = true
        try {
          await task.promise
        } catch {
          rendered = false // 취소 무시
        }
        if (rendered && !cancelled) {
          try {
            cachePut(key, { bitmap: await createImageBitmap(canvas), visW, visH })
          } catch {
            /* 스냅샷 실패 무시 */
          }
        }
      }

      // 텍스트 레이어 (드래그 선택 가능)
      const tl = textLayerRef.current
      if (tl && !cancelled) {
        tl.replaceChildren()
        tl.dataset.pdfPage = String(page)
        tl.dataset.pdfPath = path
        tl.style.setProperty('--scale-factor', String(scale))
        tl.style.width = `${Math.floor(viewport.width)}px`
        tl.style.height = `${Math.floor(viewport.height)}px`
        tl.style.transform = r > 0 ? `translate(${-cropX}px, ${-cropY}px)` : ''
        try {
          const textContent = await pg.getTextContent()
          if (cancelled) return
          const textLayer = new pdfjs.TextLayer({ textContentSource: textContent, container: tl, viewport })
          await textLayer.render()
        } catch {
          /* 텍스트 없는 페이지 무시 */
        }
      }

      // 인접 페이지 프리렌더: 다음 페이지 먼저, 그다음 이전 페이지
      await prefetch(page + 1)
      await prefetch(page - 1)
    })()
    return () => {
      cancelled = true
      prefetchTasks.forEach((t) => t.cancel())
    }
  }, [page, mode, customScale, rotation, cropOn, cropRatio, numPages, wrapTick])

  // 컨테이너 리사이즈 → 맞춤 재계산
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const updateSize = (): void => {
      const key = `${wrap.clientWidth}x${wrap.clientHeight}`
      if (key === wrapSizeRef.current) return
      wrapSizeRef.current = key
      setWrapTick((t) => t + 1)
    }
    updateSize()
    const ro = new ResizeObserver(updateSize)
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [])

  // 외부 페이지 점프
  useEffect(() => {
    if (jumpTo?.path === path && Number.isSafeInteger(jumpTo.page) && jumpTo.page > 0)
      setPage(Math.min(Math.max(1, jumpTo.page), numPagesRef.current || jumpTo.page))
  }, [jumpTo?.nonce, path]) // eslint-disable-line react-hooks/exhaustive-deps

  // 맞춤 모드에서 줌을 시작하면 화면에 보이는 실효 배율에서 이어간다.
  // (이전엔 내부 customScale(기본 100%)에서 시작해, 쪽맞춤 배율이 100%를 넘는
  // 가로문서·큰 화면에서 확대를 눌러도 처음 크기 근처로만 그려졌다.)
  const zoomBy = useCallback((factor: number) => {
    const fromFit = modeRef.current !== 'custom'
    modeRef.current = 'custom'
    setMode('custom')
    setCustomScale((s) => {
      const base = fromFit ? effScaleRef.current : s
      return Math.max(0.1, Math.min(6, +(base * factor).toFixed(3)))
    })
  }, [])

  // 휠: Ctrl+휠=줌, 확대 시 가로/세로 스크롤, 끝에서는 페이지 넘김.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    let pageTurnDelta = 0
    let pageTurnLocked = false
    let unlockTimer: ReturnType<typeof setTimeout> | null = null
    const lockPageTurn = (): void => {
      pageTurnDelta = 0
      if (unlockTimer) clearTimeout(unlockTimer)
      pageTurnLocked = true
      unlockTimer = setTimeout(() => {
        pageTurnLocked = false
        unlockTimer = null
      }, WHEEL_PAGE_TURN_LOCK_MS)
    }
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey) {
        e.preventDefault()
        zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1)
        return
      }

      const delta = wheelDeltaPixels(e)
      const verticalDelta = delta.y * WHEEL_SCROLL_SENSITIVITY
      const horizontalDelta =
        e.shiftKey && Math.abs(delta.x) < Math.abs(delta.y) ? verticalDelta : delta.x * WHEEL_SCROLL_SENSITIVITY
      const hasHorizontalIntent =
        Math.abs(horizontalDelta) > 0.5 && Math.abs(horizontalDelta) >= Math.abs(verticalDelta)
      const canScrollX = wrap.scrollWidth > wrap.clientWidth + 1

      if (hasHorizontalIntent) {
        e.preventDefault()
        if (canScrollX) wrap.scrollLeft += horizontalDelta
        pageTurnDelta = 0
        return
      }

      const canScrollY = wrap.scrollHeight > wrap.clientHeight + 1
      if (canScrollY && Math.abs(verticalDelta) > 0.5) {
        const maxTop = wrap.scrollHeight - wrap.clientHeight
        const nextTop = Math.max(0, Math.min(maxTop, wrap.scrollTop + verticalDelta))
        if (nextTop !== wrap.scrollTop) {
          e.preventDefault()
          wrap.scrollTop = nextTop
          pageTurnDelta = 0
          return
        }
      }

      e.preventDefault()
      if (pageTurnLocked) {
        pageTurnDelta = 0
        return
      }
      if (Math.abs(delta.y) <= 0.5) return

      if (pageTurnDelta !== 0 && Math.sign(delta.y) !== Math.sign(pageTurnDelta)) {
        pageTurnDelta = 0
      }
      pageTurnDelta += delta.y
      if (Math.abs(pageTurnDelta) < WHEEL_PAGE_TURN_THRESHOLD_PX) return

      if (pageTurnDelta < 0) goPrev()
      else goNext()
      lockPageTurn()
    }
    wrap.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      if (unlockTimer) clearTimeout(unlockTimer)
      wrap.removeEventListener('wheel', onWheel)
    }
  }, [zoomBy, goPrev, goNext])

  // 드래그 팬 (확대 시 스크롤 이동)
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap || !panMode) return
    let dragging = false
    let sx = 0
    let sy = 0
    let sl = 0
    let st = 0
    const finishDrag = (): void => {
      dragging = false
      wrap.classList.remove('grabbing')
    }
    const down = (e: MouseEvent): void => {
      if (e.button !== 0) return
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest(PDF_PAN_EXCLUDE_SELECTOR)) return
      dragging = true
      sx = e.clientX
      sy = e.clientY
      sl = wrap.scrollLeft
      st = wrap.scrollTop
      wrap.classList.add('grabbing')
      e.preventDefault()
    }
    const move = (e: MouseEvent): void => {
      if (!dragging) return
      e.preventDefault()
      wrap.scrollLeft = sl - (e.clientX - sx)
      wrap.scrollTop = st - (e.clientY - sy)
    }
    const onDragStart = (e: DragEvent): void => {
      const target = e.target instanceof Element ? e.target : null
      if (!target?.closest('.pdf-page')) return
      e.preventDefault()
      e.stopPropagation()
      finishDrag()
    }
    wrap.addEventListener('mousedown', down)
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', finishDrag)
    window.addEventListener('blur', finishDrag)
    document.addEventListener('dragstart', onDragStart, true)
    return () => {
      wrap.removeEventListener('mousedown', down)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', finishDrag)
      window.removeEventListener('blur', finishDrag)
      document.removeEventListener('dragstart', onDragStart, true)
      finishDrag()
    }
  }, [panMode])

  // 키보드 (뷰어 영역 포커스 시)
  const onKeyDown = (e: React.KeyboardEvent): void => {
    const wrap = wrapRef.current
    if (!wrap) return
    if (e.ctrlKey) {
      if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        zoomBy(1.1)
      } else if (e.key === '-') {
        e.preventDefault()
        zoomBy(1 / 1.1)
      }
      return
    }
    switch (e.key) {
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault()
        goPrev()
        break
      case 'ArrowRight':
      case 'PageDown':
      case ' ':
        e.preventDefault()
        goNext()
        break
      case 'ArrowUp':
        if (wrap.scrollTop <= 0) {
          e.preventDefault()
          goPrev()
        } else {
          e.preventDefault()
          wrap.scrollTop -= 60
        }
        break
      case 'ArrowDown':
        if (wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 1) {
          e.preventDefault()
          goNext()
        } else {
          e.preventDefault()
          wrap.scrollTop += 60
        }
        break
      case 'Home':
        e.preventDefault()
        setPage(1)
        break
      case 'End':
        e.preventDefault()
        setPage(numPagesRef.current)
        break
    }
  }

  const submitPassword = (e: React.FormEvent): void => {
    e.preventDefault()
    const password = passwordValue
    if (!password || !passwordCallbackRef.current) return
    passwordCallbackRef.current(password)
  }

  const cancelLoading = (): void => {
    cancelLoadRef.current?.()
    setLoading(false)
    setLoadCancelled(true)
    setNumPages(0)
    setPasswordPrompt(null)
    setPasswordValue('')
    setPasswordBusy(false)
  }

  return (
    <div className="pdf-viewer">
      <div className="pdf-toolbar">
        <button className="tb-btn" onClick={goPrev} disabled={page <= 1 && !onPrevDoc} title="이전 페이지" aria-label="이전 페이지">
          <IconChevronLeft size={14} />
        </button>
        <input
          className="pdf-page-input"
          aria-label="페이지 번호"
          value={page}
          onChange={(e) => {
            const n = parseInt(e.target.value.replace(/\D/g, ''), 10)
            if (!Number.isNaN(n)) setPage(Math.min(Math.max(1, n), numPages || 1))
          }}
        />
        <span className="tb-sep-text">/ {numPages || '…'}</span>
        <button
          className="tb-btn"
          onClick={goNext}
          disabled={numPages === 0 || (page >= numPages && !onNextDoc)}
          title="다음 페이지"
          aria-label="다음 페이지"
        >
          <IconChevronRight size={14} />
        </button>

        <span className="tb-divider" />

        <button className={`tb-btn ${mode === 'fit_page' ? 'on' : ''}`} title="쪽 맞춤" aria-label="쪽 맞춤" aria-pressed={mode === 'fit_page'} onClick={() => setMode('fit_page')}>
          <IconFitPage size={14} />
        </button>
        <button className={`tb-btn ${mode === 'fit_width' ? 'on' : ''}`} title="폭 맞춤" aria-label="폭 맞춤" aria-pressed={mode === 'fit_width'} onClick={() => setMode('fit_width')}>
          <IconFitWidth size={14} />
        </button>
        <button className="tb-btn" onClick={() => zoomBy(1 / 1.1)} title="축소" aria-label="축소">
          <IconMinus size={14} />
        </button>
        <button className="tb-btn pct" title="100%로" onClick={() => { setMode('custom'); setCustomScale(1) }}>
          {effPct}%
        </button>
        <button className="tb-btn" onClick={() => zoomBy(1.1)} title="확대" aria-label="확대">
          <IconPlus size={14} />
        </button>

        <button
          className={`tb-btn ${panMode ? 'on' : ''}`}
          title={panMode ? '손 도구 켜짐' : '손 도구'}
          aria-label={panMode ? '손 도구 켜짐' : '손 도구'}
          aria-pressed={panMode}
          onClick={() => setPanMode((v) => !v)}
        >
          <IconHand size={14} />
        </button>

        <span className="tb-divider" />

        <button className={`tb-btn ${cropOn ? 'on' : ''}`} title="여백 자르기 (전체 문서 적용)" aria-label="여백 자르기" aria-pressed={cropOn} onClick={() => onCropOn(!cropOn)}>
          <IconCrop size={14} />
        </button>
        {cropOn && (
          <>
            <button
              className="tb-btn"
              title="여백 비율 감소"
              aria-label="여백 비율 감소"
              onClick={() =>
                onCropRatio(CROP_OPTIONS[Math.max(0, CROP_OPTIONS.indexOf(cropRatio) - 1)] ?? cropRatio)
              }
            >
              <IconMinus size={13} />
            </button>
            <span className="tb-pct">{Math.round(cropRatio * 100)}%</span>
            <button
              className="tb-btn"
              title="여백 비율 증가"
              aria-label="여백 비율 증가"
              onClick={() =>
                onCropRatio(
                  CROP_OPTIONS[Math.min(CROP_OPTIONS.length - 1, CROP_OPTIONS.indexOf(cropRatio) + 1)] ??
                    cropRatio
                )
              }
            >
              <IconPlus size={13} />
            </button>
          </>
        )}

        <span className="tb-divider" />

        <button className="tb-btn" title="좌회전" aria-label="좌회전" onClick={() => setRotation((rot) => (rot + 270) % 360)}>
          <IconRotateLeft size={14} />
        </button>
        <button className="tb-btn" title="우회전" aria-label="우회전" onClick={() => setRotation((rot) => (rot + 90) % 360)}>
          <IconRotateRight size={14} />
        </button>

        <span className="tb-divider" />

        <button
          className="tb-btn"
          title="이 서류를 내 컴퓨터에 저장"
          aria-label="이 서류를 내 컴퓨터에 저장"
          onClick={() => {
            void window.lt.fs
              .download(path)
              .then((r) => {
                if (!r.canceled && !r.ok) appToast('다운로드 실패: ' + (r.error ?? '알 수 없는 오류'), 'error')
                else if (!r.canceled && r.ok) appToast('서류를 저장했습니다.', 'success')
              })
              .catch((e) => appToast('다운로드 실패: ' + String(e), 'error'))
          }}
        >
          <IconDownload size={14} />
        </button>

        {onAskDoc && (
          <>
            <span className="tb-divider" />
            <button className="tb-btn tb-ask" title="이 문서에 대해 AI에 묻기" onClick={onAskDoc}>
              <IconClaude size={13} />
              <span>AI 질문</span>
            </button>
          </>
        )}
      </div>
      <div
        className={`pdf-canvas-wrap ${mode === 'fit_page' ? 'fit-page' : ''} ${panMode ? 'pannable' : ''}`}
        ref={wrapRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onMouseDown={() => wrapRef.current?.focus()}
      >
        {loadCancelled || err ? (
          <div className="pdf-loading" role="status">
            <p className="muted pad">
              {loadCancelled ? 'PDF 불러오기를 취소했습니다.' : `PDF 열기 실패: ${err}`}
            </p>
            <button className="tb-btn" type="button" onClick={() => setReloadNonce((n) => n + 1)}>
              다시 시도
            </button>
          </div>
        ) : passwordPrompt ? (
          <form className="pdf-password" onSubmit={submitPassword}>
            <div className="pdf-password-title">암호가 필요한 PDF입니다</div>
            <div className="pdf-password-sub">
              {passwordPrompt.reason === 'incorrect'
                ? '암호가 맞지 않습니다. 다시 입력하세요.'
                : '문서를 열려면 PDF 암호를 입력하세요.'}
            </div>
            <div className="pdf-password-row">
              <input
                className="pdf-password-input"
                type="password"
                autoFocus
                value={passwordValue}
                disabled={passwordBusy}
                onChange={(e) => setPasswordValue(e.target.value)}
                placeholder="PDF 암호"
              />
              <button
                className="pdf-password-submit"
                type="submit"
                disabled={!passwordValue || passwordBusy}
              >
                열기
              </button>
              <button className="tb-btn" type="button" onClick={cancelLoading}>
                취소
              </button>
            </div>
          </form>
        ) : loading ? (
          <div className="pdf-loading">
            <p className="muted pad">
              {(isRemotePath(path) || isLocalCloudPath(path)) && loadingSeconds >= 5
                ? isRemotePath(path)
                  ? '원격 PDF를 내려받는 중…'
                  : 'OneDrive PDF를 내려받는 중…'
                : 'PDF 불러오는 중…'}
            </p>
            <button className="tb-btn" type="button" onClick={cancelLoading}>
              취소
            </button>
            {(isRemotePath(path) || isLocalCloudPath(path)) && loadingSeconds >= 10 && (
              <p className="muted pad small">
                {isRemotePath(path)
                  ? 'OneDrive 클라우드 전용 파일이면 원격 Mac에서 다운로드가 끝날 때까지 조금 걸릴 수 있습니다.'
                  : '맥 OneDrive 클라우드 전용 파일이면 다운로드가 끝난 뒤 열립니다.'}
              </p>
            )}
          </div>
        ) : (
          <div className="pdf-page">
            <canvas ref={canvasRef} />
            <div className="textLayer" ref={textLayerRef} />
          </div>
        )}
      </div>
    </div>
  )
}
