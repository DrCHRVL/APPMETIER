// utils/cartographieConfigManager.ts
//
// Gestion de la configuration du module Cartographie : pondérations du
// score (top 10), coefficients par tag d'infraction et regroupement par
// service.
//
// PARTAGÉE PAR TOUTE L'ÉQUIPE : la config vit dans un fichier serveur commun
// (`cartographie-config`), pas dans les préférences par utilisateur. Tout le
// monde lit et écrit la même configuration ; quand un magistrat ajuste les
// pondérations, le changement se propage aux autres postes (pull au montage
// du module + moteur de synchronisation). Le serveur fait foi ; fusion champ
// par champ (cf. utils/dataSync/engine/sharedConfig.ts).
//
// Copie de secours locale via SiralBridge sous la clé `cartographieConfig`.

import { sharedConfig } from './dataSync/engine/sharedConfig';
import { APP_CONFIG } from '@/config/constants';
import {
  CARTO_CONFIG_VERSION,
  DEFAULT_CARTO_CONFIG,
  DEFAULT_CARTO_LAYOUT,
  DEFAULT_CARTO_TEMPORAL,
  DEFAULT_CARTO_WEIGHTS,
  type CartographieLayoutConfig,
  type CartographieModuleConfig,
  type CartographieScoreWeights,
  type CartographieTemporalConfig,
} from '@/types/cartographieTypes';

const CONFIG_KEY = APP_CONFIG.STORAGE_KEYS.CARTOGRAPHIE_CONFIG;

/** Reconstruit une config valide à partir d'un blob potentiellement partiel
 *  (rétrocompat : un fichier antérieur peut manquer de champs). */
function normalize(stored: Partial<CartographieModuleConfig> | null): CartographieModuleConfig {
  // MIGRATION v1 → v2 : `recentMultiplier` (bonus binaire « touché dans les
  // 12 mois ») a été remplacé par le bloc `temporal`. On repart des défauts et
  // on ne recopie que les clés encore connues du schéma — la clé morte ne
  // survit donc pas à un simple aller-retour de sauvegarde.
  const storedWeights = (stored?.weights || {}) as Partial<CartographieScoreWeights>;
  const weights: CartographieScoreWeights = { ...DEFAULT_CARTO_WEIGHTS };
  for (const key of Object.keys(DEFAULT_CARTO_WEIGHTS) as Array<keyof CartographieScoreWeights>) {
    const v = storedWeights[key];
    if (typeof v === 'number' && Number.isFinite(v)) weights[key] = v;
  }
  const temporal: CartographieTemporalConfig = {
    ...DEFAULT_CARTO_TEMPORAL,
    ...(stored?.temporal || {}),
  };
  const layout: CartographieLayoutConfig = {
    ...DEFAULT_CARTO_LAYOUT,
    ...(stored?.layout || {}),
  };
  return {
    weights,
    temporal,
    tagInfractionWeights: { ...(stored?.tagInfractionWeights || {}) },
    categoryWeights: { ...(stored?.categoryWeights || {}) },
    natinfWeights: { ...(stored?.natinfWeights || {}) },
    groupByService: stored?.groupByService ?? DEFAULT_CARTO_CONFIG.groupByService,
    layout,
    version: CARTO_CONFIG_VERSION,
    updatedAt: stored?.updatedAt || new Date().toISOString(),
    updatedBy: stored?.updatedBy,
  };
}

const shared = sharedConfig<CartographieModuleConfig>({
  id: 'cartographie-config',
  label: 'Configuration cartographie',
  vault: 'cartographie-config',
  key: CONFIG_KEY,
  normalize,
});

class CartographieConfigManagerService {
  load(): Promise<CartographieModuleConfig> { return shared.load(); }
  save(config: CartographieModuleConfig): Promise<boolean> { return shared.save(config); }
  refresh(): Promise<CartographieModuleConfig> { return shared.refresh(); }
  subscribe(cb: (config: CartographieModuleConfig) => void): () => void { return shared.subscribe(cb); }

  /** Mise à jour partielle des pondérations principales. */
  async updateWeights(patch: Partial<CartographieScoreWeights>): Promise<boolean> {
    const current = await shared.loadForWrite();
    return this.save({
      ...current,
      weights: { ...current.weights, ...patch },
    });
  }

  /** Mise à jour partielle de la pondération temporelle (ancienneté / continuité). */
  async updateTemporal(patch: Partial<CartographieTemporalConfig>): Promise<boolean> {
    const current = await shared.loadForWrite();
    return this.save({
      ...current,
      temporal: { ...current.temporal, ...patch },
    });
  }

  /** Définit le poids de BASE associé à une catégorie d'infraction (clé = code
   *  StatCategory). Passer 0 supprime l'entrée pour rester clean. */
  async setCategoryWeight(categoryCode: string, weight: number): Promise<boolean> {
    const current = await shared.loadForWrite();
    const next = { ...current.categoryWeights };
    if (!weight) {
      delete next[categoryCode];
    } else {
      next[categoryCode] = weight;
    }
    return this.save({ ...current, categoryWeights: next });
  }

  /** Définit le poids associé à un code NATINF. Passer 0 supprime l'entrée. */
  async setNatinfWeight(code: string, weight: number): Promise<boolean> {
    const current = await shared.loadForWrite();
    const next = { ...current.natinfWeights };
    if (!weight) {
      delete next[code];
    } else {
      next[code] = weight;
    }
    return this.save({ ...current, natinfWeights: next });
  }

  /** Active/désactive l'ancrage zonal par service d'enquête. */
  async setGroupByService(enabled: boolean): Promise<boolean> {
    const current = await shared.loadForWrite();
    return this.save({ ...current, groupByService: enabled });
  }

  /** Mise à jour partielle des paramètres d'espacement (avancés). */
  async updateLayout(patch: Partial<CartographieLayoutConfig>): Promise<boolean> {
    const current = await shared.loadForWrite();
    return this.save({
      ...current,
      layout: { ...current.layout, ...patch },
    });
  }

  /** Reset complet aux valeurs par défaut. */
  async reset(): Promise<boolean> {
    return this.save({
      ...DEFAULT_CARTO_CONFIG,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Ouverture du module : relecture immédiate de la config de l'équipe (la
   *  synchro périodique est ensuite assurée par le moteur). */
  start(): void {
    shared.sync().catch(err => console.error('CartographieConfigSync.initial', err));
  }

  /** Aller-retour serveur immédiat (bouton Enregistrer). */
  flushPending(): Promise<void> { return shared.sync(); }

  sync(): Promise<void> { return shared.sync(); }
}

export const CartographieConfigManager = new CartographieConfigManagerService();
