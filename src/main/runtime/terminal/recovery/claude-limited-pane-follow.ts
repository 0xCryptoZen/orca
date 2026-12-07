// Routes automatic Claude switches through onClaudeAccountSelected and restarts limited panes.
import type {
  ClaudeAccountSelectionChange,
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
  claudePaneLimitFact,
  collectClaudeTerminalUsageLimitCuts,
  isClaudeTerminalUsageLimitCutCurrent,
  readClaudeTerminalCutCandidate,
  type ClaudeTerminalCutCandidate,
  type RestartedClaudePane
} from './terminal-usage-limit-cuts'

type Cut = AutomaticAccountSwitchCut
type SelectHostIfIdle = (
  id: string,
  c: (idle: () => boolean) => void
) => Promise<{ activeAccountId: string | null } | undefined>
export type ClaudeLimitedPaneHost = {
  getSettings: () => AccountSwitchSettings
  launchEnv: () => NodeJS.ProcessEnv
  isWorkspaceAsleep: (worktreeId: string) => boolean
  getClaudeAccountsSnapshot: () => ClaudeRateLimitAccountsState
  getClaudeConfigDirectory: () => string | null
  getSelectionEpoch: () => number
  attemptedCuts: Set<string>
  restartingPanes: Set<string>
  restartedPanes: Map<string, RestartedClaudePane>
  getCandidate: (ptyId: string) => ClaudeTerminalCutCandidate | null
  isClaudeForeground: (ptyId: string) => Promise<boolean>
  restartInPlace: (
    ptyId: string,
    session: { agent: 'claude'; providerSession: AgentProviderSessionMetadata; prompt?: string },
    stillCurrent: () => Promise<boolean>,
    beforeStop?: () => boolean
  ) => Promise<{ ok: true; ptyId: string } | { ok: false; reason: string }>
}
const readSnap = (h: Pick<ClaudeLimitedPaneHost, 'getClaudeAccountsSnapshot'>) => {
  try {
    return h.getClaudeAccountsSnapshot()
  } catch {
    return null
  }
}
const canFollow = (
  cut: Cut,
  host: ClaudeLimitedPaneHost,
  now: number,
  snap: ClaudeRateLimitAccountsState,
  checkAttempted: boolean,
  cand = cut.pane ? host.getCandidate(cut.pane.ptyId) : null
) => {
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
export function createClaudeTerminalSwitchBridge(
  src: Parameters<typeof readClaudeTerminalCutCandidate>[0] &
    Omit<ClaudeLimitedPaneHost, 'attemptedCuts' | 'getCandidate' | 'isClaudeForeground'> & {
      listClaudePanes: () => readonly { pty: RuntimePtyWorktreeRecord }[]
      getAgentProviderSessionRows: () => readonly AgentStatusIpcPayload[]
      ptyController: Parameters<typeof readAgentPaneForeground>[0]
      onClaudeAccountSelected: (change: ClaudeAccountSelectionChange) => Promise<unknown>
    }
) {
  const host: ClaudeLimitedPaneHost = {
    ...src,
    attemptedCuts: new Set<string>(),
    getCandidate: (id) => readClaudeTerminalCutCandidate(src, id),
    isClaudeForeground: async (id) =>
      (await readAgentPaneForeground(src.ptyController, id, 'claude')) === true
  }
  const terminalUsageLimitCuts = (): Cut[] => {
    host.restartedPanes.forEach(
      (_, id) => !src.ptysById.get(id)?.connected && host.restartedPanes.delete(id)
    )
    const cur = src.getSettings()
    const snap =
      automaticAccountSwitchAfter(cur, 'claude') < Date.now() &&
      src.getAgentProviderSessionRows().some((r) => claudePaneLimitFact(r) !== null)
        ? readSnap(host)
        : null
    if (!snap) {
      host.attemptedCuts.clear()
      return []
    }
    const cuts = collectClaudeTerminalUsageLimitCuts({
      panes: src
        .listClaudePanes()
        .map(({ pty }) => host.getCandidate(pty.ptyId))
        .filter((c): c is ClaudeTerminalCutCandidate => c !== null),
      saved: cur.claudeManagedAccounts ?? [],
      host: snap,
      isWorkspaceAsleep: src.isWorkspaceAsleep
    })
    const liveIds = new Set(cuts.map((c) => automaticSwitchCutIdentity(c.id, c.cut)))
    host.attemptedCuts.forEach((id) => liveIds.has(id) || host.attemptedCuts.delete(id))
    return cuts
  }
  return {
    selectClaude: async (
      selection: { selectHostAccountIfIdle: SelectHostIfIdle },
      id: string,
      beforeCommit: (stillIdle: () => boolean) => void
    ) => {
      const before = host.getClaudeAccountsSnapshot()
      const moved = await selection.selectHostAccountIfIdle(id, beforeCommit)
      if (moved?.activeAccountId === id) {
        const after = host.getClaudeAccountsSnapshot()
        const target = { runtime: 'host' as const }
        const excludePtyIds = terminalUsageLimitCuts().flatMap((c) =>
          canFollow(c, host, Date.now(), after, true) ? [c.pane!.ptyId] : []
        )
        void src.onClaudeAccountSelected({
          target,
          before: { state: before, accountId: getSelectedClaudeAccountIdInState(before, target) },
          after: { state: after, accountId: getSelectedClaudeAccountIdInState(after, target) },
          ...(excludePtyIds.length ? { excludePtyIds } : {})
        })
      }
      return moved
    },
    terminalUsageLimitCuts,
    isTerminalUsageLimitCutCurrent: (c: Cut) =>
      isClaudeTerminalUsageLimitCutCurrent(
        c,
        c.pane ? host.getCandidate(c.pane.ptyId) : null,
        src.isWorkspaceAsleep
      ),
    followTerminalUsageLimitCuts: async (provider: AutomaticSwitchProvider, cuts: readonly Cut[]) =>
      provider === 'claude' ? followLimitedClaudePanesWithHost(cuts, host) : undefined
  }
}
export async function followLimitedClaudePanesWithHost(
  cuts: readonly Cut[],
  host: ClaudeLimitedPaneHost,
  now = Date.now()
): Promise<void> {
  const paneCuts = cuts.filter((c) => c.pane && c.subject.provider === 'claude')
  const s = host.getSettings()
  const init =
    paneCuts.length && automaticAccountSwitchAfter(s, 'claude') < now ? readSnap(host) : null
  const env = host.launchEnv()
  const checked = new Map<string, Promise<boolean>>()
  const nonSub = (d: string | null | undefined) =>
    d ? (checked.get(d) ?? checked.set(d, hasClaudeNonSubscriptionSettingsEnv(d)).get(d)!) : false
  const sel = init ? claudeLaunchAccountId(init, init.activeAccountId) : null
  const destDir = sel
    ? (s.claudeManagedAccounts?.find((a) => a.id === sel)?.managedAuthPath ??
      init?.accounts.find((a) => a.id === sel)?.home)
    : undefined
  if (
    !init ||
    CLAUDE_NON_SUBSCRIPTION_ENV.some((k) => env[k]?.trim()) ||
    (await nonSub(host.getClaudeConfigDirectory())) ||
    (await nonSub(destDir)) ||
    (s.accountCooldowns?.claude?.[hostCooldownAccountKey('claude', sel)] ?? 0) > now
  ) {
    return
  }
  const prompt = s.nativeChatAutoContinueAfterUsageLimit
    ? NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    : undefined
  for (const cut of paneCuts) {
    if (automaticAccountSwitchAfter(host.getSettings(), 'claude') >= now) {
      break
    }
    const p = cut.pane!
    const cutId = automaticSwitchCutIdentity(cut.id, cut.cut)
    const key = `${p.worktreeId}\0${p.paneKey}`
    const cand = host.getCandidate(p.ptyId)
    const epoch = host.getSelectionEpoch()
    const snap = readSnap(host)
    if (
      !snap ||
      !cand?.session ||
      host.restartingPanes.has(key) ||
      !canFollow(cut, host, now, snap, true, cand) ||
      (isLegacyAgentSessionAccountHome(cut.home) && (await nonSub(cut.home.path)))
    ) {
      continue
    }
    host.attemptedCuts.add(cutId)
    host.restartingPanes.add(key)
    try {
      const checkCut = (cur = readSnap(host)) =>
        Boolean(cur && canFollow(cut, host, now, cur, false))
      const res = await host.restartInPlace(
        p.ptyId,
        { agent: 'claude', providerSession: cand.session, ...(prompt ? { prompt } : {}) },
        async () => checkCut() && (await host.isClaudeForeground(p.ptyId)),
        checkCut
      )
      if (res.ok) {
        host.attemptedCuts.delete(cutId)
        const acc = claudeLaunchAccountId(snap, snap.activeAccountId)
        host.restartedPanes.set(res.ptyId, {
          session: cand.session,
          accountId: host.getSelectionEpoch() === epoch ? acc : undefined
        })
      }
    } catch (error) {
      console.warn('[runtime] failed to restart limited Claude terminal', p.ptyId, error)
    } finally {
      host.restartingPanes.delete(key)
    }
  }
}
