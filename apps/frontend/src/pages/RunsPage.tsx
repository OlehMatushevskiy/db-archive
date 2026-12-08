import { Alert, Badge, Button, Card, Group, Loader, Select, Stack, Table, Text, Title, Tooltip } from '@mantine/core'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { api, unwrap } from '../api/client'
import { keys, useCapabilities, usePolicies, useRuns, useScheduler } from '../api/queries'
import { useConnectionId } from '../components/useConnectionId'
import { formatDate, formatDuration, formatNumber } from '../lib/format'
import { notifyError, notifySuccess } from '../lib/notify'

const STATUS_COLORS: Record<string, string> = {
  success: 'teal',
  running: 'blue',
  failed: 'red',
  checksum_mismatch: 'red',
  skipped: 'gray',
}

export function RunsPage() {
  const { id, connection } = useConnectionId()
  const [policyId, setPolicyId] = useState<string | null>(null)
  const { data: policies = [] } = usePolicies(id)
  const { data: runs = [], isLoading, error } = useRuns(id, policyId ? Number(policyId) : undefined)
  const { data: capabilities } = useCapabilities(id)
  const queryClient = useQueryClient()

  const restore = useMutation({
    mutationFn: (runId: number) =>
      unwrap(
        api.POST('/api/connections/{connectionId}/runs/{runId}/restore', {
          params: { path: { connectionId: id, runId } },
        }),
      ),
    onSuccess: (_, runId) => {
      notifySuccess(`Run ${runId} was returned to the source tables.`, 'Restore finished')
      queryClient.invalidateQueries({ queryKey: keys.runs(id) })
      queryClient.invalidateQueries({ queryKey: keys.tables(id) })
    },
    onError: notifyError,
  })

  // Without the archiver package there is no run_log, so show a notice instead of the query error.
  if (capabilities && !capabilities.archiver.installed) {
    return (
      <Stack>
        <Title order={2}>Runs</Title>
        <Alert color="yellow">
          {connection?.name}: the archiver is not installed on this database, so there is no run log yet. Install it on the Connections page.
        </Alert>
        <Button component={Link} to="/connections" variant="default" size="xs" w="fit-content">
          Connections
        </Button>
      </Stack>
    )
  }

  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <div>
          <Title order={2}>Runs</Title>
          <Text c="dimmed" size="sm">
            {connection?.name}: every run is logged by the database itself in dbarchive.run_log. Refreshes every few seconds.
          </Text>
        </div>
        <Button component={Link} to="/performance" variant="light" size="xs">
          Compare engines
        </Button>
      </Group>

      <SchedulerCard connectionId={id} />

      <Card withBorder padding={0}>
        <Group p="sm" justify="space-between">
          <Title order={4}>Run log</Title>
          <Select
            placeholder="All policies"
            data={policies.map((p) => ({ value: String(p.id), label: p.name }))}
            value={policyId}
            onChange={setPolicyId}
            clearable
            w={240}
          />
        </Group>
        {error && (
          <Alert color="red" m="sm">
            {error.message}
          </Alert>
        )}
        {isLoading ? (
          <Loader m="lg" />
        ) : runs.length === 0 ? (
          <Text c="dimmed" p="sm">
            No runs yet.
          </Text>
        ) : (
          <Table.ScrollContainer minWidth={760}>
            <Table verticalSpacing="xs" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>#</Table.Th>
                  <Table.Th>Policy</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Started</Table.Th>
                  <Table.Th ta="right">Duration</Table.Th>
                  <Table.Th ta="right">Batches</Table.Th>
                  <Table.Th ta="right">Rows archived</Table.Th>
                  <Table.Th ta="right">Child rows</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {runs.map((r) => (
                  <Table.Tr key={r.id}>
                    <Table.Td>{r.id}</Table.Td>
                    <Table.Td>
                      <Text size="sm">{r.policyName}</Text>
                      <Text size="xs" c="dimmed">
                        {r.method}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Tooltip label={r.error} disabled={!r.error} multiline w={320}>
                        <Badge color={STATUS_COLORS[r.status] ?? 'gray'} variant="light">
                          {r.status.replace('_', ' ')}
                        </Badge>
                      </Tooltip>
                    </Table.Td>
                    <Table.Td>{formatDate(r.startedAt)}</Table.Td>
                    <Table.Td ta="right">{formatDuration(r.durationMs)}</Table.Td>
                    <Table.Td ta="right">{r.batches}</Table.Td>
                    <Table.Td ta="right">{formatNumber(r.rowsArchived)}</Table.Td>
                    <Table.Td ta="right">{formatNumber(r.childRowsArchived)}</Table.Td>
                    <Table.Td ta="right">
                      {r.status === 'success' && r.method !== 'restore' && r.rowsArchived > 0 && r.restoredByRunId == null && (
                        <Button
                          size="xs"
                          variant="light"
                          color="orange"
                          loading={restore.isPending && restore.variables === r.id}
                          disabled={restore.isPending}
                          onClick={() =>
                            window.confirm(
                              `Return ${formatNumber(r.rowsArchived)} archived rows of run ${r.id} to the source table? They will be removed from the archive.`,
                            ) && restore.mutate(r.id)
                          }
                        >
                          Restore
                        </Button>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </Card>
    </Stack>
  )
}

function SchedulerCard({ connectionId }: { connectionId: number }) {
  const { data, error } = useScheduler(connectionId)
  if (error) {
    return <Alert color="yellow">Scheduler status unavailable: {error.message}</Alert>
  }
  if (!data) {
    return null
  }

  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs">
        <Title order={4}>{data.name === 'pg_cron' ? 'pg_cron jobs' : 'Event Scheduler'}</Title>
        <Badge color={data.enabled ? 'teal' : 'yellow'} variant="light">
          {data.enabled ? 'enabled' : 'disabled'}
        </Badge>
      </Group>
      {data.jobs.length === 0 ? (
        <Text size="sm" c="dimmed">
          Nothing is scheduled. Schedule a policy on the Policies page.
        </Text>
      ) : (
        <Table verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Job</Table.Th>
              <Table.Th>Schedule</Table.Th>
              <Table.Th>Active</Table.Th>
              <Table.Th>Last run</Table.Th>
              <Table.Th>Last status</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {data.jobs.map((j) => (
              <Table.Tr key={j.name}>
                <Table.Td>{j.name}</Table.Td>
                <Table.Td>
                  <Text size="sm" ff="monospace">
                    {j.schedule}
                  </Text>
                </Table.Td>
                <Table.Td>{j.active ? 'yes' : 'no'}</Table.Td>
                <Table.Td>{formatDate(j.lastRunAt)}</Table.Td>
                <Table.Td>{j.lastStatus ?? '—'}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Card>
  )
}
