import { useEffect, useMemo, useState } from 'react';
import { Download, Info, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Skeleton } from '../ui/skeleton';
import { ErrorCard } from '../errors/ErrorCard';
import {
  downloadLandDocument, getLandDocumentOptions, startDigilockerConnect,
  type LandDocumentOption, type LandDocumentOptions,
} from '../../services/digilocker';
import type { LandParcel } from './LandPropertyMap';

interface Props {
  parcel: LandParcel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a document was downloaded (the parcel now has a DigiLocker document) */
  onDownloaded?: (parcelId: string) => void;
}

const keyOf = (o: { docType: string; orgId: string }) => `${o.docType}:${o.orgId}`;

// DigiLocker can't list a user's documents: the user picks the issuer's land document for the
// parcel's state and gives the details the issuer looks it up by (prefilled from the parcel where
// possible). The backend pulls it from DigiLocker through Setu and returns the PDF.
export default function DigilockerDocumentDialog({ parcel, open, onOpenChange, onDownloaded }: Props) {
  const [data, setData] = useState<LandDocumentOptions | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string>('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'download' | 'connect' | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    getLandDocumentOptions(parcel.id)
      .then((d) => {
        if (cancelled) return;
        setData(d);
        const first = d.saved ?? d.options[0] ?? null;
        setSelected(first ? keyOf(first) : '');
      })
      .catch((e) => { if (!cancelled) setError(e); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, parcel.id, attempt]);

  const option: LandDocumentOption | undefined = useMemo(
    () => data?.options.find((o) => keyOf(o) === selected), [data, selected],
  );

  useEffect(() => {
    setValues(Object.fromEntries((option?.parameters ?? []).map((p) => [p.name, p.value ?? ''])));
  }, [option]);

  const missing = option ? option.parameters.filter((p) => !values[p.name]?.trim()) : [];

  const connect = async () => {
    setBusy('connect');
    try {
      await startDigilockerConnect(parcel.id); // leaves the page for DigiLocker's consent screen
    } catch (err: any) {
      setBusy(null);
      toast.error(err?.userMessage || err?.message || 'Could not open DigiLocker. Please try again.');
    }
  };

  const download = async () => {
    if (!option || missing.length) return;
    setBusy('download');
    try {
      const r = await downloadLandDocument(parcel.id, {
        docType: option.docType,
        orgId: option.orgId,
        parameters: option.parameters.map((p) => ({ name: p.name, value: values[p.name].trim() })),
      });
      if (r.sample) toast.success('Sample document downloaded', { description: 'DigiLocker sandbox / development mode: this is a labelled sample, not a government record.' });
      else toast.success('Document downloaded from DigiLocker.');
      onDownloaded?.(parcel.id);
      onOpenChange(false);
    } catch (err: any) {
      if (err?.code === 'DIGILOCKER_RECONNECT') {
        toast.info('Your DigiLocker consent has expired. Opening DigiLocker to renew it.');
        await connect();
        return;
      }
      toast.error(err?.userMessage || err?.message || 'Could not download the document. Please try again.');
    } finally {
      setBusy((b) => (b === 'download' ? null : b));
    }
  };

  const location = [parcel.village, parcel.district, parcel.state].filter((p) => p && p !== 'Unknown').join(', ');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[36rem] p-0 overflow-hidden rounded-2xl">
        <div className="bg-indigo-600 px-6 py-5 text-white">
          <p className="mb-1 flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-indigo-200">
            <ShieldCheck className="size-4" /> DigiLocker
          </p>
          <DialogTitle className="text-xl font-semibold text-white">Download land document</DialogTitle>
          <DialogDescription className="mt-1 text-sm text-indigo-100">
            {parcel.surveyNumber || parcel.khasraNumber || 'Land parcel'}{location ? ` · ${location}` : ''}
          </DialogDescription>
        </div>

        <div className="space-y-5 p-6">
          {loading && (
            <div className="space-y-3">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-2/3" />
            </div>
          )}

          {!loading && error != null && <ErrorCard error={error} onRetry={() => setAttempt((n) => n + 1)} />}

          {!loading && !error && data && !data.connected && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Give DigiLocker consent once, then download this property's records from the issuing department.
                You will come back here after DigiLocker.
              </p>
              <button
                onClick={() => { void connect(); }}
                disabled={busy !== null}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-70"
              >
                <ShieldCheck className="size-4" /> {busy === 'connect' ? 'Opening DigiLocker...' : 'Connect DigiLocker'}
              </button>
            </div>
          )}

          {!loading && !error && data?.connected && data.options.length === 0 && (
            <p className="text-sm text-muted-foreground">DigiLocker has no land record issuers available right now.</p>
          )}

          {!loading && !error && data?.connected && data.options.length > 0 && (
            <div className="space-y-4">
              {!data.stateMatched && (
                <p className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                  <Info className="mt-0.5 size-3.5 shrink-0" />
                  No {data.state ?? parcel.state} department issues land records through DigiLocker yet. Documents from other states are listed.
                </p>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="dl-doc">Document</Label>
                <select
                  id="dl-doc"
                  value={selected}
                  onChange={(e) => setSelected(e.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {data.options.map((o) => (
                    <option key={keyOf(o)} value={keyOf(o)}>{o.description} — {o.orgName}</option>
                  ))}
                </select>
              </div>

              {option?.parameters.map((p) => (
                <div key={p.name} className="space-y-1.5">
                  <Label htmlFor={`dl-p-${p.name}`}>{p.description}</Label>
                  <Input
                    id={`dl-p-${p.name}`}
                    value={values[p.name] ?? ''}
                    maxLength={100}
                    autoComplete="off"
                    onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter') void download(); }}
                  />
                </div>
              ))}

              <p className="text-xs text-muted-foreground">
                The issuer finds the document by these details (application, certificate or property numbers are on your
                receipt from the state portal). Downloading shares the request with DigiLocker under your consent.
              </p>

              <div className="flex justify-end gap-3 pt-1">
                <button onClick={() => onOpenChange(false)} className="px-4 py-2 text-sm font-semibold text-muted-foreground transition hover:text-foreground">
                  Close
                </button>
                <button
                  onClick={() => { void download(); }}
                  disabled={busy !== null || !option || missing.length > 0}
                  className="flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy === 'download'
                    ? <div className="size-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    : <Download className="size-4" />}
                  {busy === 'download' ? 'Fetching from DigiLocker...' : 'Download PDF'}
                </button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
