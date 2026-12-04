import { useMemo, useRef, type ClipboardEvent, type MouseEvent } from 'react'
import DOMPurify from 'dompurify'
import { marked, Renderer } from 'marked'
import {
  renderMarkdown,
  renderMarkdownForDisplay,
  selectionIntersectsElement,
  writeSelectionToClipboard
} from '../agent/markdown'
import './BoardMarkdown.css'

export type BoardMarkdownVariant = 'block' | 'compact' | 'inline'

export interface BoardMarkdownProps {
  text: string
  variant?: BoardMarkdownVariant
  className?: string
  cwd?: string
  onOpenFile?: (path: string) => void
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function createPassiveRenderer(): Renderer {
  const renderer = new Renderer()
  renderer.link = function (token) {
    const label = this.parser.parseInline(token.tokens) || escapeHtml(token.text || token.href)
    return `<span class="sb-md-link">${label}</span>`
  }
  renderer.image = (token) => escapeHtml(token.text || '')
  renderer.html = (token) => escapeHtml(token.text)
  return renderer
}

function normalizePath(path: string): string {
  const drive = /^[a-z]:/i.exec(path)?.[0] ?? ''
  const parts: string[] = []
  for (const part of path.slice(drive.length).replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `${drive}/${parts.join('/')}`
}

function resolveLocalLinkPath(href: string, cwd?: string): string | undefined {
  let value = href.trim()
  if (!value || value.startsWith('#')) return undefined
  if (/^(https?:|ftps?:|mailto:|tel:|sms:)/i.test(value) || value.startsWith('//')) return undefined
  value = value.split(/[?#]/)[0].replace(/:\d+(?::\d+)?$/, '')
  if (!value || /[\u0000-\u001f]/.test(value)) return undefined
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value)
      if (url.hostname && url.hostname !== 'localhost') return undefined
      value = decodeURIComponent(url.pathname)
      if (/^\/[a-z]:\//i.test(value)) value = value.slice(1)
    } catch {
      return undefined
    }
  } else {
    if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return undefined
    try {
      value = decodeURIComponent(value.replace(/%(?![\da-f]{2})/gi, '%25'))
    } catch {
      return undefined
    }
  }
  if (!value || /[\u0000-\u001f]/.test(value) || value.startsWith('//') || value.startsWith('\\\\')) return undefined
  const windows = /^[a-z]:[\\/]/i.test(value)
  if (!value.startsWith('/') && !windows) {
    const cleanCwd = (cwd ?? '').replace(/^ssh:\/\/[^/]+/i, '')
    if (!cleanCwd.startsWith('/') && !/^[a-z]:[\\/]/i.test(cleanCwd)) return undefined
    value = `${cleanCwd.replace(/[\\/]+$/, '')}/${value}`
  }
  return normalizePath(value)
}

function wrapTables(html: string): string {
  if (!html.includes('<table')) return html
  const host = document.createElement('div')
  host.innerHTML = html
  for (const table of Array.from(host.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('sb-table-scroll')) continue
    const scroll = document.createElement('div')
    scroll.className = 'sb-table-scroll'
    table.replaceWith(scroll)
    scroll.appendChild(table)
  }
  return host.innerHTML
}

function renderInlineMarkdown(text: string): string {
  const cleaned = text.trim().replace(/^#{1,6}\s+/, '')
  const renderer = createPassiveRenderer()
  const html = marked.parseInline(cleaned, { gfm: true, renderer }) as string
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } })
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to execCommand below when clipboard API is unavailable.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.left = '-10000px'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function BoardMarkdown({
  text,
  variant = 'block',
  className,
  cwd,
  onOpenFile
}: BoardMarkdownProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)

  const html = useMemo(() => {
    const source = text ?? ''
    if (!source) return ''
    if (variant === 'inline') return renderInlineMarkdown(source)
    if (variant === 'compact') return renderMarkdown(source, createPassiveRenderer())
    return wrapTables(renderMarkdownForDisplay(source))
  }, [text, variant])

  if (variant === 'inline') {
    return (
      <span
        className={className ? `sb-md-inline ${className}` : 'sb-md-inline'}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }

  if (variant === 'compact') {
    return (
      <div
        className={className ? `sb-md-compact ${className}` : 'sb-md-compact'}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }

  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    const target = event.target instanceof Element ? event.target : null
    const copyButton = target?.closest('button.agent-code-copy-btn')
    if (copyButton instanceof HTMLButtonElement) {
      event.preventDefault()
      event.stopPropagation()
      const block = copyButton.closest('.agent-code-block')
      const code = block?.querySelector('pre code')?.textContent ?? block?.querySelector('pre')?.textContent
      if (!code) return
      const previous = copyButton.textContent ?? '복사'
      void copyTextToClipboard(code).then((ok) => {
        if (!ok) return
        copyButton.textContent = '복사됨'
        copyButton.disabled = true
        window.setTimeout(() => {
          copyButton.textContent = previous
          copyButton.disabled = false
        }, 1200)
      })
      return
    }

    const link = target?.closest('a')
    if (!(link instanceof HTMLAnchorElement)) return
    event.preventDefault()
    event.stopPropagation()
    const href = link.getAttribute('href') ?? ''
    if (!href) return
    if (href.startsWith('#')) {
      try {
        const id = decodeURIComponent(href.slice(1))
        const anchor = Array.from(hostRef.current?.querySelectorAll('[id]') ?? []).find((el) => el.id === id)
        anchor?.scrollIntoView({ block: 'nearest' })
      } catch {
        // Ignore malformed fragment identifiers.
      }
      return
    }
    const localPath = resolveLocalLinkPath(href, cwd)
    if (localPath && onOpenFile) {
      onOpenFile(localPath)
      return
    }
    const url = href.startsWith('//') ? `https:${href}` : href
    if (/^(https?:|ftps?:|mailto:|tel:|sms:)/i.test(url)) {
      void window.lt?.app?.openExternal?.(url)
    }
  }

  const handleCopy = (event: ClipboardEvent<HTMLDivElement>): void => {
    const host = hostRef.current
    const selection = window.getSelection()
    if (!host || !selection || selection.isCollapsed) return
    if (!selectionIntersectsElement(selection, host)) return
    if (writeSelectionToClipboard(event.clipboardData, selection)) {
      event.preventDefault()
    }
  }

  return (
    <div
      ref={hostRef}
      className={className ? `md-body agent-md-body sb-md-block ${className}` : 'md-body agent-md-body sb-md-block'}
      onClick={handleClick}
      onCopy={handleCopy}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
