import {
  Alert,
  Badge,
  Card,
  Group,
  Loader,
  Select,
  Stack,
  Table,
  Text,
  Title,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core'
import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { TableInfo } from '../api/client'
import { useAgeHistogram, useTables } from '../api/queries'
import { useConnectionId } from '../components/useConnectionId'
import { formatBytes, formatNumber } from '../lib/format'

export function TablesPage() {
  const { id, connection } = useConnectionId()
  const { data: tables = [], isLoading, error } = useTables(id)
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const selected = tables.find((t) => t.fullName === selectedName) ?? tables.find((t) => !t.isArchive && t.dateColumns.length > 0)

  return (
    <Stack>
      <div>
        <Title order={2}>Tables</Title>
        <Text c="dimmed" size="sm">
          {connection?.name}: live tables and the archive the database has built so far. Pick a table to see its data by month.
        </Text>
      </div>

      {error && <Alert color="red">{error.message}</Alert>}
      {isLoading && <Loader />}

      <Card withBorder padding={0}>
        <Table.ScrollContainer minWidth={640}>
          <Table highlightOnHover verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Table</Table.Th>
                <Table.Th ta="right">Rows (est.)</Table.Th>
                <Table.Th ta="right">Size</Table.Th>
                <Table.Th ta="right">Partitions</Table.Th>
                <Table.Th>Date columns</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {tables.map((t) => (
                <Table.Tr
                  key={t.fullName}
                  onClick={() => setSelectedName(t.fullName)}
                  bg={t.fullName === selected?.fullName ? 'var(--mantine-color-indigo-light)' : undefined}
                  style={{ cursor: 'pointer' }}
                >
                  <Table.Td>
                    <Group gap="xs">
                      <Text size="sm" fw={500}>
                        {t.fullName}
                      </Text>
                      {t.isArchive && (
                        <Badge size="xs" color="grape" variant="light">
                          archive
                        </Badge>
                      )}
                    </Group>
                  </Table.Td>
                  <Table.Td ta="right">{formatNumber(t.rowEstimate)}</Table.Td>
                  <Table.Td ta="right">{formatBytes(t.totalBytes)}</Table.Td>
                  <Table.Td ta="right">{t.partitioned ? t.partitions : '—'}</Table.Td>
                  <Table.Td>
                    <Text size="sm" c="dimmed">
                      {t.dateColumns.join(', ') || '—'}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      </Card>

      {selected && selected.dateColumns.length > 0 && <AgeChart key={selected.fullName} connectionId={id} table={selected} />}
    </Stack>
  )
}

function AgeChart({ connectionId, table }: { connectionId: number; table: TableInfo }) {
  // SVG presentation attributes do not resolve CSS variables, so colors come from the theme.
  const theme = useMantineTheme()
  const scheme = useComputedColorScheme('light')
  const axis = scheme === 'dark' ? theme.colors.dark[2] : theme.colors.gray[6]
  const grid = scheme === 'dark' ? theme.colors.dark[4] : theme.colors.gray[3]
  const [column, setColumn] = useState(table.dateColumns[0])
  const { data = [], isLoading, error } = useAgeHistogram(connectionId, table.fullName, column)

  return (
    <Card withBorder>
      <Group justify="space-between" mb="md">
        <div>
          <Title order={4}>{table.fullName}</Title>
          <Text size="sm" c="dimmed">
            Rows per month by {column}
          </Text>
        </div>
        {table.dateColumns.length > 1 && (
          <Select data={table.dateColumns} value={column} onChange={(v) => v && setColumn(v)} allowDeselect={false} w={200} />
        )}
      </Group>
      {error && <Alert color="red">{error.message}</Alert>}
      {isLoading ? (
        <Loader />
      ) : data.length === 0 ? (
        <Text c="dimmed">The table is empty.</Text>
      ) : (
        <ResponsiveContainer width="100%" height={280}>
          <BarChart data={data.map((d) => ({ month: d.month.slice(0, 7), rows: d.rows }))}>
            <CartesianGrid strokeDasharray="3 3" stroke={grid} vertical={false} />
            <XAxis dataKey="month" tick={{ fontSize: 12, fill: axis }} stroke={grid} />
            <YAxis tickFormatter={(v: number) => formatNumber(v)} tick={{ fontSize: 12, fill: axis }} stroke={grid} width={70} />
            <Tooltip
              formatter={(v) => [formatNumber(Number(v)), 'rows']}
              cursor={{ fill: grid, fillOpacity: 0.3 }}
              contentStyle={{ background: 'var(--mantine-color-body)', border: '1px solid var(--mantine-color-default-border)' }}
            />
            <Bar dataKey="rows" fill={theme.colors.indigo[5]} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      )}
    </Card>
  )
}
