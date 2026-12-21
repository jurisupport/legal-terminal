import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import { speechWords } from '../../shared/readAloud.ts'

type Span = { from: number; to: number }
export type SpeechSource = HTMLElement | Range | { editor: EditorView; selected?: boolean }
export type SpeechFollow = (chunk: number, word: number) => void
const setWord = StateEffect.define<Span | null>()
const wordMark = Decoration.mark({ class: 'speech-word' })

// A decoration works even when CodeMirror has not mounted the next page.
// It does not move the cursor, change the selection or enter undo history.
export const speechHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    if (tr.docChanged) return Decoration.none
    for (const effect of tr.effects) {
      if (effect.is(setWord)) {
        const span = effect.value
        return span ? Decoration.set([wordMark.range(span.from, span.to)]) : Decoration.none
      }
    }
    return value
  },
  provide: field => EditorView.decorations.from(field)
})

// The spoken text can omit Markdown syntax, insert list markers, or include
// spaces between table cells. Match in order, relative to the captured
// selection, so repeated passages and backward seeks use the right occurrence.
function matchWords(chunks: string[], source: string) {
  const offsets = new Uint32Array(source.length)
  let length = 0
  const ignored = /[^\p{L}\p{N}\p{M}\p{S}]/gu
  const compact = source.replace(ignored, '')
  for (const match of source.matchAll(/[\p{L}\p{N}\p{M}\p{S}]+/gu)) {
    for (let i = 0; i < match[0].length; i++) offsets[length++] = match.index + i
  }
  let cursor = 0
  return chunks.map(text => speechWords(text).map(({ from, to }) => {
    const key = text.slice(from, to).replace(ignored, '')
    if (!key) return
    // Browser list numbers are spoken but may not exist in the DOM. Do
    // not jump to a later date or amount to match a generated marker.
    if (/^\d+[.)]$/.test(text.slice(from, to)) && !compact.startsWith(key, cursor)) return
    const at = compact.indexOf(key, cursor)
    if (at < 0) return
    cursor = at + key.length
    return { from: offsets[at], to: offsets[cursor - 1] + 1 }
  }))
}

function editorFollow(chunks: string[], view: EditorView, selected: boolean): SpeechFollow {
  const { doc, selection } = view.state
  const ranges = selected ? selection.ranges.filter(r => !r.empty) : [{ from: 0, to: doc.length }]
  const words = matchWords(chunks, ranges.map(r => doc.sliceString(r.from, r.to)).join('\n'))
  return (chunk, word) => {
    if (!view.dom.isConnected || view.state.doc !== doc) return
    const match = words[chunk]?.[word]
    let span: Span | null = null
    if (match) {
      let base = 0
      for (const range of ranges) {
        const end = base + range.to - range.from
        if (match.from >= base && match.to <= end) {
          span = { from: range.from + match.from - base, to: range.from + match.to - base }
          break
        }
        base = end + 1
      }
    }
    if (!span && !view.state.field(speechHighlightField).size) return
    const effects: StateEffect<unknown>[] = [setWord.of(span)]
    if (span && view.scrollDOM.clientHeight) {
      const box = view.scrollDOM.getBoundingClientRect()
      const start = view.coordsAtPos(span.from, 1), end = view.coordsAtPos(span.to, -1)
      if (!start || !end || start.top < box.top + 6 || end.bottom > box.bottom - box.height * 0.22) {
        effects.push(EditorView.scrollIntoView(span.from, { y: 'center' }))
      }
    }
    view.dispatch({ effects })
  }
}

function reveal(range: Range): void {
  const rect = range.getBoundingClientRect()
  if (!rect.height) return
  const doc = range.startContainer.ownerDocument!
  const win = doc.defaultView!
  const outer = doc.scrollingElement
  let top = rect.top, left = rect.left
  for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
    if (el !== outer && !/(auto|scroll|overlay)/.test(win.getComputedStyle(el).overflow)) continue
    const box = el === outer ? { top: 0, left: 0 } : el.getBoundingClientRect()
    const { clientHeight: height, clientWidth: width } = el
    const y = top - box.top, x = left - box.left
    const beforeY = el.scrollTop, beforeX = el.scrollLeft
    if (el.scrollHeight > height && (y < 6 || y + rect.height > height * 0.78)) {
      el.scrollTop += y - height * 0.38
    }
    if (el.scrollWidth > width && (x < 0 || x + rect.width > width)) {
      el.scrollLeft += x - width * 0.25
    }
    top -= el.scrollTop - beforeY
    left -= el.scrollLeft - beforeX
    if (el === outer) break
  }
}

function domFollow(chunks: string[], source: HTMLElement | Range): SpeechFollow | undefined {
  // An iframe's Range and HTMLElement belong to a different JS realm.
  const selection = 'startContainer' in source ? source : undefined
  const root = 'startContainer' in source ? source.commonAncestorContainer : source
  const doc = root.ownerDocument
  if (!doc?.defaultView) return
  const highlights = doc.defaultView.CSS.highlights
  const nodes: { node: Text; offset: number; end: number }[] = []
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const parts: string[] = []
  let length = 0
  for (let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); node; node = walker.nextNode()) {
    if (selection && !selection.intersectsNode(node)) continue
    if (node.parentElement?.closest('script, style, template, [hidden]')) continue
    const from = selection?.startContainer === node ? selection.startOffset : 0
    const to = selection?.endContainer === node ? selection.endOffset : (node as Text).length
    if (to <= from) continue
    parts.push((node as Text).substringData(from, to - from))
    nodes.push({ node: node as Text, offset: length - from, end: length + to - from })
    length += to - from
  }
  const words = matchWords(chunks, parts.join(''))
  function nodeAt(pos: number) {
    let lo = 0, hi = nodes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (nodes[mid].end <= pos) lo = mid + 1
      else hi = mid
    }
    return nodes[lo]
  }
  return (chunk, word) => {
    highlights.delete('speech-word')
    const span = words[chunk]?.[word]
    if (!span || !root.isConnected || !doc.defaultView) return
    const start = nodeAt(span.from), end = nodeAt(span.to - 1)
    if (!start.node.isConnected || !end.node.isConnected ||
        span.from - start.offset >= start.node.length || span.to - end.offset > end.node.length) return
    const range = doc.createRange()
    range.setStart(start.node, span.from - start.offset)
    range.setEnd(end.node, span.to - end.offset)
    highlights.set('speech-word', new Highlight(range))
    reveal(range)
  }
}

export function speechFollow(chunks: string[], source?: SpeechSource | null): SpeechFollow | undefined {
  if (!source || !chunks.length) return
  return 'editor' in source ? editorFollow(chunks, source.editor, !!source.selected) : domFollow(chunks, source)
}
