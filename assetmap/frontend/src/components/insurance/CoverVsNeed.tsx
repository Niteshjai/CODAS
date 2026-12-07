import { useState } from 'react';
import { Loader2, Scale } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../services/api';
import { formatINRFull } from '../land/landFormat';
import type { CoverVsNeed as CoverData, CoverRow } from './insuranceData';

const rupees = (paise: number) => formatINRFull(paise / 100);

interface Props {
  data: CoverData | null;
  /** Called after the profile was saved through POST /insurance/analyze */
  onSaved: () => void;
}

function sentence(kind: 'life' | 'term' | 'health', row: CoverRow): string {
  const what = kind === 'life' ? 'life cover' : kind === 'term' ? 'term cover' : 'health cover';
  const basis = kind === 'health' ? 'for you and your dependants' : kind === 'term' ? 'for your income and loans' : 'for your income and dependants';
  const have = row.havePaise > 0 ? `You have ${rupees(row.havePaise)} ${what}` : `You have no ${what}`;
  const need = `${basis} you'd need about ${rupees(row.needPaise)}`;
  return row.gapPaise > 0
    ? `${have}; ${need}, a gap of ${rupees(row.gapPaise)}.`
    : `${have}; ${need}, so you are covered.`;
}

function Row({ title, row, rule, kind }: { title: string; row: CoverRow; rule: string; kind: 'life' | 'term' | 'health' }) {
  const pct = row.needPaise > 0 ? Math.min(100, Math.round((row.havePaise / row.needPaise) * 100)) : 100;
  const covered = row.gapPaise === 0;
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-bold text-foreground">{title}</h3>
        <span className={`text-xs font-semibold whitespace-nowrap ${covered ? 'text-emerald-600 dark:text-lime-400' : 'text-rose-600 dark:text-rose-400'}`}>
          {covered ? 'Covered' : `Gap ${rupees(row.gapPaise)}`}
        </span>
      </div>
      <div className="h-2 rounded-full bg-muted overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${title} covered`}>
        <div className={`h-full rounded-full ${covered ? 'bg-emerald-500 dark:bg-lime-400' : 'bg-rose-500'}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="text-sm text-foreground leading-relaxed">{sentence(kind, row)}</p>
      <p className="text-xs text-muted-foreground">Rule used: need = {rule}.</p>
    </div>
  );
}

const digits = (v: string) => Number(v.replace(/[^0-9]/g, '')) || 0;

export default function CoverVsNeed({ data, onSaved }: Props) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const p = data?.profile;
  const [income, setIncome] = useState(p ? String(p.annualIncomePaise / 100) : '');
  const [age, setAge] = useState(p ? String(p.age) : '');
  const [dependants, setDependants] = useState(p ? String(p.dependentsCount) : '');
  const [loans, setLoans] = useState(p ? String(p.outstandingLoansPaise / 100) : '');

  const showForm = !data || editing;
  const valid = digits(income) > 0 && digits(age) >= 1 && digits(age) <= 120 && dependants !== '';

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    setSaving(true);
    try {
      const res = await api.post('/insurance/analyze', {
        profile: {
          annualIncomePaise: digits(income) * 100,
          age: digits(age),
          dependentsCount: digits(dependants),
          outstandingLoansPaise: digits(loans) * 100,
          monthlyExpensesPaise: p?.monthlyExpensesPaise ?? 0,
        },
      });
      if (!res.data?.success) throw new Error('failed');
      setEditing(false);
      onSaved();
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message || 'Could not save your details. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const input = 'w-full px-3 py-2 rounded-xl border border-border bg-background text-foreground text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-lime-400/50 focus:border-lime-400 transition';
  const label = 'text-[11px] font-semibold uppercase tracking-wider text-muted-foreground';

  return (
    <section aria-label="Cover vs need" className="bg-card border border-border rounded-2xl p-4 sm:p-5 space-y-4 text-left">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Scale className="size-5 shrink-0 text-foreground" strokeWidth={1.75} />
          <h2 className="text-lg font-bold text-foreground">Your cover vs what you need</h2>
        </div>
        {data && !editing && (
          <button type="button" onClick={() => setEditing(true)} className="text-xs font-semibold text-muted-foreground hover:text-foreground underline underline-offset-2 cursor-pointer shrink-0">
            Edit details
          </button>
        )}
      </div>

      {data && (
        <>
          <p className="text-xs text-muted-foreground">
            Based on income {rupees(data.profile.annualIncomePaise)} a year, {data.profile.dependentsCount} dependant{data.profile.dependentsCount === 1 ? '' : 's'}, age {data.profile.age}
            {data.profile.outstandingLoansPaise > 0 ? `, loans ${rupees(data.profile.outstandingLoansPaise)}` : ''}.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-x-6 gap-y-5">
            <Row kind="life" title="Life" row={data.life} rule={data.rules.life} />
            <Row kind="term" title="Term plan" row={data.term} rule={data.rules.term} />
            <Row kind="health" title="Health" row={data.health} rule={data.rules.health} />
          </div>
          <p className="text-xs text-muted-foreground">Life cover includes term, endowment and ULIP policies, so a term plan is counted in both life and term.</p>
        </>
      )}

      {showForm && (
        <form onSubmit={save} className="space-y-3 border-t border-border pt-4">
          {!data && (
            <p className="text-sm text-muted-foreground">
              To compare your cover with what you need, tell us a few details. They are saved with your gap analysis.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <label className="space-y-1 block">
              <span className={label}>Annual income (₹)</span>
              <input className={input} inputMode="numeric" value={income ? digits(income).toLocaleString('en-IN') : ''} onChange={e => setIncome(String(digits(e.target.value) || ''))} placeholder="12,00,000" />
            </label>
            <label className="space-y-1 block">
              <span className={label}>Age</span>
              <input className={input} inputMode="numeric" value={age} onChange={e => setAge(String(digits(e.target.value) || ''))} placeholder="32" />
            </label>
            <label className="space-y-1 block">
              <span className={label}>Dependants</span>
              <input className={input} inputMode="numeric" value={dependants} onChange={e => setDependants(e.target.value === '' ? '' : String(digits(e.target.value)))} placeholder="2" />
            </label>
            <label className="space-y-1 block">
              <span className={label}>Outstanding loans (₹)</span>
              <input className={input} inputMode="numeric" value={loans ? digits(loans).toLocaleString('en-IN') : ''} onChange={e => setLoans(String(digits(e.target.value) || ''))} placeholder="0" />
            </label>
          </div>
          <div className="flex items-center gap-2">
            <button type="submit" disabled={!valid || saving} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-lime-300 hover:bg-lime-400 text-foreground text-sm font-bold transition active:scale-[0.99] disabled:opacity-50 cursor-pointer">
              {saving && <Loader2 className="size-4 animate-spin" />}
              {data ? 'Update' : 'Compare my cover'}
            </button>
            {data && (
              <button type="button" onClick={() => setEditing(false)} className="px-3 py-2 text-sm font-semibold text-muted-foreground hover:text-foreground cursor-pointer">Cancel</button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
