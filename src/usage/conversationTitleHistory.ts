import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CONVERSATION_ID_MAX } from './conversationId'
import {
  CHAT_INDEX_KEY,
  COMPOSER_INDEX_KEY,
  cleanConversationTitle,
  CONVERSATION_TITLE_MAX,
} from './conversationTitles'
import { fileExists, openStateDb, sqlValueToString } from './stateDb'

type Row = Record<string, unknown>
type Parent = { parent: string; alias: boolean }

export type ConversationTitleHistory = {
  titles: Map<string, string>
  parents: Map<string, Parent>
  projects: Map<string, string>
}

function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function json(value: unknown): unknown {
  const raw = sqlValueToString(value)
  if (raw === null) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'string' && parsed.trim().startsWith('{')) {
      return JSON.parse(parsed) as unknown
    }
    return parsed
  } catch {
    return undefined
  }
}

function id(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.trim()
  return clean !== '' && clean.length <= CONVERSATION_ID_MAX ? clean : undefined
}

function put(target: Map<string, string>, key: unknown, value: unknown): void {
  const k = id(key)
  if (k === undefined || target.has(k) || typeof value !== 'string') return
  const title = cleanConversationTitle(value)
  if (title !== undefined) target.set(k, title)
}

function title(value: Row): unknown {
  for (const key of ['name', 'title', 'chatTitle', 'displayName', 'conversationTitle', 'conversation_title']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return undefined
}

function rows(db: DatabaseSync, sql: string, ...args: string[]): Row[] {
  try {
    const statement = db.prepare(sql) as unknown as {
      all: (...values: string[]) => Row[]
    }
    return statement.all(...args)
  } catch {
    return []
  }
}

async function withDb<T>(path: string, action: (db: DatabaseSync) => T): Promise<T | undefined> {
  if (!(await fileExists(path))) return undefined
  const db = await openStateDb(path)
  if (db === null) return undefined
  try {
    return action(db)
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
}

async function directories(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > 1024 * 1024) return undefined
    return json(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

async function each<T>(items: readonly T[], action: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += 32) {
    await Promise.all(items.slice(i, i + 32).map(action))
  }
}

function collectMetadata(history: ConversationTitleHistory, value: unknown, fallback: unknown): void {
  if (!record(value)) return
  const key =
    id(value.composerId) ??
    id(value.bcId) ??
    id(value.conversationId) ??
    id(value.sessionId) ??
    id(value.agentId) ??
    id(value.tabId) ??
    id(fallback)
  if (key === undefined) return
  const name = title(value)
  put(history.titles, key, name)
  const alternate = id(fallback)
  if (alternate !== undefined) put(history.titles, alternate, name)

  const subagent = value.subagentInfo
  const parent =
    (record(subagent) ? id(subagent.parentComposerId) : undefined) ??
    id(value.parentComposerId)
  if (parent !== undefined && parent !== key && !history.parents.has(key)) {
    history.parents.set(key, { parent, alias: false })
  }
  const background = value.createdFromBackgroundAgent
  const cloud = record(background) ? id(background.bcId) : id(value.cloudAgentId)
  if (cloud !== undefined && cloud !== key) {
    if (!history.parents.has(key)) history.parents.set(key, { parent: cloud, alias: true })
    if (!history.parents.has(cloud)) history.parents.set(cloud, { parent: key, alias: true })
  }
}

function collectIndexes(history: ConversationTitleHistory, db: DatabaseSync): void {
  for (const row of rows(
    db,
    'SELECT key, value FROM ItemTable WHERE key IN (?, ?)',
    COMPOSER_INDEX_KEY,
    CHAT_INDEX_KEY,
  )) {
    const data = json(row.value)
    if (!record(data)) continue
    const list = row.key === COMPOSER_INDEX_KEY ? data.allComposers : data.tabs
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!record(item)) continue
      if (row.key === CHAT_INDEX_KEY) {
        const tabTitle =
          typeof item.chatTitle === 'string' && item.chatTitle.trim() !== ''
            ? item.chatTitle
            : item.title
        put(history.titles, item.tabId, tabTitle)
        continue
      }
      collectMetadata(history, item, undefined)
    }
  }
  for (const row of rows(db, 'SELECT composerId, value FROM composerHeaders')) {
    collectMetadata(history, json(row.value), row.composerId)
  }
}

function composerRows(db: DatabaseSync): Row[] {
  // Extract metadata in SQLite so conversation bodies never leave the database.
  const fields = {
    composerId: '$.composerId',
    name: '$.name',
    title: '$.title',
    chatTitle: '$.chatTitle',
    displayName: '$.displayName',
    parentComposerId: '$.subagentInfo.parentComposerId',
    cloudAgentId: '$.createdFromBackgroundAgent.bcId',
  }
  const select = Object.entries(fields)
    .map(
      ([name, path]) =>
        `CASE WHEN json_valid(CAST(value AS TEXT)) THEN CASE WHEN json_type(CAST(value AS TEXT), '${path}') = 'text' THEN json_extract(CAST(value AS TEXT), '${path}') END END AS ${name}`,
    )
    .join(', ')
  try {
    const statement = db.prepare(
      `SELECT key, ${select} FROM cursorDiskKV WHERE key >= ? AND key < ?`,
    ) as unknown as { all: (...values: string[]) => Row[] }
    return statement.all('composerData:', 'composerData;')
  } catch {
    return rows(
      db,
      'SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?',
      'composerData:',
      'composerData;',
    ).map((row) => {
      const value = json(row.value)
      return { key: row.key, ...(record(value) ? pickMetadata(value) : {}) }
    })
  }
}

function pickMetadata(value: Row): Row {
  const subagent = value.subagentInfo
  const background = value.createdFromBackgroundAgent
  return {
    composerId: value.composerId,
    name: title(value),
    parentComposerId: record(subagent) ? subagent.parentComposerId : value.parentComposerId,
    cloudAgentId: record(background) ? background.bcId : undefined,
  }
}

function collectComposerData(history: ConversationTitleHistory, db: DatabaseSync): void {
  for (const row of composerRows(db)) {
    if (typeof row.key !== 'string') continue
    collectMetadata(history, row, row.key.slice('composerData:'.length))
  }
}

function collectProjects(history: ConversationTitleHistory, db: DatabaseSync): void {
  for (const kind of ['cloud', 'local']) {
    const item = (key: string): unknown =>
      json(rows(db, 'SELECT value FROM ItemTable WHERE key = ?', key)[0]?.value)
    const projects = item(`glass.${kind}AgentProjects.v1`)
    const membership = item(`glass.${kind}AgentProjectMembership.v1`)
    if (!Array.isArray(projects) || !record(membership)) continue
    const names = new Map<string, string>()
    for (const project of projects) {
      if (record(project)) put(names, project.id, project.name)
    }
    for (const [conversation, project] of Object.entries(membership)) {
      if (typeof project === 'string') {
        put(history.projects, conversation, names.get(project))
      }
    }
  }
}

function collectTabs(history: ConversationTitleHistory, db: DatabaseSync): void {
  const tabs: Array<{ id: unknown; title: unknown; time: number }> = []
  for (const row of rows(
    db,
    'SELECT value FROM ItemTable WHERE key >= ? AND key < ?',
    'cursor/glass.tabs.',
    'cursor/glass.tabs/',
  )) {
    const state = json(row.value)
    if (!record(state)) continue
    for (const list of [state.stableTabs, state.workspaceTabs]) {
      if (!Array.isArray(list)) continue
      for (const tab of list) {
        if (!record(tab) || tab.kind !== 'agentChat' || !record(tab.props)) continue
        tabs.push({
          id: tab.props.agentId,
          title: tab.label,
          time: typeof tab.lastActiveTime === 'number' ? tab.lastActiveTime : 0,
        })
      }
    }
  }
  tabs.sort((a, b) => b.time - a.time)
  for (const tab of tabs) put(history.titles, tab.id, tab.title)
}

function collectSearch(history: ConversationTitleHistory, db: DatabaseSync): void {
  for (const row of rows(
    db,
    "SELECT id, title FROM conversations WHERE trim(title) <> '' ORDER BY updated_at DESC",
  )) {
    put(history.titles, row.id, row.title)
  }
}

export function emptyTitleHistory(): ConversationTitleHistory {
  return { titles: new Map(), parents: new Map(), projects: new Map() }
}

export async function readConversationTitleHistory(
  dbPath: string,
  homeDir: string | null,
): Promise<ConversationTitleHistory> {
  const history = emptyTitleHistory()
  await withDb(dbPath, (db) => {
    collectIndexes(history, db)
    collectComposerData(history, db)
    for (const row of rows(db, 'SELECT sessionId, value FROM remoteAgentHeaders ORDER BY updatedAtMs DESC')) {
      collectMetadata(history, json(row.value), row.sessionId)
    }
    for (const row of rows(
      db,
      'SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?',
      'bc-',
      'bc.',
    )) {
      if (typeof row.key !== 'string' || !row.key.endsWith(':cloudAgent:metadata')) continue
      collectMetadata(history, json(row.value), row.key.slice(0, -':cloudAgent:metadata'.length))
    }
    collectTabs(history, db)
    collectProjects(history, db)
  })

  const globalDir = dirname(dbPath)
  await withDb(join(globalDir, 'conversation-search.db'), (db) => collectSearch(history, db))

  if (basename(globalDir) === 'globalStorage') {
    const userDir = dirname(globalDir)
    const secondary: string[] = []
    for (const workspace of await directories(join(userDir, 'workspaceStorage'))) {
      secondary.push(join(userDir, 'workspaceStorage', workspace, 'state.vscdb'))
    }
    for (const profile of await directories(join(userDir, 'profiles'))) {
      secondary.push(join(userDir, 'profiles', profile, 'globalStorage', 'state.vscdb'))
    }
    secondary.push(
      join(globalDir, 'anysphere.cursor-agent-host', 'data.sqlite'),
      dbPath + '.backup',
    )
    // Keep deterministic precedence while opening independent databases in parallel.
    const collected = new Map<string, ConversationTitleHistory>()
    await each(secondary, async (path) => {
      await withDb(path, (db) => {
        const local = emptyTitleHistory()
        collectIndexes(local, db)
        if (basename(dirname(dirname(path))) !== 'workspaceStorage') {
          collectComposerData(local, db)
        }
        collectTabs(local, db)
        collectProjects(local, db)
        collected.set(path, local)
      })
    })
    for (const path of secondary) {
      const local = collected.get(path)
      if (local !== undefined) mergeHistory(history, local)
    }
  }

  if (homeDir === null || homeDir === '') return history

  await withDb(join(homeDir, '.cursor', 'ai-tracking', 'ai-code-tracking.db'), (db) => {
    for (const row of rows(db, 'SELECT conversationId, title FROM conversation_summaries')) {
      put(history.titles, row.conversationId, row.title)
    }
  })

  for (const daemon of [
    join(homeDir, '.cursor', 'agent-host-daemon'),
    join(homeDir, '.grok', 'agent-host-daemon'),
  ]) {
    const root = join(daemon, 'sessions')
    const sessions = await directories(root)
    const found = new Map<string, unknown>()
    await each(sessions, async (session) => {
      found.set(session, await readJsonFile(join(root, session, 'meta.json')))
    })
    for (const session of sessions) collectMetadata(history, found.get(session), session)
    await withDb(join(daemon, 'data.sqlite'), (db) => {
      collectIndexes(history, db)
      collectComposerData(history, db)
    })
  }

  for (const root of [
    join(homeDir, '.cursor', 'chats'),
    join(homeDir, '.config', 'cursor', 'chats'),
  ]) {
    const chats: Array<{ id: string; path: string }> = []
    for (const workspace of await directories(root)) {
      for (const chat of await directories(join(root, workspace))) {
        chats.push({ id: chat, path: join(root, workspace, chat) })
      }
    }
    const found = new Map<string, unknown>()
    await each(chats, async (chat) => {
      const metadata = await readJsonFile(join(chat.path, 'meta.json'))
      const stored = await withDb(join(chat.path, 'store.db'), (db) => {
        const raw = sqlValueToString(
          rows(db, 'SELECT value FROM meta WHERE key = ?', '0')[0]?.value,
        )
        if (raw === null) return undefined
        const direct = json(raw)
        if (record(direct)) return direct
        if (!/^(?:[0-9a-f]{2})+$/i.test(raw)) return undefined
        return json(Buffer.from(raw, 'hex').toString('utf8'))
      })
      found.set(chat.path, [stored, metadata])
    })
    for (const chat of chats) {
      const values = found.get(chat.path)
      if (!Array.isArray(values)) continue
      for (const value of values) {
        if (record(value)) {
          put(history.titles, chat.id, title(value))
          collectMetadata(history, value, chat.id)
        }
      }
    }
  }
  return history
}

function mergeHistory(target: ConversationTitleHistory, source: ConversationTitleHistory): void {
  for (const [key, value] of source.titles) put(target.titles, key, value)
  for (const [key, value] of source.parents) {
    if (!target.parents.has(key)) target.parents.set(key, value)
  }
  for (const [key, value] of source.projects) put(target.projects, key, value)
}

export function titleHistoryHome(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string {
  const home = platform === 'win32' ? env.USERPROFILE ?? env.HOME : env.HOME ?? env.USERPROFILE
  return home ?? homedir()
}

export function shortTitleId(conversation: string): string {
  return conversation.replace(/^bc-/, '').slice(0, 8)
}

export function relatedTitle(prefix: string, suffix: string): string {
  const separator = ' · '
  return `${prefix.slice(0, Math.max(0, CONVERSATION_TITLE_MAX - separator.length - suffix.length)).trimEnd()}${separator}${suffix}`.slice(
    0,
    CONVERSATION_TITLE_MAX,
  )
}

/** Resolve linked conversations using actual titles before deriving labels. */
export function applyHistoryRelationships(
  titles: Map<string, string>,
  history: ConversationTitleHistory,
  derive: boolean,
): void {
  for (const [key, link] of history.parents) {
    if (titles.has(key)) continue
    const seen = new Set([key])
    let current: Parent | undefined = link
    while (current !== undefined && !seen.has(current.parent)) {
      seen.add(current.parent)
      const parentTitle = titles.get(current.parent)
      if (parentTitle !== undefined) {
        if (link.alias && current.alias) {
          put(titles, key, parentTitle)
        } else if (derive) {
          put(titles, key, relatedTitle(parentTitle, `Subagent ${shortTitleId(key)}`))
        }
        break
      }
      if (!current.alias && !derive) break
      current = history.parents.get(current.parent)
    }
  }
}

export function applyProjectTitleFallbacks(
  titles: Map<string, string>,
  history: ConversationTitleHistory | undefined,
): Map<string, string> {
  if (history === undefined) return titles
  const out = new Map(titles)
  for (const [key, project] of history.projects) {
    put(out, key, relatedTitle(project, `#${shortTitleId(key)}`))
  }
  return out
}
