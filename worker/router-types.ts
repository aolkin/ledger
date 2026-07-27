import { TRPCClientError } from '@trpc/client'
import { inferRouterInputs, inferRouterOutputs } from '@trpc/server'
import { AppRouter } from './trpc-app'

export enum AccessLevel {
  ADMIN = 'ADMIN',
  WRITE = 'WRITE',
  RECORD = 'RECORD',
  READ = 'READ',
}

export const AccessLevelLabels: Record<AccessLevel, string> = {
  [AccessLevel.ADMIN]: 'Full Access',
  [AccessLevel.WRITE]: 'Configure Activities',
  [AccessLevel.RECORD]: 'Record Activities',
  [AccessLevel.READ]: 'Read Only',
}

const LEVEL_RANK: Record<AccessLevel, number> = {
  [AccessLevel.READ]: 0,
  [AccessLevel.RECORD]: 1,
  [AccessLevel.WRITE]: 2,
  [AccessLevel.ADMIN]: 3,
}

export const levelAtLeast = (level: AccessLevel, min: AccessLevel) =>
  LEVEL_RANK[level] >= LEVEL_RANK[min]

export const RecordLevelLabels: Record<AccessLevel, string> = {
  [AccessLevel.READ]: 'Anyone with access',
  [AccessLevel.RECORD]: 'Recorders and above',
  [AccessLevel.WRITE]: 'Managers and above',
  [AccessLevel.ADMIN]: 'Admins only',
}

export const canManageActivities = (level: AccessLevel) =>
  [AccessLevel.ADMIN, AccessLevel.WRITE].includes(level)

export const canRecordActivities = (level: AccessLevel) =>
  [AccessLevel.ADMIN, AccessLevel.WRITE, AccessLevel.RECORD].includes(level)

export type Session = {
  expires: string
  userId: string
  user: {
    name: string
    email: string
    image: string
  }
}

type RouterOutput = inferRouterOutputs<AppRouter>
type RouterInput = inferRouterInputs<AppRouter>

export type CreateLedgerInput = RouterInput['ledger']['create']
export type CreateLedgerOutput = RouterOutput['ledger']['create']
export type ListLedgersOutput = RouterOutput['ledger']['list']
export type LedgerMeta = ListLedgersOutput[0]
export type LedgerShare = LedgerMeta['access'][0]
export type UpdateLedgerMetaInput = RouterInput['ledger']['update']
export type ShareLedgerInput = RouterInput['ledger']['share']

export type CreateTemplateInput = RouterInput['template']['create']
export type ListTemplatesOutput = RouterOutput['template']['getForLedger']
export type LedgerTemplate = ListTemplatesOutput[0]
export type UpdateTemplateInput = RouterInput['template']['update']
export type ImportInput = RouterInput['template']['copy']

export type CreateEntryInput = RouterInput['entry']['create']
export type ListEntriesOutput = RouterOutput['entry']['getForLedger']
export type LedgerEntry = ListEntriesOutput[0]

export function isTRPCClientError(
  cause: Error,
): cause is TRPCClientError<AppRouter> {
  return cause instanceof TRPCClientError
}
