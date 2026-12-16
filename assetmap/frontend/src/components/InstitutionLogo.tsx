import { useState, type ReactNode } from 'react';
import { institutionLogo } from '../lib/institutionLogos';

/**
 * The institution's logo (decorative: the name is always shown next to it), or `fallback` when we
 * have no logo for it or the file fails to load.
 */
export function InstitutionLogo({ name, className, fallback = null }: {
  name: string | null | undefined;
  className?: string;
  fallback?: ReactNode;
}) {
  const src = institutionLogo(name);
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <>{fallback}</>;
  return <img src={src} alt="" decoding="async" className={className} onError={() => setFailed(src)} />;
}
