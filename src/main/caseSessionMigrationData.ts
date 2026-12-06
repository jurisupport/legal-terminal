// 홈 폴더에서 시작한 사건 세션을 사건 작업폴더로 일괄 이동 — 대상 선정 순수 로직.
// electron 의존이 없어 scripts/verify-case-work-folder.mjs에서 직접 검증한다.
//
// 대상: 세션 인덱스에서 cwd가 홈 폴더이고, 사건 대시보드와 같은 규칙(사건번호 일치)으로
// 사건에 연결되는 세션. 이동할 폴더는 그 세션이 실행된 컴퓨터 기준의 사건 작업폴더 연결이다.

import { buildCaseActivity, type CaseActivityCaseRef, type CaseActivityMetaLike, type JsPairingMap } from './caseActivityData.ts'
import { isHomeLikeFolder, sameSshMachine } from '../shared/caseWorkFolder.ts'

export interface MigrationSshConn {
  host: string
  user: string
  port?: number
  identityFile?: string
}

export interface MigrationSessionMeta extends CaseActivityMetaLike {
  ssh?: MigrationSshConn
}

export interface MigrationProfile extends MigrationSshConn {
  id: string
  label?: string
}

export type HomeSessionSkipReason = 'noFolder' | 'noConnection'

export interface HomeSessionMoveItem {
  sessionId: string
  caseId: string
  caseNumber?: string
  caseName?: string
  title?: string
  cwd: string
  mtime: number
  profileId?: string
  location: string // 표시용: '이 컴퓨터' 또는 SSH 프로필 이름
  target?: string // 옮길 사건 작업폴더(원격이면 그 호스트의 plain 경로)
  reason?: HomeSessionSkipReason
  ssh?: MigrationSshConn // 기록을 옮길 때 접속할 컴퓨터
  indexSsh?: MigrationSshConn // 세션 인덱스 항목의 키(sourceKey)를 그대로 쓰기 위한 원래 값
}

export function homeSessionMoveKey(item: Pick<HomeSessionMoveItem, 'sessionId' | 'profileId'>): string {
  return `${item.profileId ?? 'local'}:${item.sessionId}`
}

function remotePath(drafts: string | undefined, profileId: string): string | undefined {
  if (!drafts) return undefined
  const prefix = `ssh://${profileId}/`
  return drafts.startsWith(prefix) ? drafts.slice(prefix.length - 1) : undefined
}

function remoteTarget(caseId: string, profileId: string, machine: MigrationSshConn | undefined,
  pairings: JsPairingMap, profiles: MigrationProfile[]): string | undefined {
  const own = remotePath(pairings[`remote:${profileId}:${caseId}`]?.drafts, profileId)
  if (own && !isHomeLikeFolder(own)) return own
  if (!machine) return undefined
  // 같은 컴퓨터를 가리키는 다른 SSH 프로필에서 지정한 작업폴더.
  for (const [key, pairing] of Object.entries(pairings)) {
    if (!key.startsWith('remote:') || !key.endsWith(`:${caseId}`)) continue
    const otherId = key.slice('remote:'.length, key.length - caseId.length - 1)
    if (!otherId || otherId === profileId) continue
    const other = profiles.find((p) => p.id === otherId)
    const path = remotePath(pairing.drafts, otherId)
    if (other && path && !isHomeLikeFolder(path) && sameSshMachine(other, machine)) return path
  }
  return undefined
}

export function planHomeCaseSessionMoves(
  entries: MigrationSessionMeta[],
  cases: CaseActivityCaseRef[],
  pairings: JsPairingMap,
  profiles: MigrationProfile[],
  localHome?: string
): HomeSessionMoveItem[] {
  const homeEntries = entries.filter((entry) => entry.sessionId && isHomeLikeFolder(entry.cwd, entry.profileId || entry.ssh ? undefined : localHome))
  if (!homeEntries.length || !cases.length) return []
  const activity = buildCaseActivity(homeEntries, pairings, { cases, limitPerCase: Number.MAX_SAFE_INTEGER })
  const caseById = new Map(cases.map((c) => [c.id, c]))
  const bySession = new Map<string, MigrationSessionMeta[]>()
  for (const entry of homeEntries) {
    const list = bySession.get(entry.sessionId)
    if (list) list.push(entry)
    else bySession.set(entry.sessionId, [entry])
  }
  const items: HomeSessionMoveItem[] = []
  const seen = new Set<string>()
  for (const [caseId, summary] of Object.entries(activity)) {
    const ref = caseById.get(caseId)
    for (const s of summary.sessions) {
      const entry = (bySession.get(s.sessionId) ?? []).find((e) => (e.profileId ?? '') === (s.profileId ?? '') && e.cwd === s.cwd)
      if (!entry) continue
      const key = `${entry.profileId ?? entry.ssh?.host ?? 'local'}:${entry.sessionId}`
      if (seen.has(key)) continue // 같은 세션이 사건 두 곳에 걸리면 처음 것만
      seen.add(key)
      const remote = !!(entry.profileId || entry.ssh)
      const profile = entry.profileId ? profiles.find((p) => p.id === entry.profileId) : undefined
      const machine = entry.ssh ?? profile
      const target = remote
        ? (entry.profileId ? remoteTarget(caseId, entry.profileId, machine, pairings, profiles) : undefined)
        : (() => {
            const drafts = pairings[caseId]?.drafts
            return drafts && !drafts.startsWith('ssh://') && !isHomeLikeFolder(drafts, localHome) ? drafts : undefined
          })()
      const ssh = remote ? (entry.ssh ?? (profile ? { host: profile.host, user: profile.user, port: profile.port, identityFile: profile.identityFile } : undefined)) : undefined
      items.push({
        sessionId: entry.sessionId,
        caseId,
        caseNumber: ref?.caseNumber ?? entry.caseNumber ?? undefined,
        caseName: ref?.caseName ?? entry.caseName ?? undefined,
        title: s.title,
        cwd: entry.cwd,
        mtime: s.mtime,
        profileId: entry.profileId,
        location: remote ? (entry.sshLabel || profile?.label || entry.ssh?.host || '원격') : '이 컴퓨터',
        target: remote && !ssh ? undefined : target,
        reason: remote && !ssh ? 'noConnection' : target ? undefined : 'noFolder',
        ssh,
        indexSsh: entry.ssh
      })
    }
  }
  return items.sort((a, b) => b.mtime - a.mtime)
}
