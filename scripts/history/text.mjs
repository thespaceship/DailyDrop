// HTML → readable text for the history scripts (same approach as the app's
// lib/htmlText.ts): keeps paragraph and list breaks, drops scripts, styles
// and hidden preview text.
import { parseHTML } from 'linkedom'

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'HEAD', 'TEMPLATE', 'SVG', 'IFRAME', 'OBJECT'])
const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'NAV', 'BLOCKQUOTE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'TR', 'PRE', 'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'HR', 'CENTER'])

export function htmlToTextLite(html) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const out = []
  const walk = node => {
    if (node.nodeType === 3) return void out.push((node.textContent || '').replace(/\s+/g, ' '))
    if (node.nodeType !== 1) return
    const tag = node.nodeName.toUpperCase()
    if (SKIP.has(tag)) return
    if (/display\s*:\s*none/i.test(node.getAttribute?.('style') || '')) return
    if (tag === 'BR') return void out.push('\n')
    const block = BLOCK.has(tag)
    if (block) out.push('\n')
    if (tag === 'LI') out.push('- ')
    if (tag === 'TD' || tag === 'TH') out.push(' ')
    for (const c of node.childNodes) walk(c)
    if (block) out.push('\n')
  }
  walk(document.body)
  return out.join('').replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}
