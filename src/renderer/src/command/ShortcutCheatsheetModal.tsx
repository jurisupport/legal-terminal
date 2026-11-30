import { useEffect } from 'react'
import './CommandUI.css'

interface ShortcutEntry {
  keys: string[]
  label: string
}

interface ShortcutGroup {
  title: string
  items: ShortcutEntry[]
}

interface ShortcutCheatsheetModalProps {
  platform: string
  onClose: () => void
  onOpenPalette?: () => void
}

export default function ShortcutCheatsheetModal({
  platform,
  onClose,
  onOpenPalette
}: ShortcutCheatsheetModalProps): JSX.Element {
  const isMac = platform === 'darwin'
  const mod = isMac ? '⌘' : 'Ctrl'
  const shift = isMac ? '⇧' : 'Shift'
  const alt = isMac ? '⌥' : 'Alt'

  const groups: ShortcutGroup[] = [
    {
      title: '명령 · 탐색',
      items: [
        { keys: [mod, 'K'], label: '통합 명령 팔레트 열기 (어디서나)' },
        { keys: ['/'], label: '명령 팔레트 열기 (입력창 밖에서)' },
        { keys: [mod, '/'], label: '단축키 안내 보기' },
        { keys: [mod, shift, 'O'], label: '사건별 작업 사이드바 열기' },
        { keys: [mod, shift, 'E'], label: '탐색기 표시 / 숨기기' },
        { keys: [mod, shift, 'N'], label: '새 사건 열기' }
      ]
    },
    {
      title: '문서 · 탭',
      items: [
        { keys: [mod, 'N'], label: '새 문서 만들기' },
        { keys: [mod, 'S'], label: '현재 문서 저장' },
        { keys: [mod, 'W'], label: '현재 탭 닫기' },
        { keys: [mod, shift, 'W'], label: '현재 사건 탭 닫기' },
        { keys: [mod, alt, '← / →'], label: '이전 / 다음 사건으로 전환' },
        { keys: [isMac ? 'Ctrl' : 'Ctrl', 'Tab'], label: '현재 영역의 다음 탭으로 이동' }
      ]
    },
    {
      title: 'AI · 에이전트',
      items: [
        { keys: [mod, 'T'], label: '새 AI 대화 열기' },
        { keys: [mod, shift, 'T'], label: '새 터미널 열기' },
        { keys: ['Esc', 'Esc'], label: '진행 중인 AI 답변 중지' }
      ]
    },
    {
      title: '화면 · 확대/축소',
      items: [
        { keys: [mod, '+'], label: '화면 확대' },
        { keys: [mod, '-'], label: '화면 축소' },
        { keys: [mod, '0'], label: '화면 배율 초기화' }
      ]
    }
  ]

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  return (
    <div className="modal-overlay shortcut-sheet-overlay" onMouseDown={onClose}>
      <div
        className="modal shortcut-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="단축키 안내"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="shortcut-sheet-head">
          <div>
            <h2>단축키 안내</h2>
            <p className="muted small">
              {isMac ? 'macOS 기준 단축키입니다.' : 'Windows / Linux 기준 단축키입니다.'}
            </p>
          </div>
          <div className="shortcut-sheet-head-actions">
            {onOpenPalette && (
              <button
                type="button"
                className="shortcut-sheet-btn"
                onClick={() => {
                  onClose()
                  onOpenPalette()
                }}
              >
                명령 팔레트 ({mod}K)
              </button>
            )}
            <button type="button" className="shortcut-sheet-close" aria-label="닫기" onClick={onClose}>
              닫기
            </button>
          </div>
        </header>

        <div className="shortcut-sheet-grid">
          {groups.map((group) => (
            <section key={group.title} className="shortcut-sheet-group">
              <h3>{group.title}</h3>
              <ul>
                {group.items.map((item) => (
                  <li key={`${group.title}-${item.label}`}>
                    <span className="shortcut-sheet-label">{item.label}</span>
                    <span className="shortcut-sheet-keys">
                      {item.keys.map((key, idx) => (
                        <kbd key={`${key}-${idx}`}>{key}</kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
