// Derives automatic-account-switch cuts from live terminal hook rows; stores no state.
import type { ClaudeManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import type { ClaudeHostFolders } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import * as rs from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { isRemoteRuntimePtyId } from '../../../../shared/remote-runtime/remote-runtime-pty-id'
import * as lm from '../../../claude/structured/journal/claude-usage-limits'
import type { AutomaticAccountSwitchCut } from '../../../providers/accounts/automatic-switch-adapter'
import * as hs from '../../session-lifecycle/projection/claude-host-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'

export type RestartedClaudePane = {
  session: rs.AgentProviderSessionMetadata
  accountId: string | null | undefined
}
export type ClaudeTerminalCutCandidate = {
  pty: Pick<
    RuntimePtyWorktreeRecord,
    'ptyId' | 'worktreeId' | 'connectionId' | 'connected' | 'incarnationId' | 'isWsl'
  >
  paneKey: string
  row: AgentStatusIpcPayload | undefined
  session: rs.AgentProviderSessionMetadata | null
  restarted?: { accountId: string | null | undefined }
  heldByAgentTeams: boolean
}
const isLocal = (p: ClaudeTerminalCutCandidate['pty']) =>
  p.connectionId === null && !isRemoteRuntimePtyId(p.ptyId) && !p.isWsl
export function readClaudeTerminalCutCandidate(
  src: {
    ptysById: ReadonlyMap<string, RuntimePtyWorktreeRecord>
    handleByPtyId: ReadonlyMap<string, string>
    claudeAgentTeams: { holdsHandle: (h: string) => boolean }
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    restartedPanes: Map<string, RestartedClaudePane>
  },
  id: string
): ClaudeTerminalCutCandidate | null {
  const pty = src.ptysById.get(id)
  const paneKey = pty && isLocal(pty) ? src.paneKeyOfPty(pty) : null
  const row = paneKey
    ? src.getAgentStatusRowsForPane(paneKey).find((c) => c.agentType === 'claude')
    : null
  if (!pty || !paneKey || !row || row.structuredHost || row.executionHost === 'shared') {
    return null
  }
  const session = rs.normalizeAgentProviderSession(row.providerSession)
  void (session && !row.providerSessionOnly && src.restartedPanes.delete(pty.ptyId))
  const h = src.handleByPtyId.get(pty.ptyId)
  return {
    pty,
    paneKey,
    row,
    session,
    restarted: src.restartedPanes.get(pty.ptyId),
    heldByAgentTeams: h !== undefined && src.claudeAgentTeams.holdsHandle(h)
  }
}
const isEligible = (c: ClaudeTerminalCutCandidate, isAsleep: (w: string) => boolean) =>
  Boolean(
    c.pty.connected &&
    isLocal(c.pty) &&
    c.row?.executionHost !== 'shared' &&
    !c.heldByAgentTeams &&
    c.session?.id &&
    !isAsleep(c.pty.worktreeId)
  )
export function claudePaneLimitFact(row: AgentStatusIpcPayload | undefined) {
  const f =
    row?.agentType === 'claude' && !row.structuredHost && !row.providerSessionOnly
      ? row.mainAgent?.failure
      : undefined
  const at = row?.mainAgent?.stateStartedAt
  const fact =
    f &&
    typeof at === 'number' &&
    Number.isFinite(at) &&
    !lm.claudePooledUsageLimit(f.message ?? '', at)
      ? lm.claudeStopFailureFact(f, at)
      : null
  return fact?.kind === 'usageLimitReached'
    ? {
        stateStartedAt: at!,
        ...(fact.usageLimit?.resetsAt !== undefined ? { resetsAt: fact.usageLimit.resetsAt } : {})
      }
    : null
}
export function collectClaudeTerminalUsageLimitCuts(
  panes: readonly ClaudeTerminalCutCandidate[],
  saved: readonly ClaudeManagedAccount[],
  host: ClaudeHostFolders,
  isAsleep: (w: string) => boolean,
  platform: NodeJS.Platform = process.platform
): AutomaticAccountSwitchCut[] {
  const holders = hs.countClaudeSessionHolders(panes)
  const cuts: AutomaticAccountSwitchCut[] = []
  for (const pane of panes) {
    const { pty, paneKey, row, session, restarted } = pane
    const tp = session?.transcriptPath
    const limit =
      isEligible(pane, isAsleep) && tp && (holders.get(session.id) ?? 0) <= 1
        ? claudePaneLimitFact(row)
        : null
    const f = limit
      ? hs.resolveHostClaudePaneFolder(restarted, tp!, saved, host, platform)
      : undefined
    const path =
      !f || f.kind === 'own-folder'
        ? undefined
        : f.kind === 'account'
          ? (saved.find((c) => c.id === f.accountId)?.managedAuthPath ??
            host.accounts.find((c) => c.id === f.accountId)?.home)
          : host.systemDefaultHome
    if (!limit || !f || !path) {
      continue
    }
    const home = { variable: 'CLAUDE_CONFIG_DIR' as const, path }
    const at = limit.stateStartedAt
    cuts.push({
      id: `terminal:${pty.worktreeId}:${paneKey}`,
      subject: { provider: 'claude', wslDistro: null, accountHome: home, transcriptPath: tp! },
      cut: {
        turnItemId: `${session!.id}:${at}`,
        turnEndedAt: at,
        ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
        chain: 0
      },
      home,
      ...(f.kind === 'account' ? { launchedAccountId: f.accountId } : {}),
      pane: {
        ptyId: pty.ptyId,
        worktreeId: pty.worktreeId,
        paneKey,
        incarnationId: pty.incarnationId ?? null,
        stateStartedAt: at,
        sessionId: session!.id,
        transcriptPath: tp!
      }
    })
  }
  return cuts
}
export const isClaudeTerminalUsageLimitCutCurrent = (
  cut: AutomaticAccountSwitchCut,
  live: ClaudeTerminalCutCandidate | null,
  isAsleep: (w: string) => boolean
): boolean =>
  Boolean(
    cut.pane &&
    live &&
    isEligible(live, isAsleep) &&
    live.pty.ptyId === cut.pane.ptyId &&
    (live.pty.incarnationId ?? null) === cut.pane.incarnationId &&
    live.session?.id === cut.pane.sessionId &&
    claudePaneLimitFact(live.row)?.stateStartedAt === cut.pane.stateStartedAt
  )
