import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionAccountHome } from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { HostUsageLimitCut } from '../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-chain'
import type { AutomaticAccountSwitchSkipReason } from './automatic-switch-reason'

export type AutomaticSwitchProvider = AgentSessionRecord['provider']

export type AutomaticAccountSwitchSubject = {
  provider: AutomaticSwitchProvider
  model?: string
  wslDistro: string | null
  accountHome: AgentSessionAccountHome | null | undefined
  transcriptPath?: string
}

export type AutomaticAccountSwitchCut = {
  id: string
  record?: AgentSessionRecord
  subject: AutomaticAccountSwitchSubject
  cut: HostUsageLimitCut & { turnEndedAt: number }
  home: AgentSessionAccountHome
  launchedAccountId?: string
  pane?: {
    ptyId: string
    worktreeId: string
    paneKey: string
    incarnationId: string | null
    stateStartedAt: number
    sessionId: string
    transcriptPath: string
  }
}

export type HostAutomaticAccountSwitchRequest = {
  provider: AutomaticSwitchProvider
  hostId: string
  cuts: readonly AutomaticAccountSwitchCut[]
  isCurrent: (cut: AutomaticAccountSwitchCut) => boolean
  commitAtCut: <T>(cut: AutomaticAccountSwitchCut, run: () => Promise<T>) => Promise<T | undefined>
}

export type AutomaticAccountSwitchSkip = {
  cut: AutomaticAccountSwitchCut
  reason: AutomaticAccountSwitchSkipReason
}

export type AutomaticAccountSwitchResult =
  | (AutomaticAccountSwitchCut & {
      movedTo?: string
      handled?: readonly AutomaticAccountSwitchCut[]
      skippedReasons?: readonly AutomaticAccountSwitchSkip[]
    })
  | { reasons: readonly AutomaticAccountSwitchSkip[] }

export type AutomaticSwitchAdapter = {
  provider: AutomaticSwitchProvider
  label: string
  after(): number
  idle(): boolean
  stateKey(now: number): string
  holdsAcquire?: boolean
  switch(
    request: HostAutomaticAccountSwitchRequest
  ): Promise<AutomaticAccountSwitchResult | undefined>
}
