import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { assertCursorHost, FETCH_TIMEOUT_MS } from './api'
import { CONVERSATION_ID_MAX } from './conversationId'
import { cleanConversationTitle, CONVERSATION_TITLE_MAX } from './conversationTitles'
import { sqlValueToString } from './stateDb'

export const CLOUD_AGENTS_URL = 'https://cursor.com/api/background-composer/list'
export const CLOUD_TITLES_STATE_KEY = 'cursorCost.cloudConversationTitles'

export type AgentConversation = {
  id: string
  name?: string
  parentId?: string
  rootId?: string
  isProject?: boolean
  project?: string
  local?: boolean
  aliases?: string[]
}

export type AgentConversations = Map<string, AgentConversation>

type RecordValue = Record<string, unknown>

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function idOf(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const id = value.trim()
  return id !== '' && id.length <= CONVERSATION_ID_MAX ? id : undefined
}

function titleOf(value: unknown): string | undefined {
  return typeof value === 'string' ? cleanConversationTitle(value) : undefined
}

function json(value: unknown): unknown {
  const raw = sqlValueToString(value)
  if (raw === null) {
    return undefined
  }
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

function pick(record: RecordValue, camel: string, snake: string): unknown {
  return record[camel] ?? record[snake]
}

export function mergeAgent(target: AgentConversations, incoming: AgentConversation): void {
  const previous = target.get(incoming.id)
  const next: AgentConversation = { ...previous, id: incoming.id }
  if (incoming.name !== undefined) next.name = incoming.name
  if (incoming.parentId !== undefined && incoming.parentId !== incoming.id) {
    next.parentId = incoming.parentId
  }
  if (incoming.rootId !== undefined) next.rootId = incoming.rootId
  if (incoming.isProject !== undefined) next.isProject = incoming.isProject
  if (incoming.project !== undefined) next.project = incoming.project
  if (incoming.local !== undefined) next.local = incoming.local
  if (incoming.aliases !== undefined) next.aliases = incoming.aliases
  target.set(incoming.id, next)
}

/** Keep only identifiers, titles, and relationships. */
export function parseAgentConversation(value: unknown): AgentConversation | null {
  if (!isRecord(value)) {
    return null
  }
  const id = idOf(pick(value, 'bcId', 'bc_id'))
  if (id === undefined) {
    return null
  }
  const out: AgentConversation = { id }
  const name = titleOf(value.name) ?? titleOf(value.title)
  if (name !== undefined) out.name = name
  const aliases = [
    idOf(pick(value, 'agentSessionId', 'agent_session_id')),
    idOf(pick(value, 'conversationId', 'conversation_id')),
  ].filter((alias): alias is string => alias !== undefined && alias !== id)
  if (aliases.length > 0) out.aliases = [...new Set(aliases)]
  const parent = pick(value, 'cloudSubagentParent', 'cloud_subagent_parent')
  const parentId =
    (isRecord(parent) ? idOf(pick(parent, 'parentAgentId', 'parent_agent_id')) : undefined) ??
    idOf(pick(value, 'managerAgentId', 'manager_agent_id'))
  if (parentId !== undefined && parentId !== id) out.parentId = parentId
  const rootId = idOf(pick(value, 'sharedProjectRootBcId', 'shared_project_root_bc_id'))
  if (rootId !== undefined) out.rootId = rootId
  if (
    isRecord(pick(value, 'projectMetadata', 'project_metadata')) ||
    pick(value, 'startedAsNewProject', 'started_as_new_project') === true
  ) {
    out.isProject = true
  }
  const repo = pick(value, 'repoUrl', 'repo_url')
  if (typeof repo === 'string' && repo.trim() !== '') {
    const project = repo
      .trim()
      .replace(/\/+$/, '')
      .split('/')
      .pop()
      ?.replace(/\.git$/, '')
    const clean = titleOf(project)
    if (clean !== undefined) out.project = clean
  }
  return out
}

type ProtoField = { no: number; bytes?: Uint8Array }

function protoFields(data: Uint8Array): ProtoField[] {
  const out: ProtoField[] = []
  let offset = 0
  const varint = (): number => {
    let value = 0
    let multiplier = 1
    for (let i = 0; i < 10; i += 1) {
      const byte = data[offset]
      if (byte === undefined) throw new Error('Truncated protobuf')
      offset += 1
      value += (byte & 127) * multiplier
      if ((byte & 128) === 0) return value
      multiplier *= 128
    }
    throw new Error('Invalid protobuf')
  }
  while (offset < data.length) {
    const tag = varint()
    const no = Math.floor(tag / 8)
    const wire = tag % 8
    if (no === 0) throw new Error('Invalid protobuf')
    if (wire === 0) {
      varint()
      continue
    }
    let length: number
    if (wire === 2) length = varint()
    else if (wire === 1) length = 8
    else if (wire === 5) length = 4
    else throw new Error('Invalid protobuf')
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) {
      throw new Error('Truncated protobuf')
    }
    if (wire === 2) out.push({ no, bytes: data.subarray(offset, offset + length) })
    offset += length
  }
  return out
}

function field(fields: ProtoField[], no: number): Uint8Array | undefined {
  return fields.find((item) => item.no === no)?.bytes
}

function text(fields: ProtoField[], no: number): string | undefined {
  const bytes = field(fields, no)
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes)
}

/** BackgroundComposerCachedDetailsProto: read composer metadata only. */
export function parseCachedCloudConversation(key: string, value: unknown): AgentConversation | null {
  if (!(value instanceof Uint8Array)) {
    return null
  }
  try {
    const detailed = field(protoFields(value), 3)
    if (detailed === undefined) return null
    const details = protoFields(detailed)
    const composer = field(details, 1)
    if (composer === undefined) return null
    const fields = protoFields(composer)
    const id = idOf(text(fields, 1)) ?? idOf(key.slice('bcCachedDetails:'.length))
    if (id === undefined) return null
    const parent = field(fields, 61) ?? field(details, 29)
    const project = field(fields, 72)
    return parseAgentConversation({
      bcId: id,
      name: text(fields, 5),
      repoUrl: text(fields, 8),
      cloudSubagentParent: parent === undefined ? undefined : { parentAgentId: text(protoFields(parent), 1) },
      managerAgentId: text(fields, 69),
      sharedProjectRootBcId: text(fields, 81),
      projectMetadata: project === undefined ? undefined : {},
    })
  } catch {
    return null
  }
}

function add(target: AgentConversations, value: AgentConversation | null): void {
  if (value !== null) mergeAgent(target, value)
}

function rangeRows(
  db: DatabaseSync,
  table: 'ItemTable' | 'cursorDiskKV',
  start: string,
  end: string,
): Array<{ key?: unknown; value?: unknown }> {
  const sql =
    table === 'ItemTable'
      ? 'SELECT key, value FROM ItemTable WHERE key >= ? AND key < ?'
      : 'SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?'
  const statement = db.prepare(sql) as unknown as {
    all: (start: string, end: string) => Array<{ key?: unknown; value?: unknown }>
  }
  return statement.all(start, end)
}

function attempt(action: () => void): void {
  try {
    action()
  } catch {
    // Each metadata source is optional across Cursor versions.
  }
}

export function readLocalAgentConversations(
  db: DatabaseSync,
  headers: readonly { composerId?: unknown; value?: unknown }[],
): AgentConversations {
  const out: AgentConversations = new Map()
  const item = (key: string): unknown => json(db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key)?.value)

  for (const row of headers) {
    const header = json(row.value)
    if (!isRecord(header)) continue
    const id = idOf(header.composerId) ?? idOf(row.composerId)
    if (id === undefined) continue
    const subagent = header.subagentInfo
    const parentId = isRecord(subagent) ? idOf(subagent.parentComposerId) : undefined
    const isProject = header.isProject === true
    if (parentId === undefined && !isProject) continue
    const entry: AgentConversation = { id, local: !id.startsWith('bc-') }
    const name = titleOf(header.name)
    if (name !== undefined) entry.name = name
    if (parentId !== undefined) entry.parentId = parentId
    if (isProject) entry.isProject = true
    if (isRecord(subagent)) {
      const root = idOf(subagent.rootParentConversationId)
      if (root !== undefined && root !== id) entry.rootId = root
    }
    mergeAgent(out, entry)
  }

  attempt(() => {
    const projects = item('glass.cloudAgentProjects.v1')
    if (!Array.isArray(projects)) return
    const membership = item('glass.cloudAgentProjectMembership.v1')
    for (const project of projects) {
      if (!isRecord(project)) continue
      const workspace = project.workspace
      const uri = isRecord(workspace) ? workspace.uri : undefined
      const authority = isRecord(uri) ? uri.authority : undefined
      const prefix = 'background-composer+'
      if (typeof authority !== 'string' || !authority.startsWith(prefix)) continue
      const id = idOf(authority.slice(prefix.length))
      if (id === undefined) continue
      const entry: AgentConversation = { id, isProject: true }
      const name = titleOf(project.name)
      if (name !== undefined) entry.name = name
      mergeAgent(out, entry)
      if (!isRecord(membership) || typeof project.id !== 'string') continue
      for (const [member, projectId] of Object.entries(membership)) {
        const memberId = idOf(member)
        if (projectId !== project.id || memberId === undefined || memberId === id) continue
        mergeAgent(out, { id: memberId, rootId: id })
      }
    }
  })

  attempt(() => {
    const rows = rangeRows(db, 'cursorDiskKV', 'bcCachedDetails:', 'bcCachedDetails;')
    for (const row of rows) {
      if (typeof row.key === 'string') {
        add(out, parseCachedCloudConversation(row.key, row.value))
      }
    }
  })

  attempt(() => {
    const rows = rangeRows(db, 'ItemTable', 'cursor/glass.tabs.', 'cursor/glass.tabs/')
    const tabs: { id: string; name: string; time: number }[] = []
    for (const row of rows) {
      const state = json(row.value)
      if (!isRecord(state)) continue
      for (const list of [state.stableTabs, state.workspaceTabs]) {
        if (!Array.isArray(list)) continue
        for (const tab of list) {
          if (!isRecord(tab) || tab.kind !== 'agentChat' || !isRecord(tab.props)) continue
          const id = idOf(tab.props.agentId)
          const name = titleOf(tab.label)
          if (id === undefined || name === undefined) continue
          tabs.push({
            id,
            name,
            time: typeof tab.lastActiveTime === 'number' ? tab.lastActiveTime : 0,
          })
        }
      }
    }
    tabs.sort((a, b) => a.time - b.time)
    for (const tab of tabs) {
      const entry: AgentConversation = { id: tab.id, name: tab.name }
      if (!tab.id.startsWith('bc-')) entry.local = true
      mergeAgent(out, entry)
    }
  })

  attempt(() => {
    const snapshot = item('cursor/glass.lastActiveProjectSnapshot')
    if (!isRecord(snapshot) || !isRecord(snapshot.project)) return
    const id = idOf(snapshot.project.id)
    const name = titleOf(snapshot.project.name)
    if (id === undefined || name === undefined) return
    mergeAgent(out, { id, name, isProject: true })
  })

  return out
}

function combinedTitle(prefix: string, suffix: string): string {
  const separator = ' · '
  const available = CONVERSATION_TITLE_MAX - separator.length - suffix.length
  if (available <= 0) {
    return suffix.slice(0, CONVERSATION_TITLE_MAX)
  }
  return `${prefix.slice(0, available).trimEnd()}${separator}${suffix}`
}

export function resolveAgentTitles(
  localTitles: ReadonlyMap<string, string>,
  localProjects: ReadonlyMap<string, string>,
  localAgents: AgentConversations | undefined,
  remoteAgents: AgentConversations = new Map(),
): { titles: Map<string, string>; projects: Map<string, string> } {
  const agents: AgentConversations = new Map()
  for (const source of [localAgents ?? new Map<string, AgentConversation>(), remoteAgents]) {
    for (const entry of source.values()) mergeAgent(agents, entry)
  }
  const titles = new Map(localTitles)
  const projects = new Map(localProjects)

  const nameOf = (id: string): string | undefined => {
    const agent = agents.get(id)
    if (agent?.local === true) return localTitles.get(id) ?? agent.name
    return agent?.name ?? localTitles.get(id)
  }

  for (const [id, agent] of agents) {
    const own = nameOf(id)
    let project: string | undefined
    let parentName: string | undefined
    const seen = new Set<string>([id])
    const queue = [agent.parentId, agent.rootId]
    while (queue.length > 0) {
      const parentId = queue.shift()
      if (parentId === undefined || seen.has(parentId)) continue
      seen.add(parentId)
      const parent = agents.get(parentId)
      const name = nameOf(parentId)
      parentName ??= name
      if (parent?.isProject === true && name !== undefined) {
        project = name
        break
      }
      if (parent !== undefined) queue.push(parent.parentId, parent.rootId)
    }

    if (agent.local === true) {
      if (!titles.has(id)) {
        const parent = project ?? parentName
        if (own !== undefined) titles.set(id, own)
        else if (parent !== undefined) {
          titles.set(id, combinedTitle(parent, `Subagent ${id.slice(0, 8)}`))
        }
      }
      continue
    }

    if (agent.isProject === true && own !== undefined) {
      titles.set(id, combinedTitle(own, 'Coordinator'))
      projects.set(id, own)
      continue
    }

    const parent = project ?? parentName
    if (parent !== undefined) {
      const child = own ?? `Subagent ${id.replace(/^bc-/, '').slice(0, 8)}`
      titles.set(id, own === parent ? own : combinedTitle(parent, child))
    } else if (own !== undefined) {
      titles.set(id, own)
    }
    const projectName = project ?? agent.project
    if (projectName !== undefined) projects.set(id, projectName)
  }
  for (const [id, agent] of agents) {
    for (const alias of agent.aliases ?? []) {
      const name = titles.get(id)
      if (name !== undefined && !titles.has(alias)) titles.set(alias, name)
      const project = projects.get(id)
      if (project !== undefined && !projects.has(alias)) projects.set(alias, project)
    }
  }
  return { titles, projects }
}

export type TitleCacheStorage = {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): Thenable<void>
}

const CACHE_TTL_MS = 2 * 60_000
const RETRY_MS = 30_000
const PAGE_SIZE = 200
const MAX_PAGES = 20
const MAX_DIRECT_LOOKUPS = 10
const MAX_CACHED_AGENTS = 5000

function accountOf(cookie: string): string {
  const value = cookie.startsWith('WorkosCursorSessionToken=')
    ? cookie.slice('WorkosCursorSessionToken='.length)
    : cookie
  const separator = value.lastIndexOf('::')
  const account = separator >= 0 ? value.slice(0, separator) : value
  return createHash('sha256').update(account).digest('hex')
}

function storedAgent(value: unknown): AgentConversation | null {
  if (!isRecord(value)) return null
  const id = idOf(value.id)
  if (id === undefined) return null
  const out: AgentConversation = { id }
  const name = titleOf(value.name)
  const parentId = idOf(value.parentId)
  const rootId = idOf(value.rootId)
  const project = titleOf(value.project)
  if (name !== undefined) out.name = name
  if (parentId !== undefined) out.parentId = parentId
  if (rootId !== undefined) out.rootId = rootId
  if (project !== undefined) out.project = project
  if (typeof value.isProject === 'boolean') out.isProject = value.isProject
  if (Array.isArray(value.aliases)) {
    const aliases = value.aliases.map(idOf).filter((id): id is string => id !== undefined)
    if (aliases.length > 0) out.aliases = aliases
  }
  return out
}

export class CloudConversationTitles {
  private account: string | null = null
  private agents: AgentConversations = new Map()
  private lastAttempt = 0
  private lastSuccess = 0
  private flight: Promise<void> | null = null
  private controller: AbortController | null = null
  private disposed = false
  private checked = new Set<string>()

  constructor(
    private readonly storage?: TitleCacheStorage,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private selectAccount(cookie: string | null): void {
    const account = cookie === null ? null : accountOf(cookie)
    if (account === this.account) return
    this.controller?.abort()
    this.controller = null
    this.flight = null
    this.account = account
    this.agents = new Map()
    this.lastAttempt = 0
    this.lastSuccess = 0
    this.checked.clear()
    if (account === null) return
    try {
      const saved = this.storage?.get<unknown>(CLOUD_TITLES_STATE_KEY)
      if (!isRecord(saved) || saved.account !== account || !Array.isArray(saved.entries)) {
        return
      }
      for (const value of saved.entries.slice(-MAX_CACHED_AGENTS)) {
        add(this.agents, storedAgent(value))
      }
    } catch {
      // A missing or unreadable cache falls back to Cursor's API.
    }
  }

  current(cookie: string | null): AgentConversations {
    this.selectAccount(cookie)
    return this.agents
  }

  refresh(
    cookie: string,
    conversationIds: readonly string[],
    onChange: () => void,
    unresolvedIds: readonly string[] = [],
  ): void {
    this.selectAccount(cookie)
    if (this.disposed || this.flight !== null) return
    const now = Date.now()
    const cloudIds = [...new Set(conversationIds.filter((id) => id.startsWith('bc-')))]
    if (cloudIds.length === 0 && this.agents.size === 0 && unresolvedIds.length === 0) return
    const missing =
      cloudIds.some((id) => !this.agents.get(id)?.name) ||
      unresolvedIds.some((id) => !this.checked.has(id))
    const expired = now - this.lastSuccess >= CACHE_TTL_MS
    if (!expired && !missing) return
    if (this.lastAttempt !== 0 && now - this.lastAttempt < RETRY_MS) return
    // Missing deleted agents should not cause a request on every panel paint.
    if (!expired && missing && now - this.lastAttempt < CACHE_TTL_MS) {
      const newlyMissing =
        cloudIds.some((id) => !this.checked.has(id) && !this.agents.get(id)?.name) ||
        unresolvedIds.some((id) => !this.checked.has(id))
      if (!newlyMissing) return
    }
    this.lastAttempt = now
    for (const id of [...cloudIds, ...unresolvedIds]) this.checked.add(id)
    const account = this.account
    const controller = new AbortController()
    this.controller = controller
    const snapshot = (): string => JSON.stringify([...this.agents].sort(([a], [b]) => a.localeCompare(b)))
    const before = snapshot()
    const flight = this.load(cookie, cloudIds, controller.signal)
      .then(async (success) => {
        if (this.disposed || controller.signal.aborted || account !== this.account) return
        if (success) this.lastSuccess = Date.now()
        const entries = [...this.agents.values()]
        if (entries.length > MAX_CACHED_AGENTS) {
          this.agents = new Map(entries.slice(-MAX_CACHED_AGENTS).map((entry) => [entry.id, entry]))
        }
        const changed = before !== snapshot()
        if (changed) {
          try {
            await this.storage?.update(CLOUD_TITLES_STATE_KEY, {
              account,
              entries: [...this.agents.values()],
            })
          } catch {
            // Titles remain available in memory if persistence fails.
          }
        }
        if (!this.disposed && account === this.account && changed) onChange()
      })
      .catch(() => {
        // Local and previously cached titles remain visible.
      })
      .finally(() => {
        if (this.flight === flight) {
          this.flight = null
          this.controller = null
        }
      })
    this.flight = flight
  }

  private async request(cookie: string, signal: AbortSignal, extra: RecordValue): Promise<RecordValue> {
    assertCursorHost(CLOUD_AGENTS_URL)
    const timeout = new AbortController()
    const abort = (): void => timeout.abort()
    const timer = setTimeout(abort, FETCH_TIMEOUT_MS)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) timeout.abort()
    try {
      const response = await this.fetcher(CLOUD_AGENTS_URL, {
        method: 'POST',
        redirect: 'error',
        signal: timeout.signal,
        headers: {
          Cookie: cookie,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: 'https://cursor.com',
        },
        body: JSON.stringify({
          n: PAGE_SIZE,
          includeArchived: true,
          includeWorkers: true,
          includeSubagents: true,
          ...extra,
        }),
      })
      if (!response.ok) throw new Error('Could not load cloud conversation titles')
      const data: unknown = await response.json()
      if (!isRecord(data) || data.error !== undefined) {
        throw new Error('Invalid cloud conversation titles')
      }
      if (data.composers !== undefined && !Array.isArray(data.composers)) {
        throw new Error('Invalid cloud conversation titles')
      }
      return data
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }

  private async load(cookie: string, cloudIds: readonly string[], signal: AbortSignal): Promise<boolean> {
    const account = this.account
    const collect = (data: RecordValue): void => {
      if (signal.aborted || account !== this.account) return
      const list = Array.isArray(data.composers) ? data.composers : []
      for (const value of list) {
        const agent = parseAgentConversation(value)
        if (agent === null) continue
        // Move refreshed entries to the end so cache trimming removes old ones.
        const previous = this.agents.get(agent.id)
        this.agents.delete(agent.id)
        if (previous !== undefined) this.agents.set(agent.id, previous)
        mergeAgent(this.agents, agent)
      }
    }
    let success = false
    try {
      let pageToken: string | undefined
      const tokens = new Set<string>()
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data = await this.request(cookie, signal, {
          usePageTokens: true,
          ...(pageToken !== undefined ? { pageToken } : {}),
        })
        collect(data)
        success = true
        if (data.hasMore !== true) break
        const next = data.nextPageToken
        if (typeof next !== 'string' || next === '' || tokens.has(next)) break
        tokens.add(next)
        pageToken = next
      }
    } catch {
      if (!success) return false
    }
    if (signal.aborted) return false
    const missing = cloudIds.filter((id) => !this.agents.get(id)?.name)
    for (const id of missing.slice(0, MAX_DIRECT_LOOKUPS)) {
      if (signal.aborted) break
      try {
        collect(await this.request(cookie, signal, { n: 1, bcId: id }))
      } catch {
        break
      }
    }
    return success
  }

  dispose(): void {
    this.disposed = true
    this.controller?.abort()
  }
}
