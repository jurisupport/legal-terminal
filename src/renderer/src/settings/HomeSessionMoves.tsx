import { useState } from 'react'
import type { HomeSessionMoveItem, HomeSessionMoveResult } from '../env'

// 작업폴더가 바뀐 대화를 열린 탭에도 알린다(App이 탭 cwd를 옮긴 폴더로 바꾼다).
export const CASE_SESSIONS_MOVED_EVENT = 'lt:case-sessions-moved'
export interface CaseSessionsMovedDetail {
  sessions: { sessionId: string; profileId?: string; cwd: string }[]
}

const STATUS_LABEL: Record<HomeSessionMoveResult['status'], string> = {
  moved: '옮김',
  already: '이미 작업폴더',
  missing: '기록 없음',
  busy: '실행 중이라 건너뜀',
  skipped: '건너뜀',
  failed: '실패'
}

function formatDate(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`
}

// 설정 > AI · 에이전트: 홈 폴더에서 시작한 사건 대화를 사건 작업폴더로 일괄 이동.
export default function HomeSessionMoves(): JSX.Element {
  const [items, setItems] = useState<HomeSessionMoveItem[] | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [results, setResults] = useState<Map<string, HomeSessionMoveResult>>(new Map())
  const [busy, setBusy] = useState<'' | 'preview' | 'run'>('')
  const [error, setError] = useState('')

  const preview = async (): Promise<void> => {
    setBusy('preview')
    setError('')
    setResults(new Map())
    try {
      const r = await window.lt.case.previewHomeSessionMoves()
      if (!r.ok) {
        setError(r.error)
        setItems(null)
        return
      }
      setItems(r.items)
      setSelected(new Set(r.items.filter((item) => item.target).map((item) => item.key)))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  const run = async (): Promise<void> => {
    if (!items || !selected.size) return
    const ok = await window.lt.dialog.confirm(
      `선택한 대화 ${selected.size}건의 기록을 사건 작업폴더로 옮깁니다.\n` +
        '옮긴 뒤에는 작업폴더에서 이어서 열리고, 원래 기록 파일은 이름 끝에 .moved를 붙여 남겨 둡니다.'
    )
    if (!ok) return
    setBusy('run')
    setError('')
    try {
      const r = await window.lt.case.runHomeSessionMoves([...selected])
      if (!r.ok) {
        setError(r.error)
        return
      }
      setResults(new Map(r.results.map((result) => [result.key, result])))
      const moved = r.results.filter((result) => (result.status === 'moved' || result.status === 'already') && result.target)
      if (moved.length) {
        window.dispatchEvent(new CustomEvent<CaseSessionsMovedDetail>(CASE_SESSIONS_MOVED_EVENT, {
          detail: { sessions: moved.map((result) => ({ sessionId: result.sessionId, profileId: result.profileId, cwd: result.target! })) }
        }))
      }
      setSelected((current) => new Set([...current].filter((key) => {
        const status = r.results.find((result) => result.key === key)?.status
        return status !== 'moved' && status !== 'already'
      })))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  const toggle = (key: string, on: boolean): void => {
    setSelected((current) => {
      const next = new Set(current)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const movable = items?.filter((item) => item.target) ?? []
  const done = [...results.values()].filter((result) => result.status === 'moved' || result.status === 'already').length

  return (
    <section className="setting-row home-session-moves">
      <div className="setting-label">
        홈 폴더에서 시작한 사건 대화 정리{' '}
        <span className="muted small">
          — 사건 작업폴더가 아닌 홈 폴더에서 시작한 대화의 기록을 작업폴더로 옮깁니다. 옮긴 대화는 작업폴더에서 이어서 열립니다.
        </span>
      </div>
      <div className="setting-value">
        <button className="header-btn" type="button" disabled={!!busy} onClick={() => void preview()}>
          {busy === 'preview' ? '찾는 중…' : items ? '다시 찾기' : '대상 찾기'}
        </button>
        {items && movable.length > 0 && (
          <button className="header-btn" type="button" disabled={!!busy || !selected.size} onClick={() => void run()}>
            {busy === 'run' ? '옮기는 중…' : `선택한 ${selected.size}건 옮기기`}
          </button>
        )}
      </div>
      {error && <p className="home-session-moves-error" role="alert">{error}</p>}
      {items && items.length === 0 && <p className="muted small">홈 폴더에서 시작한 사건 대화가 없습니다.</p>}
      {items && items.length > 0 && (
        <>
          <p className="muted small" role="status">
            {items.length}건 중 옮길 수 있는 대화 {movable.length}건
            {items.length > movable.length ? ` · 작업폴더가 없어 옮길 수 없는 대화 ${items.length - movable.length}건(사건에서 작업폴더를 지정한 뒤 다시 찾기)` : ''}
            {results.size ? ` · 처리 완료 ${done}건` : ''}
          </p>
          <div className="home-session-moves-list">
            <table>
              <thead>
                <tr>
                  <th aria-label="선택" />
                  <th>사건</th>
                  <th>대화</th>
                  <th>실행 위치</th>
                  <th>옮길 작업폴더</th>
                  <th>결과</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const result = results.get(item.key)
                  return (
                    <tr key={item.key} className={item.target ? undefined : 'disabled'}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`${item.caseNumber ?? item.caseName ?? '사건'} 대화 선택`}
                          disabled={!item.target || !!busy}
                          checked={selected.has(item.key)}
                          onChange={(e) => toggle(item.key, e.currentTarget.checked)}
                        />
                      </td>
                      <td>
                        <div>{item.caseNumber || '사건번호 없음'}</div>
                        {item.caseName && <div className="muted small">{item.caseName}</div>}
                      </td>
                      <td>
                        <div>{item.title || item.sessionId.slice(0, 8)}</div>
                        <div className="muted small">{formatDate(item.mtime)} · {item.sessionId.slice(0, 8)}</div>
                      </td>
                      <td>{item.location}</td>
                      <td>
                        {item.target
                          ? <code>{item.target}</code>
                          : <span className="muted small">{item.reason === 'noConnection' ? 'SSH 프로필 없음' : '작업폴더 미지정'}</span>}
                      </td>
                      <td>
                        {result && (
                          <span className={`home-session-moves-status ${result.status}`} title={result.error}>
                            {STATUS_LABEL[result.status]}
                          </span>
                        )}
                        {result?.error && <div className="muted small">{result.error}</div>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}
