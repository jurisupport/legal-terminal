// 홈 폴더에서 시작한 사건 세션을 사건 작업폴더로 일괄 이동(설정 > AI · 에이전트).
// 대상 선정은 caseSessionMigrationData, 기록 이동은 agent/claudeTranscriptMove를 쓴다.
// 실행할 때 대상을 다시 계산한다 — 화면에서 받은 경로를 그대로 믿지 않는다.

import { homedir } from 'os'
import { allJsPairings } from './caseStore'
import { listCases } from './jurisupport'
import { getSettings } from './settings'
import { readSessionIndexEntries, rememberSessionMeta } from './sessions'
import { moveClaudeTranscript } from './agent/claudeTranscriptMove'
import { agentResumeSessionBusy, retargetAgentSessionsByResume } from './agent/agent-service'
import {
  homeSessionMoveKey,
  planHomeCaseSessionMoves,
  type HomeSessionMoveItem,
  type MigrationSessionMeta
} from './caseSessionMigrationData'

export type HomeSessionMoveStatus = 'moved' | 'already' | 'missing' | 'busy' | 'skipped' | 'failed'

export interface HomeSessionMoveResult {
  key: string
  sessionId: string
  profileId?: string
  target?: string
  status: HomeSessionMoveStatus
  error?: string
}

async function plan(): Promise<HomeSessionMoveItem[]> {
  const [cases, pairings, settings, entries] = await Promise.all([
    listCases({}),
    allJsPairings(true),
    getSettings(),
    readSessionIndexEntries()
  ])
  return planHomeCaseSessionMoves(
    entries as MigrationSessionMeta[],
    cases.map((c) => ({ id: c.id, caseNumber: c.caseNumber, caseName: c.caseName })),
    pairings,
    settings.sshProfiles ?? [],
    homedir()
  )
}

export async function previewHomeCaseSessionMoves(): Promise<
  { ok: true; items: (HomeSessionMoveItem & { key: string })[] } | { ok: false; error: string }
> {
  try {
    return { ok: true, items: (await plan()).map((item) => ({ ...item, key: homeSessionMoveKey(item) })) }
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) }
  }
}

function leaf(path: string): string | undefined {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop()
}

export async function runHomeCaseSessionMoves(keys: string[]): Promise<
  { ok: true; results: HomeSessionMoveResult[] } | { ok: false; error: string }
> {
  try {
    const wanted = new Set((Array.isArray(keys) ? keys : []).map(String))
    const items = (await plan()).filter((item) => wanted.has(homeSessionMoveKey(item)))
    const results: HomeSessionMoveResult[] = []
    // 같은 호스트에 SSH를 한꺼번에 여러 개 열지 않도록 하나씩 처리한다.
    for (const item of items) {
      const base = { key: homeSessionMoveKey(item), sessionId: item.sessionId, profileId: item.profileId, target: item.target }
      if (!item.target) {
        results.push({ ...base, status: 'skipped', error: item.reason === 'noConnection' ? 'SSH 프로필을 찾을 수 없습니다.' : '사건 작업폴더가 지정되지 않았습니다.' })
        continue
      }
      if (agentResumeSessionBusy(item.sessionId)) {
        results.push({ ...base, status: 'busy', error: '이 대화가 실행 중입니다. 끝난 뒤 다시 실행해 주세요.' })
        continue
      }
      const moved = await moveClaudeTranscript({ sessionId: item.sessionId, cwd: item.target, ssh: item.ssh })
      if (!moved.ok) {
        results.push({ ...base, status: moved.code === 'notfound' ? 'missing' : 'failed', error: moved.error })
        continue
      }
      const remembered = await rememberSessionMeta({
        sessionId: item.sessionId,
        cwd: item.target,
        folderName: leaf(item.target),
        profileId: item.profileId,
        ssh: item.indexSsh
      })
      retargetAgentSessionsByResume(item.sessionId, item.target)
      results.push({
        ...base,
        status: moved.moved ? 'moved' : 'already',
        error: remembered.ok ? undefined : `기록은 옮겼지만 세션 목록을 갱신하지 못했습니다: ${remembered.error ?? ''}`
      })
    }
    return { ok: true, results }
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) }
  }
}
