// hooks/useReglagePersonnel.ts
//
// Réglage personnel synchronisé (préférences de l'utilisateur, champ
// `reglages`) : même valeur sur tous ses appareils, mise à jour quand un
// autre poste la modifie.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useUser } from '@/contexts/UserContext';
import { userPreferencesSyncService } from '@/utils/dataSync/UserPreferencesSyncService';

export function useReglagePersonnel<T>(key: string, defaut: T) {
  const { user } = useUser();
  const username = user?.windowsUsername || null;
  const [value, setValue] = useState<T>(defaut);
  const valueRef = useRef<T>(defaut);
  const defautRef = useRef<T>(defaut);

  const reload = useCallback(async () => {
    const v = await userPreferencesSyncService.getReglage<T>(key, defautRef.current);
    valueRef.current = v;
    setValue(v);
  }, [key]);

  useEffect(() => {
    userPreferencesSyncService.setCurrentUser(username);
    void reload();
    const onSync = (event: Event) => {
      const scope = (event as CustomEvent<{ scope?: string }>).detail?.scope;
      if (!scope || scope === 'userPreferences') void reload();
    };
    window.addEventListener('global-sync-completed', onSync);
    return () => window.removeEventListener('global-sync-completed', onSync);
  }, [username, reload]);

  const update = useCallback((next: T | ((prev: T) => T)) => {
    const v = typeof next === 'function' ? (next as (prev: T) => T)(valueRef.current) : next;
    valueRef.current = v;
    setValue(v);
    void userPreferencesSyncService.setReglage(key, v);
  }, [key]);

  return [value, update] as const;
}
