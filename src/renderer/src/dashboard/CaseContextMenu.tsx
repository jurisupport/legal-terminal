import type { JsCase, JsHearing, SshProfile } from '../env'
import { caseWebUrl, nextHearing, partyNames } from './caseUtils'

export interface CaseContextMenuState {
  x: number
  y: number
  c: JsCase
  hearing?: JsHearing
}

type MenuAction = () => void | Promise<void>
type MenuItem =
  | { kind: 'sep' }
  | { kind: 'label'; label: string }
  | { kind: 'item'; label: string; action: MenuAction; active?: boolean }

export type CaseStatusValue = 'active' | 'closed' | 'archived'

const CASE_STATUS_OPTIONS: { value: CaseStatusValue; label: string }[] = [
  { value: 'active', label: '진행중' },
  { value: 'closed', label: '종결' },
  { value: 'archived', label: '보관' }
]

const openExt = (url: string): void => void window.lt.app.openExternal(url)
const copy = (s: string): void => void navigator.clipboard.writeText(s)

export default function CaseContextMenu({
  menu,
  onClose,
  onOpenWorkspace,
  onOpenRemote,
  sshProfiles = [],
  defaultOpenProfileId,
  onPickRecords,
  onBrief,
  onHearingRecord,
  onCreateTodo,
  onActivity,
  onDetail,
  onChangeStatus,
  onManageCase
}: {
  menu: CaseContextMenuState
  onClose: () => void
  onOpenWorkspace: (c: JsCase) => void
  onOpenRemote?: (c: JsCase, profile: SshProfile) => void
  sshProfiles?: SshProfile[]
  defaultOpenProfileId?: string
  onPickRecords?: (c: JsCase) => void | Promise<void>
  onBrief: (c: JsCase) => void
  onHearingRecord?: (c: JsCase) => void
  onCreateTodo?: (c: JsCase, hearing?: JsHearing) => void | Promise<void>
  onActivity?: (c: JsCase) => void
  onDetail?: (c: JsCase) => void
  onChangeStatus?: (c: JsCase, status: CaseStatusValue) => void | Promise<void>
  onManageCase?: (c: JsCase) => void
}): JSX.Element {
  const c = menu.c
  const items: MenuItem[] = [
    ...(onHearingRecord ? ([{ kind: 'item', label: '📝 기일 기록 시작', action: () => onHearingRecord(c) }] as MenuItem[]) : []),
    ...(onCreateTodo ? ([{ kind: 'item', label: '☑ 기일 할일 만들기', action: () => onCreateTodo(c, menu.hearing) }] as MenuItem[]) : []),
    { kind: 'item', label: '✳ Claude에 브리핑 요청', action: () => onBrief(c) },
    { kind: 'item', label: '📁 로컬에서 열기', action: () => onOpenWorkspace(c) },
    ...(onOpenRemote && sshProfiles.length
      ? sshProfiles.map<MenuItem>((p) => ({
          kind: 'item',
          label: `🔗 ${p.label}${p.id === defaultOpenProfileId ? ' (기본)' : ''}에서 열기`,
          action: () => onOpenRemote(c, p)
        }))
      : []),
    ...(onPickRecords ? ([{ kind: 'item', label: '📚 소송기록 폴더 지정', action: () => onPickRecords(c) }] as MenuItem[]) : []),
    ...(c.id && (onChangeStatus || onManageCase)
      ? ([
          { kind: 'sep' },
          { kind: 'label', label: '사건 상태' },
          ...(onChangeStatus
            ? CASE_STATUS_OPTIONS.map<MenuItem>((opt) => ({
                kind: 'item',
                label: `${c.status === opt.value ? '✓ ' : '　 '}${opt.label}`,
                active: c.status === opt.value,
                action: () => onChangeStatus(c, opt.value)
              }))
            : []),
          ...(onManageCase
            ? ([{ kind: 'item', label: '⚙ 수임 상태 · 사건 메모 관리…', action: () => onManageCase(c) }] as MenuItem[])
            : [])
        ] as MenuItem[])
      : []),
    { kind: 'sep' },
    ...(c.id ? ([{ kind: 'item', label: '🌐 JuriSupport에서 보기', action: () => openExt(caseWebUrl(c.id)) }] as MenuItem[]) : []),
    ...(onActivity ? ([{ kind: 'item', label: '🕘 작업 이력', action: () => onActivity(c) }] as MenuItem[]) : []),
    ...(onDetail ? ([{ kind: 'item', label: 'ℹ 상세 보기', action: () => onDetail(c) }] as MenuItem[]) : []),
    { kind: 'sep' },
    { kind: 'item', label: '📋 사건번호 복사', action: () => copy(c.caseNumber ?? '') },
    {
      kind: 'item',
      label: '👤 당사자 복사',
      action: () => {
        const cl = partyNames(c.parties, 'client')
        const op = partyNames(c.parties, 'opponent')
        copy([cl && `의뢰인: ${cl}`, op && `상대: ${op}`].filter(Boolean).join('\n'))
      }
    },
    {
      kind: 'item',
      label: '📅 다음 기일 복사',
      action: () => {
        const nh = nextHearing(c)
        copy(nh ? `${nh.when} ${nh.note}` : '')
      }
    }
  ]

  const estimatedHeight = items.length * 30 + 16

  return (
    <ul
      className="ctx-menu"
      style={{
        left: Math.max(8, Math.min(menu.x, window.innerWidth - 240)),
        top: Math.max(8, Math.min(menu.y, window.innerHeight - estimatedHeight))
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {items.map((item, i) =>
        item.kind === 'sep' ? (
          <li key={i} className="ctx-sep" />
        ) : item.kind === 'label' ? (
          <li key={i} className="ctx-label">
            {item.label}
          </li>
        ) : (
          <li
            key={i}
            className={`ctx-item${item.active ? ' active' : ''}`}
            onClick={() => {
              void item.action()
              onClose()
            }}
          >
            {item.label}
          </li>
        )
      )}
    </ul>
  )
}
