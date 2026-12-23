import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse as parsePath, resolve } from 'node:path'
import { parse } from 'yaml'

export class Notice extends Error {}
export function check(ok, message) {
  if (!ok) throw new Notice(message)
}
export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const validName = (name) =>
  typeof name === 'string' && name.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
export const ignored = new Set(['.git', '.hg', '.svn', 'node_modules'])
const MB = 1024 * 1024
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const safePath = (p) =>
  typeof p === 'string' && p.length <= 4096 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(p)

function flag(data, key, fallback) {
  if (!Object.hasOwn(data, key)) return fallback
  const val = data[key]
  if (['boolean', 'string', 'number'].includes(typeof val)) {
    if (/^(true|yes|1|on)$/i.test(val)) return true
    if (/^(false|no|0|off)$/i.test(val)) return false
  }
  throw new Notice('调用权限格式无效')
}

export function parseSkill(raw) {
  const match = raw.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  check(match && match[1].length <= 65536, '缺少 YAML 头或头部过长')
  let data
  try {
    data = parse(match[1], { maxAliasCount: 0, logLevel: 'error' })
  } catch {
    throw new Notice('YAML 头无效')
  }
  const name = typeof data?.name === 'string' && data.name.trim()
  const description = typeof data?.description === 'string' && data.description.trim()
  check(validName(name), '名称需为小写英文、数字和单短横线')
  check(description && description.length <= 4096, '描述缺失或过长')
  check(
    !['modelInvocable', 'userInvocable', 'disableModelInvocation'].some((k) => Object.hasOwn(data, k)),
    '调用权限字段不兼容',
  )
  const invocation = {
    modelInvocable: !flag(data, 'disable-model-invocation', false),
    userInvocable: flag(data, 'user-invocable', true),
  }
  const content = raw.slice(match[0].length).trim()
  check(content, '正文为空')
  return {
    name,
    description,
    invocation,
    content,
    ...(typeof data.whenToUse === 'string' ? { whenToUse: data.whenToUse } : {}),
    ...(data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? { metadata: data.metadata }
      : {}),
  }
}

// Never follow a discovered link. An explicit root may itself be a link,
// but only its resolved directory is eligible for approval.
async function entries(path, budget) {
  check(safePath(path) && (await realpath(path)) === path, '目录路径已改变或无效')
  const list = []
  for await (const e of await opendir(path)) {
    budget.signal?.throwIfAborted()
    check(--budget.left >= 0, '超过扫描条目上限，请缩小目录范围')
    if (!ignored.has(e.name)) list.push(e)
  }
  return list.sort((a, b) => order(a.name, b.name))
}

async function read(path, limit, budget) {
  check(safePath(path) && (await realpath(path)) === path, '路径发生变化或包含链接')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    check(stat.isFile() && stat.size <= limit && stat.size <= budget.bytes, '文件非普通文件或超出读取上限')
    const bytes = Buffer.alloc(stat.size + 1)
    let pos = 0
    while (pos < bytes.length) {
      budget.signal?.throwIfAborted()
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos)
      if (!bytesRead) break
      pos += bytesRead
    }
    check(pos === stat.size && (await realpath(path)) === path, '文件读取期间已变化')
    budget.bytes -= pos
    return { bytes: bytes.subarray(0, pos), mode: stat.mode & 0o111 }
  } finally {
    await file.close()
  }
}

// Include relative paths and executable bits. Identical Markdown alone
// cannot establish equivalence when scripts or references differ.
export async function inspect(dir, signal, total = { bytes: 512 * MB }, capture) {
  const budget = { left: 4096, signal }
  const manifest = []
  let parsed
  const start = total.bytes
  async function visit(path, base, depth) {
    check(depth <= 64, '技能目录过深')
    const list = await entries(path, budget)
    if (!depth) {
      const skill = list.find((e) => e.name === 'SKILL.md')
      check(skill?.isFile(), '缺少普通文件 SKILL.md')
      list.splice(list.indexOf(skill), 1)
      list.unshift(skill)
    }
    for (const e of list) {
      const p = join(path, e.name),
        rel = base + e.name
      if (e.isDirectory()) {
        manifest.push([rel + '/'])
        await visit(p, rel + '/', depth + 1)
        continue
      }
      check(e.isFile(), '技能含链接或特殊文件，已跳过')
      const { bytes, mode } = await read(
        p,
        Math.min(rel === 'SKILL.md' ? MB : 32 * MB, 64 * MB - start + total.bytes),
        total,
      )
      if (rel === 'SKILL.md') parsed = parseSkill(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      manifest.push([rel, mode, createHash('sha256').update(bytes).digest('hex')])
      // Match only names encountered in this traversal. Never open a path
      // supplied by a comparison request or re-read a file after hashing.
      if (capture?.path === rel) capture.file = { bytes, mode }
    }
  }
  await visit(dir, '', 0)
  if (capture) capture.manifest = manifest
  return { ...parsed, hash: digest(manifest) }
}

function reason(e) {
  if (e instanceof Notice) return e.message
  if (e.code === 'ENOENT') return '路径不存在或已移动'
  if (['EACCES', 'EPERM'].includes(e.code)) return '目录或文件无读取权限'
  return '读取失败，请检查文件格式、链接与路径'
}

async function resolveRoot(value) {
  check(safePath(value), '目录路径无效')
  const path = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value
  check(isAbsolute(path), '请使用绝对路径或以 ~/ 开头的目录')
  const root = await realpath(resolve(path))
  check(safePath(root) && root !== parsePath(root).root && root !== homedir(), '请选择更具体的目录')
  return root
}

// Resolve a picker result without walking or approving the directory.
export async function directoryPath(value) {
  try {
    const root = await resolveRoot(value)
    const dir = await opendir(root)
    await dir.close()
    return root
  } catch (e) {
    throw new Notice(e.code === 'ENOTDIR' ? '请选择文件夹。' : reason(e))
  }
}

export async function scan(input, signal, boundaries = [], { live = false, onSkill } = {}) {
  check(Array.isArray(input) && input.length <= 32, '最多支持 32 个目录')
  const roots = new Set(),
    issues = [],
    seen = new Set(),
    groups = new Map()
  const budget = { left: 250000, signal },
    total = { bytes: 512 * MB }
  let count = 0,
    skipped = 0,
    links = 0
  const warn = (path, message) => {
    if (issues.length < 100) issues.push(path + ' · ' + message)
    else skipped++
  }
  for (const value of input) {
    let root
    try {
      root = await resolveRoot(value)
      if (live) check(root === value, '目录已指向其他位置，已暂停同步')
    } catch (e) {
      if (!live && e instanceof Notice) throw e
      warn(value, reason(e))
      continue
    }
    roots.add(root)
  }
  async function visit(dir, depth) {
    signal?.throwIfAborted()
    if (seen.has(dir) || (depth > 0 && boundaries.includes(dir))) return
    if (depth > 64) return warn(dir, '超过 64 层，已跳过')
    let list
    try {
      list = await entries(dir, budget)
    } catch (e) {
      signal?.throwIfAborted()
      if (budget.left < 0) throw new Notice(dir + ' · ' + reason(e))
      return warn(dir, reason(e))
    }
    seen.add(dir)
    if (list.some((e) => e.name === 'SKILL.md')) {
      check(++count <= 2000, '超过 2000 份技能，请缩小范围')
      onSkill?.(dir)
      try {
        const { name, description, invocation, hash, whenToUse } = await inspect(dir, signal, total)
        const group = groups.get(hash) ?? { name, description, invocation, hash, whenToUse, paths: [] }
        group.paths.push(dir)
        groups.set(hash, group)
      } catch (e) {
        signal?.throwIfAborted()
        warn(dir, reason(e))
      }
    }
    for (const e of list) {
      if (e.isDirectory()) await visit(join(dir, e.name), depth + 1)
      else if (e.isSymbolicLink() && ++links <= 5)
        warn(join(dir, e.name), '跳过符号链接，如需使用请单独添加目标目录')
    }
  }
  for (const root of [...roots].sort()) {
    await visit(root, 0)
    if (!seen.has(root)) roots.delete(root)
  }
  check(live || !input.length || roots.size, issues[0] ?? '没有可读的目录')
  if (links > 5) issues.push('共跳过 ' + links + ' 个符号链接，仅列出前 5 个')
  if (skipped) issues.push('另外还有 ' + skipped + ' 条提示未显示')
  const items = [...groups.values()].map((row) => ({ ...row, paths: row.paths.sort(), key: row.hash }))
  items.sort((a, b) => order(a.name, b.name) || order(a.hash, b.hash))
  return { roots: [...roots].sort(), items, issues }
}
