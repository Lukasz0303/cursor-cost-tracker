import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readConversationLocal, resolveConversationLocal } from '../src/usage/readConversationTitles'
import { RemoteConversationTitles } from '../src/usage/remoteConversationTitles'
import { mapEventToQuery } from '../src/usage/events'
import { toQueryGroups } from '../src/ui/queryGroups'

type Db = {
  exec(sql: string): void
  prepare(sql: string): { run(...values: unknown[]): void }
  close(): void
}

const dirs: string[] = []
const services: RemoteConversationTitles[] = []

afterEach(async () => {
  for (const service of services.splice(0)) service.dispose()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cct-title-history-'))
  dirs.push(dir)
  return dir
}

async function database(path: string, action: (db: Db) => void): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const db = new DatabaseSync(path) as unknown as Db
  try {
    action(db)
  } finally {
    db.close()
  }
}

function state(db: Db): (key: string, value: unknown) => void {
  db.exec(`
    CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB);
    CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);
    CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT);
  `)
  return (key, value) => {
    const table = key.startsWith('composerData:') ? 'cursorDiskKV' : 'ItemTable'
    db.prepare(`INSERT INTO ${table} (key, value) VALUES (?, ?)`).run(
      key,
      typeof value === 'string' && key.endsWith('broken') ? value : JSON.stringify(value),
    )
  }
}

async function file(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value))
}

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('conversation title history', () => {
  it('collects titles from local history, workspaces, CLI, and agent hosts', async () => {
    const root = await temp()
    const user = join(root, 'Cursor', 'User')
    const dbPath = join(user, 'globalStorage', 'state.vscdb')
    const home = join(root, 'home')
    await database(dbPath, (db) => {
      const put = state(db)
      put('composer.composerData', { allComposers: [{ composerId: 'primary', name: 'Current title' }] })
      put('composerData:primary', { name: 'Older title' })
      put('composerData:stored', { name: 'Stored conversation', text: 'private prompt' })
      put('composerData:broken', 'broken')
      put('composerData:linked', { createdFromBackgroundAgent: { bcId: 'bc-linked' } })
      put('composerData:child', { subagentInfo: { parentComposerId: 'stored' } })
      db.prepare('INSERT INTO composerHeaders VALUES (?, ?)').run(
        'header',
        JSON.stringify({ title: 'Alternate header title' }),
      )
      db.exec('CREATE TABLE remoteAgentHeaders (sessionId TEXT PRIMARY KEY, updatedAtMs INTEGER, value TEXT)')
      db.prepare('INSERT INTO remoteAgentHeaders VALUES (?, ?, ?)').run(
        'remote',
        1,
        JSON.stringify({ title: 'Remote session' }),
      )
      put('glass.cloudAgentProjects.v1', [{ id: 'project', name: 'Cloud project' }])
      put('glass.cloudAgentProjectMembership.v1', {
        'bc-member-one': 'project',
        'bc-member-two': 'project',
        stored: 'project',
      })
    })
    await database(join(user, 'globalStorage', 'conversation-search.db'), (db) => {
      db.exec('CREATE TABLE conversations (id TEXT, title TEXT, body TEXT, updated_at INTEGER)')
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)').run(
        'bc-linked',
        'Cloud search title',
        'private prompt',
        1,
      )
    })
    await database(join(user, 'workspaceStorage', 'workspace', 'state.vscdb'), (db) => {
      const put = state(db)
      put('composer.composerData', { allComposers: [{ composerId: 'workspace', name: 'Workspace chat' }] })
      put('workbench.panel.aichat.view.aichat.chatdata', {
        tabs: [{ tabId: 'legacy', chatTitle: 'Legacy chat' }],
      })
    })
    await database(join(user, 'profiles', 'profile', 'globalStorage', 'state.vscdb'), (db) => {
      state(db)('composer.composerData', {
        allComposers: [{ composerId: 'profile', name: 'Profile chat' }],
      })
    })
    await file(join(home, '.grok', 'agent-host-daemon', 'sessions', 'daemon', 'meta.json'), {
      sessionId: 'daemon',
      title: 'Agent host chat',
    })
    await database(join(home, '.cursor', 'chats', 'workspace', 'cli', 'store.db'), (db) => {
      db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
      db.prepare('INSERT INTO meta VALUES (?, ?)').run(
        '0',
        Buffer.from(JSON.stringify({ agentId: 'cli', name: 'CLI chat' })).toString('hex'),
      )
    })
    await database(join(home, '.cursor', 'ai-tracking', 'ai-code-tracking.db'), (db) => {
      db.exec('CREATE TABLE conversation_summaries (conversationId TEXT, title TEXT, tldr TEXT)')
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
        'tracked',
        'Tracked chat',
        'private prompt',
      )
    })

    const local = await readConversationLocal({ dbPath, homeDir: home })
    expect(Object.fromEntries(local.titles)).toMatchObject({
      primary: 'Current title',
      stored: 'Stored conversation',
      header: 'Alternate header title',
      remote: 'Remote session',
      'bc-linked': 'Cloud search title',
      linked: 'Cloud search title',
      child: 'Stored conversation · Subagent child',
      workspace: 'Workspace chat',
      legacy: 'Legacy chat',
      profile: 'Profile chat',
      daemon: 'Agent host chat',
      cli: 'CLI chat',
      tracked: 'Tracked chat',
      'bc-member-one': 'Cloud project · #member-o',
      'bc-member-two': 'Cloud project · #member-t',
    })
    expect(JSON.stringify([...local.titles])).not.toContain('private prompt')

    const resolved = resolveConversationLocal(
      local,
      new Map([['bc-member-one', { id: 'bc-member-one', name: 'Actual cloud title' }]]),
    )
    expect(resolved.titles.get('bc-member-one')).toBe('Actual cloud title')
    expect(resolved.titles.get('bc-member-two')).toBe('Cloud project · #member-t')
  })

  it('reads history when the main database is missing and ignores corrupt secondary databases', async () => {
    const root = await temp()
    const user = join(root, 'User')
    const dbPath = join(user, 'globalStorage', 'state.vscdb')
    await file(join(user, 'workspaceStorage', 'bad', 'state.vscdb'), 'not a database')
    await database(join(user, 'globalStorage', 'conversation-search.db'), (db) => {
      db.exec('CREATE TABLE conversations (id TEXT, title TEXT, updated_at INTEGER)')
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?)').run('saved', 'Saved chat', 1)
    })
    const active = join(root, 'custom', 'User', 'globalStorage', 'state.vscdb')
    await database(active, (db) => {
      state(db)('composer.composerData', {
        allComposers: [{ composerId: 'active', name: 'Active profile chat' }],
      })
    })
    const local = await readConversationLocal({ dbPath, activeDbPath: active })
    expect(Object.fromEntries(local.titles)).toEqual({
      saved: 'Saved chat',
      active: 'Active profile chat',
    })
  })

  it('keeps titles and cloud identifiers supplied by usage events', () => {
    const query = mapEventToQuery({
      timestamp: 1000,
      conversationId: 'conversation',
      cloudAgentId: 'bc-cloud',
      conversationTitle: '  Usage title  ',
      prompt: 'private prompt',
    })
    expect(query).toMatchObject({
      conversationId: 'conversation',
      cloudAgentId: 'bc-cloud',
      conversationTitle: 'Usage title',
    })
    expect(JSON.stringify(query)).not.toContain('private prompt')

    const groups = toQueryGroups(
      ['sand-subagent-11111111', 'sand-subagent-22222222'].map((conversationId) => ({
        timestamp: 1000,
        model: null,
        kind: 'USAGE_EVENT_KIND_INCLUDED_IN_BUSINESS',
        costUsd: 1,
        tokens: 1,
        inputTokens: 1,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        conversationId,
      })),
    )
    expect(groups).toHaveLength(2)
    expect(groups.every((group) => !group.cli)).toBe(true)
  })
})

describe('additional remote conversation titles', () => {
  const cookieA = 'WorkosCursorSessionToken=user-a::token-a'
  const cookieB = 'WorkosCursorSessionToken=user-b::token-b'

  it('loads shared conversations and bots, retains titles, and separates accounts', async () => {
    let saved: unknown
    const storage = {
      get<T>(): T | undefined {
        return saved as T | undefined
      },
      async update(_key: string, value: unknown): Promise<void> {
        saved = value
      },
    }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/ListSharedConversations')) {
        return response({
          shares: [{ conversationId: 'shared', title: 'Shared chat', body: 'private prompt' }],
        })
      }
      if (url.endsWith('/ListGrokBotAgents')) {
        return response({ agents: [{ id: 'bot', agentId: 'bot', legacyAgentId: 'legacy-bot', name: 'My bot' }] })
      }
      if (url.endsWith('/ListGrokBotAgentSessions')) {
        return response({ sessions: [{ sessionId: 'bot-session', title: 'Bot session' }] })
      }
      return response({}, 404)
    })
    const service = new RemoteConversationTitles(storage, fetcher)
    services.push(service)
    const changed = vi.fn()
    service.refresh(cookieA, ['shared', 'bot'], changed)
    service.refresh(cookieA, ['shared', 'bot'], changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))

    const titles = service.current(cookieA)
    expect(Object.fromEntries(titles)).toEqual({
      shared: 'Shared chat',
      bot: 'My bot',
      'legacy-bot': 'My bot',
      'bot-session': 'Bot session',
    })
    expect(fetcher).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetcher.mock.calls) {
      expect(new URL(String(url)).hostname).toBe('api2.cursor.sh')
      expect(init?.redirect).toBe('error')
    }

    service.remember(cookieA, ['shared', 'bot'], titles)
    expect(JSON.stringify(saved)).not.toContain('private prompt')
    expect(JSON.stringify(saved)).not.toContain('token-a')
    expect(JSON.stringify(saved)).not.toContain('user-a')

    const restored = new RemoteConversationTitles(storage, fetcher)
    services.push(restored)
    expect(restored.current(cookieA).get('shared')).toBe('Shared chat')
    expect(restored.current(cookieB).size).toBe(0)
  })

  it('keeps successful results when another source fails', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input).endsWith('/ListSharedConversations')) {
        return response({ shares: [{ conversationId: 'shared', title: 'Shared chat' }] })
      }
      throw new Error('offline')
    })
    const service = new RemoteConversationTitles(undefined, fetcher)
    services.push(service)
    const changed = vi.fn()
    service.refresh(cookieA, ['shared'], changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    expect(service.current(cookieA).get('shared')).toBe('Shared chat')
  })

  it('discards responses after an account change', async () => {
    const pending: Array<(value: Response) => void> = []
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      () => new Promise<Response>((resolve) => pending.push(resolve)),
    )
    const service = new RemoteConversationTitles(undefined, fetcher)
    services.push(service)
    const changed = vi.fn()
    service.refresh(cookieA, ['shared'], changed)
    service.current(cookieB)
    for (const finish of pending) {
      finish(response({ shares: [{ conversationId: 'shared', title: 'Account A' }] }))
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(service.current(cookieB).size).toBe(0)
    expect(changed).not.toHaveBeenCalled()
  })
})
