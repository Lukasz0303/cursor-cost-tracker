import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLOUD_AGENTS_URL,
  CLOUD_TITLES_STATE_KEY,
  CloudConversationTitles,
  parseCachedCloudConversation,
  type TitleCacheStorage,
} from '../src/usage/cloudConversationTitles'
import { pickConversationId } from '../src/usage/conversationId'
import { readConversationLocal } from '../src/usage/readConversationTitles'
import { toHistoryRows } from '../src/ui/historyRows'
import { toQueryGroups } from '../src/ui/queryGroups'
import type { UsageQuery } from '../src/usage/types'

const dirs: string[] = []
const services: CloudConversationTitles[] = []

afterEach(async () => {
  for (const service of services.splice(0)) service.dispose()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function bytes(no: number, value: string | Buffer): Buffer {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
  const length: number[] = []
  let n = data.length
  do {
    const part = n & 127
    n >>>= 7
    length.push(n > 0 ? part | 128 : part)
  } while (n > 0)
  const tag: number[] = []
  n = no * 8 + 2
  do {
    const part = n & 127
    n >>>= 7
    tag.push(n > 0 ? part | 128 : part)
  } while (n > 0)
  return Buffer.concat([Buffer.from(tag), Buffer.from(length), data])
}

function cached(id: string, name: string, parent?: string): Buffer {
  const composer = Buffer.concat([
    bytes(1, id),
    bytes(5, name),
    ...(parent !== undefined ? [bytes(61, bytes(1, parent))] : []),
  ])
  return bytes(3, Buffer.concat([bytes(1, composer), bytes(4, 'private prompt')]))
}

function query(id: string, timestamp = 1000): UsageQuery {
  return {
    timestamp,
    model: 'model',
    kind: 'USAGE_EVENT_KIND_INCLUDED_IN_BUSINESS',
    costUsd: 1,
    tokens: 10,
    inputTokens: 5,
    outputTokens: 5,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    conversationId: id,
  }
}

function memoryStorage(): TitleCacheStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    get<T>(key: string): T | undefined {
      return data.get(key) as T | undefined
    },
    async update(key: string, value: unknown): Promise<void> {
      data.set(key, value)
    },
  }
}

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const cookieA = 'WorkosCursorSessionToken=user-a::token-a'
const cookieB = 'WorkosCursorSessionToken=user-b::token-b'

describe('local Project conversation titles', () => {
  it('resolves Project coordinators and cached subagents from separate storage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cct-cloud-'))
    dirs.push(dir)
    const dbPath = join(dir, 'state.vscdb')
    const db = new DatabaseSync(dbPath) as unknown as {
      exec(sql: string): void
      prepare(sql: string): { run(...values: unknown[]): void }
      close(): void
    }
    db.exec(`
      CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB);
      CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);
      CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT);
    `)
    const item = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)')
    item.run(
      'glass.cloudAgentProjects.v1',
      JSON.stringify([
        {
          id: 'workspace-project',
          name: 'Old workspace name',
          workspace: { uri: { authority: 'background-composer+bc-project' } },
        },
      ]),
    )
    item.run(
      'cursor/glass.tabs.v2/window/state.json',
      JSON.stringify({
        workspaceTabs: [
          {
            kind: 'agentChat',
            props: { agentId: 'bc-project' },
            label: 'Previous project name',
            lastActiveTime: 1,
          },
          {
            kind: 'browser',
            props: { agentId: 'bc-browser' },
            label: 'Browser page',
          },
        ],
      }),
    )
    item.run(
      'cursor/glass.lastActiveProjectSnapshot',
      JSON.stringify({
        project: { id: 'bc-project', name: 'Project Alpha' },
      }),
    )
    const kv = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
    kv.run('bcCachedDetails:bc-project', cached('bc-project', 'Original project name'))
    kv.run('bcCachedDetails:bc-worker', cached('bc-worker', 'Update settings', 'bc-project'))
    kv.run('bcCachedDetails:bc-broken', Buffer.from([255]))
    const header = db.prepare('INSERT INTO composerHeaders (composerId, value) VALUES (?, ?)')
    header.run('local-parent', JSON.stringify({ name: 'Local chat' }))
    header.run('local-child', JSON.stringify({ subagentInfo: { parentComposerId: 'local-parent' } }))
    db.close()

    const local = await readConversationLocal({ dbPath })
    expect(Object.fromEntries(local.titles)).toEqual({
      'local-parent': 'Local chat',
      'local-child': 'Local chat · Subagent local-ch',
      'bc-project': 'Project Alpha · Coordinator',
      'bc-worker': 'Project Alpha · Update settings',
    })
    expect(local.projects.get('bc-worker')).toBe('Project Alpha')
    expect(JSON.stringify([...local.titles])).not.toContain('private prompt')
  })

  it('ignores malformed or empty cached details', () => {
    expect(parseCachedCloudConversation('bcCachedDetails:bc-a', Buffer.from([26, 20]))).toBeNull()
    expect(parseCachedCloudConversation('bcCachedDetails:bc-a', Buffer.from(bytes(1, 'hash')))).toBeNull()
  })
})

describe('remote cloud conversation titles', () => {
  it('loads paginated workers and subagents and persists only title metadata', async () => {
    const storage = memoryStorage()
    const fetcher = vi.fn<typeof fetch>()
    fetcher
      .mockResolvedValueOnce(
        response({
          composers: [
            {
              bcId: 'bc-project',
              name: 'Project Alpha',
              projectMetadata: {},
              prompt: 'private prompt',
            },
          ],
          hasMore: true,
          nextPageToken: 'page-2',
        }),
      )
      .mockResolvedValueOnce(
        response({
          composers: [
            { bcId: 'bc-worker', name: 'Review', managerAgentId: 'bc-project' },
            {
              bcId: 'bc-child',
              name: 'Review',
              cloudSubagentParent: { parentAgentId: 'bc-worker' },
            },
          ],
        }),
      )
    const service = new CloudConversationTitles(storage, fetcher)
    services.push(service)
    const changed = vi.fn()
    service.refresh(cookieA, ['bc-project', 'bc-worker', 'bc-child'], changed)
    service.refresh(cookieA, ['bc-project'], changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[0]?.[0]).toBe(CLOUD_AGENTS_URL)
    expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('error')
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({
      includeArchived: true,
      includeWorkers: true,
      includeSubagents: true,
    })
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).pageToken).toBe('page-2')

    const { resolveAgentTitles } = await import('../src/usage/cloudConversationTitles')
    const resolved = resolveAgentTitles(new Map(), new Map(), undefined, service.current(cookieA))
    const titles = Object.fromEntries(resolved.titles)
    const queries = [query('bc-project', 3000), query('bc-worker', 2000), query('bc-child', 1000)]
    const groups = toQueryGroups(queries, { titles })
    expect(groups.map((group) => [group.title, group.cli])).toEqual([
      ['Project Alpha · Coordinator', false],
      ['Project Alpha · Review', false],
      ['Project Alpha · Review', false],
    ])
    expect(groups.every((group) => group.kind !== 'CLI')).toBe(true)
    expect(toHistoryRows(queries, { conversationTitles: titles }).every((row) => !row.cli)).toBe(true)

    const saved = JSON.stringify(storage.data.get(CLOUD_TITLES_STATE_KEY))
    expect(saved).not.toContain('private prompt')
    expect(saved).not.toContain('token-a')
    expect(saved).not.toContain('user-a')

    const restored = new CloudConversationTitles(storage, vi.fn<typeof fetch>())
    services.push(restored)
    expect(restored.current(cookieA).get('bc-worker')?.name).toBe('Review')
    expect(restored.current(cookieB).size).toBe(0)
    expect(service.current(null).size).toBe(0)
  })

  it('looks up a billed cloud conversation missing from the list', async () => {
    const fetcher = vi.fn<typeof fetch>()
    fetcher
      .mockResolvedValueOnce(response({ composers: [] }))
      .mockResolvedValueOnce(response({ composers: [{ bcId: 'bc-old', name: 'Archived agent' }] }))
    const service = new CloudConversationTitles(undefined, fetcher)
    services.push(service)
    const changed = vi.fn()
    service.refresh(cookieA, ['bc-old'], changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body)).bcId).toBe('bc-old')
    expect(service.current(cookieA).get('bc-old')?.name).toBe('Archived agent')
  })

  it('retains cached titles when the API fails and throttles retries', async () => {
    const storage = memoryStorage()
    const firstFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response({ composers: [{ bcId: 'bc-a', name: 'Saved title' }] }))
    const first = new CloudConversationTitles(storage, firstFetch)
    services.push(first)
    const changed = vi.fn()
    first.refresh(cookieA, ['bc-a'], changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalled())

    const failing = vi.fn<typeof fetch>().mockResolvedValue(response({}, 503))
    const second = new CloudConversationTitles(storage, failing)
    services.push(second)
    const secondChanged = vi.fn()
    second.refresh(cookieA, ['bc-a'], secondChanged)
    await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(1))
    second.refresh(cookieA, ['bc-a'], secondChanged)
    expect(failing).toHaveBeenCalledTimes(1)
    expect(second.current(cookieA).get('bc-a')?.name).toBe('Saved title')
    expect(secondChanged).not.toHaveBeenCalled()
  })

  it('discards an in-flight response after switching accounts', async () => {
    let finish: (value: Response) => void = () => {}
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        }),
    )
    const storage = memoryStorage()
    const service = new CloudConversationTitles(storage, fetcher)
    services.push(service)
    const changed = vi.fn()
    service.refresh(cookieA, ['bc-a'], changed)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    service.current(cookieB)
    finish(response({ composers: [{ bcId: 'bc-a', name: 'Account A' }] }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(service.current(cookieB).size).toBe(0)
    expect(storage.data.size).toBe(0)
    expect(changed).not.toHaveBeenCalled()
  })

  it('keeps unresolved cloud agents separate and preserves their billing category', () => {
    const queries = [query('bc-11111111'), query('bc-22222222')]
    const groups = toQueryGroups(queries)
    expect(groups).toHaveLength(2)
    expect(groups.every((group) => !group.cli && group.kind !== 'CLI')).toBe(true)
    expect(pickConversationId({ cloudAgentId: 'bc-11111111' })).toBe('bc-11111111')
  })
})
