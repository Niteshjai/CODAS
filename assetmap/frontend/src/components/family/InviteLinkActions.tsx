import { useState } from 'react';
import { Check, Copy, MessageCircle } from 'lucide-react';
import { toast } from 'sonner';

/** The invite message shared outside the app (WhatsApp, copy & paste). */
export const inviteShareText = (url: string) =>
  `Join our family vault on AssetMap. Sign in with the mobile number I invited to accept: ${url} (link expires in 7 days)`;

export async function copyInviteLink(url: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy / WhatsApp buttons for an invitation link. The link only works for an account signed in
 * with the invited number, so sharing it is how invites reach people when SMS can't.
 */
export default function InviteLinkActions({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (await copyInviteLink(url)) {
      setCopied(true);
      toast.success('Invitation link copied');
      setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error("Couldn't copy the link. Use WhatsApp instead.");
    }
  };

  return (
    <div className="grid grid-cols-2 gap-2">
      <button
        type="button"
        onClick={() => void copy()}
        className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-border bg-card text-sm font-medium text-foreground hover:bg-muted"
      >
        {copied ? <Check className="size-4 text-emerald-600" /> : <Copy className="size-4" />}
        {copied ? 'Copied' : 'Copy link'}
      </button>
      <a
        href={`https://wa.me/?text=${encodeURIComponent(inviteShareText(url))}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-[#25D366] text-sm font-semibold text-white hover:bg-[#1fb857]"
      >
        <MessageCircle className="size-4" />
        WhatsApp
      </a>
    </div>
  );
}
