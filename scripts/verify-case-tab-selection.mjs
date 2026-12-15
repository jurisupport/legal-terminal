import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { closeTab, closeTabs } from '../src/renderer/src/tabSelection.ts'
import { resolveAgentContextKind } from '../src/shared/agentWorkspaceContext.ts'
import { isGeneralChatDirectory } from '../src/shared/generalChat.ts'
import { cwdInsideFolder, isHomeLikeFolder } from '../src/shared/caseWorkFolder.ts'

const app = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('App.tsx', app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const handlers = new Map()
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.initializer) {
    handlers.set(node.name.getText(parsed), node.initializer.getText(parsed))
  }
  if (ts.isBinaryExpression(node) && node.left.getText(parsed) === 'closeActiveTabRef.current') {
    handlers.set('closeActiveTab', node.right.getText(parsed))
  }
  if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'useLayoutEffect' &&
      node.arguments[0]?.getText(parsed).includes('workFocusRequest')) {
    handlers.set('applyWorkFocusRequest', node.arguments[0].getText(parsed))
  }
  ts.forEachChild(node, visit)
}
visit(parsed)
function loadHandlers(names, context = {}) {
  const source = names.map((name) => {
    assert.ok(handlers.has(name), `find the actual ${name} implementation`)
    return `const ${name} = ${handlers.get(name)};`
  }).join('\n') + `\n({ ${names.join(', ')} })`
  return vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React }
  }).outputText, Object.assign(context, { isGeneralChatDirectory }))
}
const caseHelpers = [
  'safeHash', 'normalizedCasePathKey', 'caseProfileKey', 'caseIdentityKey', 'caseTabId', 'findCaseTab',
  'caseTabFromCurrentCase', 'currentCaseFromCaseTab', 'upsertCaseTab', 'mergeCaseTabs'
]
const actual = loadHandlers(caseHelpers)
const generalSource = { drafts: '/home/lawyer/legal-terminal-general', name: '일반 질문' }
const generalId = actual.caseTabFromCurrentCase(generalSource).id
const linkedGeneralA = actual.caseTabFromCurrentCase({ ...generalSource, meta: { jsId: 'case-a' } })
const linkedGeneralB = actual.caseTabFromCurrentCase({ ...generalSource, meta: { jsId: 'case-b' } })
assert.notEqual(linkedGeneralA.id, linkedGeneralB.id, 'explicit cases using the general directory remain separate')
assert.notEqual(linkedGeneralA.id, generalId, 'general questions are not absorbed into an explicit case')
const folderCase = { drafts: '/drafts/홍길동', name: '홍길동' }
const linkedCase = { ...folderCase, meta: { jsId: 'case-1', caseNumber: '2026가단1', court: '서울중앙지방법원', division: '제55민사단독' } }
const globalCase = { ...folderCase, meta: { contextKind: 'global' } }
const projectCase = { ...folderCase, meta: { contextKind: 'project', projectId: 'project-1' } }
const previousProjectTab = { ...actual.caseTabFromCurrentCase(projectCase), id: 'legacy-project-tab', activeTermId: 'old-conversation' }
assert.equal(actual.upsertCaseTab([previousProjectTab], actual.caseTabFromCurrentCase(projectCase))[0].id, 'legacy-project-tab', 'reopening the same project folder retains existing tab identity')
const movedProjectTab = actual.caseTabFromCurrentCase({ ...projectCase, drafts: '/drafts/new-workspace' })
// Published working-folder assignment relocates the same project/conversation; a path change is not a new project.
const relocatedProjectTabs = actual.upsertCaseTab([previousProjectTab], movedProjectTab)
assert.equal(relocatedProjectTabs.length, 1, 'changing the local project working folder keeps its logical workspace')
assert.equal(relocatedProjectTabs[0].id, previousProjectTab.id, 'folder assignment preserves the existing project tab')
assert.equal(relocatedProjectTabs[0].activeTermId, 'old-conversation', 'folder assignment preserves the project conversation')
assert.equal(relocatedProjectTabs[0].drafts, '/drafts/new-workspace', 'the project now uses its assigned working folder')
assert.equal(movedProjectTab.id, actual.caseTabFromCurrentCase(projectCase).id, 'local project identity survives working-folder changes')
assert.equal(actual.upsertCaseTab([previousProjectTab], actual.caseTabFromCurrentCase({
  ...projectCase, meta: { contextKind: 'project', projectId: 'project-2' }
})).length, 2, 'different projects remain separate even when they use the same folder')
const remoteProject = { ...projectCase, profileId: 'ssh-project', ssh: { host: 'first-host', user: 'lawyer' }, remotePath: projectCase.drafts }
assert.equal(actual.upsertCaseTab([previousProjectTab], actual.caseTabFromCurrentCase(remoteProject)).length, 2,
  'local and remote project execution stay separate')
assert.equal(actual.upsertCaseTab([actual.caseTabFromCurrentCase(remoteProject)], actual.caseTabFromCurrentCase({
  ...remoteProject, ssh: { ...remoteProject.ssh, host: 'second-host' }
})).length, 2, 'different execution hosts remain separate even when their profile label and project match')
assert.notEqual(actual.caseTabFromCurrentCase(globalCase).id, actual.caseTabFromCurrentCase(folderCase).id)
assert.equal(actual.upsertCaseTab([actual.caseTabFromCurrentCase(globalCase)], actual.caseTabFromCurrentCase(folderCase)).length, 2,
  'global work and a folder case using the same cwd must remain separate')
let resumed
const resumeHandlers = loadHandlers(['currentCaseFromTerm', 'openPastSessionNow', 'openPastSession'], {
  cwdInsideFolder, isHomeLikeFolder,
  currentCase: linkedCase,
  caseTabsRef: { current: [] },
  termTabs: [{ id: 'wrong-existing', kind: 'agent', cwd: folderCase.drafts, resumeSessionId: 'same-session', jsId: 'case-1', caseNumber: '2026가단1' }],
  resolveAgentContextKind,
  termSide: () => 'right', isAgentTab: (term) => term.kind === 'agent',
  selectTerm: () => assert.fail('must not reuse another scope'), newId: () => 'resumed',
  resolveCaseTabId: () => 'scope-tab', currentCaseTabIdForNewTab: () => 'scope-tab',
  setTermTabs: (update) => { resumed = update([])[0] }, setActiveTerm: () => {},
  setWorkActive: () => {}, termKeyOf: (id) => id, registerCaseTabFromTerm: () => {}, preloadPastSessions: () => {}
})
resumeHandlers.openPastSession('same-session', folderCase.drafts, '전체 정리', {
  id: 'global-source', cwd: folderCase.drafts, title: '전체 정리', contextKind: 'global'
})
assert.equal(resumed.contextKind, 'global', 'resume keeps the chosen source scope')
assert.equal(resumed.jsId, undefined, 'same-cwd current case cannot overwrite global source')
const folderTab = actual.caseTabFromCurrentCase(folderCase)
const linkedTab = actual.caseTabFromCurrentCase(linkedCase)
const metadataHandlers = loadHandlers(['currentCaseSessionSource', 'currentCaseFromTerm', 'sanitizeWorkspaceTerm'], {
  caseTabsRef: { current: [] }, sshProfiles: [], parseRemoteUri: () => undefined,
  resolveAgentProvider: (provider) => provider, isAgentProvider: () => true
})
const caseSession = metadataHandlers.currentCaseSessionSource(linkedCase, [])
assert.equal(caseSession.division, '제55민사단독', 'opening a case retains division on its task')
const restoredSession = metadataHandlers.sanitizeWorkspaceTerm(JSON.parse(JSON.stringify(caseSession)))
assert.equal(restoredSession.division, '제55민사단독', 'workspace restoration retains division')
assert.equal(metadataHandlers.currentCaseFromTerm(restoredSession).meta.division, '제55민사단독', 'task selection retains division on its case')
assert.equal(actual.currentCaseFromCaseTab(linkedTab).meta.division, '제55민사단독', 'case tabs retain division')
assert.notEqual(folderTab.id, linkedTab.id, 'reproduce the legacy folder/dashboard identity mismatch')
for (const [existing, incoming] of [[folderTab, linkedTab], [linkedTab, folderTab]]) {
  const tabs = actual.upsertCaseTab([{ ...existing, activeDocId: 'draft', activeTermId: 'agent' }], incoming)
  assert.equal(tabs.length, 1, 'reopening the same folder with or without case metadata must reuse its tab')
  assert.equal(tabs[0].id, existing.id, 'keep the ID referenced by existing documents and agents')
  assert.equal(tabs[0].meta.jsId, 'case-1')
  assert.equal(tabs[0].activeDocId, 'draft')
  assert.equal(tabs[0].activeTermId, 'agent')
}
for (const source of [
  { ...folderCase, drafts: `${folderCase.drafts.normalize('NFD')}/` },
  { ...folderCase, meta: { jsId: undefined } },
  { ...linkedCase, drafts: '/renamed-folder' },
  { ...linkedCase, drafts: '' }
]) {
  const tabs = actual.upsertCaseTab([linkedTab], actual.caseTabFromCurrentCase(source))
  assert.equal(tabs.length, 1, 'path spelling and late case details must not duplicate a tab')
  assert.equal(tabs[0].meta.jsId, 'case-1')
}
for (const source of [
  { ...folderCase, drafts: '/drafts/other' },
  { ...linkedCase, meta: { jsId: 'case-2' } },
  { ...linkedCase, profileId: 'ssh-1', ssh: { host: 'remote' }, remotePath: folderCase.drafts }
]) {
  assert.equal(actual.upsertCaseTab([linkedTab], actual.caseTabFromCurrentCase(source)).length, 2,
    'different folders, linked cases, and local/remote workspaces must stay separate')
}
const remoteSource = { ...folderCase, profileId: 'ssh-1', ssh: { host: 'remote' }, remotePath: folderCase.drafts }
const remoteTab = actual.caseTabFromCurrentCase(remoteSource)
assert.equal(actual.upsertCaseTab([remoteTab], actual.caseTabFromCurrentCase({
  ...remoteSource, meta: linkedCase.meta
})).length, 1, 'remote folder and dashboard entry points must reuse a tab')
assert.equal(actual.upsertCaseTab([remoteTab], actual.caseTabFromCurrentCase({
  ...remoteSource, profileId: 'ssh-2'
})).length, 2, 'different SSH profiles must stay separate')

// Model two opens before React applies its queued state updates.
const queued = []
const registry = { caseTabsRef: { current: [] }, activeId: '' }
const registration = loadHandlers([...caseHelpers, 'resolveCaseTabId', 'registerCaseTab'], {
  caseTabsRef: registry.caseTabsRef,
  setCaseTabs: (update) => queued.push(update),
  setActiveCaseTabId: (id) => { registry.activeId = id }
})
const firstOpen = registration.registerCaseTab(folderCase)
const secondOpen = registration.registerCaseTab(linkedCase)
const registered = queued.reduce((tabs, update) => update(tabs), [])
assert.equal(registered.length, 1, 'back-to-back opening requests must not duplicate a tab')
assert.equal(secondOpen.id, firstOpen.id)
assert.equal(registry.activeId, registered[0].id, 'activate the surviving tab')
const moved = registration.registerCaseTab({ ...linkedCase, drafts: '/moved-case' })
const unrelated = registration.registerCaseTab(folderCase)
assert.notEqual(unrelated.id, moved.id, 'a reused old folder must not collide with a moved case ID')
assert.equal(registry.caseTabsRef.current.length, 2)
assert.equal(registry.caseTabsRef.current.find((tab) => tab.id === moved.id).drafts, '/moved-case')
assert.equal(actual.upsertCaseTab([{ ...linkedTab, id: folderTab.id, drafts: '/moved-case' }], folderTab).length,
  2, 'restore-generated IDs must not overwrite a moved case either')

const noop = () => {}
// A file click can be followed by a queued focus event from the previous case.
for (const scenario of ['background-focus', 'current-focus', 'explicit-selection', 'missing', 'detached-focus', 'closed-document', 'terminal-selection']) {
  const previous = { id: 'previous-agent', kind: scenario === 'terminal-selection' ? 'terminal' : 'agent', caseTabId: 'previous-case', side: 'right' }
  const current = { id: 'current-agent', kind: 'agent', caseTabId: 'current-case', side: 'right' }
  const state = { activeCase: 'current-case', activeTerm: current.id, activeDoc: 'current-file', calls: [] }
  const selection = loadHandlers(['isAgentTab', 'documentAgentKey', 'selectTerm'], {
    termTabs: [previous, current], activeWork: { left: 'doc:current-file', right: 'terminal:current-agent' },
    activeDoc: state.activeDoc,
    docTabs: [
      { id: 'current-file', caseTabId: 'current-case', path: '/shared.md', side: 'left' },
      ...(scenario === 'closed-document' ? [] : [{ id: 'previous-file', caseTabId: 'previous-case', path: '/shared.md', side: 'left' }])
    ],
    documentAgentTabs: { '["previous-case","/shared.md"]': previous.id, '["current-case","/shared.md"]': current.id },
    caseIdForDoc: (doc) => doc.caseTabId, docSide: (doc) => doc.side, docKey: (id) => `doc:${id}`,
    setActiveDoc: (id) => { state.activeDoc = id }, setWorkActive: noop,
    activeCaseTabIdRef: { current: state.activeCase }, docOnly: false, termOnly: scenario === 'detached-focus',
    caseIdForTerm: (term) => term.caseTabId,
    sharedUiCase: noop, shareSelection: noop, shareAcknowledgement: noop,
    activateTermTab: (id) => { state.activeTerm = id; state.calls.push('activate') },
    currentCaseFromTerm: (term) => ({ id: term.caseTabId }),
    setCurrentCase: (source) => { state.activeCase = source.id },
    registerCaseTabFromTerm: () => state.calls.push('register'),
    updateCaseTabActivity: () => state.calls.push('activity'),
    termSide: (term) => term.side, termKeyOf: (id) => `terminal:${id}`,
    setTermAttention: () => state.calls.push('attention'),
    dismissToastForTerm: () => state.calls.push('toast'),
    window: { lt: { app: { dismissNotify: () => state.calls.push('notify') } } }
  })
  selection.selectTerm(scenario === 'missing' ? 'closed-agent'
    : scenario === 'current-focus' ? current.id : previous.id, ['explicit-selection', 'closed-document', 'terminal-selection'].includes(scenario))
  assert.equal(state.activeDoc, scenario === 'explicit-selection' ? 'previous-file' : 'current-file',
    `${scenario}: restore only an open document in the explicitly selected agent's case`)
  if (scenario === 'background-focus' || scenario === 'missing') {
    assert.equal(state.activeCase, 'current-case', `${scenario} must preserve the selected file's case`)
    assert.equal(state.activeTerm, current.id)
    assert.deepEqual(state.calls, [], 'ignored focus must not clear other-case notifications or register it again')
  } else {
    assert.equal(state.activeCase, scenario === 'current-focus' ? 'current-case' : 'previous-case')
    assert.equal(state.calls.includes('activate'), true, 'visible focus and explicit navigation still activate the task')
  }
}
const movedSource = { ...linkedCase, drafts: '/moved-case' }
const movedTab = { ...linkedTab, id: folderTab.id, drafts: movedSource.drafts }
for (const [existingTab, savedCaseTabs, savedSource, canonicalId, caseCount] of [
  [undefined, [folderTab, linkedTab], linkedCase, folderTab.id, 1],
  [folderTab, [folderTab, linkedTab], linkedCase, folderTab.id, 1],
  [linkedTab, [folderTab, linkedTab], linkedCase, linkedTab.id, 1],
  [movedTab, [folderTab], folderCase, `${folderTab.id}-1`, 2],
  [folderTab, [movedTab], movedSource, linkedTab.id, 2]
]) {
  const state = {
    caseTabs: existingTab ? [existingTab] : [],
    termTabs: existingTab ? [{ id: 'live-agent', caseTabId: existingTab.id, cwd: existingTab.drafts, jsId: existingTab.meta?.jsId }] : [],
    docTabs: existingTab ? [{ id: 'live-draft', caseTabId: existingTab.id, kind: 'markdown', path: `${existingTab.drafts}/live.md` }] : [],
    activeCaseTabId: existingTab?.id ?? '', activeDoc: '', activeTerm: '', activeWork: {}
  }
  const context = { sshProfiles: [], ...state, currentCase: null }
  for (const name of ['caseTabs', 'termTabs', 'docTabs']) context[`${name}Ref`] = { current: state[name] }
  for (const name of ['caseTabs', 'termTabs', 'docTabs', 'activeCaseTabId', 'activeDoc', 'activeTerm', 'activeWork']) {
    context[`set${name[0].toUpperCase()}${name.slice(1)}`] = (update) => {
      state[name] = typeof update === 'function' ? update(state[name]) : update
      if (context[`${name}Ref`]) context[`${name}Ref`].current = state[name]
    }
  }
  Object.assign(context, {
    RESTORABLE_DOC_KINDS: new Set(['markdown', 'pdf', 'settings']),
    normalizeDocKind: (kind) => kind,
    resolveAgentProvider: (provider) => provider ?? 'claude',
    remoteUri: (profile, path) => `ssh://${profile}${path}`,
    isAgentTab: () => false, isWorkspaceMode: () => false,
    docKey: (id) => `doc:${id}`, termKeyOf: (id) => `terminal:${id}`,
    docSide: (tab) => tab.side ?? 'left', termSide: (tab) => tab.side ?? 'right',
    isWorkKey: (key) => /^(doc|terminal):/.test(key ?? ''),
    setCurrentCase: noop, preloadPastSessions: noop, currentCaseSessionSource: noop, setTreeRefresh: noop
  })
  const restore = loadHandlers([
    ...caseHelpers, 'resolveCaseTabId', 'sanitizeCurrentCase', 'sanitizeCaseWorkspaceTab',
    'currentCaseFromTerm', 'sanitizeWorkspaceTerm', 'toDocTab',
    'pathMatchesCasePrefix', 'caseTabPathPrefixes', 'inferCaseTabIdForPath',
    'caseIdForTerm', 'isSharedDocTab', 'restoreWorkspaceSnapshot'
  ], context)
  const activeSavedIndex = savedCaseTabs.length - 1
  const snapshot = {
    caseTabs: savedCaseTabs, currentCase: savedSource, activeCaseTabId: savedCaseTabs.at(-1).id,
    docs: savedCaseTabs.map((tab, i) => ({
      id: `saved-draft-${i}`, title: '준비서면', kind: 'markdown', caseTabId: tab.id,
      path: `${savedSource.drafts}/saved.md`
    })),
    terminals: savedCaseTabs.map((tab, i) => ({
      id: `saved-agent-${i}`, kind: 'agent', caseTabId: tab.id, cwd: tab.drafts, jsId: tab.meta?.jsId
    })),
    activeDoc: `saved-draft-${activeSavedIndex}`, activeTerm: `saved-agent-${activeSavedIndex}`,
    activeWork: { left: `doc:saved-draft-${activeSavedIndex}`, right: `terminal:saved-agent-${activeSavedIndex}` }
  }
  restore.restoreWorkspaceSnapshot(snapshot)
  assert.equal(state.caseTabs.length, caseCount, 'restore merges duplicate cases and preserves distinct cases')
  assert.ok(state.caseTabs.some((tab) => tab.id === canonicalId))
  assert.equal(state.activeCaseTabId, canonicalId)
  assert.equal(state.docTabs.length, existingTab ? 2 : 1, 'restore the same document only once')
  const termCount = savedCaseTabs.length + (existingTab ? 1 : 0)
  assert.equal(state.termTabs.length, termCount, 'keep every distinct live and saved agent')
  for (const tab of [...state.docTabs, ...state.termTabs]) {
    assert.equal(tab.caseTabId, tab.id.startsWith('live-') ? existingTab.id : canonicalId,
      'restored aliases must not move existing work into a different case')
  }
  assert.equal(state.activeDoc, 'saved-draft-0')
  assert.equal(state.activeWork.left, 'doc:saved-draft-0', 'show the remapped active document')
  assert.equal(state.activeTerm, `saved-agent-${activeSavedIndex}`)
  restore.restoreWorkspaceSnapshot(snapshot)
  assert.equal(state.caseTabs.length, caseCount, 'repeated restore must remain idempotent')
  assert.equal(state.docTabs.length, existingTab ? 2 : 1)
  assert.equal(state.termTabs.length, termCount)
}
assert.match(
  app,
  /caseTabIdOverride \?\? currentCaseTabIdForNewTab\(\) \?\? inferCaseTabIdForPath\(path, caseTabs\)/,
  'opening a file must stay in the current case before considering a nested case path'
)

const caseTabSubtitle = app.match(/const caseTabSubtitle[\s\S]*?\n    \]\)/)?.[0] ?? ''
assert.match(caseTabSubtitle, /tab\.remotePath \?\? tab\.drafts/, 'case tabs must expose the full case path')
assert.doesNotMatch(caseTabSubtitle, /pathLeaf\(/, 'case tabs must not reduce the case path to its last folder')

const oldCaseAgent = { id: 'old-case-agent' }
const newCaseAgent = { id: 'new-case-agent' }
let active = newCaseAgent.id

const remaining = closeTab(
  [oldCaseAgent, newCaseAgent],
  newCaseAgent.id,
  active,
  (id) => {
    active = id
  },
  [newCaseAgent]
)

assert.deepEqual(remaining, [oldCaseAgent])
assert.equal(active, '', 'closing the last agent must not activate an agent from another case')

const first = { id: 'first' }
const middle = { id: 'middle' }
const last = { id: 'last' }
active = middle.id
closeTab(
  [first, middle, last],
  middle.id,
  active,
  (id) => {
    active = id
  },
  [first, middle, last]
)
assert.equal(active, first.id, 'closing a document selects the preceding visible document')

const workSelection = loadHandlers(['docSide', 'termSide', 'docKey', 'termKeyOf',
  'workKeysForSide', 'nextWorkKeyAfterClose'])
for (const side of ['left', 'right']) {
  for (const kind of ['pdf', 'hwp', 'hwpx', 'mdview', 'markdown', 'media']) {
    const docs = [
      { id: 'before', kind, side },
      { id: 'closing', kind, side },
      { id: 'opposite', kind, side: side === 'left' ? 'right' : 'left' },
      { id: 'after', kind, side }
    ]
    const terms = [{ id: 'agent', side }]
    for (const [remainingIds, expected] of [
      [['before', 'closing', 'opposite', 'after'], 'doc:before'],
      [['before', 'closing', 'opposite'], 'doc:before'],
      [['closing', 'opposite', 'after'], 'doc:after'],
      [['closing', 'opposite'], 'terminal:agent']
    ]) {
      const visible = docs.filter((doc) => remainingIds.includes(doc.id))
      const keys = workSelection.workKeysForSide(visible, terms, side)
      assert.equal(workSelection.nextWorkKeyAfterClose(keys, 'doc:closing'), expected,
        `${kind}/${side}: prefer a document on the same side before an agent`)
      let selected = 'closing'
      closeTab(visible, 'closing', selected, (id) => { selected = id }, visible.filter((doc) => doc.side === side))
      assert.equal(selected, expected.startsWith('doc:') ? expected.slice(4) : '')
    }
  }
}
assert.equal(workSelection.nextWorkKeyAfterClose(['doc:closing'], 'doc:closing'), '')
assert.equal(workSelection.nextWorkKeyAfterClose(['terminal:a', 'terminal:b', 'terminal:c'], 'terminal:b'), 'terminal:c',
  'agent closing retains its existing selection order')
const focusCalls = []
const focusAfterClose = loadHandlers(['parseWorkKey', 'activateWorkKeyAfterClose'], {
  useCallback: (fn) => fn, setActiveWork: () => {}, setActiveDoc: () => {},
  focusWorkTargetSoon: (...args) => focusCalls.push(args)
})
focusAfterClose.activateWorkKeyAfterClose('left', 'doc:before')
assert.deepEqual(focusCalls, [['left', 'doc:before', true]],
  'closing explicitly focuses the selected document even if focus remains inside its pane')

{
  let mounted = false, focused = false
  const target = { dataset: { docId: 'next' }, focus: () => { focused = true } }
  const pane = { dataset: { workSide: 'left' }, querySelectorAll: () => mounted ? [target] : [] }
  const context = {
    useCallback: fn => fn,
    setWorkFocusRequest: request => { context.workFocusRequest = request },
    document: { activeElement: null, querySelectorAll: () => [pane] },
    datasetSide: side => side,
    window: { requestAnimationFrame: fn => fn() }
  }
  const focus = loadHandlers(['parseWorkKey', 'focusWorkTargetSoon', 'applyWorkFocusRequest'], context)
  focus.focusWorkTargetSoon('left', 'doc:next', true)
  assert.equal(focused, false, 'a request before React commits must not attempt DOM focus')
  mounted = true
  focus.applyWorkFocusRequest()
  assert.equal(focused, true, 'the committed document receives focus even when a frame would have fired too early')
}

for (const [focusedSide, rememberedSide, activeLeft, expected] of [
  ['left', 'left', '', []],
  [undefined, 'left', '', []],
  [undefined, 'left', 'doc:remaining', ['doc:remaining']],
  ['right', 'left', '', ['terminal:agent']]
]) {
  const closed = []
  const closing = loadHandlers(['parseWorkKey', 'closeActiveTab'], {
    document: { activeElement: {} }, docOnly: false, termOnly: false,
    focusedTermId: () => undefined, focusedDocId: () => undefined,
    focusedWorkSide: () => focusedSide, lastWorkSideRef: { current: rememberedSide },
    activeWork: { left: activeLeft, right: 'terminal:agent' },
    activeTerm: 'agent', activeDoc: 'remaining', termTabs: [{ id: 'agent' }], docTabs: [{ id: 'remaining' }],
    closeDetachedDoc: id => closed.push(`doc:${id}`),
    closeDetachedTerm: id => closed.push(`terminal:${id}`)
  })
  closing.closeActiveTab()
  assert.deepEqual(closed, expected, 'close stays in the intended pane even before focus restoration or after its last tab')
}

for (const scenario of ['active', 'active-middle', 'active-end', 'empty-neighbor', 'last', 'background', 'cancel-dirty', 'cancel-working', 'switch-during-save', 'remove-neighbor-during-save',
  'remote-idle', 'remote-project', 'remote-todo', 'remote-dirty', 'remote-working', 'remote-question', 'remote-draft', 'remote-attachment', 'remote-inline']) {
  const fromSync = scenario.startsWith('remote-')
  const closing = { id: 'closing', drafts: '/closing', name: '닫을 사건' }
  const other = { id: 'other', drafts: '/other', name: '다른 사건', activeDocId: 'other-draft', activeTermId: 'other-agent', activeWork: { left: 'doc:other-draft', right: 'terminal:other-agent' } }
  const before = { id: 'before', drafts: '/before', name: '이전 사건' }
  const state = {
    caseTabs: scenario === 'last' ? [closing]
      : scenario === 'active-middle' ? [before, closing, other]
      : scenario === 'active-end' ? [other, closing]
      : scenario === 'remove-neighbor-during-save' ? [closing, before, other]
      : [closing, other],
    docTabs: [
      { id: 'doc-welcome', title: '시작하기.md', kind: 'welcome', side: 'left' },
      { id: 'draft', caseTabId: closing.id }
    ],
    termTabs: [{ id: 'agent', caseTabId: closing.id, kind: 'agent' }],
    dirtyDocs: new Set(['cancel-dirty', 'remote-dirty'].includes(scenario) ? ['draft'] : []),
    termStatus: new Map(['cancel-working', 'remote-working'].includes(scenario) ? [['agent', 'working']]
      : scenario === 'remote-question' ? [['agent', 'question']] : []),
    activeCaseTabId: scenario === 'background' ? other.id : closing.id,
    activeDoc: 'draft', activeTerm: 'agent', activeWork: { left: 'doc:draft', right: 'terminal:agent' },
    currentCase: closing, folderRecord: {}, pdfRecord: {},
    newCaseOpen: false, mode: scenario === 'remote-project' ? 'cases' : scenario === 'remote-todo' ? 'todos' : 'viewer',
    pdfStatus: {}, agentAttachmentRequests: {}, agentDrafts: {}, agentDraftClearNonce: {},
    termAttention: new Set(), termBracketedPasteMode: {}, caseTabContextMenu: {}, termFocusNonce: {}
  }
  if (scenario === 'remote-draft') state.agentDrafts.agent = { input: '작성 중인 질문', attachments: [] }
  if (scenario === 'remote-attachment') state.agentAttachmentRequests.agent = [{}]
  if (scenario !== 'last' && scenario !== 'empty-neighbor') {
    state.docTabs.push({ id: 'other-first-draft', caseTabId: other.id })
    state.termTabs.push({ id: 'other-first-agent', caseTabId: other.id, kind: 'agent' })
    state.docTabs.push({ id: 'other-draft', caseTabId: other.id })
    state.termTabs.push({ id: 'other-agent', caseTabId: other.id, kind: 'agent' })
  }
  const closedAgents = []
  const savedSnapshots = []
  const context = { ...state, docOnly: false, termOnly: false, inlineSelection: scenario === 'remote-inline' ? { caseId: closing.id } : null }
  for (const [key, value] of Object.entries(state)) {
    context[`${key}Ref`] = { current: value }
    context[`set${key[0].toUpperCase()}${key.slice(1)}`] = (update) => {
      state[key] = typeof update === 'function' ? update(state[key]) : update
      context[key] = state[key]
      context[`${key}Ref`].current = state[key]
    }
  }
  Object.assign(context, {
    window: { lt: {
      dialog: { confirm: async () => false },
      agent: { close: (id) => { closedAgents.push(id) } },
      workspace: { autoSave: async (snapshot) => { savedSnapshots.push(snapshot); return { ok: true } } },
      app: { dismissNotify: noop }
    } },
    caseIdForDoc: (doc) => doc.caseTabId, caseIdForTerm: (term) => term.caseTabId,
    isAgentTab: (term) => term.kind === 'agent',
    currentCaseFromCaseTab: actual.currentCaseFromCaseTab,
    upsertCaseTab: actual.upsertCaseTab,
    sshProfiles: [], currentCaseSessionSource: noop, preloadPastSessions: noop,
    dismissToastForTerm: noop,
    sharedUiCase: noop, sharedUiDocumentPath: noop, shareSelection: noop, shareAcknowledgement: noop,
    clearSharedTermActivity: noop, sharedUiSendRef: { current: noop },
    workspaceLocationKey: (source) => source.drafts,
    workspaceLocation: (source) => ({ cwd: source.drafts }),
    autoSaveEligibleRef: { current: new Set() }, autoRestoreDoneRef: { current: new Set() },
    unloadedSharedCasesRef: { current: new Set() }, autoRestoreWorkspaceRef: { current: noop },
    closedAutomaticCasesRef: { current: new Set() },
    pendingCaseClosesRef: { current: new Map() },
    pendingWorkspaceReopensRef: { current: new Map() },
    autoWorkspaceSaveChainRef: { current: Promise.resolve() }, setWorkspaceSyncError: noop,
    setRetainedSharedCases: noop,
    newId: () => 'close-request',
    buildWorkspaceSnapshot: async () => {
      if (scenario === 'switch-during-save') context.setActiveCaseTabId(other.id)
      if (scenario === 'remove-neighbor-during-save') context.setCaseTabs((tabs) => tabs.filter((tab) => tab.id !== before.id))
      return { version: 1, savedAt: new Date().toISOString(), docs: [], terminals: [] }
    }
  })
  const closingHandlers = loadHandlers([
    'isSharedDocTab', 'visibleInActiveCase', 'isDocVisibleInActiveCase',
    'docSide', 'termSide', 'docKey', 'termKeyOf', 'workKeysForSide', 'resolveActiveWorkKey',
    'parseWorkKey', 'isWorkKey', 'bumpFocusNonce', 'updateCaseTabActivity',
    'termsForCaseTab', 'docsForCaseTab', 'openCaseTab',
    'openNewCaseLauncher', 'hasAgentDraft', 'hasLocalTermWork', 'closeCaseTab'
  ], context)
  await closingHandlers.closeCaseTab(closing.id, fromSync)
  await context.autoWorkspaceSaveChainRef.current
  const cancelled = scenario.startsWith('cancel-') || (fromSync && !['remote-idle', 'remote-project', 'remote-todo'].includes(scenario))
  assert.equal(savedSnapshots.length, fromSync || cancelled ? 0 : 1,
    `${scenario}: applying a remote close must not publish a fresh local close`)
  const closesActiveCase = !cancelled && scenario !== 'background' && scenario !== 'switch-during-save'
  const visibleDocs = state.docTabs.filter(closingHandlers.isDocVisibleInActiveCase)
  const activeLeftKey = closingHandlers.resolveActiveWorkKey(
    closingHandlers.workKeysForSide(visibleDocs, [], 'left'), state.activeWork.left
  )
  assert.notEqual(activeLeftKey, 'doc:doc-welcome', `${scenario}: closing a case must not reveal the startup screen`)
  assert.equal(state.newCaseOpen, false, `${scenario}: closing a case must not open the new-case launcher`)
  assert.equal(state.caseTabs.some((tab) => tab.id === closing.id), cancelled)
  assert.deepEqual(closedAgents, cancelled ? [] : ['agent'])
  assert.equal(state.docTabs.some((tab) => tab.id === 'draft'), cancelled)
  if (scenario !== 'last') {
    assert.ok(state.caseTabs.some((tab) => tab.id === other.id))
    if (scenario !== 'empty-neighbor') {
      assert.ok(state.docTabs.some((tab) => tab.id === 'other-draft'))
      assert.ok(state.termTabs.some((tab) => tab.id === 'other-agent'))
    }
  }
  if (closesActiveCase) {
    const preservedDashboard = ['remote-project', 'remote-todo'].includes(scenario)
    const hasNeighbor = scenario !== 'last' && !preservedDashboard
    const hasWork = hasNeighbor && scenario !== 'empty-neighbor'
    assert.equal(state.activeCaseTabId, hasNeighbor ? other.id : '', `${scenario}: only workbench closure selects the surviving neighbor`)
    assert.equal(state.currentCase?.drafts ?? null, hasNeighbor ? other.drafts : null)
    assert.equal(activeLeftKey, hasWork ? 'doc:other-draft' : '')
    assert.equal(state.activeDoc, hasWork ? 'other-draft' : '')
    assert.equal(state.activeTerm, hasWork ? 'other-agent' : '')
    assert.equal(state.activeWork.right, hasWork ? 'terminal:other-agent' : '')
    assert.equal(state.folderRecord, null)
    assert.equal(state.pdfRecord, null)
    assert.equal(state.mode, preservedDashboard ? scenario === 'remote-project' ? 'cases' : 'todos' : 'explorer')
    assert.equal(closingHandlers.visibleInActiveCase(other.id), hasNeighbor)
    assert.equal(closingHandlers.visibleInActiveCase(undefined), !hasNeighbor)
  } else {
    assert.ok(state.docTabs.some((tab) => tab.kind === 'welcome'), 'background or cancelled closes preserve the startup tab')
    assert.equal(state.activeCaseTabId, cancelled ? closing.id : other.id)
  }
  closingHandlers.openNewCaseLauncher()
  assert.equal(state.newCaseOpen, true, 'explicitly adding a new case must still open the launcher')
}

for (const detached of ['docOnly', 'termOnly']) {
  const { visibleInActiveCase } = loadHandlers(['visibleInActiveCase'], {
    docOnly: false, termOnly: false, [detached]: true, activeCaseTabId: ''
  })
  assert.equal(visibleInActiveCase('other'), true, `${detached}: detached work remains visible`)
}

for (const scenario of ['active', 'last', 'background', 'cancel-working', 'cancel-question', 'cancel-draft',
  'cancel-attachment', 'accept-working', 'switch-during-confirm', 'new-tab-during-confirm', 'removed-during-confirm', 'queued-removal']) {
  const ids = ['agent-left', 'agent-right']
  const state = {
    caseTabs: [{ id: 'case' }, { id: 'other' }],
    termTabs: [
      { id: ids[0], kind: 'agent', agentProvider: 'claude', caseTabId: 'case', side: 'left' },
      { id: ids[1], kind: 'agent', agentProvider: 'codex', caseTabId: 'case', side: 'right' },
      ...(scenario === 'last' ? [] : [{ id: 'shell', kind: 'terminal', caseTabId: 'case', side: 'right' }]),
      { id: 'other-agent', kind: 'agent', caseTabId: 'other', side: 'right' }
    ],
    docTabs: scenario === 'last' ? [] : [{ id: 'draft', caseTabId: 'case', side: 'left' }],
    dirtyDocs: new Set(['draft']),
    activeCaseTabId: scenario === 'background' ? 'other' : 'case',
    activeTerm: scenario === 'background' ? 'other-agent' : ids[1],
    activeDoc: 'draft',
    activeWork: scenario === 'background' ? { left: '', right: 'terminal:other-agent' }
      : { left: 'terminal:agent-left', right: 'terminal:agent-right' },
    agentDrafts: { 'other-agent': { input: '보존할 질문', attachments: [] } },
    agentAttachmentRequests: { 'other-agent': [{}] },
    agentDraftClearNonce: { 'agent-left': 1, 'other-agent': 2 },
    termBracketedPasteMode: { 'agent-left': true, shell: true },
    documentAgentTabs: { draft: 'agent-left', other: 'other-agent' },
    termStatus: new Map([['agent-left', scenario.includes('question') ? 'question' : 'idle'], ['other-agent', 'working']]),
    termAttention: new Set(['agent-left', 'other-agent']),
    compareFileCounts: {},
    compareWideGroupId: null,
    compareLayoutPrefs: {},
    compareTargets: {},
    compareBroadcastInputs: {},
    caseTabContextMenu: { tabId: 'case' }
  }
  const needsConfirm = !['active', 'last', 'background', 'queued-removal'].includes(scenario)
  if (needsConfirm && !['cancel-question', 'cancel-draft', 'cancel-attachment'].includes(scenario)) {
    state.termStatus.set('agent-left', 'working')
  }
  if (scenario === 'cancel-draft') state.agentDrafts['agent-left'] = { input: '전송 전 질문', attachments: [] }
  if (scenario === 'cancel-attachment') state.agentAttachmentRequests['agent-left'] = [{}]
  const before = structuredClone(state)
  const context = { docOnly: false, termOnly: false }
  const queuedTermUpdates = []
  for (const [key, value] of Object.entries(state)) {
    context[key] = value
    context[`${key}Ref`] = { current: value }
    context[`set${key[0].toUpperCase()}${key.slice(1)}`] = (update) => {
      if (key === 'termTabs' && scenario === 'queued-removal') { queuedTermUpdates.push(update); return }
      state[key] = typeof update === 'function' ? update(state[key]) : update
      context[`${key}Ref`].current = state[key]
    }
  }
  const closed = [], confirmations = []
  Object.assign(context, {
    closeTabs, caseIdForTerm: (tab) => tab.caseTabId, caseIdForDoc: (tab) => tab.caseTabId,
    clearSharedTermActivity: noop, sharedUiCase: noop, sharedUiDocumentPath: noop, shareSelection: noop,
    otherSide: side => side === 'left' ? 'right' : 'left',
    parseWorkKey: key => key?.startsWith('doc:') ? { kind: 'doc', id: key.slice(4) }
      : key?.startsWith('terminal:') ? { kind: 'terminal', id: key.slice(9) } : null,
    workspaceLocationKey: (source) => source.drafts,
    currentCaseFromTerm: (term) => ({ drafts: '/' + term.caseTabId }),
    pendingAgentClosesRef: { current: new Map() },
    compareLastResolvedRef: { current: {} },
    stripCompareProviderSuffix: (title) => title,
    resolveAgentProvider: (provider) => provider ?? 'claude',
    activateWorkKeyAfterClose: (side, key) => {
      context.setActiveWork((active) => ({ ...active, [side]: key }))
      if (key.startsWith('terminal:')) context.setActiveTerm(key.slice('terminal:'.length))
      if (key.startsWith('doc:')) context.setActiveDoc(key.slice('doc:'.length))
    },
    window: { lt: {
      agent: { close: (id) => {
        assert.ok(context.pendingAgentClosesRef.current.get('/case')?.some(tab => tab.id === id),
          'record pending closure before notifying the main process')
        closed.push(id)
        return Promise.resolve({ ok: true })
      } },
      dialog: { confirm: async (message) => {
        confirmations.push(message)
        if (scenario === 'switch-during-confirm') {
          context.setActiveCaseTabId('other')
          context.setActiveTerm('other-agent')
          context.setActiveWork({ left: '', right: 'terminal:other-agent' })
        }
        if (scenario === 'new-tab-during-confirm') {
          context.setTermTabs((tabs) => [...tabs, { id: 'new-agent', kind: 'agent', caseTabId: 'case', side: 'right' }])
        }
        if (scenario === 'removed-during-confirm') context.setTermTabs((tabs) => tabs.filter((tab) => tab.id !== 'agent-left'))
        return !scenario.startsWith('cancel-')
      } }
    } }
  })
  const bulk = loadHandlers(['isAgentTab', 'isSharedDocTab', 'docSide', 'termSide', 'docKey', 'termKeyOf',
    'workKeysForSide', 'resolveActiveWorkKey', 'nextWorkKeyAfterClose', 'hasAgentDraft', 'hasLocalTermWork',
    'removeTermTabs', 'closeCaseAgentTabs'], context)
  await bulk.closeCaseAgentTabs('case')
  if (scenario === 'queued-removal') {
    assert.equal(context.termTabsRef.current.some(tab => ids.includes(tab.id)), false,
      'workspace readers see closed tabs removed before React applies queued state')
    state.termTabs = queuedTermUpdates.reduce((tabs, update) => update(tabs), state.termTabs)
  }
  assert.deepEqual(Array.from(context.pendingAgentClosesRef.current.get('/case') ?? [], tab => tab.id), closed,
    `${scenario}: sync tracks only conversations actually closed in this case`)
  assert.equal(confirmations.length, needsConfirm ? 1 : 0, `${scenario}: ask once only for unfinished work`)
  assert.deepEqual(state.caseTabs, before.caseTabs, `${scenario}: cases stay open`)
  assert.deepEqual(state.docTabs, before.docTabs, `${scenario}: documents stay open`)
  assert.deepEqual(state.dirtyDocs, before.dirtyDocs, `${scenario}: unsaved documents stay intact`)
  assert.equal(state.caseTabContextMenu, null)
  if (scenario.startsWith('cancel-')) {
    assert.deepEqual(closed, [])
    assert.deepEqual(state.termTabs, before.termTabs)
    assert.deepEqual(state.agentDrafts, before.agentDrafts)
    assert.deepEqual(state.agentAttachmentRequests, before.agentAttachmentRequests)
    assert.deepEqual(state.activeWork, before.activeWork)
    continue
  }
  assert.deepEqual(closed, scenario === 'removed-during-confirm' ? ['agent-right'] : ids)
  assert.ok(state.termTabs.some((tab) => tab.id === 'other-agent'), `${scenario}: other case stays intact`)
  assert.equal(state.termTabs.some((tab) => ids.includes(tab.id)), false)
  if (scenario !== 'last') assert.ok(state.termTabs.some((tab) => tab.id === 'shell'))
  if (scenario === 'new-tab-during-confirm') assert.ok(state.termTabs.some((tab) => tab.id === 'new-agent'))
  assert.equal(state.agentDrafts['other-agent'].input, '보존할 질문')
  assert.equal(state.agentAttachmentRequests['other-agent'].length, 1)
  assert.equal(state.documentAgentTabs.other, 'other-agent')
  if (scenario !== 'removed-during-confirm') {
    assert.equal(state.documentAgentTabs.draft, undefined)
    assert.equal(state.termStatus.has('agent-left'), false)
    assert.equal(state.termAttention.has('agent-left'), false)
    assert.equal(state.agentDraftClearNonce['agent-left'], undefined)
  }
  if (['background', 'switch-during-confirm'].includes(scenario)) {
    assert.equal(state.activeCaseTabId, 'other')
    assert.equal(state.activeTerm, 'other-agent')
    assert.equal(state.activeWork.right, 'terminal:other-agent')
  } else if (scenario !== 'removed-during-confirm') {
    assert.equal(state.activeCaseTabId, 'case')
    assert.equal(state.activeTerm, scenario === 'last' ? '' : 'shell')
    assert.equal(state.activeWork.left, scenario === 'last' ? '' : 'doc:draft')
    assert.equal(state.activeWork.right, scenario === 'last' ? '' : 'terminal:shell')
  }
  await bulk.closeCaseAgentTabs('missing-case')
  assert.equal(confirmations.length, needsConfirm ? 1 : 0, 'empty cases do nothing')
}

console.log('case tab selection and bulk agent closing ok')

const hearingTabs = ['left', 'right'].map((side) => ({
  id: `hearing-${side}`, kind: 'hearing', caseTabId: 'original', side
}))
for (const side of ['left', 'right']) {
  const mounted = loadHandlers(['docSide', 'mountedDocs'], {
    docs: [], docTabs: hearingTabs, side, activeDocForPane: undefined
  }).mountedDocs
  assert.deepEqual(Array.from(mounted, (tab) => tab.id), [`hearing-${side}`],
    'background hearing stays mounted in its own pane even when the active case has no documents')
}

let hearingProps
const hearingContext = {
  React: { Fragment: 'fragment', createElement(type, props) { if (type === 'hearing-panel') hearingProps = props } },
  HearingRecordPanel: 'hearing-panel', dictationProvider: 'openai', summarizeHearingReportWithClaude() {},
  caseTabs: [{ id: 'original', drafts: '/original', name: '원래 사건', meta: { caseNumber: '2026가단1' } }],
  currentCase: { drafts: '/other', name: '다른 사건', meta: { caseNumber: '2026가단2' } },
  activeDraftsFolder: '/other', activeCaseTabId: 'other', activeDoc: 'hearing-right',
  docOnly: false, termOnly: false, activeWorkKeyForSide: (side) => `doc:hearing-${side}`
}
const hearingRender = loadHandlers([
  'docSide', 'docKey', 'caseIdForDoc', 'isSharedDocTab', 'visibleInActiveCase', 'isDocVisibleInActiveCase',
  'currentCaseFromCaseTab', 'hearingCaseFromCurrent', 'renderDocContent'
], hearingContext).renderDocContent
hearingRender(hearingTabs[1])
assert.equal(hearingProps.dictationProvider, 'openai', 'the hearing panel receives the selected dictation service')
assert.equal(hearingProps.draftsDir, '/original', 'a tab awaiting folder loading must not save in the newly active case')
assert.equal(hearingProps.initialCase.caseNumber, '2026가단1', 'background case context belongs to its owner')
assert.equal(hearingProps.visible, false, 'stale activeDoc cannot enable the hidden hearing shortcut')
hearingContext.caseTabs[0].drafts = ''
hearingRender(hearingTabs[1])
assert.equal(hearingProps.draftsDir, '', 'a shell awaiting its own folder cannot use the other case folder')
hearingContext.caseTabs[0].drafts = '/original'
hearingRender({ ...hearingTabs[1], caseTabId: 'missing' })
assert.equal(hearingProps.draftsDir, undefined, 'an unknown owner never falls back to an unrelated folder')
assert.equal(hearingProps.initialCase, undefined)
hearingRender({ ...hearingTabs[1], hearingDrafts: '/pinned', hearingCase: { caseNumber: 'pinned' } })
assert.equal(hearingProps.draftsDir, '/pinned')
assert.equal(hearingProps.initialCase.caseNumber, 'pinned')
hearingContext.activeCaseTabId = 'original'
hearingRender(hearingTabs[1])
assert.equal(hearingProps.visible, true)
hearingRender(hearingTabs[0])
assert.equal(hearingProps.visible, false, 'two visible hearing panes must not both handle the recording shortcut')
hearingContext.activeWorkKeyForSide = () => 'doc:settings'
hearingRender(hearingTabs[1])
assert.equal(hearingProps.visible, false, 'a covered hearing tab must not handle the shortcut')
hearingContext.docOnly = true
hearingRender(hearingTabs[1])
assert.equal(hearingProps.visible, true, 'detached document windows keep their recording shortcut')


console.log('hearing case lifetime, context and shortcut isolation ok')
