import { useState } from 'react'
import { IconDownload } from '../icons/Icons'
import { appToast } from '../ui/AppFeedback'

export interface DocDownloadButtonProps {
  path?: string
  title?: string
  ariaLabel?: string
  label?: string
  className?: string
  disabled?: boolean
  successMessage?: string
}

const DEFAULT_SUCCESS_MESSAGE = '파일을 저장했습니다.'

export default function DocDownloadButton({
  path,
  title = '이 파일을 내 컴퓨터에 다운로드',
  ariaLabel,
  label,
  className = 'tb-btn',
  disabled = false,
  successMessage = DEFAULT_SUCCESS_MESSAGE
}: DocDownloadButtonProps): JSX.Element | null {
  const [busy, setBusy] = useState(false)
  if (!path) return null

  const onClick = (): void => {
    const download = window.lt?.fs?.download
    if (!download || busy || disabled) return
    setBusy(true)
    void download(path)
      .then((r) => {
        if (!r.canceled && !r.ok) appToast('다운로드 실패: ' + (r.error ?? '알 수 없는 오류'), 'error')
        else if (!r.canceled && r.ok) {
          const savedName = r.path?.split(/[\\/]/).filter(Boolean).pop()
          const msg = savedName
            ? successMessage === DEFAULT_SUCCESS_MESSAGE
              ? `다운로드 완료: ${savedName}`
              : `${successMessage} (${savedName})`
            : successMessage
          appToast(msg, 'success')
        }
      })
      .catch((e) => appToast('다운로드 실패: ' + String(e), 'error'))
      .finally(() => setBusy(false))
  }

  return (
    <button
      type="button"
      className={label ? `${className} doc-download-btn` : className}
      title={title}
      aria-label={ariaLabel ?? title}
      disabled={disabled || busy}
      onClick={onClick}
    >
      <IconDownload size={14} />
      {label && <span>{label}</span>}
    </button>
  )
}
