import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import InsurancePolicies from './InsurancePolicies';
import CoverVsNeed from './CoverVsNeed';
import { fetchInsuranceOverview, type InsuranceOverviewData } from './insuranceData';

/** "Your policies" cards, renewal line and cover-vs-need, shown above the gap analysis. */
export default function InsuranceOverview() {
  const [data, setData] = useState<InsuranceOverviewData | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchInsuranceOverview());
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (error && !data) {
    return (
      <div className="bg-card border border-border rounded-2xl p-4 text-sm text-muted-foreground text-left flex items-center justify-between gap-3">
        <span>We couldn't load your policies.</span>
        <button type="button" onClick={load} className="font-semibold text-foreground underline underline-offset-2 cursor-pointer">Try again</button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-4" role="status">
        <Loader2 className="size-4 animate-spin" /> Loading your policies...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <InsurancePolicies policies={data.policies} />
      {/* key: reset the form's fields when a saved profile arrives */}
      <CoverVsNeed key={data.coverVsNeed ? 'saved' : 'empty'} data={data.coverVsNeed} onSaved={load} />
    </div>
  );
}
