import { Link, useParams } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { api } from '../api'
import { CopyButton, EmptyState, PageHeader, QueryView, Section, StatusPill, formatDate, formatDateTime, formatNumber, useConsoleQuery } from '../ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

interface ConsentRow { id: string; purpose: string; dataScopes: string[]; status: string; grantedAt: string; expiresAt: string; revokedAt: string | null }
interface ResultRow { id: string; kind: 'assessment' | 'estate_report'; status: string; createdAt: string | null; completedAt: string | null }
interface Detail {
  customer: { id: string; status: string; hasExternalRef: boolean; createdAt: string }
  holdings: { dataScope: string; count: number }[]
  dataBatches: number
  lastDataAt: string | null
  consents: ConsentRow[] | null
  results: ResultRow[] | null
}

const KIND_LABEL = { assessment: 'Lending assessment', estate_report: 'Estate report' } as const

export default function CustomerDetail() {
  const { id = '' } = useParams()
  const q = useConsoleQuery(() => api.get<Detail>(`/customers/${id}`), [id])
  return (
    <div>
      <Link to="/console/customers" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /> Customers</Link>
      <QueryView q={q}>
        {d => (
          <>
            <PageHeader
              title={`Customer ${d.customer.id.slice(0, 8)}`}
              description="Pseudonymous: shown only by its AssetMap ID. Holdings are counts per data scope, never values or account details."
              actions={<CopyButton value={d.customer.id} label="Copy ID" />}
            />
            <div className="grid gap-4 lg:grid-cols-2">
              <Section title="Overview">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
                  <dt className="text-muted-foreground">Customer ID</dt><dd className="break-all font-mono text-xs">{d.customer.id}</dd>
                  <dt className="text-muted-foreground">Created</dt><dd>{formatDate(d.customer.createdAt)}</dd>
                  <dt className="text-muted-foreground">Your reference</dt><dd>{d.customer.hasExternalRef ? 'Set (stored as a hash)' : 'None'}</dd>
                  <dt className="text-muted-foreground">Data batches</dt><dd>{formatNumber(d.dataBatches)}</dd>
                  <dt className="text-muted-foreground">Last data received</dt><dd>{formatDateTime(d.lastDataAt)}</dd>
                </dl>
              </Section>
              <Section title="Holdings by data scope">
                {d.holdings.length === 0 ? <p className="text-sm text-muted-foreground">No holdings have been pushed for this customer yet.</p> : (
                  <ul className="divide-y divide-border">
                    {d.holdings.map(h => (
                      <li key={h.dataScope} className="flex items-center justify-between py-2 text-sm">
                        <span>{h.dataScope.replace(/_/g, ' ')}</span><span className="font-medium">{formatNumber(h.count)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </div>

            {d.consents && (
              <Section title="Consents" className="mt-4" actions={<Link className="text-xs text-primary hover:underline" to={`/console/consents?customerId=${d.customer.id}`}>Open in Consents</Link>}>
                {d.consents.length === 0 ? <EmptyState title="No consents recorded" description="Record a consent through the API before requesting data or assessments." /> : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader><TableRow><TableHead>Status</TableHead><TableHead>Purpose</TableHead><TableHead>Scopes</TableHead><TableHead>Granted</TableHead><TableHead>Expires</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {d.consents.map(c => (
                          <TableRow key={c.id}>
                            <TableCell><StatusPill status={c.status} /></TableCell>
                            <TableCell className="whitespace-nowrap">{c.purpose.replace(/_/g, ' ')}</TableCell>
                            <TableCell className="max-w-64 text-xs text-muted-foreground">{c.dataScopes.join(', ')}</TableCell>
                            <TableCell className="whitespace-nowrap">{formatDate(c.grantedAt)}</TableCell>
                            <TableCell className="whitespace-nowrap">{formatDate(c.expiresAt)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </Section>
            )}

            {d.results && (
              <Section title="Assessments and reports" className="mt-4">
                {d.results.length === 0 ? <p className="text-sm text-muted-foreground">No assessments or estate reports have been requested for this customer.</p> : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader><TableRow><TableHead>Type</TableHead><TableHead>Status</TableHead><TableHead>Requested</TableHead><TableHead>Completed</TableHead><TableHead /></TableRow></TableHeader>
                      <TableBody>
                        {d.results.map(r => (
                          <TableRow key={`${r.kind}:${r.id}`}>
                            <TableCell>{KIND_LABEL[r.kind]}</TableCell>
                            <TableCell><StatusPill status={r.status} /></TableCell>
                            <TableCell className="whitespace-nowrap">{formatDateTime(r.createdAt)}</TableCell>
                            <TableCell className="whitespace-nowrap">{formatDateTime(r.completedAt)}</TableCell>
                            <TableCell className="text-right"><Link className="text-primary hover:underline" to={`/console/assessments/${r.id}?kind=${r.kind}`}>View</Link></TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </Section>
            )}
            {!d.consents && !d.results && <p className="mt-4 text-xs text-muted-foreground">Consents and results are hidden for your role.</p>}
          </>
        )}
      </QueryView>
    </div>
  )
}
