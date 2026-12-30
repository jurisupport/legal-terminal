import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkTimeRequest, WorkTimeResult } from '../../../main/workTimeLink'
import { kstDateKey } from '../../../shared/todoSummary'
import type { WorkLogItem } from '../env'
import './WorkTimeConnection.css'

type Catalog = Required<Pick<WorkTimeResult, 'accountId' | 'contracts'>>

export function WorkTimeConnection({ item, date }: { item: WorkLogItem; date: string }): JSX.Element {
  const { provider = 'claude', sessionId, profileId, sshLabel } = item
  const sourceKey = profileId ? 'profile:' + profileId : 'local'
  const [status, setStatus] = useState<WorkTimeResult>({ linked: false })
  const [catalog, setCatalog] = useState<Catalog>()
  const [choice, choose] = useState('')
  const [busy, setBusy] = useState(false)
  const [checked, setChecked] = useState(false)
  const sequence = useRef(0)
  const selected = catalog?.contracts.find(c => c.id === choice)
  const unavailable = !!sshLabel && !profileId

  const request = useCallback(async (action: WorkTimeRequest['action'], accountId = '', contractId = '') => {
    if (unavailable) return
    const operation = ++sequence.current
    setBusy(true)
    try {
      const result = await window.lt.sessions.advisoryTime({ action, sessionId, provider, sourceKey, accountId, contractId })
      if (sequence.current !== operation) return
      setStatus(result)
      setChecked(false)
      if (action === 'contracts' && result.accountId && result.contracts) {
        choose(result.contractId ?? '')
        setCatalog({ accountId: result.accountId, contracts: result.contracts })
      } else if (action === 'unlink' || result.error) {
        choose('')
        setCatalog(undefined)
      }
    } catch {
      if (sequence.current === operation) setStatus(s => ({ linked: s.linked, error: '연결을 확인한 뒤 다시 시도하세요.' }))
    } finally {
      if (sequence.current === operation) setBusy(false)
    }
  }, [provider, sessionId, sourceKey, unavailable])
  useEffect(() => {
    void request('status')
    const off = window.lt.js?.onTokenChanged?.(() => {
      setCatalog(undefined)
      setChecked(false)
      choose('')
      setStatus({ linked: false })
      void request('status')
    })
    return () => { sequence.current++; off?.() }
  }, [request])
  return <section className="wlog-time" aria-label="자문 시간 연동">
    <div className="wlog-time-title">
      <strong>자문 시간</strong>
      <span>{status.linked ? '자동 연동 중' : '쥬리서포트'}</span>
    </div>
    {unavailable ? <p>이 기록의 SSH 프로필을 먼저 확인하세요.</p> : <>
      {catalog ? <>
        {catalog.contracts.length ? <>
          <label>연결할 자문계약
            <select value={choice} disabled={busy || status.linked}
              onChange={e => { choose(e.target.value); setChecked(false); setStatus({ linked: false }) }}>
              <option value="">계약 선택</option>
              {catalog.contracts.map(c => <option key={c.id} value={c.id}>{c.clientName} · {c.title} · {c.caseName}</option>)}
            </select>
          </label>
          {selected && <p className="wlog-muted">{selected.startDate} ~ {selected.endDate} · {selected.clientName} · {selected.caseName}</p>}
          <p>전체 날짜의 활동 시각·유형, 도구 종류와 해시 처리한 세션 키만 계약에 연결합니다. 본문과 파일은 보내지 않습니다. 청구 전 웹에서 확인하세요.</p>
          {selected && <label className="wlog-time-confirm">
            <input type="checkbox" checked={checked} disabled={busy} onChange={e => setChecked(e.target.checked)} />
            이 세션 전체가 선택한 계약의 업무입니다.
          </label>}
          <div className="wlog-detail-actions">
            <button type="button" className="primary" disabled={!checked || !selected || busy}
              onClick={() => void request('link', catalog.accountId, choice)}>{status.linked ? '지금 갱신' : '자동 연동 시작'}</button>
            {!status.linked && <button type="button" disabled={!checked || !selected || busy}
              onClick={() => void request('once', catalog.accountId, choice)}>한 번만 전송</button>}
          </div>
        </> : <p>연결 가능한 자문계약이 없습니다. 쥬리서포트 자문 사건에서 계약을 먼저 등록하세요.</p>}
        {selected && <button type="button" className="wlog-time-web" onClick={() =>
          void window.lt.app.openExternal('https://jurisupport.com/cases/' + selected.caseId + '?tab=advisory-time&contractId=' + selected.id + '&month=' + (kstDateKey(item.lastTs) ?? date).slice(0, 7))
        }>웹에서 월별 정산 열기 ↗</button>}
      </> : <div className="wlog-detail-actions">
        <button type="button" disabled={busy} onClick={() => void request('contracts')}>{status.linked ? '계약 확인 및 갱신' : '자문계약 선택'}</button>
      </div>}
      <p className="wlog-muted">자동 연동은 이 기기에서 작업일지를 갱신할 때 연결된 세션의 변경을 확인합니다.</p>
      {status.linked && <div className="wlog-detail-actions">
        <button type="button" disabled={busy} onClick={() => void request('unlink')}>자동 연동 해제</button>
        <span className="wlog-muted">이미 전송한 기록은 유지됩니다.</span>
      </div>}
      <div role="status" aria-live="polite">
        {busy ? '확인 중…' : status.error || (status.unchanged ? '추가된 활동이 없습니다.' : status.result ?
          (!status.result.created && !status.result.minutes && !status.result.duplicates && !status.result.locked) ?
          '계약 기간 안에서 추가로 산정할 구간이 없습니다. 마지막 입력 뒤에는 시간을 더하지 않습니다.' :
          '새 추정 ' + status.result.created + '건 · ' + status.result.minutes + '분 · 중복 ' + status.result.duplicates + '건 · 마감 ' + status.result.locked + '건' : '')}
      </div>
    </>}
  </section>
}
