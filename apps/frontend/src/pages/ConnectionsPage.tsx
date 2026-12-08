import {
  Alert,
  Badge,
  Button,
  Card,
  Grid,
  Group,
  Loader,
  Modal,
  NumberInput,
  PasswordInput,
  SegmentedControl,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core'
import { useForm } from '@mantine/form'
import { useDisclosure } from '@mantine/hooks'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { type Capabilities, type Connection, type Schemas, api, unwrap } from '../api/client'
import { keys, useCapabilities, useConnections } from '../api/queries'
import { EngineBadge } from '../components/EngineBadge'
import { notifyError, notifySuccess } from '../lib/notify'

export function ConnectionsPage() {
  const { data: connections = [], isLoading } = useConnections()
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [adding, addModal] = useDisclosure()
  const selected = connections.find((c) => c.id === (selectedId ?? connections[0]?.id))

  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Connections</Title>
        <Button onClick={addModal.open}>Add connection</Button>
      </Group>

      <Grid>
        <Grid.Col span={{ base: 12, lg: 7 }}>
          <Card withBorder padding={0}>
            {isLoading ? (
              <Loader m="lg" />
            ) : (
              <Table.ScrollContainer minWidth={560}>
                <Table highlightOnHover verticalSpacing="sm">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Name</Table.Th>
                      <Table.Th>Engine</Table.Th>
                      <Table.Th>Address</Table.Th>
                      <Table.Th />
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {connections.map((c) => (
                      <ConnectionRow key={c.id} connection={c} selected={c.id === selected?.id} onSelect={() => setSelectedId(c.id)} />
                    ))}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            )}
          </Card>
        </Grid.Col>
        <Grid.Col span={{ base: 12, lg: 5 }}>{selected && <CapabilitiesCard connection={selected} />}</Grid.Col>
      </Grid>

      <Modal opened={adding} onClose={addModal.close} title="Add connection">
        <ConnectionForm onDone={addModal.close} />
      </Modal>
    </Stack>
  )
}

function ConnectionRow({ connection: c, selected, onSelect }: { connection: Connection; selected: boolean; onSelect: () => void }) {
  const queryClient = useQueryClient()
  const test = useMutation({
    mutationFn: () => unwrap(api.POST('/api/connections/{id}/test', { params: { path: { id: c.id } } })),
    onSuccess: (r) => notifySuccess(`${r.version} · ${r.latencyMs} ms`, `${c.name} is reachable`),
    onError: notifyError,
  })
  const remove = useMutation({
    mutationFn: () => unwrap(api.DELETE('/api/connections/{id}', { params: { path: { id: c.id } } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.connections }),
    onError: notifyError,
  })

  return (
    <Table.Tr onClick={onSelect} bg={selected ? 'var(--mantine-color-indigo-light)' : undefined} style={{ cursor: 'pointer' }}>
      <Table.Td fw={500}>{c.name}</Table.Td>
      <Table.Td style={{ whiteSpace: 'nowrap' }}>
        <EngineBadge engine={c.engine} />
      </Table.Td>
      <Table.Td>
        <Text size="sm">
          {c.username}@{c.host}:{c.port}/{c.database}
        </Text>
        {c.ssl && (
          <Badge size="xs" variant="outline" color="gray">
            TLS
          </Badge>
        )}
      </Table.Td>
      <Table.Td>
        <Group gap="xs" justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="light" loading={test.isPending} onClick={() => test.mutate()}>
            Test
          </Button>
          <Button
            size="xs"
            variant="subtle"
            color="red"
            loading={remove.isPending}
            onClick={() => window.confirm(`Remove connection "${c.name}"? The database itself is not changed.`) && remove.mutate()}
          >
            Remove
          </Button>
        </Group>
      </Table.Td>
    </Table.Tr>
  )
}

function CapabilitiesCard({ connection }: { connection: Connection }) {
  const queryClient = useQueryClient()
  const { data: caps, isLoading, error } = useCapabilities(connection.id)
  const install = useMutation({
    mutationFn: () => unwrap(api.POST('/api/connections/{connectionId}/install', { params: { path: { connectionId: connection.id } } })),
    onSuccess: (r) => {
      notifySuccess(`Applied ${r.files.join(', ')}`, `Archiver ${r.version} installed`)
      void queryClient.invalidateQueries({ queryKey: keys.capabilities(connection.id) })
      void queryClient.invalidateQueries({ queryKey: keys.policies(connection.id) })
    },
    onError: notifyError,
  })

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group justify="space-between">
          <Title order={4}>{connection.name}</Title>
          <EngineBadge engine={connection.engine} />
        </Group>
        {isLoading && <Loader size="sm" />}
        {error && (
          <Alert color="red" title="Cannot read capabilities">
            {error.message}
          </Alert>
        )}
        {caps && (
          <>
            <Text size="sm" c="dimmed">
              Server {caps.version} · database {caps.database}
            </Text>
            <Capability label="Scheduler" value={schedulerLabel(caps)} ok={caps.scheduler.enabled} />
            <Capability
              label="S3 export from the database"
              value={caps.s3Export ? 'aws_s3 installed' : 'not available'}
              ok={caps.s3Export}
              neutral
            />
            <Capability
              label="Archiver package"
              value={caps.archiver.installed ? `v${caps.archiver.version}` : 'not installed'}
              ok={caps.archiver.installed && caps.archiver.version === caps.archiver.bundledVersion}
            />
            {caps.warnings.map((w) => (
              <Alert key={w} color="yellow" variant="light" p="xs">
                <Text size="sm">{w}</Text>
              </Alert>
            ))}
            <Button onClick={() => install.mutate()} loading={install.isPending} variant={caps.archiver.installed ? 'light' : 'filled'}>
              {installLabel(caps)}
            </Button>
          </>
        )}
      </Stack>
    </Card>
  )
}

function Capability({ label, value, ok, neutral }: { label: string; value: string; ok: boolean; neutral?: boolean }) {
  return (
    <Group justify="space-between">
      <Text size="sm">{label}</Text>
      <Badge color={ok ? 'teal' : neutral ? 'gray' : 'yellow'} variant="light">
        {value}
      </Badge>
    </Group>
  )
}

function schedulerLabel(caps: Capabilities) {
  const name = caps.scheduler.name === 'pg_cron' ? 'pg_cron' : 'Event Scheduler'
  if (caps.scheduler.enabled) return `${name}${caps.scheduler.version ? ` ${caps.scheduler.version}` : ''} on`
  return caps.scheduler.available ? `${name} off` : `${name} unavailable`
}

function installLabel(caps: Capabilities) {
  if (!caps.archiver.installed) return `Install archiver v${caps.archiver.bundledVersion}`
  if (caps.archiver.version !== caps.archiver.bundledVersion) return `Upgrade to v${caps.archiver.bundledVersion}`
  return 'Reinstall archiver'
}

const DEFAULT_PORTS = { postgres: 5432, mysql: 3306 } as const

function ConnectionForm({ onDone }: { onDone: () => void }) {
  const queryClient = useQueryClient()
  const form = useForm<Schemas['CreateConnectionDto']>({
    initialValues: { name: '', engine: 'postgres', host: 'localhost', port: 5432, database: '', username: '', password: '', ssl: false },
    validate: {
      name: (v) => (v.trim() ? null : 'Required'),
      host: (v) => (v.trim() ? null : 'Required'),
      database: (v) => (v.trim() ? null : 'Required'),
      username: (v) => (v.trim() ? null : 'Required'),
    },
  })
  const create = useMutation({
    mutationFn: (body: Schemas['CreateConnectionDto']) => unwrap(api.POST('/api/connections', { body })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.connections })
      onDone()
    },
    onError: notifyError,
  })

  return (
    <form onSubmit={form.onSubmit((values) => create.mutate(values))}>
      <Stack>
        <TextInput label="Name" placeholder="Production orders (RDS)" {...form.getInputProps('name')} />
        <SegmentedControl
          data={[
            { value: 'postgres', label: 'PostgreSQL' },
            { value: 'mysql', label: 'MySQL' },
          ]}
          value={form.values.engine}
          onChange={(engine) => {
            const e = engine as keyof typeof DEFAULT_PORTS
            form.setValues({ engine: e, port: DEFAULT_PORTS[e], ssl: e === 'mysql' ? true : form.values.ssl })
          }}
        />
        <Group grow>
          <TextInput label="Host" {...form.getInputProps('host')} />
          <NumberInput label="Port" min={1} max={65535} {...form.getInputProps('port')} />
        </Group>
        <TextInput label="Database" {...form.getInputProps('database')} />
        <Group grow>
          <TextInput label="User" {...form.getInputProps('username')} />
          <PasswordInput label="Password" {...form.getInputProps('password')} />
        </Group>
        <Switch
          label="Use TLS"
          description="Required by MySQL 8 caching_sha2_password and recommended for RDS"
          {...form.getInputProps('ssl', { type: 'checkbox' })}
        />
        <Button type="submit" loading={create.isPending}>
          Save
        </Button>
      </Stack>
    </form>
  )
}
