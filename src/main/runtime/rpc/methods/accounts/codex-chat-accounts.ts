import { defineMethod, type RpcContext } from '../../core'
import { requireInstalledStructuredHost } from '../structured-sessions/creation/structured-agent-session-gate'
import {
  ListChatAccountsParams,
  SelectChatAccountParams
} from '../../../../../shared/rpc-contract/accounts/accounts-params'
import type {
  CodexChatAccounts,
  CodexChatAccountSelection
} from '../../../../../shared/agent-accounts/codex/codex-chat-account'
import type { CodexRateLimitAccountsState } from '../../../../../shared/agent-accounts/managed-account-types'
import type { AgentSessionAccountOverride } from '../../../../../shared/agent-session/lifecycle/accounts/agent-session-account-override'
import { agentSessionAccountHomePath } from '../../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { getManagedAccountInlineLabel } from '../../../../../shared/agent-accounts/managed-account-display-names'
import { normalizeRuntimePathForComparison } from '../../../../../shared/file-access/cross-platform-path'
import { getSystemCodexHomePath } from '../../../../codex/configuration/homes/codex-home-paths'
import { assertCodexThreadAlreadyInHome } from '../../../../codex/history/resume/codex-thread-account-move'
import { rateLimitSpentUntil } from '../../../../../shared/agent-usage/rate-limits/rate-limit-spent-windows'
import { isCodexUsageSignInRequired } from '../../../../../shared/agent-accounts/codex/codex-auth-errors'
import type { AgentSessionRecord } from '../../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentAccountSwitchNotice } from '../../../../../shared/native-chat/transcript/notices/agent-account-switch-notice'
import type { StructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { agentAccountSwitchRow } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-saved-account-switch'
import { writeStructuredAgentSessionOrcaNote } from '../../../../native-chat/agent-session-wire/structured-agent-session-orca-note'
import { readSavedUsageLimitCut } from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-chain'
import {
  cancelsCut,
  isUsageLimitChatOpen
} from '../../../../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-disposition'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function assertSystemHistory(record: AgentSessionRecord): Promise<void> {
  const thread = record.providerHandleChain.at(-1)?.handle.nativeId
  const system = getSystemCodexHomePath()
  if (
    thread &&
    normalizeRuntimePathForComparison(agentSessionAccountHomePath(record.accountHome) ?? '') !==
      normalizeRuntimePathForComparison(system)
  ) {
    await assertCodexThreadAlreadyInHome(thread, system)
  }
}

function noteAccountSelection(
  host: StructuredAgentSessionHost,
  sessionId: string,
  turnItemId: string,
  notice: AgentAccountSwitchNotice
): Promise<void> {
  return writeStructuredAgentSessionOrcaNote(
    host,
    sessionId,
    `chat-account-switch:${turnItemId}`,
    agentAccountSwitchRow(notice)
  ).catch((error: unknown) => {
    host.deps.logger.warn('recording the chat account switch notice failed', {
      scope: 'chat-account-switch',
      sessionId,
      error
    })
  })
}

async function assertChatHeld(
  host: StructuredAgentSessionHost,
  id: string,
  turnItemId: string
): Promise<void> {
  const { store, journalDatabase } = host.deps
  const cut = await readSavedUsageLimitCut(journalDatabase, id)
  if (
    cut?.turnItemId !== turnItemId ||
    !isUsageLimitChatOpen(store, id) ||
    cancelsCut(store.getRecord(id)?.usageLimitContinueCancel, cut)
  ) {
    throw new Error('This chat is no longer waiting on that usage limit.')
  }
}

function accountId(
  accounts: CodexRateLimitAccountsState,
  override: AgentSessionAccountOverride | null | undefined
): string | null {
  if (override) {
    return override.kind === 'managed' ? override.id : null
  }
  return accounts.activeAccountIdsByRuntime
    ? accounts.activeAccountIdsByRuntime.host
    : accounts.activeAccountId
}

function accountLabel(roster: CodexRateLimitAccountsState, id: string | null): string {
  const managed = roster.accounts.find((entry) => entry.id === id)
  return managed
    ? getManagedAccountInlineLabel(managed)
    : (roster.systemDefault?.email ?? 'System default')
}

async function requireCodexChat(ctx: RpcContext, sessionId: string) {
  if (ctx.caller?.kind === 'paired-device' || ctx.clientKind === 'mobile') {
    throw new Error('Chat account selection is available on the chat’s own computer.')
  }
  const host = await requireInstalledStructuredHost(ctx, sessionId)
  const record = host.deps.store.getRecord(sessionId)
  if (!record) {
    throw new Error(`No chat found for "${sessionId}". Pass a copied chat tab ID or a bot chat ID.`)
  }
  if (record.provider !== 'codex') {
    throw new Error('Chat account selection is available for Codex chats.')
  }
  if (
    record.location.executionHostId !== host.deps.store.hostId ||
    record.location.wslDistro !== null
  ) {
    throw new Error('Chat account selection requires a native Codex chat on this computer.')
  }
  return { host, record }
}

export const CODEX_CHAT_ACCOUNT_METHODS = [
  defineMethod({
    name: 'accounts.listForChat',
    permission: 'accounts-admin',
    params: ListChatAccountsParams,
    handler: async ({ sessionId, turnItemId }, ctx): Promise<CodexChatAccounts> => {
      const { record } = await requireCodexChat(ctx, sessionId)
      const accounts = await ctx.runtime.readCodexChatAccountRoster()
      const systemHistoryBlocked = turnItemId
        ? await assertSystemHistory(record).catch(errorMessage)
        : undefined
      return {
        sessionId,
        accounts: {
          ...accounts,
          accounts: accounts.accounts.filter((account) => account.managedHomeRuntime !== 'wsl')
        },
        chatAccountId: accountId(accounts, record.accountOverride),
        followsHost: !record.accountOverride,
        ...(systemHistoryBlocked ? { systemHistoryBlocked } : {})
      }
    }
  }),
  defineMethod({
    name: 'accounts.selectForChat',
    permission: 'accounts-admin',
    params: SelectChatAccountParams,
    handler: async (
      { sessionId, account, turnItemId },
      ctx
    ): Promise<CodexChatAccountSelection> => {
      const { host } = await requireCodexChat(ctx, sessionId)
      const store = host.deps.store
      const record = store.requireWritableRecord(sessionId)
      const settings = ctx.runtime.requireStore().getSettings()
      const roster = await ctx.runtime.readCodexChatAccountRoster()
      const override: AgentSessionAccountOverride | null =
        account === 'default'
          ? null
          : account === 'system'
            ? { kind: 'system' }
            : { kind: 'managed', id: account }
      const to = accountLabel(roster, accountId(roster, override))
      try {
        if (override?.kind === 'managed') {
          await ctx.runtime.assertCodexChatAccountSignedIn(override.id)
        }
        const destination = await ctx.runtime.resolveStructuredAgentLaunchAccountHome({
          ...record,
          accountOverride: override
        })
        const destinationPath = agentSessionAccountHomePath(destination)
        const system = getSystemCodexHomePath()
        const head = record.providerHandleChain.at(-1)?.handle.nativeId
        if (
          destinationPath &&
          normalizeRuntimePathForComparison(destinationPath) ===
            normalizeRuntimePathForComparison(system)
        ) {
          await assertSystemHistory(record)
        }
        const usage =
          destination &&
          (await host.deps.usageLimitAutoContinue
            ?.accountUsage?.('codex', destination, override ?? undefined)
            .catch(() => undefined))
        const reading = usage?.account?.read()
        if (reading && isCodexUsageSignInRequired(reading)) {
          throw new Error('This Codex account needs to sign in again.')
        }
        const resetsAt = reading?.status === 'ok' ? rateLimitSpentUntil(reading) : undefined
        const result = await host.serialize(sessionId, async () => {
          if (turnItemId) {
            await assertChatHeld(host, sessionId, turnItemId)
          }
          return store.updateRecord(
            sessionId,
            { kind: 'account-override', account: override, now: Date.now() },
            () => {
              const current = store.getRecord(sessionId)
              if (
                !current ||
                current.accountOverride !== record.accountOverride ||
                current.providerHandleChain.at(-1)?.handle.nativeId !== head ||
                ctx.runtime.requireStore().getSettings() !== settings
              ) {
                throw new Error('The chat or its accounts changed. Try switching again.')
              }
            }
          )
        })
        const currentPath = agentSessionAccountHomePath(
          result.launchedAccount?.accountHome ?? result.accountHome
        )
        const runningAccount = settings.codexManagedAccounts?.find(
          (entry) =>
            normalizeRuntimePathForComparison(entry.managedHomePath) ===
            normalizeRuntimePathForComparison(currentPath ?? '')
        )
        const selection: CodexChatAccountSelection = {
          sessionId,
          accountLabel: to,
          followsHost: override === null,
          ...(typeof resetsAt === 'number' && resetsAt > Date.now() ? { resetsAt } : {}),
          ...(result.lastTurn?.state === 'open' && result.lease.claimStatus === 'live'
            ? { runningAccountLabel: accountLabel(roster, runningAccount?.id ?? null) }
            : {})
        }
        if (turnItemId) {
          await noteAccountSelection(host, sessionId, turnItemId, {
            to: selection.accountLabel,
            scope: 'chat',
            ...(selection.resetsAt === undefined ? {} : { resetsAt: selection.resetsAt })
          })
        }
        return selection
      } catch (error) {
        if (turnItemId) {
          await noteAccountSelection(host, sessionId, turnItemId, {
            to,
            reason: errorMessage(error)
          })
        }
        throw error
      }
    }
  })
]
