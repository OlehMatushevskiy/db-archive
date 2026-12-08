import { Alert, Button, Card, Group, Loader, SimpleGrid, Stack, Table, Text, Title, useComputedColorScheme, useMantineTheme } from '@mantine/core'
import { useQueries } from '@tanstack/react-query'
import { Link } from 'react-router'
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { api, unwrap, type Connection, type Run } from '../api/client'
import { keys, useConnections } from '../api/queries'
import { formatNumber } from '../lib/format'

const ENGINE_LABEL: Record<string, string> = { postgres: 'PostgreSQL', mysql: 'MySQL' }
const ENGINE_SHORT: Record<string, string> = { postgres: 'PG', mysql: 'MySQL' }

// One successful archiving run, as a measurement. Restores and empty runs are not measurements.
interface Sample {
  engine: string
  method: string
  runId: number
  startedAt: string
  durationMs: number
  rows: number
  rowsPerSec: number
}

interface Summary {
  engine: string
  method: string
  runs: number
  rows: number
  avgMs: number
  rowsPerSec: number
}

function toSample(connection: Connection, run: Run): Sample | null {
  if (run.status !== 'success' || run.method === 'restore' || !run.durationMs || run.durationMs <= 0) return null
  const rows = run.rowsArchived + run.childRowsArchived
  if (rows <= 0) return null
  return {
    engine: connection.engine,
    method: run.method,
    runId: run.id,
    startedAt: run.startedAt,
    durationMs: run.durationMs,
    rows,
    rowsPerSec: rows / (run.durationMs / 1000),
  }
}

// Throughput of a group is total rows over total time, so long runs weigh more than short ones.
function summarize(samples: Sample[]): Summary[] {
  const groups = new Map<string, Sample[]>()
  for (const s of samples) {
    const key = `${s.engine}/${s.method}`
    groups.set(key, [...(groups.get(key) ?? []), s])
  }
  return [...groups.values()].map((g) => {
    const rows = g.reduce((sum, s) => sum + s.rows, 0)
    const ms = g.reduce((sum, s) => sum + s.durationMs, 0)
    return {
      engine: g[0].engine,
      method: g[0].method,
      runs: g.length,
      rows,
      avgMs: ms / g.length,
      rowsPerSec: rows / (ms / 1000),
    }
  })
}

export function PerformancePage() {
  const theme = useMantineTheme()
  const scheme = useComputedColorScheme('light')
  const axis = scheme === 'dark' ? theme.colors.dark[2] : theme.colors.gray[6]
  const grid = scheme === 'dark' ? theme.colors.dark[4] : theme.colors.gray[3]
  const engineColor: Record<string, string> = { postgres: theme.colors.indigo[5], mysql: theme.colors.orange[6] }

  const { data: connections = [], isLoading: connectionsLoading, error: connectionsError } = useConnections()
  // A database without the archiver package has no run log, so it is skipped here and listed in a notice.
  const capQueries = useQueries({
    queries: connections.map((c) => ({
      queryKey: keys.capabilities(c.id),
      queryFn: () => unwrap(api.GET('/api/connections/{connectionId}/capabilities', { params: { path: { connectionId: c.id } } })),
      retry: false,
    })),
  })
  const isInstalled = (i: number) => capQueries[i]?.data?.archiver.installed === true
  // Each database keeps its own run log, so the page reads the logs of all installed connections.
  const runQueries = useQueries({
    queries: connections.map((c, i) => ({
      queryKey: [...keys.runs(c.id), 'performance'],
      queryFn: () =>
        unwrap(api.GET('/api/connections/{connectionId}/runs', { params: { path: { connectionId: c.id }, query: { limit: 100 } } })),
      enabled: isInstalled(i),
      refetchInterval: 5000,
      retry: false,
    })),
  })

  const loading = connectionsLoading || capQueries.some((q) => q.isLoading) || runQueries.some((q) => q.isLoading)
  const failed = connectionsError ?? runQueries.find((q) => q.error)?.error
  const notInstalled = connections.filter((_, i) => capQueries[i]?.data && !isInstalled(i)).map((c) => c.name)

  const samples: Sample[] = connections.flatMap((c, i) =>
    (runQueries[i]?.data ?? []).flatMap((r) => {
      const s = toSample(c, r)
      return s ? [s] : []
    }),
  )
  const summary = summarize(samples)
  const engines = [...new Set(connections.map((c) => c.engine))]
  const methods = [...new Set(summary.map((s) => s.method))]

  // Throughput per method, one bar per engine.
  const throughputData = methods.map((m) => {
    const row: Record<string, string | number> = { method: m === 'ttl' ? 'TTL' : m === 'partition' ? 'Partition' : m }
    for (const s of summary.filter((x) => x.method === m)) {
      row[ENGINE_LABEL[s.engine] ?? s.engine] = Math.round(s.rowsPerSec)
    }
    return row
  })

  // Duration of the most recent runs of both engines, oldest first.
  const durationData = [...samples]
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
    .slice(-30)
    .map((s) => {
      const row: Record<string, string | number> = { label: `${ENGINE_SHORT[s.engine] ?? s.engine} #${s.runId}` }
      row[ENGINE_LABEL[s.engine] ?? s.engine] = Number((s.durationMs / 1000).toFixed(2))
      return row
    })

  const best = summary.reduce<Summary | null>((b, s) => (b === null || s.rowsPerSec > b.rowsPerSec ? s : b), null)
  const totalRows = samples.reduce((sum, s) => sum + s.rows, 0)

  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <div>
          <Title order={2}>Performance</Title>
          <Text c="dimmed" size="sm">
            Time and throughput of successful archiving runs, measured by the databases themselves. Refreshes every few seconds.
          </Text>
        </div>
        <Button component={Link} to="/connections" variant="default" size="xs">
          Connections
        </Button>
      </Group>

      {failed && <Alert color="red">{failed.message}</Alert>}
      {notInstalled.length > 0 && (
        <Alert color="yellow">
          The archiver is not installed on {notInstalled.join(', ')}, so there are no runs to measure there. Install it on the Connections page.
        </Alert>
      )}
      {loading && <Loader />}

      {!loading && samples.length === 0 && (
        <Card withBorder>
          <Text c="dimmed">
            No successful archiving runs yet. Run a policy on each database (Policies → Run now), then the charts will appear here.
          </Text>
        </Card>
      )}

      {samples.length > 0 && (
        <>
          <SimpleGrid cols={{ base: 1, sm: 3 }}>
            <Card withBorder>
              <Text size="sm" c="dimmed">
                Runs measured
              </Text>
              <Title order={3}>{formatNumber(samples.length)}</Title>
            </Card>
            <Card withBorder>
              <Text size="sm" c="dimmed">
                Rows archived
              </Text>
              <Title order={3}>{formatNumber(totalRows)}</Title>
            </Card>
            <Card withBorder>
              <Text size="sm" c="dimmed">
                Fastest throughput
              </Text>
              <Title order={3}>{best ? `${formatNumber(Math.round(best.rowsPerSec))} rows/s` : '—'}</Title>
              {best && (
                <Text size="xs" c="dimmed">
                  {ENGINE_LABEL[best.engine] ?? best.engine}, {best.method}
                </Text>
              )}
            </Card>
          </SimpleGrid>

          <Card withBorder>
            <Title order={4}>Throughput, rows per second</Title>
            <Text size="sm" c="dimmed" mb="md">
              Higher is faster. Each bar is all runs of one method on one engine.
            </Text>
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={throughputData}>
                <CartesianGrid strokeDasharray="3 3" stroke={grid} vertical={false} />
                <XAxis dataKey="method" tick={{ fontSize: 12, fill: axis }} stroke={grid} />
                <YAxis tickFormatter={(v: number) => formatNumber(v)} tick={{ fontSize: 12, fill: axis }} stroke={grid} width={80} />
                <Tooltip
                  formatter={(v) => [`${formatNumber(Number(v))} rows/s`]}
                  cursor={{ fill: grid, fillOpacity: 0.3 }}
                  contentStyle={{ background: 'var(--mantine-color-body)', border: '1px solid var(--mantine-color-default-border)' }}
                />
                <Legend />
                {engines.map((e) => (
                  <Bar key={e} dataKey={ENGINE_LABEL[e] ?? e} fill={engineColor[e]} radius={[3, 3, 0, 0]} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </Card>

          <Card withBorder>
            <Title order={4}>Time per run, seconds</Title>
            <Text size="sm" c="dimmed" mb="md">
              The last {durationData.length} successful runs, oldest first.
            </Text>
            <ResponsiveContainer width="100%" height={300}>
              <BarChart data={durationData}>
                <CartesianGrid strokeDasharray="3 3" stroke={grid} vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: axis }} stroke={grid} interval={0} angle={-30} textAnchor="end" height={60} />
                <YAxis tickFormatter={(v: number) => `${v} s`} tick={{ fontSize: 12, fill: axis }} stroke={grid} width={60} />
                <Tooltip
                  formatter={(v) => [`${Number(v).toFixed(2)} s`, 'time']}
                  cursor={{ fill: grid, fillOpacity: 0.3 }}
                  contentStyle={{ background: 'var(--mantine-color-body)', border: '1px solid var(--mantine-color-default-border)' }}
                />
                <Legend />
                {engines.map((e) => (
                  <Bar key={e} dataKey={ENGINE_LABEL[e] ?? e} fill={engineColor[e]} radius={[3, 3, 0, 0]} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </Card>

          <Card withBorder padding={0}>
            <Table.ScrollContainer minWidth={640}>
              <Table verticalSpacing="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Engine</Table.Th>
                    <Table.Th>Method</Table.Th>
                    <Table.Th ta="right">Runs</Table.Th>
                    <Table.Th ta="right">Rows</Table.Th>
                    <Table.Th ta="right">Avg time</Table.Th>
                    <Table.Th ta="right">Rows / s</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {summary.map((s) => (
                    <Table.Tr key={`${s.engine}/${s.method}`}>
                      <Table.Td>{ENGINE_LABEL[s.engine] ?? s.engine}</Table.Td>
                      <Table.Td>{s.method}</Table.Td>
                      <Table.Td ta="right">{s.runs}</Table.Td>
                      <Table.Td ta="right">{formatNumber(s.rows)}</Table.Td>
                      <Table.Td ta="right">{(s.avgMs / 1000).toFixed(2)} s</Table.Td>
                      <Table.Td ta="right">{formatNumber(Math.round(s.rowsPerSec))}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </Card>
        </>
      )}
    </Stack>
  )
}
