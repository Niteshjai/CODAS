import { useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { PageLoader } from '../components/loading/PageLoader';
import { completeDigilockerConnect, takeDigilockerReturn } from '../services/digilocker';

// Setu sends the browser here after DigiLocker consent: /digilocker/callback?success=true&id=<request id>
// (success=False, or an errCode, when the user declined). Completes the connection, then goes back
// to the property tab; when the consent was started from a parcel, its download dialog reopens.
export default function DigilockerCallback() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // React StrictMode runs effects twice in development
    started.current = true;
    const { parcelId } = takeDigilockerReturn();
    const back = (reopen: boolean) => navigate(
      `/dashboard?tab=land${reopen && parcelId ? `&digilocker=${encodeURIComponent(parcelId)}` : ''}`, { replace: true },
    );
    const id = params.get('id');
    if (!id || params.get('success')?.toLowerCase() === 'false' || params.get('errCode')) {
      toast.error('DigiLocker consent was not completed. Nothing was shared.');
      back(false);
      return;
    }
    completeDigilockerConnect(id, parcelId)
      .then((r) => {
        if (r.matchedParcelIds.length > 1) toast.success(`DigiLocker connected. Land records found for ${r.matchedParcelIds.length} of your properties.`);
        else if (parcelId) toast.success('DigiLocker connected. Choose the land document to download.');
        else toast.success('DigiLocker connected.');
        back(true);
      })
      .catch((err: any) => {
        toast.error(err?.userMessage || err?.message || 'Could not finish connecting DigiLocker. Please try again.');
        back(false);
      });
  }, [navigate, params]);

  return <PageLoader message="Connecting DigiLocker…" fullPage />;
}
