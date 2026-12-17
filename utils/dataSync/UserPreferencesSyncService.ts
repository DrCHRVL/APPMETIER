// utils/dataSync/UserPreferencesSyncService.ts
//
// Préférences par utilisateur, synchronisées via un fichier JSON par user :
//   P:\...\10_App METIER\user-preferences\{windowsUsername}.json
//
// Portée intentionnellement volontairement ouverte (schéma extensible) : on
// prévoit d'autres préférences utilisateur à venir, chaque clé étant
// indépendante. Pas de tombstone : on ne "supprime" pas une préférence, on
// l'écrase avec une nouvelle valeur (last-write-wins via version+updatedAt).

import { SiralBridge } from '@/utils/siralBridge';
import { UserPreferencesFile } from '@/types/globalSyncTypes';
import { AlertValidations, AlertValidation, VisualAlertRule, AlerteInstruction } from '@/types/interfaces';
import { ContentieuxId } from '@/types/userTypes';
import {
  AgendaUrls,
  AgendaDisplaySettings,
  loadAgendaUrls,
  loadAgendaDisplay,
} from '@/lib/web/agenda';
import {
  getCurrentUserInfo,
  buildMetadata,
  emitSyncCompleted,
} from './globalSyncCommon';
import { syncEngine, vaultSegment } from './engine/SyncEngine';
import { withMetadata, METADATA_FIELDS } from './engine/localStore';

const LOCAL_KEY_PREFIX = 'user_preferences_';
const PUSH_DEBOUNCE_MS = 800;
const CHANNEL = 'user-prefs';

const localKey = (username: string) => `${LOCAL_KEY_PREFIX}${username}`;

async function readLocal(username: string): Promise<UserPreferencesFile | null> {
  const raw = await SiralBridge.getData<UserPreferencesFile | null>(localKey(username), null);
  return raw || null;
}

async function writeLocal(username: string, data: UserPreferencesFile): Promise<void> {
  await SiralBridge.setData(localKey(username), data);
}

function empty(username: string): UserPreferencesFile {
  return {
    version: 0,
    updatedAt: '1970-01-01T00:00:00.000Z',
    updatedBy: 'init',
    computerName: 'init',
    windowsUsername: username,
    weeklyRecap: { subscribedContentieux: [] },
    serviceOrganization: { seeded: false, sections: [], tagSections: {} },
    alertValidations: { seeded: false, entries: {} },
    visualAlertRules: { seeded: false, rules: [] },
    instructionAlerts: { seeded: false, alerts: [] },
  };
}

/** `synced` complété des éléments de `legacy` absents (listes à `id`) ; sinon `synced`. */
function unionById(synced: unknown, legacy: unknown): unknown {
  if (!Array.isArray(synced) || !Array.isArray(legacy)) return synced;
  const ids = new Set(synced.map(x => (x as { id?: unknown })?.id));
  return [...synced, ...legacy.filter(x => !ids.has((x as { id?: unknown })?.id))];
}

/** Contenu des préférences, hors métadonnées d'envoi. */
type Prefs = Omit<UserPreferencesFile, typeof METADATA_FIELDS[number]>;

export class UserPreferencesSyncService {
  private static instance: UserPreferencesSyncService;
  private currentUsername: string | null = null;

  static getInstance(): UserPreferencesSyncService {
    if (!UserPreferencesSyncService.instance) {
      UserPreferencesSyncService.instance = new UserPreferencesSyncService();
    }
    return UserPreferencesSyncService.instance;
  }

  /** Doit être appelé au login ou à chaque changement d'utilisateur connecté. */
  setCurrentUser(username: string | null): void {
    this.currentUsername = username || null;
    this.register();
  }

  /**
   * Canal du moteur de synchronisation : coffre personnel
   * `user-prefs-<utilisateur>`. Le contenu échangé exclut les métadonnées
   * (version, auteur, date), réécrites à chaque envoi.
   */
  private register(): void {
    if (syncEngine.has(CHANNEL)) return;
    const strip = (f: unknown): Prefs => {
      const out = { ...((f || {}) as Record<string, unknown>) };
      for (const k of METADATA_FIELDS) delete out[k];
      return out as Prefs;
    };
    syncEngine.register<Prefs>({
      id: CHANNEL,
      label: 'Préférences',
      vault: () => (this.currentUsername ? `user-prefs-${vaultSegment(this.currentUsername)}` : null),
      read: async () => {
        const u = this.currentUsername!;
        const raw = await SiralBridge.getData<UserPreferencesFile | null>(localKey(u), null);
        if (SiralBridge.didReadFail(localKey(u))) throw new Error('Lecture locale impossible (préférences)');
        return strip(raw || empty(u));
      },
      write: async (value) => {
        const u = this.currentUsername!;
        const before = (await readLocal(u)) || empty(u);
        const meta = Object.fromEntries(METADATA_FIELDS.map(k => [k, before[k]]));
        await SiralBridge.applySync(localKey(u), before, { ...meta, ...value } as UserPreferencesFile);
      },
      decode: strip,
      encode: (v, prev) => withMetadata(v, prev),
      // Premier passage d'un poste : les préférences du serveur font foi.
      bootstrap: (_l, s) => s,
      afterApply: () => emitSyncCompleted('userPreferences'),
    });
  }

  /** Le moteur assure la synchronisation périodique de tous les canaux. */
  startPeriodic(): void { this.register(); }
  stopPeriodic(): void { /* cycle global du moteur */ }

  /** Lit les préférences (copie locale, à défaut après une synchronisation). */
  async getPreferences(): Promise<UserPreferencesFile | null> {
    if (!this.currentUsername) return null;
    const local = await readLocal(this.currentUsername);
    if (local) return local;
    await this.sync();
    return readLocal(this.currentUsername);
  }

  /**
   * Met à jour les contentieux abonnés au récap hebdo et pousse au serveur.
   * Ne vérifie PAS les permissions : c'est à l'appelant de fournir une liste
   * pré-filtrée aux contentieux accessibles (règle simple "on ne peut
   * s'abonner qu'à ce qu'on peut voir").
   */
  async setWeeklyRecapSubscriptions(contentieux: string[]): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      weeklyRecap: {
        ...(current.weeklyRecap || {}),
        subscribedContentieux: Array.from(new Set(contentieux)),
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  /** Remplace la liste ordonnée de sections de l'utilisateur courant. */
  async setServiceOrganizationSections(sections: string[]): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      serviceOrganization: {
        seeded: true,
        sections: [...sections],
        tagSections: { ...(current.serviceOrganization?.tagSections || {}) },
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  /**
   * Affecte (ou désaffecte si `section === null`) un tag à une section
   * dans l'organisation personnelle de l'utilisateur courant.
   */
  async setServiceOrganizationTagSection(tagId: string, section: string | null): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const tagSections = { ...(current.serviceOrganization?.tagSections || {}) };
    if (section && section.trim()) {
      tagSections[tagId] = section;
    } else {
      delete tagSections[tagId];
    }
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      serviceOrganization: {
        seeded: true,
        sections: current.serviceOrganization?.sections ?? [],
        tagSections,
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  /**
   * Seed idempotent : copie l'organisation globale (sections + rattachements
   * tag→section) dans la prefs utilisateur, une seule fois. No-op si déjà
   * seedé. Retourne true si un seed a eu lieu.
   */
  async seedServiceOrganization(
    sections: string[],
    tagSections: Record<string, string>,
  ): Promise<boolean> {
    if (!this.currentUsername) return false;
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    if (current.serviceOrganization?.seeded) return false;
    const user = await getCurrentUserInfo();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      serviceOrganization: {
        seeded: true,
        sections: [...sections],
        tagSections: { ...tagSections },
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
    return true;
  }

  // ─── Abonnement aux alertes partagées par contentieux ───────────────────

  async setContentieuxAlertsSubscriptions(ids: ContentieuxId[]): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      subscribedContentieuxAlerts: Array.from(new Set(ids)),
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async setCrDelayHighlight(enabled: boolean): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      crDelayHighlight: enabled,
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  // ─── Validations d'alertes ───────────────────────────────────────────────

  async setAlertValidation(key: string, validation: AlertValidation): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const entries = { ...(current.alertValidations?.entries || {}) };
    entries[key] = validation;
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      alertValidations: {
        seeded: true,
        entries,
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async setAlertValidations(entries: AlertValidations): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      alertValidations: {
        seeded: true,
        entries: { ...entries },
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async seedAlertValidations(entries: AlertValidations): Promise<boolean> {
    if (!this.currentUsername) return false;
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    if (current.alertValidations?.seeded) return false;
    const user = await getCurrentUserInfo();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      alertValidations: {
        seeded: true,
        entries: { ...entries },
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
    return true;
  }

  // ─── Règles d'alertes visuelles ──────────────────────────────────────────

  async setVisualAlertRules(rules: VisualAlertRule[]): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      visualAlertRules: {
        seeded: true,
        rules: [...rules],
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async seedVisualAlertRules(rules: VisualAlertRule[]): Promise<boolean> {
    if (!this.currentUsername) return false;
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    if (current.visualAlertRules?.seeded) return false;
    const user = await getCurrentUserInfo();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      visualAlertRules: {
        seeded: true,
        rules: [...rules],
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
    return true;
  }

  // ─── Snapshot des alertes d'instruction ──────────────────────────────────

  async setInstructionAlerts(alerts: AlerteInstruction[]): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      instructionAlerts: {
        seeded: true,
        alerts: [...alerts],
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async seedInstructionAlerts(alerts: AlerteInstruction[]): Promise<boolean> {
    if (!this.currentUsername) return false;
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    if (current.instructionAlerts?.seeded) return false;
    const user = await getCurrentUserInfo();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      instructionAlerts: {
        seeded: true,
        alerts: [...alerts],
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
    return true;
  }

  // ─── Règles d'alertes du module instruction ──────────────────────────────

  async setInstructionAlertRules(rules: import('@/types/instructionTypes').InstructionAlertRule[]): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      instructionAlertRules: {
        seeded: true,
        rules: [...rules],
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async seedInstructionAlertRules(rules: import('@/types/instructionTypes').InstructionAlertRule[]): Promise<boolean> {
    if (!this.currentUsername) return false;
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    if (current.instructionAlertRules?.seeded) return false;
    const user = await getCurrentUserInfo();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      instructionAlertRules: {
        seeded: true,
        rules: [...rules],
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
    return true;
  }

  // ─── Subscription rappel hebdo instruction ───────────────────────────────

  async setInstructionWeeklyRecapSubscribed(subscribed: boolean): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      instructionWeeklyRecapSubscribed: subscribed,
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  // ─── Dossier réseau de sauvegarde du module instruction ──────────────────

  async setInstructionNetworkPath(networkPath: string): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      instructionNetworkPath: networkPath.trim(),
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  // ─── Agendas externes (Google / Outlook / iCloud) ────────────────────────
  // Les adresses iCal et l'apparence du calendrier suivent désormais le compte
  // utilisateur : elles sont stockées dans la prefs synchronisée plutôt que sur
  // l'appareil, pour être retrouvées à l'identique sur tous les postes.

  async setAgendaUrls(urls: AgendaUrls): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const clean: AgendaUrls = {};
    if (urls.google?.trim()) clean.google = urls.google.trim();
    if (urls.outlook?.trim()) clean.outlook = urls.outlook.trim();
    if (urls.icloud?.trim()) clean.icloud = urls.icloud.trim();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      agenda: {
        seeded: true,
        urls: clean,
        display: current.agenda?.display,
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async setAgendaDisplay(display: AgendaDisplaySettings): Promise<void> {
    if (!this.currentUsername) return;
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      agenda: {
        seeded: true,
        urls: current.agenda?.urls,
        display: { ...display },
      },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  /**
   * Migration unique : copie les agendas + l'apparence stockés localement sur
   * l'appareil (anciennes clés `agenda_ical_urls` / `agenda_display_settings`)
   * vers les préférences synchronisées de l'utilisateur. No-op si déjà seedé.
   * Retourne true si un seed a eu lieu.
   */
  async seedAgenda(): Promise<boolean> {
    if (!this.currentUsername) return false;
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    if (current.agenda?.seeded) return false;
    const [urls, display] = await Promise.all([loadAgendaUrls(), loadAgendaDisplay()]);
    const user = await getCurrentUserInfo();
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      agenda: { seeded: true, urls, display },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
    return true;
  }

  // ─── Réglages personnels (par clé) ───────────────────────────────────────

  /**
   * Réglage personnel synchronisé. Au premier accès sur un poste, l'ancienne
   * valeur locale (même clé, stockée sur le seul poste) est versée dans les
   * préférences ; une liste d'éléments à `id` est réunie à celle déjà
   * synchronisée depuis un autre poste.
   */
  async getReglage<T>(key: string, fallback: T): Promise<T> {
    if (!this.currentUsername) return SiralBridge.getData<T>(key, fallback);
    const migratedKey = `${key}__synchronise`;
    if (!(await SiralBridge.getData<boolean>(migratedKey, false))) {
      const legacy = await SiralBridge.getData<T | null>(key, null);
      if (!SiralBridge.didReadFail(key)) {
        if (legacy !== null) {
          await this.sync().catch(() => { /* hors ligne : fusion au prochain cycle */ });
          const synced = (await readLocal(this.currentUsername))?.reglages;
          const has = !!synced && Object.prototype.hasOwnProperty.call(synced, key);
          await this.setReglage(key, has ? unionById(synced![key], legacy) : legacy);
        }
        await SiralBridge.setData(migratedKey, true);
      }
    }
    const prefs = await this.getPreferences();
    const r = prefs?.reglages;
    return r && Object.prototype.hasOwnProperty.call(r, key) ? (r[key] as T) : fallback;
  }

  async setReglage<T>(key: string, value: T): Promise<void> {
    if (!this.currentUsername) { await SiralBridge.setData(key, value); return; }
    const user = await getCurrentUserInfo();
    const current = (await readLocal(this.currentUsername)) || empty(this.currentUsername);
    const next: UserPreferencesFile = {
      ...current,
      ...buildMetadata(current.version || 0, user),
      windowsUsername: this.currentUsername,
      reglages: { ...(current.reglages || {}), [key]: value },
    };
    await writeLocal(this.currentUsername, next);
    emitSyncCompleted('userPreferences');
    this.schedulePush();
  }

  async sync(): Promise<void> {
    if (!this.currentUsername) return;
    this.register();
    await syncEngine.sync(CHANNEL);
  }

  /** Après une modification locale : transmission groupée. */
  schedulePush(): void {
    if (!this.currentUsername) return;
    this.register();
    syncEngine.schedule(CHANNEL, PUSH_DEBOUNCE_MS);
  }
}

export const userPreferencesSyncService = UserPreferencesSyncService.getInstance();
