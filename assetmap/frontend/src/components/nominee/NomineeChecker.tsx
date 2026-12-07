import { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { FeatureGate } from '../ui/FeatureGate';
import { useNavigate, useLocation } from 'react-router-dom';

interface NomineeStatus {
  id: string;
  institution_name: string;
  fi_type: string;
  has_nominee: boolean | null;
  nomineeName: string | null;
  task_status?: string | null;
}

interface Summary {
  total: number;
  withNominee: number;
  withoutNominee: number;
  unverified?: number;   // source didn't report nominee status (not counted as missing)
  completionPct: number;
}

export default function NomineeChecker({ data }: { data: { accounts: NomineeStatus[], summary: Summary } | null }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [showDetails, setShowDetails] = useState(false);

  // Auto-open modal if we navigated back from the form and requested it
  useEffect(() => {
    if (location.state?.openNomineeModal) {
      setShowDetails(true);
      // Clean up the state so a refresh doesn't pop it open again
      window.history.replaceState({}, document.title);
    }
  }, [location]);

  if (!data) return <div className="bg-zinc-200/50 dark:bg-[#1A1D27] animate-pulse rounded-3xl h-[220px]"></div>;

  return (
    <FeatureGate featureKey="nominee_checker">
      <div className="bg-gradient-to-br from-zinc-200/90 via-zinc-100/90 to-zinc-300/90 dark:from-[#1A1D27] dark:via-[#21253A] dark:to-[#1A1D27] shadow-[inset_0_1px_0_rgba(255,255,255,1)] dark:shadow-none backdrop-blur-xl rounded-3xl p-4 border border-zinc-300 dark:border-[#2E3148] flex flex-col justify-between h-full">
        <div>
        <h3 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100 mb-0.5">Nominee Checker</h3>
        <div className="text-sm text-zinc-500 dark:text-zinc-400 mb-2">
          Ensure your family's future is secure by adding nominees.
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{
          width: 52, height: 52, borderRadius: '50%', background: `conic-gradient(var(--success) ${data.summary.completionPct}%, var(--surface-3) 0)`,
          display: 'flex', alignItems: 'center', justifyContent: 'center'
        }}>
          <div style={{ width: 44, height: 44, borderRadius: '50%', background: 'var(--surface-1)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 'bold', fontSize: '13px' }}>
            {data.summary.completionPct}%
          </div>
        </div>
        <div>
          <div style={{ color: 'var(--text-primary)', fontWeight: 600, fontSize: 16 }}>{data.summary.withoutNominee} Missing</div>
          <div style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
            {data.summary.withNominee} of {data.summary.total} accounts secured
            {(data.summary.unverified ?? 0) > 0 && <> · {data.summary.unverified} not verified</>}
          </div>
        </div>
      </div>

      {(data.summary.withoutNominee > 0 || (data.summary.unverified ?? 0) > 0) && (
        <div className="mt-2 pt-2 border-t border-border flex-shrink-0">
          <Dialog open={showDetails} onOpenChange={setShowDetails}>
            <DialogTrigger asChild>
              <button
                className="text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:text-foreground hover:bg-muted/50 w-full text-center transition-colors bg-card py-2 rounded-xl border border-border/60 shadow-sm"
              >
                {data.summary.withoutNominee > 0 ? 'Show Missing Nominees' : 'Show Unverified Nominees'}
              </button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-[28rem] bg-card rounded-[28px] p-6 sm:p-8 border-0 shadow-2xl" style={{ minWidth: '350px', width: '90vw', maxWidth: '500px' }}>
              <DialogHeader className="mb-4">
                <DialogTitle className="text-xl font-display font-semibold text-foreground">Missing Nominees</DialogTitle>
              </DialogHeader>
              <div className="flex flex-col gap-3.5 overflow-y-auto max-h-[60vh] pr-2 pb-2 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:bg-zinc-300 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-track]:bg-transparent">
                {data.accounts.filter(a => !a.has_nominee).map(acc => (
                  <div key={acc.id} className={`flex justify-between items-center p-4 rounded-2xl border-l-[4px] shadow-sm ${acc.task_status ? 'bg-muted/25 border-zinc-400' : 'bg-amber-50/50 dark:bg-amber-950/40 border-amber-400'}`}>
                    <div>
                      <div className="font-semibold text-[15px] text-foreground">{acc.institution_name || 'Unknown'}</div>
                      <div className="text-[11px] font-medium text-muted-foreground uppercase tracking-widest mt-1.5">
                        {acc.fi_type.replace('_', ' ')}
                        {acc.has_nominee === null && <span className="ml-2 normal-case tracking-normal font-semibold">Not verified</span>}
                      </div>
                    </div>
                    {acc.task_status ? (
                      <span className="text-[11px] font-bold px-3 py-1.5 rounded-lg shadow-sm border text-zinc-600 dark:text-zinc-400 bg-muted/80 border-border/50">
                        {acc.task_status.replace('_', ' ').toUpperCase()}
                      </span>
                    ) : (
                      <button 
                        onClick={() => navigate('/nominee/update', { state: { assetIds: [acc.id], institutionName: acc.institution_name } })}
                        className="text-[11px] font-bold px-3 py-1.5 rounded-lg transition-all shadow-sm border text-amber-700 dark:text-amber-300 bg-amber-100/80 dark:bg-amber-950/40 hover:bg-amber-200 dark:hover:bg-amber-900/50 active:scale-95 cursor-pointer border-amber-200/50 dark:border-amber-800/60"
                      >
                        ACTION REQUIRED
                      </button>
                    )}
                  </div>
                ))}
              </div>
              
              {data.accounts.filter(a => !a.has_nominee).length > 1 && (
                <div className="mt-4 pt-4 border-t border-border flex justify-end">
                  <button
                    onClick={() => navigate('/nominee/update')}
                    className="text-sm font-medium text-white bg-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 hover:bg-zinc-800 transition-colors px-4 py-2 rounded-xl shadow-sm"
                  >
                    Apply Same Nominee for All
                  </button>
                </div>
              )}
            </DialogContent>
          </Dialog>
        </div>
        )}
      </div>
    </FeatureGate>
  );
}
