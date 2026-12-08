import { useQuery } from '@tanstack/react-query'
import { api, unwrap } from './client'

const connectionPath = (connectionId: number) => ({ params: { path: { connectionId } } })

export const keys = {
  connections: ['connections'] as const,
  capabilities: (id: number) => ['capabilities', id] as const,
  tables: (id: number) => ['tables', id] as const,
  age: (id: number, table: string, column: string) => ['age', id, table, column] as const,
  policies: (id: number) => ['policies', id] as const,
  runs: (id: number) => ['runs', id] as const,
  scheduler: (id: number) => ['scheduler', id] as const,
}

export const useConnections = () => useQuery({ queryKey: keys.connections, queryFn: () => unwrap(api.GET('/api/connections')) })

export const useCapabilities = (connectionId: number) =>
  useQuery({
    queryKey: keys.capabilities(connectionId),
    queryFn: () => unwrap(api.GET('/api/connections/{connectionId}/capabilities', connectionPath(connectionId))),
    retry: false,
  })

export const useTables = (connectionId: number) =>
  useQuery({
    queryKey: keys.tables(connectionId),
    queryFn: () => unwrap(api.GET('/api/connections/{connectionId}/tables', connectionPath(connectionId))),
  })

export const useAgeHistogram = (connectionId: number, table: string | null, column: string | null) =>
  useQuery({
    queryKey: keys.age(connectionId, table ?? '', column ?? ''),
    enabled: Boolean(table && column),
    queryFn: () =>
      unwrap(
        api.GET('/api/connections/{connectionId}/tables/{table}/age', {
          params: { path: { connectionId, table: table! }, query: { column: column! } },
        }),
      ),
  })

export const usePolicies = (connectionId: number) =>
  useQuery({
    queryKey: keys.policies(connectionId),
    queryFn: () => unwrap(api.GET('/api/connections/{connectionId}/policies', connectionPath(connectionId))),
    retry: false,
  })

// Runs are written by the database on its own schedule, so the panel polls.
export const useRuns = (connectionId: number, policyId?: number) =>
  useQuery({
    queryKey: [...keys.runs(connectionId), policyId ?? null],
    queryFn: () =>
      unwrap(
        api.GET('/api/connections/{connectionId}/runs', {
          params: { path: { connectionId }, query: { policyId, limit: 100 } },
        }),
      ),
    refetchInterval: 3000,
    retry: false,
  })

export const useScheduler = (connectionId: number) =>
  useQuery({
    queryKey: keys.scheduler(connectionId),
    queryFn: () => unwrap(api.GET('/api/connections/{connectionId}/scheduler', connectionPath(connectionId))),
    refetchInterval: 5000,
    retry: false,
  })
