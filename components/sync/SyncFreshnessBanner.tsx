// components/sync/SyncFreshnessBanner.tsx
//
// Le serveur fait foi : tant que les données affichées n'ont pas été
// confirmées par le serveur dans cette session, on le dit.

import { CloudOff, RefreshCw } from 'lucide-react';
import { useSyncEngineStatus } from '@/hooks/useSyncEngineStatus';

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const SyncFreshnessBanner = () => {
  const s = useSyncEngineStatus();
  if (!s.started || s.essentialFresh) return null;

  const syncing = s.channels.some(c => c.essential && c.syncing);
  const since = formatDate(s.essentialSyncedAt);
  const Icon = syncing ? RefreshCw : CloudOff;
  const text = syncing
    ? 'Récupération des données du serveur…'
    : `Copie locale${since ? ` — données du ${since}` : ''} : serveur injoignable, vos modifications seront transmises au retour du réseau.`;

  return (
    <div
      role="status"
      className="no-print flex items-center gap-2 px-4 py-1.5 text-xs bg-amber-50 text-amber-800 border-b border-amber-200"
    >
      <Icon className={`h-3.5 w-3.5 shrink-0 ${syncing ? 'animate-spin' : ''}`} />
      <span>{text}</span>
    </div>
  );
};
