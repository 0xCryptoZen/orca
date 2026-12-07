// Routes automatic Claude switches through onClaudeAccountSelected and restarts limited panes.

import type {
  ClaudeAccountSelectionChange,
  ClaudeManagedAccount,
  ClaudeRateLimitAccountsState
} from '../../../../shared/agent-accounts/managed-account-types'
import {
  claudeLaunchAccountId,
  isClaudePaneOnAccount
} from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import { isLegacyAgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentProviderSessionMetadata } from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import {
  automaticAccountSwitchAfter,
  cutCooldownResetAt
} from '../../../../shared/settings/host-owned-settings'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
import type { ClaudeAccountService } from '../../../claude-accounts/service'
import { getSelectedClaudeAccountIdInState } from '../../../claude-accounts/selection/runtime-selection'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import {
  automaticSwitchCutIdentity,
  type AccountSwitchSettings
} from '../../../providers/accounts/automatic-account-switch'
import { hostCooldownAccountKey } from '../../../providers/accounts/next-account-resolution'
import type {
  AutomaticAccountSwitchCut,
  AutomaticSwitchProvider
} from '../../../providers/accounts/automatic-switch-adapter'
import { readAgentPaneForeground } from '../../session-lifecycle/projection/agent-pane-foreground-read'
import { resolveHostClaudePaneFolder } from '../../session-lifecycle/projection/claude-host-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import {
  candidateOfClaudePty,
  collectClaudeTerminalUsageLimitCuts,
  isClaudeTerminalUsageLimitCutCurrent,
  type ClaudeTerminalCutCandidate
} from './terminal-usage-limit-cuts'

type RestartedPaneMap = Map<
  string,
  { session: AgentProviderSessionMetadata; accountId: string | null | undefined }
>

export type ClaudeLimitedPaneHost = {
  getClaudeAccountsSnapshot: () => ClaudeRateLimitAccountsState
  getClaudeConfigDirectory: () => string | null
  getSelectionEpoch: () => number
  attemptedCuts: Set<string>
  restartingPanes: Set<string>
  restartedPanes: RestartedPaneMap
  getCandidate: (ptyId: string) => ClaudeTerminalCutCandidate | null
  isClaudeForeground: (ptyId: string) => Promise<boolean>
  restartInPlace: (
    ptyId: string,
    session: { agent: 'claude'; providerSession: AgentProviderSessionMetadata; prompt?: string },
    stillCurrent: () => Promise<boolean>
  ) => Promise<{ ok: true; ptyId: string } | { ok: false; reason: string }>
}

function isPaneOffSelectedAccount(
  restarted: { accountId: string | null | undefined } | undefined,
  transcriptPath: string,
  saved: readonly ClaudeManagedAccount[],
  snapshot: ClaudeRateLimitAccountsState
): boolean {
  const folder = resolveHostClaudePaneFolder(
    restarted,
    transcriptPath,
    saved,
    snapshot,
    process.platform
  )
  const selected = claudeLaunchAccountId(snapshot, snapshot.activeAccountId)
  return (
    Boolean(folder && folder.kind !== 'own-folder') &&
    !isClaudePaneOnAccount(folder, selected, snapshot)
  )
}

export function createClaudeTerminalSwitchBridge(
  src: Pick<
    ClaudeLimitedPaneHost,
    | 'getClaudeAccountsSnapshot'
    | 'getClaudeConfigDirectory'
    | 'getSelectionEpoch'
    | 'restartInPlace'
  > & {
    settings: () => AccountSwitchSettings
    launchEnv: () => NodeJS.ProcessEnv
    isWorkspaceAsleep: (worktreeId: string) => boolean
    ptysById: ReadonlyMap<string, RuntimePtyWorktreeRecord>
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    isHeldByAgentTeams: (ptyId: string) => boolean
    restartingPanes: Set<string>
    restartedPanes: RestartedPaneMap
    ptyController: Parameters<typeof readAgentPaneForeground>[0]
    onClaudeAccountSelected: (change: ClaudeAccountSelectionChange) => Promise<unknown>
  }
) {
  const candidate = (pty: RuntimePtyWorktreeRecord) => candidateOfClaudePty(pty, src)
  const host: ClaudeLimitedPaneHost = {
    ...src,
    attemptedCuts: new Set<string>(),
    getCandidate: (ptyId) => {
      const pty = src.ptysById.get(ptyId)
      return pty ? candidate(pty) : null
    },
    isClaudeForeground: async (ptyId) =>
      (await readAgentPaneForeground(src.ptyController, ptyId, 'claude')) === true
  }
  const terminalUsageLimitCuts = (): AutomaticAccountSwitchCut[] => {
    for (const ptyId of host.restartedPanes.keys()) {
      if (!src.ptysById.get(ptyId)?.connected) {
        host.restartedPanes.delete(ptyId)
      }
    }
    try {
      const panes = [...src.ptysById.values()].flatMap((pty) => {
        const c = pty.connected ? candidate(pty) : null
        return c && !src.restartingPanes.has(`${pty.worktreeId}\0${c.paneKey}`) ? [c] : []
      })
      const cuts = collectClaudeTerminalUsageLimitCuts({
        panes,
        saved: src.settings().claudeManagedAccounts ?? [],
        host: host.getClaudeAccountsSnapshot(),
        isWorkspaceAsleep: src.isWorkspaceAsleep
      })
      const liveIds = new Set(cuts.map((c) => automaticSwitchCutIdentity(c.id, c.cut)))
      host.attemptedCuts.forEach((id) => liveIds.has(id) || host.attemptedCuts.delete(id))
      return cuts
    } catch {
      return []
    }
  }
  return {
    selectClaude: async (
      selection: ClaudeAccountService,
      id: string,
      beforeCommit: (stillIdle: () => boolean) => void
    ) => {
      const before = selection.listAccounts()
      const after = await selection.selectHostAccountIfIdle(id, beforeCommit)
      if (after && after.activeAccountId === id) {
        const target = { runtime: 'host' as const }
        const now = Date.now()
        const currentSettings = src.settings()
        const floor = automaticAccountSwitchAfter(currentSettings, 'claude')
        const saved = currentSettings.claudeManagedAccounts ?? []
        const excludePtyIds = terminalUsageLimitCuts().flatMap((c) =>
          c.pane &&
          c.cut.turnEndedAt > floor &&
          cutCooldownResetAt(c.cut, now) > now &&
          !host.attemptedCuts.has(automaticSwitchCutIdentity(c.id, c.cut)) &&
          isPaneOffSelectedAccount(
            host.restartedPanes.get(c.pane.ptyId),
            c.pane.transcriptPath,
            saved,
            after
          )
            ? [c.pane.ptyId]
            : []
        )
        void src.onClaudeAccountSelected({
          target,
          before: { state: before, accountId: getSelectedClaudeAccountIdInState(before, target) },
          after: { state: after, accountId: getSelectedClaudeAccountIdInState(after, target) },
          ...(excludePtyIds.length ? { excludePtyIds } : {})
        })
      }
      return after
    },
    terminalUsageLimitCuts,
    isTerminalUsageLimitCutCurrent: (cut: AutomaticAccountSwitchCut) =>
      Boolean(
        cut.pane &&
        isClaudeTerminalUsageLimitCutCurrent(
          cut,
          host.getCandidate(cut.pane.ptyId),
          src.isWorkspaceAsleep
        )
      ),
    followTerminalUsageLimitCuts: async (
      provider: AutomaticSwitchProvider,
      cuts: readonly AutomaticAccountSwitchCut[]
    ) => {
      if (provider === 'claude') {
        await followLimitedClaudePanesWithHost(cuts, host, {
          getSettings: src.settings,
          continueAfterLimit: src.settings().nativeChatAutoContinueAfterUsageLimit === true,
          launchEnv: src.launchEnv,
          isWorkspaceAsleep: src.isWorkspaceAsleep
        })
      }
    }
  }
}

/** Restarts limited Claude panes whose account is no longer the host's selected account. */
export async function followLimitedClaudePanesWithHost(
  cuts: readonly AutomaticAccountSwitchCut[],
  host: ClaudeLimitedPaneHost,
  options: {
    getSettings: () => AccountSwitchSettings
    continueAfterLimit: boolean
    launchEnv: () => NodeJS.ProcessEnv
    isWorkspaceAsleep: (worktreeId: string) => boolean
    now?: () => number
  }
): Promise<void> {
  const paneCuts = cuts.filter((cut) => cut.pane !== undefined && cut.subject.provider === 'claude')
  const settings = options.getSettings()
  const now = (options.now ?? Date.now)()
  const after = automaticAccountSwitchAfter(settings, 'claude')
  if (!paneCuts.length || after >= now) {
    return
  }
  let snapshot
  try {
    snapshot = host.getClaudeAccountsSnapshot()
  } catch {
    return
  }
  const launchEnv = options.launchEnv()
  const configDir = host.getClaudeConfigDirectory()
  const selectedKey = hostCooldownAccountKey(
    'claude',
    claudeLaunchAccountId(snapshot, snapshot.activeAccountId)
  )
  const envChecks = new Map<string, Promise<boolean>>()
  const hasNonSubEnv = (dir: string) => {
    let check = envChecks.get(dir)
    if (!check) {
      check = hasClaudeNonSubscriptionSettingsEnv(dir)
      envChecks.set(dir, check)
    }
    return check
  }
  if (
    CLAUDE_NON_SUBSCRIPTION_ENV.some((name) => launchEnv[name]?.trim()) ||
    (configDir && (await hasNonSubEnv(configDir))) ||
    (settings.accountCooldowns?.claude?.[selectedKey] ?? 0) > now
  ) {
    return
  }
  const prompt = options.continueAfterLimit ? NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE : undefined
  for (const cut of paneCuts) {
    const pane = cut.pane!
    const cutId = automaticSwitchCutIdentity(cut.id, cut.cut)
    const fullPaneKey = `${pane.worktreeId}\0${pane.paneKey}`
    const candidate = host.getCandidate(pane.ptyId)
    const stillValid = (c: ClaudeTerminalCutCandidate | null, s: ClaudeRateLimitAccountsState) =>
      isClaudeTerminalUsageLimitCutCurrent(cut, c, options.isWorkspaceAsleep) &&
      isPaneOffSelectedAccount(
        host.restartedPanes.get(pane.ptyId),
        pane.transcriptPath,
        options.getSettings().claudeManagedAccounts ?? [],
        s
      )
    if (
      cut.cut.turnEndedAt <= after ||
      cutCooldownResetAt(cut.cut, now) <= now ||
      host.attemptedCuts.has(cutId) ||
      host.restartingPanes.has(fullPaneKey) ||
      !candidate?.session ||
      !stillValid(candidate, snapshot) ||
      (isLegacyAgentSessionAccountHome(cut.home) && (await hasNonSubEnv(cut.home.path)))
    ) {
      continue
    }
    const session = candidate.session
    const epochBefore = host.getSelectionEpoch()
    const beforeHost = host.getClaudeAccountsSnapshot()
    const selectedBefore = claudeLaunchAccountId(beforeHost, beforeHost.activeAccountId)
    host.attemptedCuts.add(cutId)
    host.restartingPanes.add(fullPaneKey)
    try {
      const result = await host.restartInPlace(
        pane.ptyId,
        { agent: 'claude', providerSession: session, ...(prompt ? { prompt } : {}) },
        async () =>
          stillValid(host.getCandidate(pane.ptyId), host.getClaudeAccountsSnapshot()) &&
          host.isClaudeForeground(pane.ptyId)
      )
      if (result.ok) {
        host.attemptedCuts.delete(cutId)
        host.restartedPanes.set(result.ptyId, {
          session,
          accountId: host.getSelectionEpoch() === epochBefore ? selectedBefore : undefined
        })
      }
    } catch (error) {
      console.warn('[runtime] could not restart a usage-limited Claude terminal', {
        ptyId: pane.ptyId,
        error
      })
    } finally {
      host.restartingPanes.delete(fullPaneKey)
    }
  }
}
