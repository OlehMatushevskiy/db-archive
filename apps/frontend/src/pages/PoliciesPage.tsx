import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Loader,
  Menu,
  Modal,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  TagsInput,
  Text,
  TextInput,
  Title,
} from '@mantine/core'
import { useForm } from '@mantine/form'
import { useDisclosure } from '@mantine/hooks'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { type CreatePolicy, type Policy, api, unwrap } from '../api/client'
import { keys, useCapabilities, usePolicies, useTables } from '../api/queries'
import { useConnectionId } from '../components/useConnectionId'
import { formatBytes, formatDate, formatNumber } from '../lib/format'
import { notifyError, notifySuccess } from '../lib/notify'

type Dialog = { kind: 'preview' | 'schedule'; policy: Policy } | null

export function PoliciesPage() {
  const { id, connection } = useConnectionId()
  const { data: caps } = useCapabilities(id)
  const { data: policies = [], isLoading, error } = usePolicies(id)
  const [creating, createModal] = useDisclosure()
  const [dialog, setDialog] = useState<Dialog>(null)
  const notInstalled = caps && !caps.archiver.installed

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Policies</Title>
          <Text c="dimmed" size="sm">
            {connection?.name}: policies live in dbarchive.policy inside the database and run on its own scheduler.
          </Text>
        </div>
        <Button onClick={createModal.open} disabled={notInstalled}>
          New policy
        </Button>
      </Group>

      {notInstalled && (
        <Alert color="yellow" title="The archiver is not installed in this database">
          Install it on the <Link to="/connections">Connections</Link> page first.
        </Alert>
      )}
      {error && !notInstalled && <Alert color="red">{error.message}</Alert>}
      {isLoading && <Loader />}

      {policies.length > 0 && (
        <Card withBorder padding={0}>
          <Table.ScrollContainer minWidth={760}>
            <Table verticalSpacing="sm" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Policy</Table.Th>
                  <Table.Th>Source</Table.Th>
                  <Table.Th>Method</Table.Th>
                  <Table.Th>Schedule</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {policies.map((p) => (
                  <PolicyRow key={p.id} connectionId={id} policy={p} onDialog={setDialog} />
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Card>
      )}
      {!isLoading && !error && policies.length === 0 && !notInstalled && (
        <Text c="dimmed">No policies yet. Create one to let the database archive cold rows on its own.</Text>
      )}

      <Modal opened={creating} onClose={createModal.close} title="New archiving policy" size="lg">
        <PolicyForm connectionId={id} onDone={createModal.close} />
      </Modal>
      <Modal opened={dialog?.kind === 'preview'} onClose={() => setDialog(null)} title={`Dry-run: ${dialog?.policy.name}`}>
        {dialog?.kind === 'preview' && <PreviewPanel connectionId={id} policy={dialog.policy} />}
      </Modal>
      <Modal opened={dialog?.kind === 'schedule'} onClose={() => setDialog(null)} title={`Schedule ${dialog?.policy.name}`}>
        {dialog?.kind === 'schedule' && connection && (
          <ScheduleForm connectionId={id} engine={connection.engine} policy={dialog.policy} onDone={() => setDialog(null)} />
        )}
      </Modal>
    </Stack>
  )
}

function PolicyRow({ connectionId, policy: p, onDialog }: { connectionId: number; policy: Policy; onDialog: (d: Dialog) => void }) {
  const queryClient = useQueryClient()
  const path = { params: { path: { connectionId, policyId: p.id } } }
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: keys.policies(connectionId) })
    void queryClient.invalidateQueries({ queryKey: keys.scheduler(connectionId) })
  }

  const run = useMutation({
    mutationFn: () => unwrap(api.POST('/api/connections/{connectionId}/policies/{policyId}/run', { ...path, body: {} })),
    onSuccess: () => {
      notifySuccess('The database is archiving now; progress is on the Runs page.', `${p.name} started`)
      void queryClient.invalidateQueries({ queryKey: keys.runs(connectionId) })
    },
    onError: notifyError,
  })
  const unschedule = useMutation({
    mutationFn: () => unwrap(api.POST('/api/connections/{connectionId}/policies/{policyId}/unschedule', path)),
    onSuccess: refresh,
    onError: notifyError,
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/api/connections/{connectionId}/policies/{policyId}', path)),
    onSuccess: refresh,
    onError: notifyError,
  })

  return (
    <Table.Tr>
      <Table.Td>
        <Text fw={500} size="sm">
          {p.name}
        </Text>
        <Text size="xs" c="dimmed">
          batch {formatNumber(p.batchSize)} · created {formatDate(p.createdAt)}
        </Text>
      </Table.Td>
      <Table.Td>
        <Text size="sm">{p.sourceTable}</Text>
        {p.children.map((c) => (
          <Text key={c.table} size="xs" c="dimmed">
            + {c.table}
          </Text>
        ))}
      </Table.Td>
      <Table.Td>
        <Badge variant="light">{p.method}</Badge>
        <Text size="xs" c="dimmed">
          {describeParams(p)}
        </Text>
      </Table.Td>
      <Table.Td style={{ whiteSpace: 'nowrap' }}>
        {p.enabled ? (
          <>
            <Badge color="teal" variant="light">
              on
            </Badge>
            <Text size="xs" ff="monospace">
              {p.schedule}
            </Text>
          </>
        ) : (
          <Badge color="gray" variant="light">
            manual
          </Badge>
        )}
      </Table.Td>
      <Table.Td style={{ whiteSpace: 'nowrap' }}>
        <Group gap="xs" justify="flex-end" wrap="nowrap">
          <Button size="xs" variant="light" onClick={() => onDialog({ kind: 'preview', policy: p })}>
            Dry-run
          </Button>
          <Button size="xs" loading={run.isPending} onClick={() => run.mutate()}>
            Run now
          </Button>
          <Menu position="bottom-end">
            <Menu.Target>
              <ActionIcon variant="subtle" aria-label="More actions">
                ⋯
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => onDialog({ kind: 'schedule', policy: p })}>{p.enabled ? 'Change schedule' : 'Schedule'}</Menu.Item>
              <Menu.Item disabled={!p.enabled} onClick={() => unschedule.mutate()}>
                Stop schedule
              </Menu.Item>
              <Menu.Divider />
              <Menu.Item
                color="red"
                onClick={() => window.confirm(`Delete policy "${p.name}"? Archived rows stay in the archive.`) && remove.mutate()}
              >
                Delete
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </Table.Td>
    </Table.Tr>
  )
}

function describeParams(p: Policy) {
  if ((p.method === 'ttl' || p.method === 'partition') && typeof p.params.days === 'number') {
    return `older than ${p.params.days} days`
  }
  if (p.method === 'cold_score' && typeof p.params.threshold === 'number') {
    return `score ≥ ${p.params.threshold}, max age ${String(p.params.max_age_days ?? 730)} days`
  }
  return JSON.stringify(p.params)
}

function PreviewPanel({ connectionId, policy }: { connectionId: number; policy: Policy }) {
  const { data: state, error } = useQuery({
    queryKey: ['preview', connectionId, policy.id],
    queryFn: () =>
      unwrap(
        api.GET('/api/connections/{connectionId}/policies/{policyId}/preview', { params: { path: { connectionId, policyId: policy.id } } }),
      ),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })

  if (error) return <Alert color="red">{error.message}</Alert>
  if (!state) return <Loader />
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Computed by dbarchive.preview() inside the database. Nothing was changed.
      </Text>
      <SimpleGrid cols={3}>
        <Stat label="Rows" value={formatNumber(state.rowsToArchive)} />
        <Stat label="Child rows" value={formatNumber(state.childRowsToArchive)} />
        <Stat label="Approx. size" value={formatBytes(state.approxBytes)} />
      </SimpleGrid>
    </Stack>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <Card withBorder padding="sm">
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text fw={600} size="lg">
        {value}
      </Text>
    </Card>
  )
}

const CRON_PRESETS = [
  { value: '0 3 * * *', label: 'Every day at 03:00' },
  { value: '0 * * * *', label: 'Every hour' },
  { value: '*/5 * * * *', label: 'Every 5 minutes' },
  { value: '30 seconds', label: 'Every 30 seconds (demo)' },
]
const UNITS = ['SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH'] as const

function ScheduleForm({
  connectionId,
  engine,
  policy,
  onDone,
}: {
  connectionId: number
  engine: 'postgres' | 'mysql'
  policy: Policy
  onDone: () => void
}) {
  const queryClient = useQueryClient()
  const [cron, setCron] = useState(engine === 'postgres' && policy.schedule ? policy.schedule : '0 3 * * *')
  const [every, setEvery] = useState<number>(1)
  const [unit, setUnit] = useState<(typeof UNITS)[number]>('DAY')

  const schedule = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/api/connections/{connectionId}/policies/{policyId}/schedule', {
          params: { path: { connectionId, policyId: policy.id } },
          body: engine === 'postgres' ? { cron } : { every, unit },
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.policies(connectionId) })
      void queryClient.invalidateQueries({ queryKey: keys.scheduler(connectionId) })
      onDone()
    },
    onError: notifyError,
  })

  return (
    <Stack>
      {engine === 'postgres' ? (
        <>
          <Text size="sm" c="dimmed">
            Registers a pg_cron job that runs CALL dbarchive.run_policy({policy.id}) inside PostgreSQL.
          </Text>
          <Select
            label="Preset"
            data={CRON_PRESETS}
            value={CRON_PRESETS.some((p) => p.value === cron) ? cron : null}
            onChange={(v) => v && setCron(v)}
          />
          <TextInput
            label="cron expression"
            description='Standard 5-field cron or "N seconds"'
            value={cron}
            onChange={(e) => setCron(e.currentTarget.value)}
            ff="monospace"
          />
        </>
      ) : (
        <>
          <Text size="sm" c="dimmed">
            MySQL cannot create events dynamically from SQL, so the in-database ticker (an Event Scheduler event every 10 s) starts the
            policy when it is due.
          </Text>
          <Group grow>
            <NumberInput label="Every" min={1} value={every} onChange={(v) => setEvery(Number(v) || 1)} />
            <Select
              label="Unit"
              data={[...UNITS]}
              value={unit}
              onChange={(v) => v && setUnit(v as (typeof UNITS)[number])}
              allowDeselect={false}
            />
          </Group>
        </>
      )}
      <Button onClick={() => schedule.mutate()} loading={schedule.isPending}>
        Save schedule
      </Button>
    </Stack>
  )
}

interface ChildForm {
  table: string
  columns: string[]
  refColumns: string[]
}

interface PolicyFormValues {
  name: string
  sourceTable: string
  dateColumn: string
  keyColumns: string[]
  method: 'ttl' | 'partition' | 'cold_score'
  days: number
  maxAgeDays: number
  threshold: number
  batchSize: number
  children: ChildForm[]
}

function PolicyForm({ connectionId, onDone }: { connectionId: number; onDone: () => void }) {
  const queryClient = useQueryClient()
  const { data: tables = [] } = useTables(connectionId)
  const sources = tables.filter((t) => !t.isArchive && t.dateColumns.length > 0)
  const liveTables = tables.filter((t) => !t.isArchive).map((t) => t.fullName)

  const form = useForm<PolicyFormValues>({
    initialValues: {
      name: '',
      sourceTable: '',
      dateColumn: '',
      keyColumns: ['id'],
      method: 'ttl',
      days: 365,
      maxAgeDays: 730,
      threshold: 0.6,
      batchSize: 10000,
      children: [],
    },
    validate: {
      name: (v) => (v.trim() ? null : 'Required'),
      sourceTable: (v) => (v ? null : 'Required'),
      dateColumn: (v) => (v ? null : 'Required'),
      keyColumns: (v) => (v.length ? null : 'At least one key column'),
    },
  })
  const source = tables.find((t) => t.fullName === form.values.sourceTable)

  const create = useMutation({
    mutationFn: (body: CreatePolicy) =>
      unwrap(api.POST('/api/connections/{connectionId}/policies', { params: { path: { connectionId } }, body })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.policies(connectionId) })
      onDone()
    },
    onError: notifyError,
  })

  const submit = (v: PolicyFormValues) =>
    create.mutate({
      name: v.name,
      sourceTable: v.sourceTable,
      dateColumn: v.dateColumn,
      keyColumns: v.keyColumns,
      method: v.method,
      params: v.method === 'cold_score' ? { max_age_days: v.maxAgeDays, threshold: v.threshold } : { days: v.days },
      batchSize: v.batchSize,
      children: v.children.filter((c) => c.table).map((c) => ({ ...c, keyColumns: ['id'] })),
    })

  return (
    <form onSubmit={form.onSubmit(submit)}>
      <Stack>
        <TextInput label="Name" placeholder="orders-ttl-365" {...form.getInputProps('name')} />
        <Group grow align="flex-start">
          <Select
            label="Source table"
            data={sources.map((t) => t.fullName)}
            searchable
            {...form.getInputProps('sourceTable')}
            onChange={(value) => {
              const t = tables.find((x) => x.fullName === value)
              const dateColumn = t?.dateColumns[0] ?? ''
              // A partitioned table's primary key includes the partition column.
              form.setValues({ sourceTable: value ?? '', dateColumn, keyColumns: t?.partitioned ? ['id', dateColumn] : ['id'] })
            }}
          />
          <Select label="Date column" data={source?.dateColumns ?? []} {...form.getInputProps('dateColumn')} />
        </Group>
        <TagsInput
          label="Key columns"
          description="Unique key used to batch, verify and delete rows"
          {...form.getInputProps('keyColumns')}
        />
        <Group grow>
          <Select
            label="Method"
            description={
              form.values.method === 'partition'
                ? 'Moves whole monthly partitions older than N days. Source must be range-partitioned; no child tables.'
                : form.values.method === 'cold_score'
                  ? 'Moves whole partitions whose cold score reaches the threshold. Source must be range-partitioned; no child tables.'
                  : 'Deletes rows older than N days in batches.'
            }
            data={[
              { value: 'ttl', label: 'TTL: older than N days' },
              { value: 'partition', label: 'Partition: detach old partitions' },
              { value: 'cold_score', label: 'Cold Score: archive cold partitions' },
            ]}
            {...form.getInputProps('method')}
          />
          {form.values.method === 'cold_score' ? (
            <>
              <NumberInput label="Max age, days" description="Age that scores 1" min={1} {...form.getInputProps('maxAgeDays')} />
              <NumberInput label="Threshold" description="0 to 1" min={0} max={1} step={0.05} decimalScale={2} {...form.getInputProps('threshold')} />
            </>
          ) : (
            <NumberInput label="Days" min={0} {...form.getInputProps('days')} />
          )}
          <NumberInput label="Batch size" min={1} step={1000} thousandSeparator="," {...form.getInputProps('batchSize')} />
        </Group>

        {form.values.method !== 'ttl' && source && !source.partitioned && (
          <Alert color="yellow" variant="light" title="Source is not partitioned">
            {form.values.method === 'partition' ? 'Partition' : 'Cold Score'} moves whole partitions, and {source.fullName} has none. The run will fail; pick a range-partitioned table or use TTL.
          </Alert>
        )}
        {form.values.method !== 'ttl' && form.values.children.some((c) => c.table) && (
          <Alert color="yellow" variant="light" title="Child tables are not supported">
            Partition and Cold Score policies cannot have child tables yet. Remove the child tables or use TTL.
          </Alert>
        )}

        <Stack gap="xs">
          <Group justify="space-between">
            <Text size="sm" fw={500}>
              Child tables (archived together, by foreign key)
            </Text>
            <Button
              size="xs"
              variant="light"
              onClick={() => form.insertListItem('children', { table: '', columns: [], refColumns: form.values.keyColumns })}
            >
              Add child
            </Button>
          </Group>
          {form.values.children.map((_, index) => (
            <Card key={index} withBorder padding="sm">
              <Group grow align="flex-start">
                <Select
                  label="Table"
                  data={liveTables.filter((t) => t !== form.values.sourceTable)}
                  {...form.getInputProps(`children.${index}.table`)}
                />
                <TagsInput label="FK columns" placeholder="order_id" {...form.getInputProps(`children.${index}.columns`)} />
                <TagsInput label="Referenced columns" {...form.getInputProps(`children.${index}.refColumns`)} />
              </Group>
              <Button size="xs" variant="subtle" color="red" mt="xs" onClick={() => form.removeListItem('children', index)}>
                Remove
              </Button>
            </Card>
          ))}
        </Stack>

        <Button type="submit" loading={create.isPending}>
          Create policy
        </Button>
      </Stack>
    </form>
  )
}
