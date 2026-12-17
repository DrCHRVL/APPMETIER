// utils/instructionConfigManager.ts
//
// Gestion de la configuration du module Instruction (cabinets configurables,
// types d'événement et catégories d'expertise personnalisés).
//
// PARTAGÉE PAR TOUTE L'ÉQUIPE : coffre serveur `instruction-config`, synchronisé
// par le moteur (cf. utils/dataSync/engine/sharedConfig.ts). Le serveur fait
// foi ; la clé locale `instructionConfig` n'est que la copie de secours.

import { APP_CONFIG } from '@/config/constants';
import { DEFAULT_CABINETS } from '@/config/instructionConfig';
import { sharedConfig } from './dataSync/engine/sharedConfig';
import type {
  Cabinet,
  InstructionModuleConfig,
  CustomEvenementType,
  CustomCategorieExpertise,
} from '@/types/instructionTypes';

const CONFIG_KEY = APP_CONFIG.STORAGE_KEYS.INSTRUCTION_CONFIG;

/** Crée une config par défaut */
const buildDefaultConfig = (): InstructionModuleConfig => ({
  cabinets: DEFAULT_CABINETS,
  version: 1,
  updatedAt: new Date().toISOString(),
});

/** Sanitize un libellé en id (slug) */
export const cabinetSlug = (label: string): string =>
  label
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

/** Config valide à partir d'un blob éventuellement partiel. */
const normalize = (raw: Partial<InstructionModuleConfig> | null): InstructionModuleConfig => {
  const base = { ...buildDefaultConfig(), ...(raw || {}) };
  if (!Array.isArray(base.cabinets) || base.cabinets.length === 0) base.cabinets = DEFAULT_CABINETS;
  return base;
};

/** Ajoute à `server` les éléments de `local` absents (même id). */
const union = <T extends { id: string }>(server: T[] = [], local: T[] = []): T[] => {
  const ids = new Set(server.map(x => x.id));
  return [...server, ...local.filter(x => !ids.has(x.id))];
};

const shared = sharedConfig<InstructionModuleConfig>({
  id: 'instruction-config',
  label: 'Configuration instruction',
  vault: 'instruction-config',
  key: CONFIG_KEY,
  normalize,
  // Cette config n'était autrefois stockée que sur chaque poste : au premier
  // passage, on garde la config de l'équipe et on y ajoute ce que ce poste
  // avait créé de son côté.
  bootstrap: (local, server) => ({
    ...server,
    cabinets: union(server.cabinets, local.cabinets),
    customEvenementTypes: union(server.customEvenementTypes, local.customEvenementTypes),
    customCategoriesExpertise: union(server.customCategoriesExpertise, local.customCategoriesExpertise),
  }),
});

class InstructionConfigManagerService {
  /** Charge la config (copie locale, ou celle de l'équipe au premier démarrage) */
  load(): Promise<InstructionModuleConfig> {
    return shared.load();
  }

  /** Base fiable pour une modification (refus si la copie locale est illisible) */
  private loadForWrite(): Promise<InstructionModuleConfig> {
    return shared.loadForWrite();
  }

  /** Sauvegarde locale puis transmission au serveur */
  save(config: InstructionModuleConfig): Promise<boolean> {
    return shared.save(config);
  }

  /** Force le rechargement */
  refresh(): Promise<InstructionModuleConfig> {
    return shared.refresh();
  }

  /** Notifié à chaque changement (local ou venu du serveur) */
  subscribe(cb: (config: InstructionModuleConfig) => void): () => void {
    return shared.subscribe(cb);
  }

  /** Liste les cabinets activés (triés par order) */
  async getEnabledCabinets(): Promise<Cabinet[]> {
    const config = await this.load();
    return config.cabinets
      .filter(c => c.enabled !== false)
      .sort((a, b) => a.order - b.order);
  }

  /** Liste tous les cabinets (pour l'admin) */
  async getAllCabinets(): Promise<Cabinet[]> {
    const config = await this.load();
    return [...config.cabinets].sort((a, b) => a.order - b.order);
  }

  /** Récupère un cabinet par id */
  async getCabinetById(id: string): Promise<Cabinet | undefined> {
    const config = await this.load();
    return config.cabinets.find(c => c.id === id);
  }

  /** Ajoute un cabinet (id auto si vide) */
  async addCabinet(input: Omit<Cabinet, 'order'> & { order?: number }): Promise<{ ok: boolean; reason?: string }> {
    const config = await this.loadForWrite();
    const id = input.id?.trim() || cabinetSlug(input.label);
    if (!id) return { ok: false, reason: 'ID invalide' };
    if (!input.label.trim()) return { ok: false, reason: 'Libellé requis' };
    if (config.cabinets.some(c => c.id === id)) {
      return { ok: false, reason: 'Un cabinet avec cet ID existe déjà' };
    }
    const order = input.order ?? config.cabinets.length + 1;
    const next: InstructionModuleConfig = {
      ...config,
      cabinets: [
        ...config.cabinets,
        {
          id,
          label: input.label.trim(),
          color: input.color,
          magistratParDefaut: input.magistratParDefaut?.trim() || undefined,
          order,
          enabled: input.enabled !== false,
        },
      ],
    };
    const ok = await this.save(next);
    return { ok };
  }

  /** Met à jour un cabinet */
  async updateCabinet(id: string, updates: Partial<Omit<Cabinet, 'id'>>): Promise<boolean> {
    const config = await this.loadForWrite();
    const idx = config.cabinets.findIndex(c => c.id === id);
    if (idx === -1) return false;
    const next: InstructionModuleConfig = {
      ...config,
      cabinets: config.cabinets.map((c, i) =>
        i === idx ? { ...c, ...updates, id: c.id } : c,
      ),
    };
    return this.save(next);
  }

  /**
   * Supprime un cabinet. Refuse si c'est le dernier cabinet activé.
   * Note : cette action ne touche pas aux dossiers existants — leur
   * `cabinetId` deviendra orphelin. À l'UI de proposer une réaffectation.
   */
  async removeCabinet(id: string): Promise<{ ok: boolean; reason?: string }> {
    const config = await this.loadForWrite();
    const remaining = config.cabinets.filter(c => c.id !== id);
    if (remaining.filter(c => c.enabled !== false).length === 0) {
      return { ok: false, reason: 'Impossible de supprimer le dernier cabinet actif' };
    }
    const next: InstructionModuleConfig = { ...config, cabinets: remaining };
    const ok = await this.save(next);
    return { ok };
  }

  // ──────────────────────────────────────────────
  // TYPES D'ÉVÉNEMENT TIMELINE PERSONNALISÉS
  // ──────────────────────────────────────────────

  async getCustomEvenementTypes(): Promise<CustomEvenementType[]> {
    const config = await this.load();
    return config.customEvenementTypes || [];
  }

  async addCustomEvenementType(
    input: CustomEvenementType,
  ): Promise<{ ok: boolean; reason?: string }> {
    const id = input.id?.trim() || cabinetSlug(input.label);
    if (!id) return { ok: false, reason: 'ID invalide' };
    if (!input.label.trim()) return { ok: false, reason: 'Libellé requis' };
    const config = await this.loadForWrite();
    const existing = config.customEvenementTypes || [];
    if (existing.some(c => c.id === id)) {
      return { ok: false, reason: 'Un type avec cet ID existe déjà' };
    }
    const next: InstructionModuleConfig = {
      ...config,
      customEvenementTypes: [
        ...existing,
        { id, label: input.label.trim(), color: input.color },
      ],
    };
    return { ok: await this.save(next) };
  }

  async removeCustomEvenementType(id: string): Promise<boolean> {
    const config = await this.loadForWrite();
    const next: InstructionModuleConfig = {
      ...config,
      customEvenementTypes: (config.customEvenementTypes || []).filter(c => c.id !== id),
    };
    return this.save(next);
  }

  async updateCustomEvenementType(
    id: string,
    updates: Partial<Omit<CustomEvenementType, 'id'>>,
  ): Promise<boolean> {
    const config = await this.loadForWrite();
    const list = config.customEvenementTypes || [];
    if (!list.some(c => c.id === id)) return false;
    const next: InstructionModuleConfig = {
      ...config,
      customEvenementTypes: list.map(c => (c.id === id ? { ...c, ...updates, id: c.id } : c)),
    };
    return this.save(next);
  }

  // ──────────────────────────────────────────────
  // CATÉGORIES D'EXPERTISE PERSONNALISÉES
  // ──────────────────────────────────────────────

  async getCustomCategoriesExpertise(): Promise<CustomCategorieExpertise[]> {
    const config = await this.load();
    return config.customCategoriesExpertise || [];
  }

  async addCustomCategorieExpertise(
    input: CustomCategorieExpertise,
  ): Promise<{ ok: boolean; reason?: string }> {
    const id = input.id?.trim() || cabinetSlug(input.label);
    if (!id) return { ok: false, reason: 'ID invalide' };
    if (!input.label.trim()) return { ok: false, reason: 'Libellé requis' };
    const config = await this.loadForWrite();
    const existing = config.customCategoriesExpertise || [];
    if (existing.some(c => c.id === id)) {
      return { ok: false, reason: 'Une catégorie avec cet ID existe déjà' };
    }
    const next: InstructionModuleConfig = {
      ...config,
      customCategoriesExpertise: [
        ...existing,
        { id, label: input.label.trim() },
      ],
    };
    return { ok: await this.save(next) };
  }

  async removeCustomCategorieExpertise(id: string): Promise<boolean> {
    const config = await this.loadForWrite();
    const next: InstructionModuleConfig = {
      ...config,
      customCategoriesExpertise: (config.customCategoriesExpertise || []).filter(c => c.id !== id),
    };
    return this.save(next);
  }

  /** Active / désactive un cabinet */
  async toggleCabinet(id: string, enabled: boolean): Promise<{ ok: boolean; reason?: string }> {
    const config = await this.loadForWrite();
    if (!enabled) {
      const otherActives = config.cabinets.filter(c => c.id !== id && c.enabled !== false);
      if (otherActives.length === 0) {
        return { ok: false, reason: 'Au moins un cabinet doit rester activé' };
      }
    }
    const ok = await this.updateCabinet(id, { enabled });
    return { ok };
  }
}

export const InstructionConfigManager = new InstructionConfigManagerService();
