import { check } from './discovery.js'

function describe(file) {
  if (!file) return null
  const { bytes, mode } = file
  const info = { size: bytes.length, mode }
  if (bytes.length > 1024 * 1024) return { ...info, reason: '文件超过 1 MiB' }
  try {
    // Preserve BOM and line endings. The Markdown parser normally drops both
    // the header and surrounding whitespace from the invocation body.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return { ...info, text }
  } catch {
    // Non-UTF-8 resources are still part of the version fingerprint.
  }
  return { ...info, reason: '二进制或非 UTF-8 文件' }
}

export function compareFiles(left, right) {
  const index = ({ manifest }) => new Map(manifest.map((entry) => [entry[0], entry]))
  const a = index(left),
    b = index(right)
  const files = []
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const before = a.get(path),
      after = b.get(path)
    if (before && after && before[1] === after[1] && before[2] === after[2]) continue
    files.push({ path, kind: !before ? 'added' : !after ? 'removed' : 'modified' })
  }
  files.sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path < b.path ? -1 : 1))
  check(left.path === 'SKILL.md' || files.some((f) => f.path === left.path), '只能查看版本中有差异的文件。')
  return { files, left: describe(left.file), right: describe(right.file) }
}
