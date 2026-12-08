// Routes automatic Claude switches through onClaudeAccountSelected and restarts limited panes.
import type * as mg from '../../../../shared/agent-accounts/managed-account-types'
import * as fl from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import { isLegacyAgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentProviderSessionMetadata } from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import * as hs from '../../../../shared/settings/host-owned-settings'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
import { getSelectedClaudeAccountIdInState } from '../../../claude-accounts/selection/runtime-selection'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import * as sw from '../../../providers/accounts/automatic-account-switch'
import { hostCooldownAccountKey } from '../../../providers/accounts/next-account-resolution'
import type * as ad from '../../../providers/accounts/automatic-switch-adapter'
import { readAgentPaneForeground } from '../../session-lifecycle/projection/agent-pane-foreground-read'
import { resolveHostClaudePaneFolder } from '../../session-lifecycle/projection/claude-host-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import * as cm from './terminal-usage-limit-cuts'

type Cut = ad.AutomaticAccountSwitchCut
type Snap = mg.ClaudeRateLimitAccountsState
export type ClaudeLimitedPaneHost = {
  getSettings: () => sw.AccountSwitchSettings
  launchEnv: () => NodeJS.ProcessEnv
  isWorkspaceAsleep: (w: string) => boolean
  getClaudeAccountsSnapshot: () => Snap
  getClaudeConfigDirectory: () => string | null
  getSelectionEpoch: () => number
  attemptedCuts: Set<string>
  restartingPanes: Set<string>
  restartedPanes: Map<string, cm.RestartedClaudePane>
  getCandidate: (ptyId: string) => cm.ClaudeTerminalCutCandidate | null
  isClaudeForeground: (ptyId: string) => Promise<boolean>
  restartInPlace: (
    ptyId: string,
    session: { agent: 'claude'; providerSession: AgentProviderSessionMetadata; prompt?: string },
    stillCurrent: () => Promise<boolean>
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
  c: Cut,
  h: ClaudeLimitedPaneHost,
  now: number,
  snap: Snap,
  chk: boolean,
  cand = c.pane ? h.getCandidate(c.pane.ptyId) : null
) => {
  const s = h.getSettings()
  const floor = hs.automaticAccountSwitchAfter(s, 'claude')
  const f =
    c.pane &&
    floor < now &&
    c.cut.turnEndedAt > floor &&
    hs.cutCooldownResetAt(c.cut, now) > now &&
    (!chk || !h.attemptedCuts.has(sw.automaticSwitchCutIdentity(c.id, c.cut))) &&
    cm.isClaudeTerminalUsageLimitCutCurrent(c, cand, h.isWorkspaceAsleep)
      ? resolveHostClaudePaneFolder(
          h.restartedPanes.get(c.pane.ptyId),
          c.pane.transcriptPath,
          s.claudeManagedAccounts ?? [],
          snap,
          process.platform
        )
      : undefined
  return (
    Boolean(f && f.kind !== 'own-folder') &&
    !fl.isClaudePaneOnAccount(f, fl.claudeLaunchAccountId(snap, snap.activeAccountId), snap)
  )
}
export function createClaudeTerminalSwitchBridge(
  src: Parameters<typeof cm.readClaudeTerminalCutCandidate>[0] &
    Omit<ClaudeLimitedPaneHost, 'attemptedCuts' | 'getCandidate' | 'isClaudeForeground'> & {
      getAgentProviderSessionRows: () => readonly AgentStatusIpcPayload[]
      subscribeAgentStatusRowChanges: (listener: (paneKey: string) => void) => () => void
      getPtyRecordForPaneKey: (paneKey: string) => RuntimePtyWorktreeRecord | null
      getAgentRowsForProviderSession: (
        agent: 'claude',
        session: AgentProviderSessionMetadata
      ) => readonly AgentStatusIpcPayload[]
      ptyController: Parameters<typeof readAgentPaneForeground>[0]
      onClaudeAccountSelected: (change: mg.ClaudeAccountSelectionChange) => Promise<unknown>
    }
) {
  const host: ClaudeLimitedPaneHost = {
    ...src,
    attemptedCuts: new Set<string>(),
    getCandidate: (id) => cm.readClaudeTerminalCutCandidate(src, id),
    isClaudeForeground: async (id) =>
      (await readAgentPaneForeground(src.ptyController, id, 'claude')) === true
  }
  const isCurrent = (c: Cut) =>
    cm.isClaudeTerminalUsageLimitCutCurrent(
      c,
      c.pane ? host.getCandidate(c.pane.ptyId) : null,
      src.isWorkspaceAsleep
    )
  // Limited panes come from row mutations, so a sweep never inventories every row or terminal.
  const limited = new Set<string>()
  let seeded = false
  const isLimited = (k: string) =>
    src.getAgentStatusRowsForPane(k).some((r) => cm.claudePaneLimitFact(r) !== null)
  src.subscribeAgentStatusRowChanges(
    (k) => void (seeded && (isLimited(k) ? limited.add(k) : limited.delete(k)))
  )
  const paneOf = (k: string) => {
    const pty = src.restartingPanes.has(k) ? null : src.getPtyRecordForPaneKey(k)
    return pty?.connected ? host.getCandidate(pty.ptyId) : null
  }
  const terminalUsageLimitCuts = (): Cut[] => {
    host.restartedPanes.forEach(
      (_, id) => !src.ptysById.get(id)?.connected && host.restartedPanes.delete(id)
    )
    const cur = src.getSettings()
    const on = hs.automaticAccountSwitchAfter(cur, 'claude') < Date.now()
    for (const r of on && !seeded ? src.getAgentProviderSessionRows() : []) {
      void (cm.claudePaneLimitFact(r) && limited.add(r.paneKey))
    }
    seeded ||= on
    const panes = on ? [...limited].flatMap((k) => paneOf(k) ?? []) : []
    const snap = panes.length ? readSnap(host) : null
    if (!snap) {
      host.attemptedCuts.clear()
      return []
    }
    const mates = panes.flatMap((p) =>
      p.session ? src.getAgentRowsForProviderSession('claude', p.session).map((r) => r.paneKey) : []
    )
    const cuts = cm.collectClaudeTerminalUsageLimitCuts(
      [...new Set(mates)].flatMap((k) => paneOf(k) ?? []),
      cur.claudeManagedAccounts ?? [],
      snap,
      src.isWorkspaceAsleep
    )
    const live = new Set(cuts.map((c) => sw.automaticSwitchCutIdentity(c.id, c.cut)))
    host.attemptedCuts.forEach((id) => live.has(id) || host.attemptedCuts.delete(id))
    return cuts
  }
  return {
    selectClaude: async (
      sel: {
        selectHostAccountIfIdle: (
          id: string,
          c: (idle: () => boolean) => void
        ) => Promise<{ activeAccountId: string | null } | undefined>
      },
      id: string,
      beforeCommit: (stillIdle: () => boolean) => void
    ) => {
      const before = host.getClaudeAccountsSnapshot()
      const moved = await sel.selectHostAccountIfIdle(id, beforeCommit)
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
    isTerminalUsageLimitCutCurrent: isCurrent,
    followTerminalUsageLimitCuts: async (
      p: ad.AutomaticSwitchProvider,
      c: readonly Cut[],
      active?: () => boolean
    ) => (p === 'claude' ? followLimitedClaudePanesWithHost(c, host, undefined, active) : undefined)
  }
}
export async function followLimitedClaudePanesWithHost(
  cuts: readonly Cut[],
  host: ClaudeLimitedPaneHost,
  now = Date.now(),
  active: () => boolean = () => true
): Promise<void> {
  const keyOf = (p: NonNullable<Cut['pane']>) => `${p.worktreeId}\0${p.paneKey}`
  const paneCuts = cuts.filter(
    (c) =>
      c.pane &&
      c.subject.provider === 'claude' &&
      !host.attemptedCuts.has(sw.automaticSwitchCutIdentity(c.id, c.cut)) &&
      !host.restartingPanes.has(keyOf(c.pane))
  )
  const s = host.getSettings()
  let snapEpoch = host.getSelectionEpoch()
  let snap =
    paneCuts.length && hs.automaticAccountSwitchAfter(s, 'claude') < now ? readSnap(host) : null
  const checked = new Map<string, Promise<boolean>>()
  const nonSub = (d: string | null | undefined) =>
    d ? (checked.get(d) ?? checked.set(d, hasClaudeNonSubscriptionSettingsEnv(d)).get(d)!) : false
  const sel = snap ? fl.claudeLaunchAccountId(snap, snap.activeAccountId) : null
  const dest =
    sel &&
    (s.claudeManagedAccounts?.find((a) => a.id === sel)?.managedAuthPath ??
      snap?.accounts.find((a) => a.id === sel)?.home)
  if (
    !snap ||
    CLAUDE_NON_SUBSCRIPTION_ENV.some((k) => host.launchEnv()[k]?.trim()) ||
    (await nonSub(host.getClaudeConfigDirectory())) ||
    (await nonSub(dest)) ||
    (s.accountCooldowns?.claude?.[hostCooldownAccountKey('claude', sel)] ?? 0) > now
  ) {
    return
  }
  const prompt = s.nativeChatAutoContinueAfterUsageLimit
    ? NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    : undefined
  for (const cut of paneCuts) {
    if (!active() || hs.automaticAccountSwitchAfter(host.getSettings(), 'claude') >= now) {
      break
    }
    const p = cut.pane!
    const cutId = sw.automaticSwitchCutIdentity(cut.id, cut.cut)
    const key = keyOf(p)
    const cand =
      !host.attemptedCuts.has(cutId) && !host.restartingPanes.has(key)
        ? host.getCandidate(p.ptyId)
        : null
    const epoch = cand?.session ? host.getSelectionEpoch() : snapEpoch
    void (epoch !== snapEpoch && ([snap, snapEpoch] = [readSnap(host), epoch]))
    if (
      !cand?.session ||
      !snap ||
      !canFollow(cut, host, now, snap, true, cand) ||
      (isLegacyAgentSessionAccountHome(cut.home) && (await nonSub(cut.home.path))) ||
      !active()
    ) {
      continue
    }
    host.attemptedCuts.add(cutId)
    host.restartingPanes.add(key)
    try {
      const ok = (cur = readSnap(host)) => Boolean(cur && canFollow(cut, host, now, cur, false))
      const res = await host.restartInPlace(
        p.ptyId,
        { agent: 'claude', providerSession: cand.session, ...(prompt ? { prompt } : {}) },
        async () => ok() && (await host.isClaudeForeground(p.ptyId)) && active()
      )
      if (res.ok) {
        host.attemptedCuts.delete(cutId)
        host.restartedPanes.set(res.ptyId, {
          session: cand.session,
          accountId:
            host.getSelectionEpoch() === epoch
              ? fl.claudeLaunchAccountId(snap, snap.activeAccountId)
              : undefined
        })
      }
    } catch (error) {
      console.warn('[runtime] failed to restart limited Claude terminal', p.ptyId, error)
    } finally {
      host.restartingPanes.delete(key)
    }
  }
}
