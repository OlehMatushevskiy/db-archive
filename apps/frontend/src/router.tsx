import { Navigate, createBrowserRouter } from 'react-router'
import { Layout } from './components/Layout'

// Pages load on first visit, so charts (Recharts) do not sit in the first download.
export const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { index: true, element: <Navigate to="/connections" replace /> },
      { path: 'connections', lazy: () => import('./pages/ConnectionsPage').then((m) => ({ Component: m.ConnectionsPage })) },
      { path: 'c/:connectionId/tables', lazy: () => import('./pages/TablesPage').then((m) => ({ Component: m.TablesPage })) },
      { path: 'c/:connectionId/policies', lazy: () => import('./pages/PoliciesPage').then((m) => ({ Component: m.PoliciesPage })) },
      { path: 'c/:connectionId/runs', lazy: () => import('./pages/RunsPage').then((m) => ({ Component: m.RunsPage })) },
      { path: 'performance', lazy: () => import('./pages/PerformancePage').then((m) => ({ Component: m.PerformancePage })) },
      { path: '*', element: <Navigate to="/connections" replace /> },
    ],
  },
])
