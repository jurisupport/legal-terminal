import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  boardDepartmentTools,
  departmentAllowsTool,
  descriptionsOverlap,
  effectiveDepartmentMode,
  effectiveDepartmentPermission,
  formatUsd,
  type BoardAgentFile,
  type BoardDepartmentMode,
  type BoardDepartmentPermission,
  type BoardDepartmentToolKey,
  type BoardTeam,
  type BoardToolLevel,
  type DepartmentBundleSave,
  type DepartmentsGlobalSnapshot
} from '../../../shared/workBoard'
import type { SshProfile } from '../env'
import { appConfirm } from '../ui/AppFeedback'
import DepartmentWizard from './DepartmentWizard'
import './Departments.css'

const PALETTE = ['#376ac6', '#148369', '#c65f16', '#8c44bb', '#168097', '#c42c32']
const MODELS: [string, string][] = [
  ['', '앱 기본값'],
  ['opus', 'Opus (깊은 법리·검토)'],
  ['sonnet', 'Sonnet (균형·초안 작성)'],
  ['haiku', 'Haiku (빠른 정리·저비용)']
]
const TOOL_LEVEL_LABEL: Record<BoardToolLevel, string> = {
  allow: '자동 허용 (읽기 전용)',
  ask: '사용 시 결재 요청',
  off: '사용 안 함'
}
const MEMBER_TEMPLATE = `당신은 법률사무소의 ○○ 담당입니다.

## 할 일
- 

## 지켜야 할 것
- 확인한 법령·판례 출처만 인용하고 출처를 적는다.
- 확인하지 못한 내용은 추정 또는 추가 확인 필요로 밝힌다.

## 보고 형식
- `

type DetailTab = 'basic' | 'members' | 'tools' | 'history'

interface DepartmentsViewProps {
  initialScope?: string
  sshProfiles?: SshProfile[]
  onStartChatWithDepartment?: (teamName: string, scope: string) => void
  onClose?: () => void
}

function usdInput(value: number | undefined): string {
  return value === undefined ? '' : String(value)
}

export default function DepartmentsView({
  initialScope = 'local',
  sshProfiles = [],
  onStartChatWithDepartment,
  onClose
}: DepartmentsViewProps): JSX.Element {
  const [scope, setScope] = useState(initialScope || 'local')
  const [snap, setSnap] = useState<DepartmentsGlobalSnapshot | null>(null)
  const [rows, setRows] = useState<BoardTeam[]>([])
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const [tab, setTab] = useState<DetailTab>('basic')
  const [wizardOpen, setWizardOpen] = useState(false)
  const [editingMember, setEditingMember] = useState<{ mode: 'create' | 'update'; file: BoardAgentFile } | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async (targetScope: string, selectName?: string): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      const data = await window.lt.departments.snapshot(targetScope === 'local' ? undefined : targetScope)
      setSnap(data)
      setRows(data.teams.map((t) => structuredClone(t)))
      setSelectedIndex((prev) => {
        if (selectName) {
          const idx = data.teams.findIndex((t) => t.name === selectName)
          return idx >= 0 ? idx : data.teams.length ? 0 : null
        }
        if (prev !== null && prev < data.teams.length) return prev
        return data.teams.length ? 0 : null
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(scope)
  }, [load, scope])

  const dirty = useMemo(() => {
    if (!snap) return false
    return JSON.stringify(rows) !== JSON.stringify(snap.teams)
  }, [rows, snap])

  const overlaps = useMemo(() => {
    const found: string[] = []
    const descByAgent = new Map((snap?.agents ?? []).map((a) => [a.name, a.description]))
    rows.forEach((a, i) =>
      rows.slice(i + 1).forEach((b) => {
        if (descriptionsOverlap(a.description ?? '', b.description ?? '')) {
          found.push(`부서 설명이 겹칩니다: ${a.name || '새 부서'} · ${b.name || '새 부서'}`)
        }
      })
    )
    for (const row of rows) {
      if (effectiveDepartmentMode(row) !== 'team') continue
      row.agents.forEach((a, i) =>
        row.agents.slice(i + 1).forEach((b) => {
          if (descriptionsOverlap(descByAgent.get(a) ?? '', descByAgent.get(b) ?? '')) {
            found.push(`${row.name || '새 부서'} 전문가 역할이 겹칩니다: ${a} · ${b}`)
          }
        })
      )
    }
    return found
  }, [rows, snap?.agents])

  const apiScope = scope === 'local' ? undefined : scope
  const current = selectedIndex !== null ? rows[selectedIndex] : undefined
  const currentMode: BoardDepartmentMode = current ? effectiveDepartmentMode(current) : 'single'

  const updateRow = (index: number, patch: Partial<BoardTeam>): void => {
    setRows((list) => list.map((item, i) => (i === index ? { ...item, ...patch } : item)))
  }

  const saveAll = async (nextRows: BoardTeam[] = rows, focusName?: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const cleaned = nextRows.map((team) => ({ ...team, name: team.name.trim() }))
      await window.lt.departments.save(apiScope, cleaned)
      await load(scope, focusName ?? current?.name.trim())
      setNotice('부서 설정을 저장했습니다. 일반 대화와 업무 보드에 즉시 반영됩니다.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const addEmptyDepartment = (): void => {
    const nextTeam: BoardTeam = {
      name: '',
      color: PALETTE[rows.length % PALETTE.length],
      mode: 'single',
      agents: []
    }
    setRows((list) => [...list, nextTeam])
    setSelectedIndex(rows.length)
    setTab('basic')
    setWizardOpen(false)
  }

  const loadSuggested = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const { teams } = await window.lt.departments.suggested(apiScope)
      const normalized = teams.map((team) => ({
        ...team,
        mode: (team.agents.length > 0 ? 'team' : 'single') as BoardDepartmentMode
      }))
      setRows(normalized)
      setSelectedIndex(normalized.length ? 0 : null)
      setNotice('추천 부서 구성을 불러왔습니다. 내용을 확인한 뒤 저장을 눌러 주세요.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const saveMember = async (): Promise<void> => {
    if (!editingMember || busy) return
    setBusy(true)
    setError('')
    try {
      const file = { ...editingMember.file, name: editingMember.file.name.trim(), model: editingMember.file.model || undefined }
      await window.lt.departments.saveAgentFile(apiScope, file, editingMember.mode)
      if (editingMember.mode === 'create' && selectedIndex !== null && rows[selectedIndex]) {
        const updated = rows.map((team, i) =>
          i === selectedIndex
            ? { ...team, mode: 'team' as const, agents: [...new Set([...team.agents, file.name])] }
            : team
        )
        await window.lt.departments.save(apiScope, updated.map((t) => ({ ...t, name: t.name.trim() })))
        setNotice(`전문가 「${file.name}」을 만들고 부서에 바로 연결했습니다.`)
      } else {
        setNotice(`전문가 「${file.name}」 정보를 저장했습니다.`)
      }
      setEditingMember(null)
      await load(scope, current?.name)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const removeMember = async (name: string): Promise<void> => {
    if (busy) return
    if (!(await appConfirm(`전문가 「${name}」을 삭제할까요?`, { title: '전문가 삭제', confirmLabel: '삭제', danger: true }))) return
    setBusy(true)
    setError('')
    try {
      const updated = rows.map((team) => ({ ...team, agents: team.agents.filter((a) => a !== name) }))
      await window.lt.departments.save(apiScope, updated.map((t) => ({ ...t, name: t.name.trim() })))
      await window.lt.departments.removeAgentFile(apiScope, name)
      setEditingMember(null)
      await load(scope, current?.name)
      setNotice(`전문가 「${name}」을 삭제했습니다.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const agentNames = useMemo(() => (snap?.agents ?? []).map((a) => a.name), [snap?.agents])
  const agentDesc = useCallback(
    (name: string) => snap?.agents.find((a) => a.name === name)?.description ?? '',
    [snap?.agents]
  )

  return (
    <div className="dept-view" aria-label="조직 · 부서 관리">
      <header className="dept-header">
        <div className="dept-header-title">
          <h1>조직 · 부서 관리</h1>
          <p>부서를 한 번 정의하면 일반 대화와 업무 보드 모두에 동일한 규칙·허용 도구·작업일지 분류가 적용됩니다.</p>
        </div>
        <div className="dept-header-controls">
          <select
            className="dept-scope-select"
            aria-label="부서 관리 대상 컴퓨터"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value)
              setWizardOpen(false)
              setEditingMember(null)
            }}
          >
            <option value="local">이 컴퓨터 (로컬)</option>
            {sshProfiles.map((p) => (
              <option key={p.id} value={`ssh://${p.id}/`}>원격 서버 · {p.label}</option>
            ))}
          </select>
          <button
            type="button"
            className="dept-btn dept-btn-primary"
            disabled={busy}
            onClick={() => {
              setWizardOpen(true)
              setEditingMember(null)
              setNotice('')
            }}
          >
            ＋ AI로 부서 만들기
          </button>
          <button type="button" className="dept-btn" disabled={busy} onClick={addEmptyDepartment}>
            직접 추가
          </button>
          {onClose && (
            <button type="button" className="dept-btn" onClick={onClose}>
              닫기
            </button>
          )}
        </div>
      </header>

      <div className="dept-body">
        <aside className="dept-list-col" aria-label="등록된 부서 목록">
          {loading && !snap && <p style={{ color: 'var(--fg-muted)', padding: 8 }}>부서 목록을 불러오는 중…</p>}
          {rows.map((team, i) => {
            const mode = effectiveDepartmentMode(team)
            const monthSpend = snap?.departments.usage[team.name]
            return (
              <button
                key={`${team.name}-${i}`}
                type="button"
                className={`dept-list-item${!wizardOpen && selectedIndex === i ? ' active' : ''}`}
                onClick={() => {
                  setWizardOpen(false)
                  setEditingMember(null)
                  setSelectedIndex(i)
                }}
              >
                <span className="dept-dot" style={{ backgroundColor: team.color }} />
                <span className="dept-list-meta">
                  <span className="dept-list-top">
                    <strong>{team.name.trim() || '새 부서'}</strong>
                    <span className={`dept-badge${mode === 'team' ? ' dept-badge-team' : ''}`}>
                      {mode === 'team' ? `분업 ${team.agents.length}명` : '단일 실행'}
                    </span>
                  </span>
                  <span className="dept-list-desc">{team.description || '업무 범위 설명 없음'}</span>
                  {monthSpend !== undefined && monthSpend > 0 && (
                    <span className="dept-list-spend">이번 달 {formatUsd(monthSpend)}</span>
                  )}
                </span>
              </button>
            )
          })}
          {!loading && rows.length === 0 && (
            <div style={{ padding: 12, color: 'var(--fg-muted)', fontSize: 12 }}>
              아직 등록된 부서가 없습니다. 상단의 <strong>AI로 부서 만들기</strong>로 첫 부서를 만들어 보세요.
            </div>
          )}
        </aside>

        <main className="dept-detail-col">
          {error && <div className="dept-banner dept-banner-error" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
          {notice && <div className="dept-banner dept-banner-info" role="status" style={{ marginBottom: 12 }}>{notice}</div>}
          {overlaps.length > 0 && (
            <div className="dept-banner dept-banner-warn" role="status" style={{ marginBottom: 12 }}>
              {overlaps.map((item) => <div key={item}>{item}</div>)}
            </div>
          )}

          {wizardOpen ? (
            <DepartmentWizard
              existingTeams={rows}
              onDraft={(input) => window.lt.departments.draftWithAi(apiScope, input)}
              onSaveBundle={async (bundle: DepartmentBundleSave) => {
                await window.lt.departments.saveBundle(apiScope, bundle)
              }}
              onCreated={(name) => {
                void load(scope, name)
              }}
              onCancel={() => setWizardOpen(false)}
              onManualCreate={addEmptyDepartment}
              onStartChat={onStartChatWithDepartment ? (teamName) => onStartChatWithDepartment(teamName, scope) : undefined}
            />
          ) : !current || selectedIndex === null ? (
            <div className="dept-empty">
              <h2>법률사무소 AI 부서를 만들어 보세요</h2>
              <p>
                송무 지원, 계약 검토, 콘텐츠 홍보처럼 자주 맡기는 업무 영역을 부서로 만들어 두면 일반 대화와 업무 보드에서 규칙과 도구가 자동으로 적용됩니다.
              </p>
              <div className="dept-actions-row" style={{ justifyContent: 'flex-start', marginTop: 6 }}>
                <button type="button" className="dept-btn dept-btn-primary" onClick={() => setWizardOpen(true)}>
                  ＋ AI로 첫 부서 만들기
                </button>
                <button type="button" className="dept-btn" disabled={busy} onClick={() => void loadSuggested()}>
                  추천 부서 5개 불러오기
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="dept-tabs" role="tablist" aria-label="부서 설정 탭">
                <button type="button" role="tab" aria-selected={tab === 'basic'} className={`dept-tab${tab === 'basic' ? ' active' : ''}`} onClick={() => setTab('basic')}>
                  기본 · 규칙
                </button>
                <button type="button" role="tab" aria-selected={tab === 'members'} className={`dept-tab${tab === 'members' ? ' active' : ''}`} onClick={() => setTab('members')}>
                  전문가 분업 {currentMode === 'team' ? `(${current.agents.length})` : ''}
                </button>
                <button type="button" role="tab" aria-selected={tab === 'tools'} className={`dept-tab${tab === 'tools' ? ' active' : ''}`} onClick={() => setTab('tools')}>
                  권한 · 예산
                </button>
                <button type="button" role="tab" aria-selected={tab === 'history'} className={`dept-tab${tab === 'history' ? ' active' : ''}`} onClick={() => setTab('history')}>
                  변경 이력 ({snap?.departments.history.length ?? 0})
                </button>
              </div>

              {tab === 'basic' && (
                <section className="dept-section">
                  <div className="dept-grid">
                    <label className="dept-field">
                      부서 이름
                      <input
                        type="text"
                        maxLength={40}
                        value={current.name}
                        placeholder="예: 송무지원팀"
                        onChange={(e) => updateRow(selectedIndex, { name: e.target.value })}
                      />
                    </label>
                    <div className="dept-field">
                      <span>색상</span>
                      <div className="dept-swatches">
                        {PALETTE.map((hex) => (
                          <button
                            key={hex}
                            type="button"
                            aria-label={`색상 ${hex}`}
                            className={`dept-swatch${current.color.toLowerCase() === hex ? ' active' : ''}`}
                            style={{ backgroundColor: hex }}
                            onClick={() => updateRow(selectedIndex, { color: hex })}
                          />
                        ))}
                      </div>
                    </div>

                    <label className="dept-field dept-wide">
                      한 줄 업무 범위 <small>다른 부서와 겹치지 않게 적으면 자동 배분 정확도가 높아집니다.</small>
                      <input
                        type="text"
                        maxLength={300}
                        value={current.description ?? ''}
                        placeholder="예: 사건 기록 정리, 판례 조사, 준비서면 초안 작성"
                        onChange={(e) => updateRow(selectedIndex, { description: e.target.value || undefined })}
                      />
                    </label>

                    <div className="dept-field dept-wide">
                      <span>실행 방식</span>
                      <div className="dept-mode-cards">
                        <button
                          type="button"
                          className={`dept-mode-card${currentMode === 'single' ? ' active' : ''}`}
                          onClick={() => updateRow(selectedIndex, { mode: 'single' })}
                        >
                          <strong>단일 실행 (기본 · 추천)</strong>
                          <span>전문가 분업 없이 부서 규칙과 도구를 적용해 즉시 수행합니다.</span>
                        </button>
                        <button
                          type="button"
                          className={`dept-mode-card${currentMode === 'team' ? ' active' : ''}`}
                          onClick={() => updateRow(selectedIndex, { mode: 'team' })}
                        >
                          <strong>팀 분업 (고급)</strong>
                          <span>부서장이 전문가들에게 하위 업무를 나눠 맡기고 보고서를 취합합니다.</span>
                        </button>
                      </div>
                    </div>

                    {currentMode === 'single' && (
                      <label className="dept-field dept-wide">
                        기본 모델 <small>업무 보드에서 이 부서를 실행할 때 우선 사용하는 모델입니다.</small>
                        <select
                          value={current.defaultModel ?? ''}
                          onChange={(e) => updateRow(selectedIndex, { defaultModel: e.target.value || undefined })}
                        >
                          {MODELS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                        </select>
                      </label>
                    )}

                    <label className="dept-field dept-wide">
                      부서 업무 규칙 <small>일반 대화에서 이 부서를 선택하거나 업무 보드에 지시할 때 항상 적용됩니다.</small>
                      <textarea
                        rows={7}
                        maxLength={20_000}
                        value={current.rules ?? ''}
                        placeholder="- 법령·판례는 확인한 출처만 인용한다.&#10;- 미확인 사실은 추정으로 명시한다."
                        onChange={(e) => updateRow(selectedIndex, { rules: e.target.value || undefined })}
                      />
                    </label>
                  </div>

                  <div className="dept-actions-row" style={{ justifyContent: 'space-between' }}>
                    <button
                      type="button"
                      className="dept-btn dept-btn-danger"
                      disabled={busy}
                      onClick={() => {
                        const next = rows.filter((_, i) => i !== selectedIndex)
                        setRows(next)
                        setSelectedIndex(next.length ? Math.max(0, selectedIndex - 1) : null)
                      }}
                    >
                      이 부서 삭제
                    </button>
                    {onStartChatWithDepartment && current.name.trim() && !dirty && (
                      <button
                        type="button"
                        className="dept-btn"
                        onClick={() => onStartChatWithDepartment(current.name.trim(), scope)}
                      >
                        이 부서로 바로 대화 시작
                      </button>
                    )}
                  </div>
                </section>
              )}

              {tab === 'members' && (
                <section className="dept-section">
                  {currentMode === 'single' ? (
                    <div className="dept-empty" style={{ margin: '12px 0' }}>
                      <h2>현재 단일 실행 모드입니다</h2>
                      <p>
                        대부분의 법률 업무는 단일 실행으로도 충분히 빠르고 정확합니다. 사실관계 정리·판례 조사·초안 검수처럼 여러 전문가가 단계적으로 협업해야 할 때만 팀 분업을 켜세요.
                      </p>
                      <div>
                        <button
                          type="button"
                          className="dept-btn dept-btn-primary"
                          onClick={() => updateRow(selectedIndex, { mode: 'team' })}
                        >
                          팀 분업 모드로 전환
                        </button>
                      </div>
                    </div>
                  ) : editingMember ? (
                    <div className="dept-member-card">
                      <h3 style={{ margin: 0, fontSize: 15, color: 'var(--fg-strong)' }}>
                        {editingMember.mode === 'create' ? '새 전문가 만들기' : `전문가 수정 · ${editingMember.file.name}`}
                      </h3>
                      <div className="dept-grid">
                        <label className="dept-field">
                          전문가 이름 <small>띄어쓰기 없이 입력</small>
                          <input
                            type="text"
                            maxLength={100}
                            disabled={editingMember.mode === 'update'}
                            value={editingMember.file.name}
                            placeholder="예: 판례-조사원"
                            onChange={(e) => setEditingMember({
                              ...editingMember,
                              file: { ...editingMember.file, name: e.target.value.replace(/\s+/g, '-') }
                            })}
                          />
                        </label>
                        <label className="dept-field">
                          모델
                          <select
                            value={editingMember.file.model ?? ''}
                            onChange={(e) => setEditingMember({
                              ...editingMember,
                              file: { ...editingMember.file, model: e.target.value || undefined }
                            })}
                          >
                            {MODELS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                          </select>
                        </label>
                        <label className="dept-field dept-wide">
                          맡는 일 <small>부서장이 이 설명을 보고 하위 업무를 배분합니다.</small>
                          <input
                            type="text"
                            maxLength={500}
                            value={editingMember.file.description}
                            onChange={(e) => setEditingMember({
                              ...editingMember,
                              file: { ...editingMember.file, description: e.target.value }
                            })}
                          />
                        </label>
                        <label className="dept-field dept-wide">
                          작업 지침
                          <textarea
                            rows={8}
                            maxLength={20_000}
                            value={editingMember.file.prompt}
                            onChange={(e) => setEditingMember({
                              ...editingMember,
                              file: { ...editingMember.file, prompt: e.target.value }
                            })}
                          />
                        </label>
                      </div>
                      <div className="dept-actions-row">
                        {editingMember.mode === 'update' && (
                          <button
                            type="button"
                            className="dept-btn dept-btn-danger"
                            disabled={busy}
                            onClick={() => void removeMember(editingMember.file.name)}
                          >
                            전문가 삭제
                          </button>
                        )}
                        <button type="button" className="dept-btn" disabled={busy} onClick={() => setEditingMember(null)}>취소</button>
                        <button type="button" className="dept-btn dept-btn-primary" disabled={busy} onClick={() => void saveMember()}>
                          {editingMember.mode === 'create' ? '만들고 부서에 추가' : '전문가 저장'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <label className="dept-field">
                        부서장 배분 기준 (선택) <small>전문가들에게 업무를 나눌 때 우선순위를 적습니다.</small>
                        <textarea
                          rows={3}
                          maxLength={20_000}
                          value={current.leadGuide ?? ''}
                          placeholder="예: 사실관계 정리가 끝난 뒤 판례 조사를 맡긴다."
                          onChange={(e) => updateRow(selectedIndex, { leadGuide: e.target.value || undefined })}
                        />
                      </label>

                      <div className="dept-actions-row" style={{ justifyContent: 'space-between' }}>
                        <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>체크한 전문가에게만 부서장이 업무를 배분합니다.</span>
                        <button
                          type="button"
                          className="dept-btn"
                          onClick={() => setEditingMember({ mode: 'create', file: { name: '', description: '', prompt: MEMBER_TEMPLATE } })}
                        >
                          ＋ 새 전문가 만들기
                        </button>
                      </div>

                      {[...new Set([...agentNames, ...current.agents])].filter((name) => !name.includes(':')).map((name) => (
                        <div className="dept-member-card" key={name}>
                          <div className="dept-member-card-head">
                            <label className="dept-member-check">
                              <input
                                type="checkbox"
                                checked={current.agents.includes(name)}
                                onChange={(e) =>
                                  updateRow(selectedIndex, {
                                    agents: e.target.checked
                                      ? [...current.agents, name]
                                      : current.agents.filter((a) => a !== name)
                                  })
                                }
                              />
                              <span>{name}{!agentNames.includes(name) ? ' (파일 없음)' : ''}</span>
                            </label>
                            {agentNames.includes(name) && (
                              <button
                                type="button"
                                className="dept-btn"
                                disabled={busy}
                                onClick={async () => {
                                  setBusy(true)
                                  setError('')
                                  try {
                                    setEditingMember({ mode: 'update', file: await window.lt.departments.agentFile(apiScope, name) })
                                  } catch (err) {
                                    setError(err instanceof Error ? err.message : String(err))
                                  } finally {
                                    setBusy(false)
                                  }
                                }}
                              >
                                편집
                              </button>
                            )}
                          </div>
                          {agentDesc(name) && <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{agentDesc(name)}</div>}
                        </div>
                      ))}

                      {[...new Set([...agentNames, ...current.agents])].some((name) => name.includes(':')) && (
                        <details>
                          <summary style={{ cursor: 'pointer', color: 'var(--fg-muted)', fontSize: 12 }}>플러그인 전문가 보기</summary>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                            {[...new Set([...agentNames, ...current.agents])].filter((name) => name.includes(':')).map((name) => (
                              <div className="dept-member-card" key={name}>
                                <label className="dept-member-check">
                                  <input
                                    type="checkbox"
                                    checked={current.agents.includes(name)}
                                    onChange={(e) =>
                                      updateRow(selectedIndex, {
                                        agents: e.target.checked
                                          ? [...current.agents, name]
                                          : current.agents.filter((a) => a !== name)
                                      })
                                    }
                                  />
                                  <span>{name}</span>
                                </label>
                                {agentDesc(name) && <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{agentDesc(name)}</div>}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </>
                  )}
                </section>
              )}

              {tab === 'tools' && (
                <section className="dept-section">
                  <div className="dept-field">
                    <span>
                      실행 권한
                      <small>설치된 법률·업무 조회 도구(korean-law, JuriSupport, lbox, legal-books 등)는 별도 설정 없이 기본으로 사용할 수 있습니다.</small>
                    </span>
                    <div className="dept-mode-group" role="radiogroup" aria-label="부서 실행 권한">
                      {([
                        [
                          'auto',
                          '자율 수행 (기본)',
                          '일반 대화창과 동일하게 법령·판례·할일 조회와 문서 작성을 막힘없이 수행합니다. 외부 발송·삭제 같은 위험 작업만 결재함으로 넘깁니다.'
                        ],
                        [
                          'readonly',
                          '읽기 · 초안만',
                          '기존 파일 수정이나 외부 명령 실행 없이 자료 조회·분석과 새 초안(_업무산출물) 작성만 수행합니다.'
                        ]
                      ] as [BoardDepartmentPermission, string, string][]).map(([perm, title, desc]) => {
                        const active = effectiveDepartmentPermission(current) === perm
                        return (
                          <button
                            key={perm}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`dept-mode-card${active ? ' active' : ''}`}
                            onClick={() => updateRow(selectedIndex, { permission: perm === 'auto' ? undefined : 'readonly' })}
                          >
                            <strong>{title}</strong>
                            <span>{desc}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <details className="dept-advanced-details">
                    <summary style={{ cursor: 'pointer', color: 'var(--fg-muted)', fontSize: 12 }}>
                      고급: 개별 도구 예외 설정 (보통 변경하지 않아도 됩니다)
                    </summary>
                    <div className="dept-field" style={{ marginTop: 10 }}>
                      {boardDepartmentTools.map((tool) => {
                        const effective = departmentAllowsTool(current, tool.key)
                        return (
                          <div className="dept-tool-row" key={tool.key}>
                            <span>{tool.label}</span>
                            <select
                              aria-label={`${tool.label} 권한`}
                              value={effective}
                              onChange={(e) => {
                                const nextTools: Partial<Record<BoardDepartmentToolKey, BoardToolLevel>> = { ...current.tools }
                                const val = e.target.value as BoardToolLevel
                                nextTools[tool.key] = val
                                updateRow(selectedIndex, { tools: nextTools })
                              }}
                            >
                              {(tool.readOnly ? (['allow', 'off'] as const) : (['ask', 'off'] as const)).map((level) => (
                                <option key={level} value={level}>{TOOL_LEVEL_LABEL[level]}</option>
                              ))}
                            </select>
                          </div>
                        )
                      })}
                    </div>
                  </details>

                  <div className="dept-grid">
                    <label className="dept-field">
                      지시 1건 경고선 (USD)
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={usdInput(current.warnInstructionUsd)}
                        onChange={(e) => updateRow(selectedIndex, { warnInstructionUsd: e.target.value ? Number(e.target.value) : undefined })}
                      />
                    </label>
                    <label className="dept-field">
                      지시 1건 정지선 (USD) <small>도달하면 일시 정지</small>
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={usdInput(current.stopInstructionUsd)}
                        onChange={(e) => updateRow(selectedIndex, { stopInstructionUsd: e.target.value ? Number(e.target.value) : undefined })}
                      />
                    </label>
                    <label className="dept-field">
                      월간 경고선 (USD)
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={usdInput(current.warnMonthlyUsd)}
                        onChange={(e) => updateRow(selectedIndex, { warnMonthlyUsd: e.target.value ? Number(e.target.value) : undefined })}
                      />
                    </label>
                    <div className="dept-field">
                      <span>이번 달 누적 사용량</span>
                      <div style={{ padding: '8px 10px', borderRadius: 6, background: 'var(--bg-alt)', border: '1px solid var(--border)' }}>
                        {formatUsd(snap?.departments.usage[current.name] ?? 0)}
                      </div>
                    </div>
                  </div>
                </section>
              )}

              {tab === 'history' && (
                <section className="dept-section">
                  {snap?.departments.home && (
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-muted)' }}>
                      저장 위치: <code>{snap.departments.home}</code>
                    </p>
                  )}
                  {(snap?.departments.history ?? []).length === 0 ? (
                    <p style={{ color: 'var(--fg-muted)' }}>아직 보관된 이전 버전이 없습니다. 부서 구성을 수정하고 저장하면 이전 판이 자동 보관됩니다.</p>
                  ) : (
                    <ul className="dept-history-list">
                      {(snap?.departments.history ?? []).map((version) => (
                        <li className="dept-history-item" key={version.id}>
                          <span>{new Date(version.at).toLocaleString('ko-KR')} · 부서 {version.teams}개</span>
                          <button
                            type="button"
                            className="dept-btn"
                            disabled={busy}
                            onClick={async () => {
                              if (!(await appConfirm('이 시점의 부서 구성으로 되돌릴까요? 현재 구성은 변경 이력에 보관됩니다.', { title: '부서 구성 복원', confirmLabel: '복원' }))) return
                              setBusy(true)
                              setError('')
                              try {
                                await window.lt.departments.restore(apiScope, version.id)
                                await load(scope)
                                setNotice('선택한 시점의 부서 구성으로 복원했습니다.')
                              } catch (err) {
                                setError(err instanceof Error ? err.message : String(err))
                              } finally {
                                setBusy(false)
                              }
                            }}
                          >
                            이 판으로 복원
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </>
          )}
        </main>
      </div>

      {dirty && !wizardOpen && (
        <footer className="dept-save-bar">
          <span style={{ fontSize: 12, color: 'var(--warn)' }}>저장하지 않은 부서 변경 사항이 있습니다.</span>
          <div className="dept-actions-row">
            <button
              type="button"
              className="dept-btn"
              disabled={busy}
              onClick={() => {
                if (snap) setRows(snap.teams.map((t) => structuredClone(t)))
              }}
            >
              변경 취소
            </button>
            <button
              type="button"
              className="dept-btn dept-btn-primary"
              disabled={busy}
              onClick={() => void saveAll()}
            >
              {busy ? '저장 중…' : '부서 저장'}
            </button>
          </div>
        </footer>
      )}
    </div>
  )
}
