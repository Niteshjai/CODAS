import { useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { PageLoader } from '../components/loading/PageLoader';
import { completeDigilockerConnect, takeDigilockerReturn } from '../services/digilocker';

// Setu sends the browser here after DigiLocker consent: /digilocker/callback?success=true&id=<request id>
// (success=false, or an errCode, when the user declined). Completes the connection, then goes back
// to the property tab with the outcome.
export default function DigilockerCallback() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // React StrictMode runs effects twice in development
    started.current = true;
    const back = () => navigate('/dashboard?tab=land', { replace: true });
    const { parcelId } = takeDigilockerReturn();
    const id = params.get('id');
    if (!id || params.get('success') === 'false' || params.get('errCode')) {
      toast.error('DigiLocker consent was not completed. Nothing was shared.');
      back();
      return;
    }
    completeDigilockerConnect(id, parcelId)
      .then((r) => {
        if (r.parcelHasDocument) toast.success('DigiLocker connected. The land record for this property is now available.');
        else if (r.matchedParcelIds.length) toast.success(`DigiLocker connected. Land records found for ${r.matchedParcelIds.length} of your properties.`);
        else if (parcelId) toast.info(`DigiLocker connected (${r.documents.length} documents), but it has no land record for this property yet.`);
        else toast.success(`DigiLocker connected (${r.documents.length} documents).`);
      })
      .catch((err: any) => {
        toast.error(err?.userMessage || err?.message || 'Could not finish connecting DigiLocker. Please try again.');
      })
      .finally(back);
  }, [navigate, params]);

  return <PageLoader message="Connecting DigiLocker…" fullPage />;
}
