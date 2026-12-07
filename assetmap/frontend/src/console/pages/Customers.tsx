import { Link } from 'react-router-dom'
import { api } from '../api'
import { EmptyState, ErrorState, LoadMore, PageHeader, TableSkeleton, formatDate, formatDateTime, formatNumber, shortId, useCursorList } from '../ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface Customer {
  id: string; status: string; hasExternalRef: boolean; createdAt: string
  activeConsents: number; holdings: number; lastDataAt: string | null
}

export default function Customers() {
  const list = useCursorList<Customer>(cursor => api.page<Customer>('/customers', { cursor }))
  return (
    <div>
      <PageHeader
        title="Customers"
        description="Customers are pseudonymous: they are identified only by an AssetMap ID. No name, phone number or other personal detail is stored or shown here."
      />
      {list.loading ? <TableSkeleton cols={5} />
        : list.error ? <ErrorState error={list.error} onRetry={list.reload} />
          : list.items.length === 0 ? (
            <EmptyState title="No customers yet" description="Customers appear once your systems create them through the API (POST /v1/customers) or the sandbox data is seeded." />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Customer</TableHead><TableHead>Your reference</TableHead><TableHead className="text-right">Active consents</TableHead>
                    <TableHead className="text-right">Holdings</TableHead><TableHead>Last data</TableHead><TableHead>Created</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.items.map(c => (
                    <TableRow key={c.id}>
                      <TableCell><Link className="font-mono text-xs text-primary hover:underline" to={`/console/customers/${c.id}`} title={c.id}>{shortId(c.id)}</Link></TableCell>
                      <TableCell className="text-xs text-muted-foreground">{c.hasExternalRef ? 'Set (stored as a hash)' : 'None'}</TableCell>
                      <TableCell className="text-right">{formatNumber(c.activeConsents)}</TableCell>
                      <TableCell className="text-right">{formatNumber(c.holdings)}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDateTime(c.lastDataAt)}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDate(c.createdAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
      <LoadMore list={list} />
    </div>
  )
}
