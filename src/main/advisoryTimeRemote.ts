export type TimeProvider = 'claude' | 'codex' | 'antigravity'
export const MAX_TIME_BYTES = 16 * 1024 * 1024
export const MAX_TIME_LINES = 50_000

export const timeCodes = {
  ignore: ['thread_settings_applied', 'token_count', 'agent_reasoning', 'context_compacted'],
  user: ['user_message'],
  assistant: ['task_complete'],
  tool: ['exec_command_begin', 'exec_command_end', 'mcp_tool_call_begin', 'mcp_tool_call_end'],
  codexIgnore: ['response_item', 'turn_context', 'compacted', 'world_state', 'token_usage_record'],
  claudeIgnore: ['system', 'progress', 'file-history-snapshot', 'queue-operation', 'summary', 'last-prompt',
    'attachment', 'pr-link', 'custom-title', 'ai-title', 'agent-name', 'agent-color', 'tag', 'permission-mode',
    'session-owner', 'api-request-route', 'data-flow-records', 'atis-latch', 'api-request-shape',
    'api-request-blob', 'api-request', 'call-started', 'tools-used', 'cost-state', 'derived-from',
    'mode', 'worktree-state', 'attribution-snapshot', 'bridge-state', 'agent-setting', 'link'],
  noise: '^\\[Request interrupted|^/(usage|context|cost|compact|clear|exit|login|logout|model|status|help|doctor|resume)$|<local-command-|<command-name>|<command-message>|원본 대화 transcript입니다'
}

// SSH timing never needs a remote transcript download. Only allowlisted [timestamp, kind] pairs leave the host.
export function remoteTimingScript(provider: TimeProvider, sessionId: string, discover = false): string {
  if (!['claude', 'codex', 'antigravity'].includes(provider) || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{7,199}$/.test(sessionId) || sessionId.includes('..')) {
    throw new Error('세션 식별 정보를 확인하세요.')
  }
  return `python3 -I -B - '${provider}' '${sessionId}' 2>/dev/null <<'LT_ADVISORY_TIME'
import os, stat, sys, json, re
from pathlib import Path
provider, sid = sys.argv[1:]
codes = json.loads(r'''${JSON.stringify(timeCodes)}''')
home = Path.home().resolve()
max_bytes = ${MAX_TIME_BYTES}
def reject():
    raise SystemExit(2)
def files(provider):
    if provider == 'claude':
        return list((home/'.claude/projects').glob('*/'+sid+'.jsonl'))
    if provider == 'codex':
        base = home/'.codex/sessions'
        result = []
        for folder, dirs, names in os.walk(base):
            if len(Path(folder).relative_to(base).parts) >= 4:
                dirs[:] = []
            result.extend(Path(folder)/name for name in names if name == sid+'.jsonl' or name.endswith('-'+sid+'.jsonl'))
        return result
    for name in ['transcript_full.jsonl','transcript.jsonl']:
        matches = [home/'.gemini'/prefix/'brain'/sid/'.system_generated/logs'/name for prefix in ['antigravity-cli','antigravity']]
        valid = [f for f in matches if f.is_file()]
        if valid: return valid
    return []
discover = ${discover ? 'True' : 'False'}
if discover:
    matches = [(source,path) for source in ('claude','codex','antigravity') for path in files(source)]
    if len(matches)!=1: reject()
    provider, target = matches[0]
    paths = [target]
else:
    paths = files(provider)
if len(paths) != 1 or paths[0].resolve() != paths[0]: reject()
fd = os.open(paths[0], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(fd,'rb') as src:
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > max_bytes: reject()
    raw = src.read(max_bytes+1)
    after = os.fstat(fd)
    if len(raw) != before.st_size or after.st_size != before.st_size or after.st_mtime_ns != before.st_mtime_ns: reject()
events = []
users = set()
def human(text):
    return isinstance(text,str) and text.strip() and not re.search(codes['noise'],text.strip(),re.I)
def emit(ts,kind):
    if not ((type(ts) is int and provider=='antigravity') or
            (isinstance(ts,str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})',ts))): reject()
    events.append([ts,kind])
for n,line in enumerate(raw.decode('utf-8-sig').strip().split('\\n',${MAX_TIME_LINES})):
    if n >= ${MAX_TIME_LINES}: reject()
    if not line.strip(): continue
    d=json.loads(line)
    if any(d.get(k) for k in ('isSidechain','isMeta','agentId','isCompactSummary')): continue
    if any(d.get(k) not in (None,sid) for k in ('sessionId','session_id')): reject()
    if d.get('userId') is not None:
        if not isinstance(d['userId'],str): reject()
        users.add(d['userId'])
        if len(users)>1: reject()
    t=d.get('type')
    ts=d.get('timestamp')
    if provider=='codex':
        p=d.get('payload')
        if t=='session_meta':
            origin=p.get('source')
            if p.get('id')!=sid or p.get('parent_thread_id') or origin=='subagent' or (isinstance(origin,dict) and 'subagent' in origin): reject()
        elif t=='event_msg':
            if p.get('agent_id') or p.get('is_subagent'): continue
            if p.get('session_id') not in (None,sid): reject()
            k=p.get('type')
            if not isinstance(k,str): reject()
            if k in codes['ignore']: continue
            if k=='item_completed':
                item=p.get('item')
                if not isinstance(item,dict): reject()
                if item.get('type')=='UserMessage': kind='user'
                elif item.get('type') in ('AgentMessage','McpToolCall','CommandExecution','Reasoning','Extension'): kind='tool'
                else: kind='break'
            elif k=='agent_message': kind='assistant' if p.get('phase')=='final_answer' else 'tool'
            elif k=='task_started': kind='start'
            else: kind=next((key for key in ['user','assistant','tool'] if k in codes[key]),'break')
            emit(ts,kind)
        elif t not in codes['codexIgnore']: reject()
    elif provider=='claude':
        if t in codes['claudeIgnore']: continue
        m=d.get('message')
        if t not in ('user','assistant') or m.get('role')!=t: reject()
        c=m.get('content')
        blocks=[b for b in c if isinstance(b,dict)] if isinstance(c,list) else []
        text=c if isinstance(c,str) else ' '.join(b['text'] for b in blocks if b.get('type')=='text' and isinstance(b.get('text'),str))
        if d.get('error') or d.get('isApiErrorMessage'): kind='break'
        elif any(b.get('type') in ('tool_result','tool_use') for b in blocks) or 'toolUseResult' in d or m.get('stop_reason')=='tool_use': kind='tool'
        elif t=='user': kind='user' if human(text) else 'break'
        else: kind='assistant' if m.get('stop_reason') in ('end_turn','stop_sequence') and text.strip() else 'tool'
        emit(ts,kind)
    else:
        ts=d.get('created_at')
        if t=='USER_INPUT': emit(ts,'user' if human(d.get('content')) else 'break')
        elif t=='PLANNER_RESPONSE':
            text=d.get('content')
            kind='break' if d.get('error') or d.get('status') not in (None,'DONE') else 'tool' if d.get('tool_calls') else 'assistant' if isinstance(text,str) and text.strip() else 'break'
            emit(ts,kind)
        elif ts is not None: emit(ts,'tool')
print(json.dumps({'provider':provider,'events':events} if discover else events,separators=(',',':')))
LT_ADVISORY_TIME`
}
