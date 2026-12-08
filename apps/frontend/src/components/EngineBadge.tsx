import { Badge } from '@mantine/core'

export function EngineBadge({ engine }: { engine: 'postgres' | 'mysql' }) {
  return (
    <Badge variant="light" color={engine === 'postgres' ? 'blue' : 'orange'}>
      {engine === 'postgres' ? 'PostgreSQL' : 'MySQL'}
    </Badge>
  )
}
