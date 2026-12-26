// 동기화 충돌본(예: 서면.md.conflict1)의 형식 판별에만 사용한다.
// 파일 읽기·저장, 탭 식별, 캐시에는 반드시 접미사가 포함된 실제 경로를 쓴다.
export function nameForFileType(path: string): string {
  return path.replace(/(?:\.conflict\d*)+$/i, '')
}
