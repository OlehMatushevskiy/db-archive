import { AppShell, Badge, Burger, Group, NavLink, Select, Stack, Text, Title } from '@mantine/core'
import { useDisclosure } from '@mantine/hooks'
import { Link, Outlet, useLocation, useNavigate, useParams } from 'react-router'
import { useConnections } from '../api/queries'
import { EngineBadge } from './EngineBadge'

const SECTIONS = [
  { segment: 'tables', label: 'Tables', description: 'Sizes and data age' },
  { segment: 'policies', label: 'Policies', description: 'What, how and when to archive' },
  { segment: 'runs', label: 'Runs', description: 'History written by the database' },
]

export function Layout() {
  const [opened, { toggle, close }] = useDisclosure()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const params = useParams()
  const { data: connections = [] } = useConnections()

  const currentId = params.connectionId ? Number(params.connectionId) : connections[0]?.id
  const current = connections.find((c) => c.id === currentId)
  const section = SECTIONS.find((s) => pathname.endsWith(`/${s.segment}`))?.segment ?? 'tables'

  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 220, breakpoint: 'sm', collapsed: { mobile: !opened } }} padding="md">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" />
            <Title order={4}>DB Archive</Title>
          </Group>
          <Text component="a" href="/api/docs" target="_blank" size="sm" c="indigo">
            API docs
          </Text>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="sm">
        <Stack gap="xs">
          <NavLink
            component={Link}
            to="/connections"
            label="Connections"
            description="Databases and their capabilities"
            active={pathname === '/connections'}
            onClick={close}
          />

          <Select
            label="Database"
            placeholder={connections.length ? 'Choose a connection' : 'No connections yet'}
            data={connections.map((c) => ({ value: String(c.id), label: c.name }))}
            value={current ? String(current.id) : null}
            onChange={(value) => value && navigate(`/c/${value}/${section}`)}
            allowDeselect={false}
            mt="sm"
          />
          {current && (
            <Group gap={6}>
              <EngineBadge engine={current.engine} />
              <Badge variant="light" color="gray">
                {current.database}
              </Badge>
            </Group>
          )}

          {SECTIONS.map((s) => (
            <NavLink
              key={s.segment}
              component={Link}
              to={current ? `/c/${current.id}/${s.segment}` : '/connections'}
              label={s.label}
              description={s.description}
              active={pathname === `/c/${current?.id}/${s.segment}`}
              disabled={!current}
              onClick={close}
            />
          ))}
        </Stack>
      </AppShell.Navbar>

      <AppShell.Main>
        <Outlet />
      </AppShell.Main>
    </AppShell>
  )
}
