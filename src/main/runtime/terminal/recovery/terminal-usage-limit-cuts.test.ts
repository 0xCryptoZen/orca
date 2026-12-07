import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ClaudeManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import type { ClaudeHostFolders } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { buildAgentResumeStartupPlan } from '../../../../shared/agent-launch/startup/tui-agent-resume-startup'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { installClaudeProfileRouter } from '../../../claude-accounts/profiles/routing/claude-profile-installed-router'
import { ClaudeProfileRouter } from '../../../claude-accounts/profiles/routing/claude-profile-router'
import { claudeStateFile } from '../../../claude-accounts/sign-in/claude-account-folder'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import {
  MANAGED_ACCOUNT_LANES,
  switchAccountAfterLimit,
  type AccountSwitchSettings
} from '../../../providers/accounts/automatic-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import {
  collectClaudeTerminalUsageLimitCuts,
  isClaudeTerminalUsageLimitCutCurrent,
  type ClaudeTerminalCutCandidate
} from './terminal-usage-limit-cuts'
import { followLimitedClaudePanesWithHost } from './claude-limited-pane-follow'
import { holdWorkerDispatchForPaneRestart } from '../../session-lifecycle/projection/restart-agent-pane-worker-rebind'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'

const NOW = Date.parse('2026-12-07T18:00:00.000Z')
const STOP_AT = NOW - 5_000

function ptyRecord(overrides: Partial<RuntimePtyWorktreeRecord> = {}): RuntimePtyWorktreeRecord {
  return {
    ptyId: 'pty-1',
    worktreeId: 'wt-1',
    connectionId: null,
    connected: true,
    incarnationId: 'inc-1',
    ...overrides
  } as RuntimePtyWorktreeRecord
}

function claudeRow(overrides: {
  message?: string
  error?: string
  stateStartedAt?: number
  structuredHost?: boolean
  sessionId?: string
  transcriptPath?: string
}): AgentStatusIpcPayload {
  return {
    agentType: 'claude',
    state: 'done',
    ...(overrides.structuredHost ? { structuredHost: true } : {}),
    providerSession: {
      id: overrides.sessionId ?? 'sess-1',
      ...(overrides.transcriptPath ? { transcriptPath: overrides.transcriptPath } : {})
    },
    mainAgent: {
      state: 'done',
      stateStartedAt: overrides.stateStartedAt ?? STOP_AT,
      outcome: 'failure',
      failure: {
        error: overrides.error ?? 'rate_limit',
        message: overrides.message ?? "You've hit your limit · resets 11pm (UTC)"
      }
    }
  } as AgentStatusIpcPayload
}

describe('terminal-usage-limit-cuts', () => {
  it('derives a Claude terminal cut from a StopFailure hook row and rejects pooled, own-folder, WSL, Agent Teams, and shared panes', () => {
    const acctA = '/tmp/orca-test/claude-a'
    const acctB = '/tmp/orca-test/claude-b'
    const saved: ClaudeManagedAccount[] = [
      {
        id: 'acct-a',
        email: 'a@example.test',
        managedAuthPath: acctA,
        lastAuthenticatedAt: NOW - 10_000
      } as ClaudeManagedAccount,
      {
        id: 'acct-b',
        email: 'b@example.test',
        managedAuthPath: acctB,
        lastAuthenticatedAt: NOW - 10_000
      } as ClaudeManagedAccount
    ]
    const host: ClaudeHostFolders = {
      accounts: [
        { id: 'acct-a', email: 'a@example.test', home: acctA } as ClaudeHostFolders['accounts'][0],
        { id: 'acct-b', email: 'b@example.test', home: acctB } as ClaudeHostFolders['accounts'][0]
      ],
      systemDefaultHome: '/tmp/orca-test/system-default'
    }
    const transcriptA = `${acctA}/projects/repo/sess-1.jsonl`
    const validPane: ClaudeTerminalCutCandidate = {
      pty: ptyRecord({ ptyId: 'pty-valid' }),
      paneKey: 'tab-1:leaf-1',
      row: claudeRow({ sessionId: 'sess-1', transcriptPath: transcriptA }),
      session: { key: 'session_id', id: 'sess-1', transcriptPath: transcriptA },
      heldByAgentTeams: false
    }
    const pooledPane: ClaudeTerminalCutCandidate = {
      pty: ptyRecord({ ptyId: 'pty-pooled' }),
      paneKey: 'tab-2:leaf-2',
      row: claudeRow({
        sessionId: 'sess-pooled',
        transcriptPath: `${acctA}/projects/repo/sess-pooled.jsonl`,
        message:
          'All available accounts have exhausted a shared session or weekly usage limit. Earliest reset at 2026-12-08T00:00:00Z.'
      }),
      session: {
        key: 'session_id',
        id: 'sess-pooled',
        transcriptPath: `${acctA}/projects/repo/sess-pooled.jsonl`
      },
      heldByAgentTeams: false
    }
    const ownFolderPane: ClaudeTerminalCutCandidate = {
      pty: ptyRecord({ ptyId: 'pty-own' }),
      paneKey: 'tab-3:leaf-3',
      row: claudeRow({
        sessionId: 'sess-own',
        transcriptPath: '/tmp/custom-claude/projects/repo/sess-own.jsonl'
      }),
      session: {
        key: 'session_id',
        id: 'sess-own',
        transcriptPath: '/tmp/custom-claude/projects/repo/sess-own.jsonl'
      },
      heldByAgentTeams: false
    }
    const wslPane: ClaudeTerminalCutCandidate = {
      pty: ptyRecord({ ptyId: 'pty-wsl', isWsl: true }),
      paneKey: 'tab-4:leaf-4',
      row: claudeRow({ sessionId: 'sess-wsl', transcriptPath: transcriptA }),
      session: { key: 'session_id', id: 'sess-wsl', transcriptPath: transcriptA },
      heldByAgentTeams: false
    }
    const teamPane: ClaudeTerminalCutCandidate = {
      pty: ptyRecord({ ptyId: 'pty-team' }),
      paneKey: 'tab-5:leaf-5',
      row: claudeRow({
        sessionId: 'sess-team',
        transcriptPath: `${acctA}/projects/repo/sess-team.jsonl`
      }),
      session: {
        key: 'session_id',
        id: 'sess-team',
        transcriptPath: `${acctA}/projects/repo/sess-team.jsonl`
      },
      heldByAgentTeams: true
    }

    const cuts = collectClaudeTerminalUsageLimitCuts({
      panes: [validPane, pooledPane, ownFolderPane, wslPane, teamPane],
      saved,
      host,
      isWorkspaceAsleep: () => false,
      platform: 'linux'
    })

    expect(cuts).toHaveLength(1)
    expect(cuts[0]).toMatchObject({
      id: 'terminal:wt-1:tab-1:leaf-1',
      launchedAccountId: 'acct-a',
      home: { variable: 'CLAUDE_CONFIG_DIR', path: acctA },
      subject: {
        provider: 'claude',
        wslDistro: null,
        transcriptPath: transcriptA
      },
      pane: {
        ptyId: 'pty-valid',
        paneKey: 'tab-1:leaf-1',
        incarnationId: 'inc-1',
        stateStartedAt: STOP_AT,
        sessionId: 'sess-1'
      }
    })
    expect(cuts[0].cut.resetsAt).toBeGreaterThan(STOP_AT)
    expect(isClaudeTerminalUsageLimitCutCurrent(cuts[0], validPane, () => false)).toBe(true)
    expect(
      isClaudeTerminalUsageLimitCutCurrent(
        cuts[0],
        { ...validPane, pty: ptyRecord({ ptyId: 'pty-valid', incarnationId: 'inc-2' }) },
        () => false
      )
    ).toBe(false)
    expect(isClaudeTerminalUsageLimitCutCurrent(cuts[0], validPane, () => true)).toBe(false)

    // Shared session held by two panes must not cut.
    const sharedCuts = collectClaudeTerminalUsageLimitCuts({
      panes: [validPane, { ...validPane, pty: ptyRecord({ ptyId: 'pty-dup' }), paneKey: 't:l2' }],
      saved,
      host,
      isWorkspaceAsleep: () => false,
      platform: 'linux'
    })
    expect(sharedCuts).toHaveLength(0)
  })

  it('switches host from A to B for a seeded terminal cut and blocks on API-key env or settings.json env', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-term-switch-'))
    let settings = {
      automaticAccountSwitching: true,
      claudeManagedAccounts: [] as ClaudeManagedAccount[],
      activeClaudeManagedAccountId: 'acct-a',
      activeClaudeManagedAccountIdsByRuntime: { host: 'acct-a', wsl: {} }
    } as AccountSwitchSettings
    const router = new ClaudeProfileRouter({
      getSettings: () => settings as never,
      dataRoot: root,
      userHome: root,
      env: {}
    })
    const systemHome = router.systemDefaultHome()
    const homeA = router.accountHome('acct-a')
    const homeB = router.accountHome('acct-b')
    const projects = join(systemHome, 'projects')
    await mkdir(homeA, { recursive: true })
    await mkdir(homeB, { recursive: true })
    await mkdir(join(projects, 'repo'), { recursive: true })
    await symlink(projects, join(homeA, 'projects'), 'junction')
    await symlink(projects, join(homeB, 'projects'), 'junction')
    const transcriptA = join(homeA, 'projects', 'repo', 'sess-term.jsonl')
    await writeFile(transcriptA, '')
    for (const [id, dir] of [
      ['acct-a', homeA],
      ['acct-b', homeB]
    ] as const) {
      await writeFile(
        claudeStateFile(dir, root),
        JSON.stringify({ oauthAccount: { emailAddress: `${id}@example.test` } })
      )
      await writeFile(
        join(dir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-token' } })
      )
    }
    installClaudeProfileRouter(router)
    try {
      const saved: ClaudeManagedAccount[] = [
        {
          id: 'acct-a',
          email: 'acct-a@example.test',
          authMethod: 'subscription-oauth',
          managedAuthPath: homeA,
          createdAt: NOW - 60_000,
          lastAuthenticatedAt: NOW - 60_000,
          updatedAt: NOW - 60_000
        } as ClaudeManagedAccount,
        {
          id: 'acct-b',
          email: 'acct-b@example.test',
          authMethod: 'subscription-oauth',
          managedAuthPath: homeB,
          createdAt: NOW - 60_000,
          lastAuthenticatedAt: NOW - 60_000,
          updatedAt: NOW - 60_000
        } as ClaudeManagedAccount
      ]
      settings = { ...settings, claudeManagedAccounts: saved }
      const host: ClaudeHostFolders = {
        accounts: [
          {
            id: 'acct-a',
            email: 'acct-a@example.test',
            home: homeA
          } as ClaudeHostFolders['accounts'][0],
          {
            id: 'acct-b',
            email: 'acct-b@example.test',
            home: homeB
          } as ClaudeHostFolders['accounts'][0]
        ],
        systemDefaultHome: systemHome
      }
      const cuts = collectClaudeTerminalUsageLimitCuts({
        panes: [
          {
            pty: ptyRecord({ ptyId: 'pty-term' }),
            paneKey: 'tab-1:leaf-1',
            row: claudeRow({ sessionId: 'sess-term', transcriptPath: transcriptA }),
            session: { key: 'session_id', id: 'sess-term', transcriptPath: transcriptA },
            heldByAgentTeams: false
          }
        ],
        saved,
        host,
        isWorkspaceAsleep: () => false,
        platform: 'linux'
      })
      expect(cuts).toHaveLength(1)

      const runSwitch = (launchEnv: NodeJS.ProcessEnv = {}) => {
        const selected: string[] = []
        return switchAccountAfterLimit(
          {
            provider: 'claude',
            cuts,
            isCurrent: () => true,
            commitAtCut: (_cut, run) => run()
          },
          {
            lane: MANAGED_ACCOUNT_LANES.claude,
            settings: () => settings,
            saveState: (patch) => {
              settings = { ...settings, ...patch }
            },
            rateLimits: null,
            launchEnv: () => launchEnv,
            launchHome: async () => ({ variable: 'CLAUDE_CONFIG_DIR', path: homeA }),
            transcript: async (cut) => cut.subject.transcriptPath,
            canPrepare: () => true,
            select: async (id, beforeCommit) => {
              beforeCommit(() => true)
              selected.push(id)
              return { activeAccountId: id }
            },
            now: () => NOW
          }
        ).then((result) => ({ result, selected }))
      }

      // 1. API-key env blocks switching.
      await expect(runSwitch({ ANTHROPIC_API_KEY: 'sk-test' })).resolves.toEqual({
        result: undefined,
        selected: []
      })

      // 2. settings.json env block with ANTHROPIC_BASE_URL blocks switching.
      await writeFile(
        join(homeA, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } })
      )
      await expect(hasClaudeNonSubscriptionSettingsEnv(homeA)).resolves.toBe(true)
      await expect(runSwitch()).resolves.toEqual({ result: undefined, selected: [] })

      // 3. Without non-subscription env, terminal cut switches A -> B.
      await writeFile(join(homeA, 'settings.json'), JSON.stringify({ env: {} }))
      await expect(hasClaudeNonSubscriptionSettingsEnv(homeA)).resolves.toBe(false)
      const moved = await runSwitch()
      expect(moved.selected).toEqual(['acct-b'])
      expect(moved.result?.movedTo).toBe('acct-b@example.test')
    } finally {
      installClaudeProfileRouter(undefined)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('appends the continue prompt to the Claude resume command without persisting it in launchConfig', () => {
    const plan = buildAgentResumeStartupPlan({
      agent: 'claude',
      providerSession: { key: 'session_id', id: 'sess-123' },
      cmdOverrides: {},
      platform: 'linux',
      shell: 'posix',
      prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    })
    expect(plan).not.toBeNull()
    expect(plan!.launchCommand).toContain('--resume')
    expect(plan!.launchCommand).toContain('sess-123')
    expect(plan!.launchCommand).toContain(NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE)
    expect(JSON.stringify(plan!.launchConfig)).not.toContain(
      NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    )
  })

  it('restarts a limited Claude pane after switch with optional continue prompt and never retries a failed cut', async () => {
    const acctA = '/tmp/orca-test/claude-a'
    const acctB = '/tmp/orca-test/claude-b'
    const transcriptA = `${acctA}/projects/repo/sess-follow.jsonl`
    const saved: ClaudeManagedAccount[] = [
      { id: 'acct-a', email: 'a@example.test', managedAuthPath: acctA } as ClaudeManagedAccount,
      { id: 'acct-b', email: 'b@example.test', managedAuthPath: acctB } as ClaudeManagedAccount
    ]
    const hostSnapshot = {
      activeAccountId: 'acct-b',
      accounts: [
        { id: 'acct-a', email: 'a@example.test', home: acctA },
        { id: 'acct-b', email: 'b@example.test', home: acctB }
      ],
      systemDefaultHome: '/tmp/orca-test/system-default'
    } as never
    const candidate: ClaudeTerminalCutCandidate = {
      pty: ptyRecord({ ptyId: 'pty-limit' }),
      paneKey: 'tab-1:leaf-1',
      row: claudeRow({ sessionId: 'sess-follow', transcriptPath: transcriptA }),
      session: { key: 'session_id', id: 'sess-follow', transcriptPath: transcriptA },
      heldByAgentTeams: false
    }
    const cuts = collectClaudeTerminalUsageLimitCuts({
      panes: [candidate],
      saved,
      host: hostSnapshot,
      isWorkspaceAsleep: () => false,
      platform: 'linux'
    })
    const calls: { ptyId: string; prompt?: string }[] = []
    const attemptedCuts = new Set<string>()
    const restartingPanes = new Set<string>()
    const restartedPanes = new Map()
    const runFollow = (continueAfterLimit: boolean, ok = true) =>
      followLimitedClaudePanesWithHost(
        cuts,
        {
          getClaudeAccountsSnapshot: () => hostSnapshot,
          getClaudeConfigDirectory: () => null,
          attemptedCuts,
          restartingPanes,
          restartedPanes,
          getCandidate: () => candidate,
          isClaudeForeground: async () => true,
          restartInPlace: async (ptyId, session, stillCurrent) => {
            expect(await stillCurrent()).toBe(true)
            calls.push({ ptyId, prompt: session.prompt })
            return ok ? { ok: true, ptyId: 'pty-new' } : { ok: false, reason: 'create_failed' }
          }
        },
        {
          settings: {
            automaticAccountSwitching: true,
            claudeManagedAccounts: saved
          } as AccountSwitchSettings,
          continueAfterLimit,
          launchEnv: () => ({}),
          isWorkspaceAsleep: () => false,
          now: () => NOW
        }
      )

    await runFollow(true, true)
    expect(calls).toEqual([
      { ptyId: 'pty-limit', prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }
    ])
    expect(restartedPanes.get('pty-new')).toMatchObject({ accountId: 'acct-b' })

    // Repeating the same cut must not retry.
    await runFollow(true, true)
    expect(calls).toHaveLength(1)

    // With continueAfterLimit off, resumes without sending the continue prompt.
    attemptedCuts.clear()
    await runFollow(false, false)
    expect(calls[1]).toEqual({ ptyId: 'pty-limit', prompt: undefined })
    // Failed cut is also not retried.
    await runFollow(false, false)
    expect(calls).toHaveLength(2)
  })

  it('holds an active worker Dispatch during in-place pane replacement and invokes deferred fail on failure', () => {
    const holds = new Map<string, { dispatchId: string; fail: (() => void) | null }>()
    const fakeDb = {
      getActiveDispatchForTerminal: (handle: string) =>
        handle === 'term_old' ? { id: 'ctx_worker_1' } : undefined
    } as unknown as OrchestrationDb
    const hold = holdWorkerDispatchForPaneRestart(
      {
        getExistingOrchestrationDb: () => fakeDb,
        handleByPtyId: new Map([['pty-worker', 'term_old']]),
        getOrchestrationDispatchAuthority: () => null,
        getTerminalPaneKey: () => null,
        getTerminalProcessIncarnation: () => null,
        replacedPtyWorkerHolds: holds
      },
      'pty-worker',
      'tab-1:leaf-1'
    )
    expect(holds.get('pty-worker')?.dispatchId).toBe('ctx_worker_1')
    let failed = false
    holds.get('pty-worker')!.fail = () => {
      failed = true
    }
    hold.releaseFailed()
    expect(holds.has('pty-worker')).toBe(false)
    expect(failed).toBe(true)
  })
})
