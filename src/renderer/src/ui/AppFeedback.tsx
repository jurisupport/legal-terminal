import { useEffect, useRef, useState } from 'react'
import './AppFeedback.css'

export type AppToastTone = 'info' | 'success' | 'error'

interface ToastItem {
  id: number
  message: string
  tone: AppToastTone
}

interface ConfirmRequest {
  title: string
  message: string
  confirmLabel: string
  cancelLabel: string
  danger?: boolean
  resolve: (accepted: boolean) => void
}

type FeedbackListener = {
  pushToast: (message: string, tone: AppToastTone) => void
  openConfirm: (req: ConfirmRequest) => void
}

let activeListener: FeedbackListener | null = null
let nextToastId = 1

/** 비차단 인앱 토스트 알림 (기존 블로킹 OS alert 대체용). */
export function appToast(message: string, tone: AppToastTone = 'info'): void {
  if (activeListener) {
    activeListener.pushToast(message, tone)
    return
  }
  void window.lt?.dialog?.alert?.(message)
}

/** 테마 연동 인앱 확인 모달 (기존 블로킹 OS confirm 대체용). */
export function appConfirm(
  message: string,
  options?: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean }
): Promise<boolean> {
  if (!activeListener) {
    return window.lt?.dialog?.confirm
      ? window.lt.dialog.confirm(message)
      : Promise.resolve(window.confirm(message))
  }
  return new Promise<boolean>((resolve) => {
    activeListener!.openConfirm({
      title: options?.title ?? '확인',
      message,
      confirmLabel: options?.confirmLabel ?? '확인',
      cancelLabel: options?.cancelLabel ?? '취소',
      danger: options?.danger,
      resolve
    })
  })
}

export default function AppFeedbackHost(): JSX.Element {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest | null>(null)
  const confirmBtnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const timers = new Map<number, number>()
    activeListener = {
      pushToast: (message, tone) => {
        const id = nextToastId++
        setToasts((list) => [...list.slice(-3), { id, message, tone }])
        const ms = tone === 'error' ? 6000 : 4000
        const timer = window.setTimeout(() => {
          setToasts((list) => list.filter((item) => item.id !== id))
          timers.delete(id)
        }, ms)
        timers.set(id, timer)
      },
      openConfirm: (req) => {
        setConfirmReq((prev) => {
          prev?.resolve(false)
          return req
        })
      }
    }
    return () => {
      activeListener = null
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  useEffect(() => {
    if (!confirmReq) return
    confirmBtnRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        confirmReq.resolve(false)
        setConfirmReq(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [confirmReq])

  const dismissToast = (id: number): void => {
    setToasts((list) => list.filter((item) => item.id !== id))
  }

  const settleConfirm = (accepted: boolean): void => {
    if (!confirmReq) return
    confirmReq.resolve(accepted)
    setConfirmReq(null)
  }

  return (
    <>
      {toasts.length > 0 && (
        <div className="app-toast-stack" role="region" aria-label="알림 메시지" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`app-toast app-toast-${toast.tone}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
              <span>{toast.message}</span>
              <button
                type="button"
                className="app-toast-close"
                aria-label="알림 닫기"
                onClick={() => dismissToast(toast.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {confirmReq && (
        <div
          className="app-confirm-overlay"
          onMouseDown={() => settleConfirm(false)}
        >
          <div
            className="app-confirm-box"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="app-confirm-title"
            aria-describedby="app-confirm-message"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <h2 id="app-confirm-title" className="app-confirm-title">{confirmReq.title}</h2>
            <p id="app-confirm-message" className="app-confirm-message">{confirmReq.message}</p>
            <div className="app-confirm-actions">
              <button type="button" className="app-confirm-btn" onClick={() => settleConfirm(false)}>
                {confirmReq.cancelLabel}
              </button>
              <button
                ref={confirmBtnRef}
                type="button"
                className={`app-confirm-btn ${confirmReq.danger ? 'app-confirm-btn-danger' : 'app-confirm-btn-primary'}`}
                onClick={() => settleConfirm(true)}
              >
                {confirmReq.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
