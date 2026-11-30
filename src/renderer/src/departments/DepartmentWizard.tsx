import { useState } from 'react'
import {
  boardDepartmentTools,
  type BoardDepartmentMode,
  type BoardDepartmentToolKey,
  type BoardTeam,
  type BoardToolLevel,
  type DepartmentBundleSave,
  type DepartmentDraftInput,
  type DepartmentDraftMember,
  type DepartmentDraftResult
} from '../../../shared/workBoard'

const PALETTE = ['#376ac6', '#148369', '#c65f16', '#8c44bb', '#168097', '#c42c32']
const MODELS: [string, string][] = [
  ['', '앱 기본값'],
  ['opus', 'Opus (깊은 법리·검토)'],
  ['sonnet', 'Sonnet (균형·초안 작성)'],
  ['haiku', 'Haiku (빠른 정리·저비용)']
]

const QUICK_GOALS: { label: string; goal: string }[] = [
  {
    label: '송무 지원',
    goal: '민사·형사 사건의 기록에서 사실관계를 연표로 정리하고, 쟁점에 맞는 법령·판례를 찾아 준비서면 초안을 돕는 송무 지원 부서'
  },
  {
    label: '계약·자문 검토',
    goal: '계약서와 약관의 독소 조항·책임 제한·해지 리스크를 위험도별로 점검하고 수정 문안과 자문 회신 초안을 작성하는 계약자문 부서'
  },
  {
    label: '사건 요약·보고',
    goal: '의뢰인 보고용 사건 진행 요약, 기일 결과 정리, 미완료 할일 점검과 우선순위 보고서를 간결하게 작성하는 사건 요약 부서'
  },
  {
    label: '콘텐츠·홍보',
    goal: '변호사법과 변호사 광고 규정을 준수하면서 블로그·뉴스레터·유튜브 법률 콘텐츠 초안을 기획하고 작성하는 콘텐츠 홍보 부서'
  },
  {
    label: '사무실 운영',
    goal: '사무실 내부 업무 지시 정리, 주간·일일 업무일지 취합, 기한 임박 일정과 의사결정 안건을 우선 보고하는 사무실 운영 부서'
  }
]

const TOOL_LEVEL_LABEL: Record<BoardToolLevel, string> = {
  allow: '자동 허용 (읽기 전용)',
  ask: '사용 시 결재 요청',
  off: '사용 안 함'
}

interface DepartmentWizardProps {
  existingTeams: BoardTeam[]
  onDraft: (input: DepartmentDraftInput) => Promise<DepartmentDraftResult>
  onSaveBundle: (bundle: DepartmentBundleSave) => Promise<void>
  onCancel: () => void
  onManualCreate: () => void
  onCreated?: (teamName: string) => void
  onStartChat?: (teamName: string) => void
}

export default function DepartmentWizard({
  existingTeams,
  onDraft,
  onSaveBundle,
  onCancel,
  onManualCreate,
  onCreated,
  onStartChat
}: DepartmentWizardProps): JSX.Element {
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [goal, setGoal] = useState('')
  const [wantTeam, setWantTeam] = useState(false)
  const [result, setResult] = useState<DepartmentDraftResult | null>(null)
  const [includedMembers, setIncludedMembers] = useState<Record<string, boolean>>({})
  const [refinement, setRefinement] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [createdName, setCreatedName] = useState('')

  const generate = async (isRefine: boolean): Promise<void> => {
    if (!goal.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const next = await onDraft({
        goal: goal.trim(),
        wantTeam: isRefine && result ? result.draft.mode === 'team' : wantTeam,
        ...(isRefine && result && refinement.trim() ? { previousDraft: result.draft, refinement: refinement.trim() } : {})
      })
      setResult(next)
      setIncludedMembers(Object.fromEntries(next.draft.members.map((m) => [m.name, true])))
      setRefinement('')
      setStep(2)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const updateDraft = (patch: Partial<DepartmentDraftResult['draft']>): void => {
    setResult((current) => (current ? { ...current, draft: { ...current.draft, ...patch } } : current))
  }

  const updateMember = (index: number, patch: Partial<DepartmentDraftMember>): void => {
    setResult((current) => {
      if (!current) return current
      const members = current.draft.members.map((m, i) => (i === index ? { ...m, ...patch } : m))
      return { ...current, draft: { ...current.draft, members } }
    })
  }

  const commit = async (): Promise<void> => {
    if (!result || busy) return
    const draft = result.draft
    const trimmedName = draft.name.trim()
    if (!trimmedName) {
      setError('부서 이름을 입력해 주세요.')
      return
    }
    if (existingTeams.some((t) => t.name === trimmedName)) {
      setError(`이미 같은 이름의 부서(「${trimmedName}」)가 있습니다. 다른 이름을 적어 주세요.`)
      return
    }
    setBusy(true)
    setError('')
    try {
      const selectedMembers = draft.mode === 'team'
        ? draft.members.filter((m) => includedMembers[m.name] !== false && m.name.trim() && m.description.trim() && m.prompt.trim())
        : []
      const newTeam: BoardTeam = {
        name: trimmedName,
        color: draft.color,
        mode: draft.mode,
        ...(draft.defaultModel ? { defaultModel: draft.defaultModel } : {}),
        description: draft.description.trim() || undefined,
        rules: draft.rules.trim() || undefined,
        ...(draft.mode === 'team' && draft.leadGuide?.trim() ? { leadGuide: draft.leadGuide.trim() } : {}),
        ...(Object.keys(draft.tools).length ? { tools: draft.tools } : {}),
        ...(draft.warnInstructionUsd ? { warnInstructionUsd: draft.warnInstructionUsd } : {}),
        ...(draft.stopInstructionUsd ? { stopInstructionUsd: draft.stopInstructionUsd } : {}),
        ...(draft.warnMonthlyUsd ? { warnMonthlyUsd: draft.warnMonthlyUsd } : {}),
        agents: selectedMembers.map((m) => m.name.trim())
      }
      await onSaveBundle({
        teams: [...existingTeams, newTeam],
        newMembers: selectedMembers.map((m) => ({
          name: m.name.trim(),
          description: m.description.trim(),
          prompt: m.prompt.trim(),
          ...(m.model ? { model: m.model } : {})
        }))
      })
      setCreatedName(trimmedName)
      onCreated?.(trimmedName)
      setStep(3)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dept-wizard" aria-label="AI 부서 만들기">
      <div className="dept-wizard-steps" aria-label="진행 단계">
        <span className={`dept-wizard-step${step === 1 ? ' active' : ''}`}>1. 목적 입력</span>
        <span className={`dept-wizard-step${step === 2 ? ' active' : ''}`}>2. 초안 검토 · 수정</span>
        <span className={`dept-wizard-step${step === 3 ? ' active' : ''}`}>3. 완료 · 바로 사용</span>
      </div>

      {step === 1 && (
        <section className="dept-section">
          <div>
            <h2 style={{ margin: '0 0 6px', fontSize: 17, color: 'var(--fg-strong)' }}>어떤 일을 맡길 부서를 만들까요?</h2>
            <p style={{ margin: 0, color: 'var(--fg-muted)', fontSize: 13 }}>
              목적만 자연어로 적으면 부서 이름·업무 규칙·허용 도구를 자동으로 구성해 드립니다. 만든 부서는 일반 대화와 업무 보드 모두에서 바로 작동합니다.
            </p>
          </div>

          <div className="dept-chips" aria-label="빠른 예시">
            {QUICK_GOALS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className="dept-chip"
                onClick={() => setGoal(preset.goal)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <label className="dept-field">
            부서 목적
            <textarea
              rows={4}
              value={goal}
              placeholder="예: 민사 손해배상·임대차 사건의 판례 조사와 증거 정리를 맡고, 출처 없는 판례는 절대 인용하지 않는 부서"
              onChange={(e) => setGoal(e.target.value)}
            />
          </label>

          <label className="dept-member-check" style={{ fontWeight: 400, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={wantTeam}
              onChange={(e) => setWantTeam(e.target.checked)}
            />
            <span>여러 전문가가 나눠 일하는 팀 분업(고급)으로 구성하기</span>
          </label>

          {error && <div className="dept-banner dept-banner-error" role="alert">{error}</div>}

          <div className="dept-actions-row">
            <button type="button" className="dept-btn" disabled={busy} onClick={onCancel}>취소</button>
            <button type="button" className="dept-btn" disabled={busy} onClick={onManualCreate}>직접 빈 부서 만들기</button>
            <button
              type="button"
              className="dept-btn dept-btn-primary"
              disabled={busy || !goal.trim()}
              onClick={() => void generate(false)}
            >
              {busy ? 'AI가 초안을 만드는 중…' : 'AI로 부서 초안 만들기'}
            </button>
          </div>
        </section>
      )}

      {step === 2 && result && (
        <section className="dept-section">
          {result.note && <div className="dept-banner dept-banner-info" role="status">{result.note}</div>}
          {result.overlapWarnings.length > 0 && (
            <div className="dept-banner dept-banner-warn" role="status">
              {result.overlapWarnings.map((w) => <div key={w}>{w}</div>)}
            </div>
          )}

          <div className="dept-grid">
            <label className="dept-field">
              부서 이름
              <input
                type="text"
                maxLength={40}
                value={result.draft.name}
                onChange={(e) => updateDraft({ name: e.target.value })}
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
                    className={`dept-swatch${result.draft.color.toLowerCase() === hex ? ' active' : ''}`}
                    style={{ backgroundColor: hex }}
                    onClick={() => updateDraft({ color: hex })}
                  />
                ))}
              </div>
            </div>

            <label className="dept-field dept-wide">
              한 줄 업무 범위 <small>비서실장 자동 배분과 부서 구분에 쓰입니다.</small>
              <input
                type="text"
                maxLength={300}
                value={result.draft.description}
                onChange={(e) => updateDraft({ description: e.target.value })}
              />
            </label>

            <div className="dept-field dept-wide">
              <span>실행 방식</span>
              <div className="dept-mode-cards">
                <button
                  type="button"
                  className={`dept-mode-card${result.draft.mode === 'single' ? ' active' : ''}`}
                  onClick={() => updateDraft({ mode: 'single' as BoardDepartmentMode })}
                >
                  <strong>단일 실행 (기본 · 추천)</strong>
                  <span>부서 규칙과 도구를 적용해 한 번에 빠르게 수행합니다.</span>
                </button>
                <button
                  type="button"
                  className={`dept-mode-card${result.draft.mode === 'team' ? ' active' : ''}`}
                  onClick={() => updateDraft({ mode: 'team' as BoardDepartmentMode })}
                >
                  <strong>팀 분업 (고급)</strong>
                  <span>부서장이 아래 전문가들에게 일을 나눠 맡기고 결과를 취합합니다.</span>
                </button>
              </div>
            </div>

            {result.draft.mode === 'single' && (
              <label className="dept-field dept-wide">
                기본 모델
                <select
                  value={result.draft.defaultModel ?? ''}
                  onChange={(e) => updateDraft({ defaultModel: e.target.value || undefined })}
                >
                  {MODELS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
              </label>
            )}

            <label className="dept-field dept-wide">
              핵심 업무 규칙 <small>일반 대화와 업무 보드 모두에 적용됩니다.</small>
              <textarea
                rows={5}
                value={result.draft.rules}
                onChange={(e) => updateDraft({ rules: e.target.value })}
              />
            </label>

            <div className="dept-field dept-wide">
              <span>도구 권한 <small>읽기 전용 조회 도구만 결재 없이 자동 허용할 수 있습니다.</small></span>
              {boardDepartmentTools.map((tool) => (
                <div className="dept-tool-row" key={tool.key}>
                  <span>{tool.label}</span>
                  <select
                    aria-label={`${tool.label} 권한`}
                    value={result.draft.tools[tool.key] ?? 'off'}
                    onChange={(e) => {
                      const nextTools: Partial<Record<BoardDepartmentToolKey, BoardToolLevel>> = { ...result.draft.tools }
                      const val = e.target.value as BoardToolLevel
                      if (val === 'off') delete nextTools[tool.key]
                      else nextTools[tool.key] = val
                      updateDraft({ tools: nextTools })
                    }}
                  >
                    {(tool.readOnly ? (['allow', 'off'] as const) : (['ask', 'off'] as const)).map((level) => (
                      <option key={level} value={level}>{TOOL_LEVEL_LABEL[level]}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>

          {result.draft.mode === 'team' && (
            <div className="dept-field">
              <span>제안된 전문가 ({result.draft.members.length}명) <small>체크한 전문가가 부서 저장과 함께 자동 생성됩니다.</small></span>
              {result.draft.members.length === 0 ? (
                <div className="dept-banner dept-banner-info">
                  아직 제안된 전문가가 없습니다. 아래 수정 요청에 “사실관계 정리원과 판례 조사원으로 나눠줘”처럼 입력하거나, 저장 후 전문가 탭에서 추가하세요.
                </div>
              ) : (
                result.draft.members.map((member, index) => (
                  <div className="dept-member-card" key={member.name + index}>
                    <div className="dept-member-card-head">
                      <label className="dept-member-check">
                        <input
                          type="checkbox"
                          checked={includedMembers[member.name] !== false}
                          onChange={(e) => setIncludedMembers((cur) => ({ ...cur, [member.name]: e.target.checked }))}
                        />
                        <span>{member.name}</span>
                      </label>
                      <select
                        aria-label={`${member.name} 모델`}
                        value={member.model ?? ''}
                        onChange={(e) => updateMember(index, { model: e.target.value || undefined })}
                        style={{ width: 'auto' }}
                      >
                        {MODELS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                      </select>
                    </div>
                    <input
                      type="text"
                      aria-label={`${member.name} 맡는 일`}
                      value={member.description}
                      onChange={(e) => updateMember(index, { description: e.target.value })}
                    />
                    <textarea
                      rows={3}
                      aria-label={`${member.name} 작업 지침`}
                      value={member.prompt}
                      onChange={(e) => updateMember(index, { prompt: e.target.value })}
                    />
                  </div>
                ))
              )}
            </div>
          )}

          <div className="dept-refine-bar">
            <input
              type="text"
              value={refinement}
              placeholder="초안 다듬기: 예) 준비서면 톤을 더 간결하게, 비용 정지선은 3달러로 넣어줘"
              onChange={(e) => setRefinement(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && refinement.trim()) {
                  e.preventDefault()
                  void generate(true)
                }
              }}
            />
            <button
              type="button"
              className="dept-btn"
              disabled={busy || !refinement.trim()}
              onClick={() => void generate(true)}
            >
              {busy ? '다듬는 중…' : '초안 다시 다듬기'}
            </button>
          </div>

          {error && <div className="dept-banner dept-banner-error" role="alert">{error}</div>}

          <div className="dept-actions-row">
            <button type="button" className="dept-btn" disabled={busy} onClick={() => setStep(1)}>← 목적 다시 적기</button>
            <button type="button" className="dept-btn dept-btn-primary" disabled={busy} onClick={() => void commit()}>
              {busy ? '저장하는 중…' : '부서 만들기 (한 번에 저장)'}
            </button>
          </div>
        </section>
      )}

      {step === 3 && (
        <div className="dept-empty">
          <h2>「{createdName}」 부서를 만들었습니다</h2>
          <p>
            이제 일반 대화 입력창에서 이 부서를 선택하면 부서 규칙과 허용 도구가 바로 적용되고, 업무 보드에서도 지시를 맡길 수 있습니다.
          </p>
          <div className="dept-actions-row" style={{ justifyContent: 'flex-start', marginTop: 8 }}>
            {onStartChat && (
              <button type="button" className="dept-btn dept-btn-primary" onClick={() => onStartChat(createdName)}>
                이 부서로 바로 대화 시작
              </button>
            )}
            <button type="button" className="dept-btn" onClick={onCancel}>
              조직 · 부서 관리로 돌아가기
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
