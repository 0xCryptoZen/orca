import { readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { OrderedAccountProvider } from '../../../shared/agent-accounts/provider-account-order'
import { agentSessionAccountHomePath } from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { normalizeRuntimePathForComparison } from '../../../shared/file-access/cross-platform-path'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../claude/structured/lifecycle/claude-structured-acquisition-message'
import { codexDatedRolloutRelativePath } from '../../codex/history/resume/codex-session-resume-home'
import type { AutomaticAccountSwitchSubject } from './automatic-switch-adapter'

type RecoveryHistory = 'blocked' | 'reachable' | { projects: string }

export async function canonicalPath(path: string): Promise<string | null> {
  return realpath(path).then(normalizeRuntimePathForComparison, () => null)
}

export async function readRecoveryHistory(
  provider: OrderedAccountProvider,
  subjects: readonly AutomaticAccountSwitchSubject[],
  assertCurrent?: () => void
): Promise<RecoveryHistory> {
  let projects: string | undefined
  for (const subject of subjects) {
    assertCurrent?.()
    if (subject.provider !== provider || subject.wslDistro !== null || !subject.transcriptPath) {
      return 'blocked'
    }
    if (provider === 'claude') {
      const home = agentSessionAccountHomePath(subject.accountHome ?? null)
      const root = home && (await canonicalPath(join(home, 'projects')))
      if (!root || (projects !== undefined && root !== projects)) {
        return 'blocked'
      }
      projects = root
    } else {
      const rollout = await realpath(subject.transcriptPath).catch(() => null)
      if (!rollout || !codexDatedRolloutRelativePath(resolve(rollout, '../../../..'), rollout)) {
        return 'blocked'
      }
    }
  }
  return projects ? { projects } : 'reachable'
}

/** Checks only env key names in the routed Claude folder's settings.json; never reads secret values. */
export async function hasClaudeNonSubscriptionSettingsEnv(configDir: string): Promise<boolean> {
  try {
    const env = (
      JSON.parse(await readFile(join(configDir, 'settings.json'), 'utf8')) as {
        env?: Record<string, unknown>
      }
    )?.env
    if (!env || typeof env !== 'object' || Array.isArray(env)) {
      return false
    }
    return CLAUDE_NON_SUBSCRIPTION_ENV.some(
      (k) =>
        Object.hasOwn(env, k) &&
        (typeof env[k] === 'string' ? env[k].trim().length > 0 : env[k] != null)
    )
  } catch {
    return false
  }
}
