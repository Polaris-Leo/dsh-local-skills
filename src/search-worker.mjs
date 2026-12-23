import { alignedText } from './diff.mjs'
import { buildMatchIndex } from './search.mjs'

self.onmessage = ({ data: { left, right, groups, search } }) => {
  try {
    const plan = alignedText(left, right, groups)
    const index = buildMatchIndex(plan, search.query, search.scope, search)
    self.postMessage(index, index.error ? [] : [index.first.buffer, index.spans.buffer])
  } catch {
    self.postMessage({ error: '正则搜索失败，请简化表达式' })
  }
}
