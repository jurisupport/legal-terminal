// AI-assisted Department Wizard: turns a lawyer's plain-Korean goal into a validated department draft
// (profile, rules, tool permissions, and optional specialist team) without requiring manual prompt engineering.
import { tmpdir } from 'node:os'
import { query } from '@anthropic-ai/claude-agent-sdk'
import {
  boardDepartmentTools,
  descriptionsOverlap,
  type BoardAgent,
  type BoardDepartmentMode,
  type BoardDepartmentToolKey,
  type BoardTeam,
  type BoardToolLevel,
  type DepartmentDraftInput,
  type DepartmentDraftMember,
  type DepartmentDraftResult
} from '../shared/workBoard.ts'
import { cleanEnv, packagedClaudeAgentSdkExecutable } from './agent/agent-service'

const WIZARD_MODEL = 'claude-haiku-4-5-20251001'
const WIZARD_TIMEOUT_MS = 28_000
const PALETTE = ['#376ac6', '#148369', '#c65f16', '#8c44bb', '#168097', '#c42c32']
const VALID_MODELS = new Set(['opus', 'sonnet', 'haiku'])

function sanitizeMemberSlug(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\d_-]/gu, '')
    .slice(0, 60)
  return cleaned || `전문가-${fallbackIndex + 1}`
}

function uniqueName(candidate: string, existingNames: Set<string>): string {
  const base = candidate.trim().replace(/[\x00-\x1f]/gu, '').slice(0, 36) || '새 부서'
  if (!existingNames.has(base)) return base
  for (let i = 2; i < 50; i++) {
    const next = `${base.slice(0, 34)} ${i}`
    if (!existingNames.has(next)) return next
  }
  return `${base.slice(0, 30)}-${Date.now().toString(36).slice(-4)}`
}

function pickUnusedColor(existingTeams: readonly BoardTeam[]): string {
  const used = new Set(existingTeams.map((team) => team.color.toLowerCase()))
  return PALETTE.find((color) => !used.has(color)) ?? PALETTE[existingTeams.length % PALETTE.length]
}

function sanitizeTools(raw: unknown): Partial<Record<BoardDepartmentToolKey, BoardToolLevel>> {
  const out: Partial<Record<BoardDepartmentToolKey, BoardToolLevel>> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const tool of boardDepartmentTools) {
    const value = (raw as Record<string, unknown>)[tool.key]
    if (value === 'allow' && tool.readOnly) out[tool.key] = 'allow'
    else if (value === 'ask' && !tool.readOnly) out[tool.key] = 'ask'
  }
  return out
}

function computeOverlapWarnings(
  draftName: string,
  draftDescription: string,
  existingTeams: readonly BoardTeam[],
  members: readonly DepartmentDraftMember[]
): string[] {
  const warnings: string[] = []
  for (const team of existingTeams) {
    if (team.name === draftName) continue
    if (descriptionsOverlap(draftDescription, team.description ?? '')) {
      warnings.push(`기존 부서 「${team.name}」과 업무 범위 설명이 겹칩니다.`)
    }
  }
  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) {
      if (descriptionsOverlap(members[i].description, members[j].description)) {
        warnings.push(`전문가 「${members[i].name}」과 「${members[j].name}」의 맡는 일이 겹칩니다.`)
      }
    }
  }
  return warnings
}

function buildWizardPrompt(
  input: DepartmentDraftInput,
  existingTeams: readonly BoardTeam[],
  existingAgents: readonly BoardAgent[]
): string {
  const existingSummary = existingTeams.length
    ? existingTeams.map((t) => `- ${t.name}: ${t.description || '(설명 없음)'}`).join('\n')
    : '(아직 등록된 부서 없음)'
  const agentSummary = existingAgents.length
    ? existingAgents.slice(0, 20).map((a) => `- ${a.name}: ${a.description || '(설명 없음)'}`).join('\n')
    : '(등록된 전문가 없음)'
  const toolSummary = boardDepartmentTools
    .map((t) => `- ${t.key} (${t.label}, ${t.readOnly ? 'allow 또는 off' : 'ask 또는 off'})`)
    .join('\n')

  const parts = [
    '당신은 대한민국 법률사무소의 AI 조직 설계 도우미입니다.',
    '변호사가 자연어로 설명한 목적을 바탕으로 바로 쓸 수 있는 부서 설정 JSON 객체 하나만 출력하세요.',
    '마크다운 코드 펜스(```)나 설명 문장 없이 순수 JSON 객체만 출력하세요.',
    '',
    '## 출력 JSON 형식',
    '{',
    '  "name": "짧고 명확한 한국어 부서명 (2~12자, 기존 부서명과 중복 금지)",',
    '  "color": "#376ac6 형태의 6자리 HEX 색상",',
    '  "description": "이 부서가 맡는 일을 한 줄로 요약 (기존 부서와 겹치지 않게, 80자 이내)",',
    '  "rules": "부서가 항상 지켜야 할 핵심 업무 규칙 (마크다운 불릿 3~6개, 한국어)",',
    '  "leadGuide": "팀 분업 모드일 때 부서장 배분 기준 (단일 모드면 생략 가능)",',
    '  "mode": "single 또는 team",',
    '  "defaultModel": "opus | sonnet | haiku 중 하나 (생략 가능)",',
    '  "tools": { "korean-law": "allow", ... },',
    '  "warnInstructionUsd": 1.5,',
    '  "stopInstructionUsd": 5,',
    '  "warnMonthlyUsd": 30,',
    '  "members": [',
    '    { "name": "띄어쓰기없는-전문가명", "description": "맡는 일 한 줄", "prompt": "상세 작업 지침", "model": "opus|sonnet|haiku" }',
    '  ]',
    '}',
    '',
    '## 규칙',
    `- 실행 방식 요청: ${input.wantTeam ? '팀 분업(team) — 2~3명의 서로 겹치지 않는 전문가를 제안' : '단일 실행(single) — members는 빈 배열 []로 두고 rules를 충실하게 작성'}`,
    '- 법률·판례·계약·서면 관련 부서라면 규칙에 "확인한 법령·판례 출처만 인용하고 미확인 사항은 추정으로 밝힌다" 원칙을 포함하세요.',
    '- 읽기 전용 도구만 allow 가능, 쓰기/외부 도구는 ask 또는 생략(off).',
    '- warnInstructionUsd/stopInstructionUsd/warnMonthlyUsd는 사용자가 비용 언급을 했거나 팀 분업일 때만 합리적 숫자로 넣고, 아니면 생략해도 됩니다.',
    '',
    '## 허용 가능한 도구 목록',
    toolSummary,
    '',
    '## 기존 등록 부서 (이름과 업무 범위가 겹치지 않게 설계)',
    existingSummary,
    '',
    '## 이미 설치된 전문가 참고',
    agentSummary,
    '',
    '## 변호사의 요청 목적',
    input.goal.trim()
  ]

  if (input.previousDraft && input.refinement?.trim()) {
    parts.push(
      '',
      '## 직전 초안 (이 초안을 기반으로 아래 수정 요청을 반영하세요)',
      JSON.stringify(input.previousDraft, null, 2),
      '',
      '## 추가 수정 요청',
      input.refinement.trim()
    )
  }

  return parts.join('\n')
}

export function fallbackDepartmentDraft(
  input: DepartmentDraftInput,
  existingTeams: readonly BoardTeam[]
): DepartmentDraftResult {
  const goal = input.goal.trim()
  const refined = `${goal} ${input.refinement ?? ''}`.trim()
  const existingNames = new Set(existingTeams.map((t) => t.name))
  const wantTeam = Boolean(input.wantTeam)
  const mode: BoardDepartmentMode = wantTeam ? 'team' : 'single'

  let baseName = '법률지원팀'
  let description = goal.slice(0, 120) || '법률 검토 및 서면 지원'
  let defaultModel: string | undefined = 'sonnet'
  const tools: Partial<Record<BoardDepartmentToolKey, BoardToolLevel>> = {}
  const rulesLines: string[] = [
    '- 법령·판례·기록을 인용할 때는 확인한 출처(조문·사건번호·문서명)를 반드시 명시한다.',
    '- 확인하지 못한 사실이나 쟁점은 단정하지 않고 “추가 확인 필요”로 분리해 보고한다.',
    '- 결론과 핵심 근거를 먼저 제시하고, 바로 활용할 수 있는 한국어 구조로 정리한다.'
  ]
  let members: DepartmentDraftMember[] = []

  if (/송무|준비서면|소장|답변서|판례|증거|변론|손해배상|임대차|형사|가사/u.test(refined)) {
    baseName = '송무지원팀'
    description = goal.slice(0, 120) || '사건 기록 분석, 판례 조사, 증거 정리 및 서면 초안 작성'
    defaultModel = 'opus'
    tools['korean-law'] = 'allow'
    tools['legal-books'] = 'allow'
    tools.lbox = 'allow'
    rulesLines.unshift('- 사건 폴더의 사실관계·증거목록을 우선 확인하고, 당사자 주장과 입증 자료를 구분한다.')
    if (wantTeam) {
      members = [
        {
          name: '사실관계-정리원',
          description: '사건 기록과 서증에서 날짜별 사실관계와 쟁점별 증거를 정리',
          model: 'sonnet',
          prompt: '당신은 송무지원팀의 사실관계 정리 담당입니다.\n\n## 할 일\n- 사건 기록과 증거를 시간순 연표로 정리하고, 주장별 입증 자료와 부족한 증거를 표로 제시한다.\n\n## 지켜야 할 것\n- 원문 파일명과 쪽수를 함께 적는다.'
        },
        {
          name: '판례-법리조사원',
          description: '핵심 쟁점에 맞는 법령과 대법원·하급심 판례를 조사해 법리 근거 정리',
          model: 'opus',
          prompt: '당신은 송무지원팀의 판례·법리 조사 담당입니다.\n\n## 할 일\n- 쟁점별 적용 법령과 관련 판례를 찾아 유리·불리 논점을 균형 있게 정리한다.\n\n## 지켜야 할 것\n- 직접 확인한 사건번호와 판시 요지만 인용한다.'
        }
      ]
    }
  } else if (/계약|자문|검토|약관|위임|노무|법인|기업/u.test(refined)) {
    baseName = '계약자문팀'
    description = goal.slice(0, 120) || '계약서·약관 리스크 검토, 수정 대안 및 법률 자문 회신 작성'
    defaultModel = 'opus'
    tools['korean-law'] = 'allow'
    tools['legal-books'] = 'allow'
    rulesLines.unshift('- 독소 조항·책임 제한·해지·손해배상 조항을 위험도(상·중·하)와 함께 수정 문안으로 제시한다.')
    if (wantTeam) {
      members = [
        {
          name: '조항-리스크검토원',
          description: '계약서 조항별 법적 리스크와 누락 조항을 점검',
          model: 'opus',
          prompt: '당신은 계약자문팀의 리스크 검토 담당입니다.\n\n## 할 일\n- 조항별 법적 위험을 상·중·하로 분류하고 의뢰인 관점의 수정 문안을 제시한다.'
        },
        {
          name: '자문서-작성원',
          description: '검토 결과를 의뢰인이 바로 이해할 수 있는 자문 의견서로 정리',
          model: 'sonnet',
          prompt: '당신은 계약자문팀의 자문서 작성 담당입니다.\n\n## 할 일\n- 핵심 결론 요약, 조항별 수정표, 협상 우선순위로 구조화해 작성한다.'
        }
      ]
    }
  } else if (/콘텐츠|블로그|유튜브|쇼츠|뉴스레터|홍보|마케팅|광고|SNS/u.test(refined)) {
    baseName = '콘텐츠홍보팀'
    description = goal.slice(0, 120) || '법률 콘텐츠 기획, 블로그·영상·뉴스레터 원고 및 광고 문안 작성'
    defaultModel = 'sonnet'
    tools['korean-law'] = 'allow'
    rulesLines.unshift('- 변호사법 및 대한변호사협회 변호사 광고 규정을 위반하는 과장·결과 보장 표현을 쓰지 않는다.')
    if (wantTeam) {
      members = [
        {
          name: '콘텐츠-기획작성원',
          description: '일반 의뢰인이 이해하기 쉬운 법률 콘텐츠 초안과 구성안 작성',
          model: 'sonnet',
          prompt: '당신은 콘텐츠홍보팀의 기획·작성 담당입니다.\n\n## 할 일\n- 의뢰인의 질문 의도에 맞춰 읽기 쉬운 구조로 초안을 작성한다.'
        },
        {
          name: '광고규정-점검원',
          description: '초안의 법령 정확성과 변호사 광고 규정 준수 여부 검수',
          model: 'sonnet',
          prompt: '당신은 콘텐츠홍보팀의 준법 검수 담당입니다.\n\n## 할 일\n- 승소 보장·비교 광고·부정확한 법령 표현을 찾아 안전한 대안으로 수정한다.'
        }
      ]
    }
  } else if (/운영|할일|일정|기일|요약|보고|비서|행정/u.test(refined)) {
    baseName = '사무실운영팀'
    description = goal.slice(0, 120) || '사건 진행 현황 요약, 기일·할일 점검 및 내부 보고 정리'
    defaultModel = 'sonnet'
    rulesLines.unshift('- 기한이 임박한 일정과 의사결정이 필요한 안건을 최상단에 우선 배치한다.')
  } else {
    baseName = '전담지원팀'
    tools['korean-law'] = 'allow'
  }

  // Carry forward user edits if refining a previous draft.
  const prev = input.previousDraft
  const name = prev?.name && !input.refinement?.includes('이름')
    ? prev.name
    : uniqueName(baseName, existingNames)
  const color = prev?.color && /^#[\da-f]{6}$/i.test(prev.color) ? prev.color : pickUnusedColor(existingTeams)
  const rules = prev && input.refinement?.trim()
    ? `${prev.rules.trim()}\n- ${input.refinement.trim()}`
    : rulesLines.join('\n')

  const draft: DepartmentDraftResult['draft'] = {
    name,
    color,
    description: prev && input.refinement?.trim() ? prev.description : description,
    rules,
    ...(wantTeam ? { leadGuide: prev?.leadGuide ?? '꼭 필요한 전문가에게만 일을 나눠 맡기고, 결과가 서로 어긋나지 않게 취합한다.' } : {}),
    mode,
    defaultModel: prev?.defaultModel ?? defaultModel,
    tools: prev ? prev.tools : tools,
    ...(prev?.warnInstructionUsd ? { warnInstructionUsd: prev.warnInstructionUsd } : {}),
    ...(prev?.stopInstructionUsd ? { stopInstructionUsd: prev.stopInstructionUsd } : {}),
    ...(prev?.warnMonthlyUsd ? { warnMonthlyUsd: prev.warnMonthlyUsd } : {}),
    members: prev?.members?.length && wantTeam ? prev.members : members
  }

  return {
    draft,
    overlapWarnings: computeOverlapWarnings(draft.name, draft.description, existingTeams, draft.members),
    usedFallback: true,
    note: 'AI 연결을 사용할 수 없어 목적에 맞는 기본 초안을 구성했습니다. 아래 내용을 바로 수정해 저장할 수 있습니다.'
  }
}

export function parseDepartmentDraftJson(
  rawText: string,
  input: DepartmentDraftInput,
  existingTeams: readonly BoardTeam[]
): DepartmentDraftResult | null {
  const trimmed = rawText.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1] ?? trimmed
  const start = fenced.indexOf('{')
  const end = fenced.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(fenced.slice(start, end + 1))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>

  const existingNames = new Set(existingTeams.map((t) => t.name))
  const rawName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : input.previousDraft?.name || '새 부서'
  const name = input.previousDraft && rawName === input.previousDraft.name ? rawName : uniqueName(rawName, existingNames)
  const color = typeof obj.color === 'string' && /^#[\da-f]{6}$/i.test(obj.color.trim())
    ? obj.color.trim().toLowerCase()
    : pickUnusedColor(existingTeams)
  const description = typeof obj.description === 'string' && obj.description.trim()
    ? obj.description.trim().slice(0, 300)
    : input.goal.trim().slice(0, 150)
  const rules = typeof obj.rules === 'string' && obj.rules.trim()
    ? obj.rules.trim().slice(0, 20_000)
    : '- 확인한 출처만 인용하고, 미확인 사항은 추정 또는 추가 확인 필요로 밝힌다.'
  const leadGuide = typeof obj.leadGuide === 'string' && obj.leadGuide.trim()
    ? obj.leadGuide.trim().slice(0, 20_000)
    : undefined
  const defaultModel = typeof obj.defaultModel === 'string' && VALID_MODELS.has(obj.defaultModel.trim().toLowerCase())
    ? obj.defaultModel.trim().toLowerCase()
    : undefined
  const tools = sanitizeTools(obj.tools)

  const rawMembers = Array.isArray(obj.members) ? obj.members : []
  const seenSlugs = new Set<string>()
  const members: DepartmentDraftMember[] = []
  for (let i = 0; i < rawMembers.length && members.length < 5; i++) {
    const item = rawMembers[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const mDesc = typeof rec.description === 'string' ? rec.description.trim().slice(0, 500) : ''
    const mPrompt = typeof rec.prompt === 'string' ? rec.prompt.trim().slice(0, 20_000) : ''
    if (!mDesc || !mPrompt) continue
    let slug = sanitizeMemberSlug(typeof rec.name === 'string' ? rec.name : '', i)
    if (seenSlugs.has(slug)) slug = `${slug}-${i + 1}`
    seenSlugs.add(slug)
    const mModel = typeof rec.model === 'string' && VALID_MODELS.has(rec.model.trim().toLowerCase())
      ? rec.model.trim().toLowerCase()
      : undefined
    members.push({ name: slug, description: mDesc, prompt: mPrompt, ...(mModel && { model: mModel }) })
  }

  const mode: BoardDepartmentMode = obj.mode === 'team' || (input.wantTeam && members.length > 0) ? 'team' : 'single'
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100_000
      ? Math.round(value * 100) / 100
      : undefined
  const warnInstructionUsd = num(obj.warnInstructionUsd)
  let stopInstructionUsd = num(obj.stopInstructionUsd)
  if (stopInstructionUsd && warnInstructionUsd && stopInstructionUsd < warnInstructionUsd) {
    stopInstructionUsd = warnInstructionUsd
  }
  const warnMonthlyUsd = num(obj.warnMonthlyUsd)

  const draft: DepartmentDraftResult['draft'] = {
    name,
    color,
    description,
    rules,
    ...(leadGuide && { leadGuide }),
    mode,
    ...(defaultModel && { defaultModel }),
    tools,
    ...(warnInstructionUsd && { warnInstructionUsd }),
    ...(stopInstructionUsd && { stopInstructionUsd }),
    ...(warnMonthlyUsd && { warnMonthlyUsd }),
    members: mode === 'team' ? members : []
  }

  return {
    draft,
    overlapWarnings: computeOverlapWarnings(draft.name, draft.description, existingTeams, draft.members),
    usedFallback: false
  }
}

export async function draftDepartmentWithAi(
  input: DepartmentDraftInput,
  existingTeams: readonly BoardTeam[],
  existingAgents: readonly BoardAgent[]
): Promise<DepartmentDraftResult> {
  if (!input.goal || !input.goal.trim()) {
    throw new Error('부서가 맡을 업무 목적을 입력해 주세요.')
  }
  const prompt = buildWizardPrompt(input, existingTeams, existingAgents)
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), WIZARD_TIMEOUT_MS)
  try {
    const response = query({
      prompt,
      options: {
        abortController,
        cwd: tmpdir(),
        model: WIZARD_MODEL,
        maxTurns: 1,
        tools: [],
        allowedTools: [],
        persistSession: false,
        pathToClaudeCodeExecutable: packagedClaudeAgentSdkExecutable(),
        env: cleanEnv()
      }
    })
    let text: string | undefined
    for await (const sdkMessage of response) {
      if (!sdkMessage || typeof sdkMessage !== 'object') continue
      const message = sdkMessage as Record<string, unknown>
      if (message.type !== 'result') continue
      if (message.is_error !== true && message.subtype === 'success' && typeof message.result === 'string') {
        text = message.result
      }
    }
    if (text) {
      const parsed = parseDepartmentDraftJson(text, input, existingTeams)
      if (parsed) return parsed
    }
  } catch {
    // Fall back cleanly so lawyers can always create a department even offline or before Claude login.
  } finally {
    clearTimeout(timer)
  }
  return fallbackDepartmentDraft(input, existingTeams)
}
