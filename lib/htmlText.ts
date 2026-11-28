import { parseHTML } from 'linkedom'

// SERVER-ONLY. Turns newsletter / article HTML into readable plain text,
// keeping paragraph and list breaks so Claude can follow the structure.

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'HEAD', 'TEMPLATE', 'SVG', 'IFRAME', 'OBJECT'])
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'NAV', 'BLOCKQUOTE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'TR', 'PRE', 'FIGURE',
  'FIGCAPTION', 'DL', 'DT', 'DD', 'HR', 'CENTER',
])

interface DomNode {
  nodeType: number
  nodeName: string
  textContent: string | null
  childNodes: ArrayLike<DomNode>
  getAttribute?: (name: string) => string | null
}

export function htmlToText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const out: string[] = []

  function walk(node: DomNode) {
    if (node.nodeType === 3) {
      out.push((node.textContent || '').replace(/\s+/g, ' '))
      return
    }
    if (node.nodeType !== 1) return
    const tag = node.nodeName.toUpperCase()
    if (SKIP_TAGS.has(tag)) return
    // Hidden preheader text in newsletters ("display:none") is noise.
    const style = node.getAttribute?.('style') || ''
    if (/display\s*:\s*none/i.test(style)) return
    if (tag === 'BR') {
      out.push('\n')
      return
    }
    const isBlock = BLOCK_TAGS.has(tag)
    if (isBlock) out.push('\n')
    if (tag === 'LI') out.push('- ')
    if (tag === 'TD' || tag === 'TH') out.push(' ')
    for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i])
    if (isBlock) out.push('\n')
  }

  walk(document.body as unknown as DomNode)
  return out
    .join('')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
