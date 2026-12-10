// utils/airConfigManager.ts
//
// Gestion de la configuration des délais du module AIR (seuils des alertes de
// convocation Procureur + seuils « mesures anciennes »).
//
// PARTAGÉE PAR TOUTE L'ÉQUIPE : la config vit dans un fichier serveur commun
// (`air-config`), pas dans les préférences par utilisateur. Tout le monde lit
// et écrit la même configuration ; quand un magistrat ajuste un délai, le
// changement se propage aux autres postes (pull au montage du module + sync
// par le moteur de synchronisation). Le serveur fait foi ; fusion champ par
// champ (cf. utils/dataSync/engine/sharedConfig.ts).
//
// Copie de secours locale via SiralBridge sous la clé `airConvocationConfig`.

import { sharedConfig } from './dataSync/engine/sharedConfig';
import {
  DEFAULT_AIR_CONVOCATION_CONFIG,
  type AIRConvocationConfig,
} from '@/types/airConfigTypes';

const CONFIG_KEY = 'airConvocationConfig';

/** Reconstruit une config valide à partir d'un blob potentiellement partiel
 *  (rétrocompat : un enregistrement antérieur peut manquer de champs). */
function normalize(stored: Partial<AIRConvocationConfig> | null): AIRConvocationConfig {
  return { ...DEFAULT_AIR_CONVOCATION_CONFIG, ...(stored || {}) };
}

const shared = sharedConfig<AIRConvocationConfig>({
  id: 'air-config',
  label: 'Configuration AIR',
  vault: 'air-config',
  key: CONFIG_KEY,
  normalize,
});

class AIRConfigManagerService {
  load(): Promise<AIRConvocationConfig> { return shared.load(); }
  subscribe(cb: (config: AIRConvocationConfig) => void): () => void { return shared.subscribe(cb); }

  /** Applique une mise à jour partielle, persiste localement et transmet au
   *  serveur commun. */
  async save(patch: Partial<AIRConvocationConfig>): Promise<boolean> {
    const current = await shared.loadForWrite();
    return shared.save({ ...current, ...patch });
  }

  /** Reset complet aux valeurs par défaut. */
  async reset(): Promise<boolean> {
    return this.save({ ...DEFAULT_AIR_CONVOCATION_CONFIG });
  }

  /** Ouverture du module : relecture immédiate de la config de l'équipe (la
   *  synchro périodique est ensuite assurée par le moteur). */
  start(): void {
    shared.sync().catch(err => console.error('AIRConfigSync.initial', err));
  }

  sync(): Promise<void> { return shared.sync(); }
}

export const AIRConfigManager = new AIRConfigManagerService();
