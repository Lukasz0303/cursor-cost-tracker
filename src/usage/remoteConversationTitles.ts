import { createHash } from 'node:crypto'
import { FETCH_TIMEOUT_MS } from './api'
import type { TitleCacheStorage } from './cloudConversationTitles'
import { CONVERSATION_ID_MAX } from './conversationId'
import { cleanConversationTitle } from './conversationTitles'
import { jwtFromStoredValue } from './session'

const API_HOST = 'api2.cursor.sh'
const API = `https://${API_HOST}/aiserver.v1.`
const STATE_KEY = 'cursorCost.conversationTitleHistory'
const TTL_MS = 2 * 60_000
const MAX_ENTRIES = 5000

function assertApiHost(url: string): void {
  if (new URL(url).hostname !== API_HOST) {
    throw new Error('Could not load conversation titles')
  }
}

type Row = Record<string, unknown>

function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function put(map: Map<string, string>, key: unknown, value: unknown): void {
  if (typeof key !== 'string' || typeof value !== 'string') return
  const id = key.trim()
  const title = cleanConversationTitle(value)
  if (id === '' || id.length > CONVERSATION_ID_MAX || title === undefined) return
  map.set(id, title)
}

function accountOf(cookie: string): string {
  const value = cookie.startsWith('WorkosCursorSessionToken=')
    ? cookie.slice('WorkosCursorSessionToken='.length)
    : cookie
  const separator = value.lastIndexOf('::')
  return createHash('sha256')
    .update(separator >= 0 ? value.slice(0, separator) : value)
    .digest('hex')
}

function firstTitle(value: Row): unknown {
  for (const key of ['title', 'name', 'displayName', 'display_name']) {
    if (typeof value[key] === 'string' && (value[key] as string).trim() !== '') {
      return value[key]
    }
  }
  return undefined
}

/** Additional account history and titles retained after Cursor removes local history. */
export class RemoteConversationTitles {
  private account: string | null = null
  private remote = new Map<string, string>()
  private retained = new Map<string, string>()
  private lastAttempt = 0
  private flight: AbortController | null = null
  private disposed = false
  private saved = ''

  constructor(
    private readonly storage?: TitleCacheStorage,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private select(cookie: string | null): void {
    const account = cookie === null ? null : accountOf(cookie)
    if (account === this.account) return
    this.flight?.abort()
    this.flight = null
    this.account = account
    this.remote = new Map()
    this.retained = new Map()
    this.lastAttempt = 0
    this.saved = ''
    if (account === null) return
    try {
      const data = this.storage?.get<unknown>(STATE_KEY)
      if (!record(data) || data.account !== account || !Array.isArray(data.entries)) return
      for (const entry of data.entries.slice(-MAX_ENTRIES)) {
        if (Array.isArray(entry)) put(this.retained, entry[0], entry[1])
      }
      this.saved = JSON.stringify(data)
    } catch {
      // Ignore an unreadable cache.
    }
  }

  current(cookie: string | null): Map<string, string> {
    this.select(cookie)
    return new Map([...this.retained, ...this.remote])
  }

  remember(cookie: string | null, ids: readonly string[], titles: ReadonlyMap<string, string>): void {
    this.select(cookie)
    if (this.account === null || this.disposed) return
    for (const id of ids) {
      const title = titles.get(id)
      if (title === undefined) continue
      if (this.retained.get(id) === title) continue
      this.retained.delete(id)
      put(this.retained, id, title)
    }
    if (this.retained.size > MAX_ENTRIES) {
      this.retained = new Map([...this.retained].slice(-MAX_ENTRIES))
    }
    const data = { account: this.account, entries: [...this.retained] }
    const serialized = JSON.stringify(data)
    if (serialized === this.saved || this.storage === undefined) return
    this.saved = serialized
    try {
      void Promise.resolve(this.storage.update(STATE_KEY, data)).catch(() => {
        if (this.saved === serialized) this.saved = ''
      })
    } catch {
      this.saved = ''
    }
  }

  refresh(
    cookie: string,
    missingIds: readonly string[],
    onChange: () => void,
  ): void {
    this.select(cookie)
    if (this.disposed || this.flight !== null || missingIds.length === 0) return
    const now = Date.now()
    if (this.lastAttempt !== 0 && now - this.lastAttempt < TTL_MS) return
    const token = jwtFromStoredValue(
      cookie.startsWith('WorkosCursorSessionToken=')
        ? cookie.slice('WorkosCursorSessionToken='.length)
        : cookie,
    )
    if (token === null) return
    this.lastAttempt = now
    const controller = new AbortController()
    this.flight = controller
    const account = this.account
    void this.load(token, missingIds, controller.signal)
      .then((titles) => {
        if (this.disposed || controller.signal.aborted || account !== this.account) return
        let changed = false
        for (const [id, title] of titles) {
          if (this.remote.get(id) !== title) changed = true
          this.remote.set(id, title)
        }
        if (changed) onChange()
      })
      .catch(() => {
        // Local and retained titles remain available.
      })
      .finally(() => {
        if (this.flight === controller) this.flight = null
      })
  }

  private async request(
    token: string,
    method: string,
    body: Row,
    signal: AbortSignal,
  ): Promise<Row> {
    const url = API + method
    assertApiHost(url)
    const timeout = new AbortController()
    const abort = (): void => timeout.abort()
    const timer = setTimeout(abort, FETCH_TIMEOUT_MS)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) timeout.abort()
    try {
      const response = await this.fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: timeout.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
        },
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error('Could not load conversation titles')
      const data: unknown = await response.json()
      if (!record(data)) throw new Error('Invalid conversation titles')
      return data
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }

  private async load(
    token: string,
    missingIds: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, string>> {
    const shared = new Map<string, string>()
    const bots = new Map<string, string>()
    await Promise.all([
      (async () => {
        let before: Row = {}
        const seen = new Set<string>()
        try {
          for (let page = 0; page < 10 && !signal.aborted; page += 1) {
            const data = await this.request(token, 'DashboardService/ListSharedConversations', before, signal)
            const shares = Array.isArray(data.shares) ? data.shares : []
            for (const share of shares) {
              if (record(share)) {
                put(shared, share.conversationId ?? share.conversation_id, firstTitle(share))
              }
            }
            if (data.hasMore !== true || shares.length === 0) break
            const last: unknown = shares[shares.length - 1]
            if (!record(last)) break
            const created = last.createdAt ?? last.created_at
            if (typeof created !== 'string' || typeof last.id !== 'string' || seen.has(last.id)) break
            seen.add(last.id)
            before = { createdBefore: created, createdBeforeId: last.id }
          }
        } catch {
          // Keep titles from earlier pages.
        }
      })(),
      (async () => {
        const wantsBots = missingIds.some(
          (id) => id.startsWith('sand-') || id.startsWith('dream-') || !id.startsWith('bc-'),
        )
        if (!wantsBots) return
        try {
          const data = await this.request(token, 'GrokBotService/ListGrokBotAgents', {}, signal)
          const agents = Array.isArray(data.agents) ? data.agents.filter(record) : []
          for (const agent of agents) {
            for (const key of ['id', 'agentId', 'legacyAgentId']) {
              put(bots, agent[key], firstTitle(agent))
            }
          }
          for (const agent of agents.slice(0, 20)) {
            if (signal.aborted) break
            const agentId = agent.agentId ?? agent.id
            if (typeof agentId !== 'string') continue
            let pageToken: string | undefined
            const seen = new Set<string>()
            try {
              for (let page = 0; page < 5 && !signal.aborted; page += 1) {
                const result = await this.request(
                  token,
                  'GrokBotService/ListGrokBotAgentSessions',
                  { agentId, ...(pageToken !== undefined ? { pageToken } : {}) },
                  signal,
                )
                const sessions = Array.isArray(result.sessions) ? result.sessions : []
                for (const session of sessions) {
                  if (!record(session)) continue
                  const name = firstTitle(session) ?? firstTitle(agent)
                  for (const key of ['id', 'sessionId', 'conversationId']) {
                    put(bots, session[key], name)
                  }
                }
                const next = result.nextPageToken
                if (typeof next !== 'string' || next === '' || seen.has(next)) break
                seen.add(next)
                pageToken = next
              }
            } catch {
              // Other bots may still have readable sessions.
            }
          }
        } catch {
          // Grok Bot is not available to every account.
        }
      })(),
    ])
    return new Map([...shared, ...bots])
  }

  dispose(): void {
    this.disposed = true
    this.flight?.abort()
    this.flight = null
  }
}
