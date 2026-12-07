// Derives automatic-account-switch cuts from live terminal hook rows; stores no state.
import type {
  ClaudeManagedAccount,
  ClaudeRateLimitAccountsState
} from '../../../../shared/agent-accounts/managed-account-types'
import {
  claudeLaunchAccountId,
  isClaudePaneOnAccount,
  type ClaudeHostFolders
} from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import type { AgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import {
  normalizeAgentProviderSession,
  type AgentProviderSessionMetadata
} from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { isRemoteRuntimePtyId } from '../../../../shared/remote-runtime/remote-runtime-pty-id'
import {
  automaticAccountSwitchAfter,
  cutCooldownResetAt
} from '../../../../shared/settings/host-owned-settings'
import {
  claudePooledUsageLimit,
  claudeStopFailureFact
} from '../../../claude/structured/journal/claude-usage-limits'
import {
  automaticSwitchCutIdentity,
  type AccountSwitchSettings
} from '../../../providers/accounts/automatic-account-switch'
import type { AutomaticAccountSwitchCut } from '../../../providers/accounts/automatic-switch-adapter'
import {
  countClaudeSessionHolders,
  resolveHostClaudePaneFolder
} from '../../session-lifecycle/projection/claude-host-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'

export type ClaudeTerminalCutCandidate = {
  pty: Pick<
    RuntimePtyWorktreeRecord,
    'ptyId' | 'worktreeId' | 'connectionId' | 'connected' | 'incarnationId' | 'isWsl'
  >
  paneKey: string
  row: AgentStatusIpcPayload | undefined
  session: AgentProviderSessionMetadata | null
  restarted?: { accountId: string | null | undefined }
  heldByAgentTeams: boolean
}
export type ClaudeLimitedPaneHost = {
  getSettings: () => AccountSwitchSettings
  launchEnv: () => NodeJS.ProcessEnv
  isWorkspaceAsleep: (worktreeId: string) => boolean
  getClaudeAccountsSnapshot: () => ClaudeRateLimitAccountsState
  getClaudeConfigDirectory: () => string | null
  getSelectionEpoch: () => number
  attemptedCuts: Set<string>
  restartingPanes: Set<string>
  restartedPanes: Map<
    string,
    { session: AgentProviderSessionMetadata; accountId: string | null | undefined }
  >
  getCandidate: (ptyId: string) => ClaudeTerminalCutCandidate | null
  isClaudeForeground: (ptyId: string) => Promise<boolean>
  restartInPlace: (
    ptyId: string,
    session: { agent: 'claude'; providerSession: AgentProviderSessionMetadata; prompt?: string },
    stillCurrent: () => Promise<boolean>
  ) => Promise<{ ok: true; ptyId: string } | { ok: false; reason: string }>
}
export function readClaudeTerminalCutCandidate(
  src: {
    ptysById: ReadonlyMap<string, RuntimePtyWorktreeRecord>
    handleByPtyId: ReadonlyMap<string, string>
    claudeAgentTeams: { holdsHandle: (h: string) => boolean }
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    restartedPanes: ClaudeLimitedPaneHost['restartedPanes']
  },
  id: string
): ClaudeTerminalCutCandidate | null {
  const pty = src.ptysById.get(id)
  const key =
    pty && pty.connectionId === null && !isRemoteRuntimePtyId(pty.ptyId) && !pty.isWsl
      ? src.paneKeyOfPty(pty)
      : null
  const row = key
    ? src.getAgentStatusRowsForPane(key).find((c) => c.agentType === 'claude')
    : undefined
  if (!pty || !key || !row || row.structuredHost || row.executionHost === 'shared') {
    return null
  }
  const session = normalizeAgentProviderSession(row.providerSession)
  if (session && !row.providerSessionOnly) {
    src.restartedPanes.delete(pty.ptyId)
  }
  const h = src.handleByPtyId.get(pty.ptyId)
  return {
    pty,
    paneKey: key,
    row,
    session,
    restarted: src.restartedPanes.get(pty.ptyId),
    heldByAgentTeams: h !== undefined && src.claudeAgentTeams.holdsHandle(h)
  }
}
const isEligibleLocalClaudePane = (
  { pty, row, heldByAgentTeams, session }: ClaudeTerminalCutCandidate,
  isAsleep: (worktreeId: string) => boolean
) =>
  Boolean(
    pty.connected &&
    pty.connectionId === null &&
    !isRemoteRuntimePtyId(pty.ptyId) &&
    !pty.isWsl &&
    row?.executionHost !== 'shared' &&
    !heldByAgentTeams &&
    session?.id &&
    !isAsleep(pty.worktreeId)
  )
export function claudePaneLimitFact(row: AgentStatusIpcPayload | undefined) {
  const f = row?.agentType === 'claude' && !row.structuredHost ? row.mainAgent?.failure : undefined
  const at = row?.mainAgent?.stateStartedAt
  const fact =
    f &&
    typeof at === 'number' &&
    Number.isFinite(at) &&
    !claudePooledUsageLimit(f.message ?? '', at)
      ? claudeStopFailureFact(f, at)
      : null
  return fact?.kind === 'usageLimitReached'
    ? {
        stateStartedAt: at!,
        ...(fact.usageLimit?.resetsAt !== undefined ? { resetsAt: fact.usageLimit.resetsAt } : {})
      }
    : null
}
export function collectClaudeTerminalUsageLimitCuts(input: {
  panes: readonly ClaudeTerminalCutCandidate[]
  saved: readonly ClaudeManagedAccount[]
  host: ClaudeHostFolders
  isWorkspaceAsleep: (worktreeId: string) => boolean
  platform?: NodeJS.Platform
}): AutomaticAccountSwitchCut[] {
  const { panes, saved, host, isWorkspaceAsleep, platform = process.platform } = input
  const holders = countClaudeSessionHolders(panes)
  const cuts: AutomaticAccountSwitchCut[] = []
  for (const pane of panes) {
    const { pty, paneKey, row, session, restarted } = pane
    if (
      !isEligibleLocalClaudePane(pane, isWorkspaceAsleep) ||
      !session?.transcriptPath ||
      (holders.get(session.id) ?? 0) > 1
    ) {
      continue
    }
    const limit = claudePaneLimitFact(row)
    const f = limit
      ? resolveHostClaudePaneFolder(restarted, session.transcriptPath, saved, host, platform)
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
    const home: AgentSessionAccountHome = { variable: 'CLAUDE_CONFIG_DIR', path }
    cuts.push({
      id: `terminal:${pty.worktreeId}:${paneKey}`,
      subject: {
        provider: 'claude',
        wslDistro: null,
        accountHome: home,
        transcriptPath: session.transcriptPath
      },
      cut: {
        turnItemId: `${session.id}:${limit.stateStartedAt}`,
        turnEndedAt: limit.stateStartedAt,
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
        stateStartedAt: limit.stateStartedAt,
        sessionId: session.id,
        transcriptPath: session.transcriptPath
      }
    })
  }
  return cuts
}
export function isClaudeTerminalUsageLimitCutCurrent(
  cut: AutomaticAccountSwitchCut,
  live: ClaudeTerminalCutCandidate | null,
  isAsleep: (worktreeId: string) => boolean
): boolean {
  return Boolean(
    cut.pane &&
    live &&
    isEligibleLocalClaudePane(live, isAsleep) &&
    live.pty.ptyId === cut.pane.ptyId &&
    (live.pty.incarnationId ?? null) === cut.pane.incarnationId &&
    live.session?.id === cut.pane.sessionId &&
    claudePaneLimitFact(live.row)?.stateStartedAt === cut.pane.stateStartedAt
  )
}
export function isClaudeCutFollowable(
  cut: AutomaticAccountSwitchCut,
  host: ClaudeLimitedPaneHost,
  now: number,
  snap: ClaudeRateLimitAccountsState,
  checkAttempted: boolean,
  cand = cut.pane ? host.getCandidate(cut.pane.ptyId) : null
): boolean {
  const s = host.getSettings()
  const floor = automaticAccountSwitchAfter(s, 'claude')
  const f =
    cut.pane &&
    floor < now &&
    cut.cut.turnEndedAt > floor &&
    cutCooldownResetAt(cut.cut, now) > now &&
    (!checkAttempted || !host.attemptedCuts.has(automaticSwitchCutIdentity(cut.id, cut.cut))) &&
    isClaudeTerminalUsageLimitCutCurrent(cut, cand, host.isWorkspaceAsleep)
      ? resolveHostClaudePaneFolder(
          host.restartedPanes.get(cut.pane.ptyId),
          cut.pane.transcriptPath,
          s.claudeManagedAccounts ?? [],
          snap,
          process.platform
        )
      : undefined
  return (
    Boolean(f && f.kind !== 'own-folder') &&
    !isClaudePaneOnAccount(f, claudeLaunchAccountId(snap, snap.activeAccountId), snap)
  )
}
