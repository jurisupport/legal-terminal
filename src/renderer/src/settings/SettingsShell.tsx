import { useState, type ReactNode } from 'react'
import './Settings.css'

export type SettingsCategoryId =
  | 'all'
  | 'general'
  | 'appearance'
  | 'ai'
  | 'integrations'
  | 'drafting'
  | 'remote'

export interface SettingsGroupSpec {
  id: Exclude<SettingsCategoryId, 'all'>
  label: string
  keywords: string
  content: ReactNode
}

const NAV_ITEMS: { id: SettingsCategoryId; label: string }[] = [
  { id: 'all', label: '전체 설정' },
  { id: 'general', label: '일반 · 폴더' },
  { id: 'appearance', label: '화면 · 알림' },
  { id: 'ai', label: 'AI · 에이전트' },
  { id: 'integrations', label: '연동 · 음성' },
  { id: 'drafting', label: '서면 · 출력' },
  { id: 'remote', label: '원격 · SSH' }
]

interface SettingsShellProps {
  groups: SettingsGroupSpec[]
  savedNotice?: string
  footerNote?: string
}

export default function SettingsShell({ groups, savedNotice, footerNote }: SettingsShellProps): JSX.Element {
  const [category, setCategory] = useState<SettingsCategoryId>('all')
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()

  const visibleGroups = groups.filter((group) => {
    if (needle) {
      return `${group.label} ${group.keywords}`.toLowerCase().includes(needle)
    }
    return category === 'all' || group.id === category
  })

  return (
    <div className="settings-host">
      <div className="settings settings-shell" aria-label="설정">
      <nav className="settings-nav" aria-label="설정 카테고리">
        <div className="settings-nav-title">설정 분류</div>
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`settings-nav-item${!needle && category === item.id ? ' active' : ''}`}
            aria-current={!needle && category === item.id ? 'page' : undefined}
            onClick={() => {
              setQuery('')
              setCategory(item.id)
            }}
          >
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      <div className="settings-main">
        <header className="settings-topbar">
          <div className="settings-topbar-left">
            <h1>설정</h1>
            {savedNotice && <span className="settings-saved-pill" role="status">{savedNotice}</span>}
          </div>
          <input
            type="search"
            className="settings-search"
            aria-label="설정 검색"
            placeholder="설정 검색 (예: 테마, API 키, 로고, 폰트, SSH)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                setQuery('')
              }
            }}
          />
        </header>

        <div className="settings-content">
          {visibleGroups.length === 0 ? (
            <div className="settings-empty" role="status">
              「{query}」에 해당하는 설정 항목이 없습니다.
            </div>
          ) : (
            visibleGroups.map((group) => (
              <section key={group.id} className="settings-group" aria-label={group.label}>
                <h2 className="settings-group-title">{group.label}</h2>
                {group.content}
              </section>
            ))
          )}
          {footerNote && <p className="muted small">{footerNote}</p>}
        </div>
      </div>
      </div>
    </div>
  )
}
