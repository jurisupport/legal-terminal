// 사건 작업폴더(cwd) 판정 — 렌더러(사건 열기·과거 세션 열기)와 main(실행 차단)이 같이 쓴다.
// electron 의존이 없어 scripts/verify-case-work-folder.mjs에서 직접 검증한다.

// ssh://<프로필id>/<경로> URI면 원격 plain 경로만, 아니면 그대로.
function plainPath(value: string): string {
  if (!value.startsWith('ssh://')) return value
  const rest = value.slice('ssh://'.length)
  const slash = rest.indexOf('/')
  return slash < 0 ? '/' : rest.slice(slash)
}

// 홈 폴더(원격 '~' 포함)는 사건 작업폴더로 쓰지 않는다. 연결이 홈을 가리키면 연결이 없는 것으로 본다.
// home을 주면(이 기기의 실제 홈 경로) 그 경로도 홈으로 본다.
export function isHomeLikeFolder(path?: string, home?: string): boolean {
  const p = plainPath((path ?? '').trim()).replace(/[\\/]+$/, '')
  if (!p || p === '~' || p === '/~' || p === '$HOME' || p === '/root') return true
  if (/^\/(?:Users|home)\/[^/]+$/.test(p) || /^[A-Za-z]:\\Users\\[^\\]+$/.test(p)) return true
  const h = (home ?? '').trim().replace(/[\\/]+$/, '')
  return !!h && p === h
}

export function sameSshMachine(
  a: { host: string; user: string; port?: number },
  b: { host: string; user: string; port?: number }
): boolean {
  return a.host.trim().toLowerCase() === b.host.trim().toLowerCase() && a.user.trim() === b.user.trim() &&
    (a.port ?? 22) === (b.port ?? 22)
}

// cwd가 folder 자신이거나 그 하위 폴더인지(한글 정규화·끝 구분자 무시).
export function cwdInsideFolder(cwd: string, folder: string): boolean {
  const trim = (value: string): string => value.normalize('NFC').replace(/[\\/]+$/, '')
  const c = trim(cwd)
  const f = trim(folder)
  return !!f && (c === f || c.startsWith(f + '/') || c.startsWith(f + '\\'))
}
