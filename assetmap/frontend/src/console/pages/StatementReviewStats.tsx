import { api } from '../api'
import { EmptyState, PageHeader, QueryView, formatNumber, useConsoleQuery } from '../ui'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { DetectorStat } from './statementShared'

export default function StatementReviewStats() {
  const q = useConsoleQuery(() => api.get<{ items: DetectorStat[]; note: string }>('/statements/review-stats'), [])
  return (
    <div>
      <PageHeader
        title="Detector review"
        description="Observed review outcomes, not accuracy. Counts of how your reviewers resolved each signal, per detector, signal code and month."
      />
      <QueryView q={q}>
        {d => (
          <>
            <p className="mb-4 text-sm text-muted-foreground">{d.note} Only statements still held under your retention setting are counted. A signal that was never reviewed is counted as unreviewed.</p>
            {d.items.length === 0 ? <EmptyState title="Nothing to show yet" description="Outcomes appear once signals are raised on statements and reviewed." /> : (
              <div className="overflow-x-auto rounded-xl border border-border bg-card">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Month</TableHead><TableHead>Detector</TableHead><TableHead>Signal</TableHead>
                      <TableHead className="text-right">Reviewed: benign</TableHead><TableHead className="text-right">Reviewed: concern</TableHead><TableHead className="text-right">Escalated</TableHead>
                      <TableHead className="text-right">Not reviewed</TableHead><TableHead className="text-right">Total</TableHead><TableHead className="text-right">Benign share of reviewed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.items.map(r => (
                      <TableRow key={`${r.month}-${r.detector}-${r.signalCode}`}>
                        <TableCell className="whitespace-nowrap">{r.month}</TableCell>
                        <TableCell className="font-mono text-xs">{r.detector}</TableCell>
                        <TableCell className="font-mono text-xs">{r.signalCode}</TableCell>
                        <TableCell className="text-right">{formatNumber(r.reviewedBenign)}</TableCell>
                        <TableCell className="text-right">{formatNumber(r.reviewedConcern)}</TableCell>
                        <TableCell className="text-right">{formatNumber(r.escalated)}</TableCell>
                        <TableCell className="text-right">{formatNumber(r.unreviewed)}</TableCell>
                        <TableCell className="text-right">{formatNumber(r.total)}</TableCell>
                        <TableCell className="text-right">{r.benignShare === null ? '—' : `${Math.round(r.benignShare * 100)}%`}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </>
        )}
      </QueryView>
    </div>
  )
}
