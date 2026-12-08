import { useParams } from 'react-router'
import { useConnections } from '../api/queries'

export function useConnectionId() {
  const { connectionId } = useParams()
  const id = Number(connectionId)
  const { data: connections } = useConnections()
  return { id, connection: connections?.find((c) => c.id === id) }
}
