import { getStateDbPath } from './session'
import {
  applyHistoryRelationships,
  applyProjectTitleFallbacks,
  readConversationTitleHistory,
  titleHistoryHome,
  type ConversationTitleHistory,
} from './conversationTitleHistory'
import { readLocalAgentConversations, resolveAgentTitles, type AgentConversations } from './cloudConversationTitles'
import { fileExists, openStateDb, sqlValueToString } from './stateDb'
import {
  CHAT_INDEX_KEY,
  COMPOSER_INDEX_KEY,
  mergeConversationTitles,
  meterFromComposerHeader,
  metersFromComposerIndex,
  nameFromComposerHeader,
  projectFromComposerHeader,
  titlesFromChatTabs,
  titlesFromComposerIndex,
  type ComposerContextMeter,
} from './conversationTitles'

export type ReadConversationTitlesOptions = {
  dbPath?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Home directory for Cursor CLI and agent-host history. */
  homeDir?: string
  /** Database of the active editor, including custom user-data directories. */
  activeDbPath?: string
}

/** Titles for Sessions rows, collected from conversation metadata only. */
export type ConversationLocal = {
  titles: Map<string, string>
  context: Map<string, ComposerContextMeter>
  /** Composer id → workspace folder name. */
  projects: Map<string, string>
  agents?: AgentConversations
  baseTitles?: Map<string, string>
  baseProjects?: Map<string, string>
  history?: ConversationTitleHistory
}

async function readPrimaryConversationLocal(
  options: ReadConversationTitlesOptions,
): Promise<ConversationLocal> {
  const empty = {
    titles: new Map<string, string>(),
    context: new Map<string, ComposerContextMeter>(),
    projects: new Map<string, string>(),
  }
  const dbPath =
    options.dbPath ??
    getStateDbPath(
      options.platform ?? process.platform,
      options.env ?? process.env,
    )
  if (!(await fileExists(dbPath))) {
    return empty
  }

  const db = await openStateDb(dbPath)
  if (db === null) {
    return empty
  }
  try {
    const itemStmt = db.prepare(
      'SELECT value FROM ItemTable WHERE key = ?',
    ) as unknown as {
      get: (key: string) => { value?: unknown } | undefined
    }
    const composerRaw = sqlValueToString(
      itemStmt.get(COMPOSER_INDEX_KEY)?.value,
    )
    const chatRaw = sqlValueToString(itemStmt.get(CHAT_INDEX_KEY)?.value)
    const headerNames = new Map<string, string>()
    const projects = new Map<string, string>()
    const context = metersFromComposerIndex(composerRaw ?? '')
    let headerRows: Array<{ composerId?: unknown; value?: unknown }> = []
    try {
      const headerStmt = db.prepare(
        'SELECT composerId, value FROM composerHeaders',
      ) as unknown as {
        all: () => Array<{ composerId?: unknown; value?: unknown }>
      }
      headerRows = headerStmt.all()
      for (const row of headerRows) {
        const fallback =
          typeof row.composerId === 'string' ? row.composerId : ''
        const raw = sqlValueToString(row.value)
        if (raw === null) {
          continue
        }
        const named = nameFromComposerHeader(raw, fallback)
        if (named !== null && !headerNames.has(named.id)) {
          headerNames.set(named.id, named.name)
        }
        const located = projectFromComposerHeader(raw, fallback)
        if (located !== null && !projects.has(located.id)) {
          projects.set(located.id, located.project)
        }
        const measured = meterFromComposerHeader(raw, fallback)
        if (measured !== null) {
          const previous = context.get(measured.id)
          if (
            previous === undefined ||
            (previous.tokenLimit === null && measured.meter.tokenLimit !== null)
          ) {
            context.set(measured.id, measured.meter)
          }
        }
      }
    } catch {
      // composerHeaders is optional. Index keys still apply.
    }
    const titles = mergeConversationTitles(
      composerRaw === null ? undefined : titlesFromComposerIndex(composerRaw),
      chatRaw === null ? undefined : titlesFromChatTabs(chatRaw),
      headerNames,
    )
    const agents = readLocalAgentConversations(db, headerRows)
    return {
      ...resolveAgentTitles(titles, projects, agents),
      context,
      agents,
      baseTitles: titles,
      baseProjects: projects,
    }
  } catch {
    return empty
  } finally {
    try {
      db?.close()
    } catch {
      // already closed
    }
  }
}

export function resolveConversationLocal(
  local: ConversationLocal,
  remote: AgentConversations = new Map(),
  projectFallbacks = true,
): { titles: Map<string, string>; projects: Map<string, string> } {
  const base = local.baseTitles ?? local.titles
  const resolved =
    remote.size > 0 || local.baseTitles !== undefined
      ? resolveAgentTitles(
          base,
          local.baseProjects ?? local.projects,
          local.agents,
          remote,
        )
      : { titles: new Map(local.titles), projects: new Map(local.projects) }
  const titles = new Map(resolved.titles)
  const projects = new Map(resolved.projects)
  if (local.history !== undefined) {
    applyHistoryRelationships(titles, local.history, true)
    for (const [id, project] of local.history.projects) {
      if (!projects.has(id)) projects.set(id, project)
    }
  }
  return {
    titles: projectFallbacks ? applyProjectTitleFallbacks(titles, local.history) : titles,
    projects,
  }
}

export async function readConversationLocal(
  options: ReadConversationTitlesOptions = {},
): Promise<ConversationLocal> {
  const primary = await readPrimaryConversationLocal(options)
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const dbPath = options.dbPath ?? getStateDbPath(platform, env)
  // An explicit database is isolated from the user's home unless a home is supplied.
  const home =
    options.homeDir ??
    (options.dbPath === undefined ? titleHistoryHome(platform, env) : null)
  try {
    const history = await readConversationTitleHistory(dbPath, home)
    let active: ConversationLocal | undefined
    if (options.activeDbPath !== undefined && options.activeDbPath !== dbPath) {
      active = await readConversationLocal({
        dbPath: options.activeDbPath,
        platform,
        env,
      })
      for (const [id, title] of active.baseTitles ?? []) {
        if (!history.titles.has(id)) history.titles.set(id, title)
      }
      if (active.history !== undefined) {
        for (const [id, link] of active.history.parents) {
          if (!history.parents.has(id)) history.parents.set(id, link)
        }
        for (const [id, project] of active.history.projects) {
          if (!history.projects.has(id)) history.projects.set(id, project)
        }
      }
    }
    const baseTitles = mergeConversationTitles(
      primary.baseTitles ?? primary.titles,
      active?.baseTitles,
      history.titles,
    )
    applyHistoryRelationships(baseTitles, history, false)
    const next: ConversationLocal = {
      ...primary,
      baseTitles,
      baseProjects: mergeConversationTitles(
        primary.baseProjects ?? primary.projects,
        active?.baseProjects,
      ),
      history,
    }
    if (active !== undefined) {
      next.context = new Map([...active.context, ...primary.context])
      next.agents = new Map([...(active.agents ?? []), ...(primary.agents ?? [])])
    }
    return { ...next, ...resolveConversationLocal(next) }
  } catch {
    return primary
  }
}

export async function readConversationTitles(
  options: ReadConversationTitlesOptions = {},
): Promise<Map<string, string>> {
  return (await readConversationLocal(options)).titles
}
