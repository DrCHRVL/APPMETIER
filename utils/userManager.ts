// utils/userManager.ts — Gestion des utilisateurs et des habilitations
//
// La config (coffre `users-config` : utilisateurs, modules, contentieux,
// papeterie) est synchronisée par le moteur : le serveur fait foi, relecture
// en cours de session, écritures conditionnelles de l'administrateur.
// Identifie l'utilisateur courant et fournit les méthodes CRUD pour l'admin.

import { identiteSession, estAdminTj, estSuperAdmin, estTjOrigine, tjCourantNom } from '@/lib/web/identite';
import { appliquerPapeterie, type PapeterieTj } from '@/lib/web/papeterie';
import { SiralBridge } from './siralBridge';
import { syncEngine } from './dataSync/engine/SyncEngine';
import {
  UsersConfig,
  UserProfile,
  ContentieuxDefinition,
  ContentieuxId,
  ModuleId,
  GlobalRole,
  ContentieuxRole,
  UserPermissionsContext,
} from '@/types/userTypes';
import { buildPermissionsContext } from './permissions';

// ──────────────────────────────────────────────
// CONFIGURATION PAR DÉFAUT
// ──────────────────────────────────────────────

const DEFAULT_CONTENTIEUX: ContentieuxDefinition[] = [
  { id: 'crimorg', label: 'Criminalité Organisée / Stup', color: '#dc2626', serverFolder: 'crimorg', order: 1 },
  { id: 'ecofi',   label: 'ECOFI (Financière)',          color: '#2563eb', serverFolder: 'ecofi',   order: 2 },
  { id: 'enviro',  label: 'Atteintes Environnement',     color: '#16a34a', serverFolder: 'enviro',  order: 3 },
];

// Canal du moteur de synchronisation et copie locale de secours.
const USERS_CHANNEL = 'users-config';
const LOCAL_KEY = 'users_config';

const latest = (a: unknown, b: unknown): unknown =>
  String(a ?? '') > String(b ?? '') ? a : b;

// ──────────────────────────────────────────────
// USER MANAGER
// ──────────────────────────────────────────────

export class UserManager {
  private static instance: UserManager;
  private config: UsersConfig | null = null;
  private currentUser: UserProfile | null = null;
  private permissionsCtx: UserPermissionsContext | null = null;
  private channelRegistered = false;
  private hasLocal = false;
  private ready = false;
  private listeners = new Set<(ctx: UserPermissionsContext) => void>();

  private constructor() {}

  public static getInstance(): UserManager {
    if (!UserManager.instance) {
      UserManager.instance = new UserManager();
    }
    return UserManager.instance;
  }

  // ──────────────────────────────────────────────
  // INITIALISATION
  // ──────────────────────────────────────────────

  /**
   * Initialise le UserManager :
   * 1. Détecte le Windows username
   * 2. Lit users.json depuis le serveur
   * 3. Identifie l'utilisateur courant
   * 4. Construit le contexte de permissions
   *
   * Retourne null si l'utilisateur n'est pas trouvé dans users.json
   * ou si le serveur est injoignable et qu'aucun cache local n'existe
   * (refus explicite d'écraser le users.json serveur avec une config par défaut).
   */
  public async initialize(): Promise<UserPermissionsContext | null> {
    try {
      // 1. Obtenir l'identité Windows
      const systemUser = await this.getWindowsUser();
      if (!systemUser) {
        console.error('UserManager: impossible de détecter le Windows username');
        return null;
      }

      // 2. Charger users.json depuis le serveur (avec statut explicite)
      const loadResult = await this.loadUsersConfig();

      if (loadResult.status === 'unreachable') {
        // Le serveur est injoignable ET aucun cache local n'a été trouvé.
        // NE PAS créer de config par défaut : on risquerait d'écraser le
        // users.json serveur dès que la connexion revient (bug "j'ai perdu
        // tous mes utilisateurs après mise à jour"). On abandonne l'init.
        console.error('UserManager: serveur injoignable et aucun cache local — init annulée pour éviter d\'écraser users.json');
        throw new Error('UNREACHABLE_NO_CACHE');
      }

      this.config = loadResult.config;

      // 3. Config absente sur le serveur (premier lancement / migration) → créer une config par défaut
      if (!this.config) {
        if (!identiteSession() || estAdminTj()) {
          console.warn('UserManager: users.json introuvable côté serveur, création de la config initiale');
          this.config = this.createDefaultConfig(systemUser.displayName);
          // Persister immédiatement sur le serveur pour que les prochains lancements la trouvent
          await this.saveConfig();
        } else {
          // Habilitations réservées aux administrateurs : un membre n'en crée pas,
          // il attend que l'administrateur de son TJ les règle (aucun contentieux).
          const now = new Date().toISOString();
          this.config = { version: 1, contentieux: DEFAULT_CONTENTIEUX, users: [], updatedAt: now, updatedBy: '' };
        }
      }

      // 4. Identifier l'utilisateur courant
      this.currentUser = this.config.users.find(
        u => u.windowsUsername.toLowerCase() === systemUser.displayName.toLowerCase()
      ) || null;

      if (!this.currentUser) {
        // Pas encore de profil : JA sans contentieux. Seul un administrateur
        // l'enregistre (habilitations protégées) ; pour un membre, le profil
        // reste en mémoire jusqu'à ce que son administrateur le crée.
        this.currentUser = this.autoRegisterUser(systemUser.displayName);
        if (!identiteSession() || estAdminTj()) {
          this.config.users.push(this.currentUser);
          await this.saveConfig();
        }
      }

      // 4 bis. Le rôle « administrateur » de ce TJ est tenu par le SERVEUR
      // (administrateur local désigné, contrôlé à chaque appel) : la config
      // d'habilitations s'y aligne — ni promotion ni rétrogradation locale.
      const me = identiteSession();
      if (me) {
        const serverAdmin = estAdminTj();
        if (serverAdmin && this.currentUser.globalRole !== 'admin') {
          this.currentUser.globalRole = 'admin';
          this.currentUser.updatedAt = new Date().toISOString();
          await this.saveConfig();
        } else if (!serverAdmin && this.currentUser.globalRole === 'admin') {
          this.currentUser = { ...this.currentUser, globalRole: null };
        }
      }

      this.appliquerPapeterie();

      // 5. Construire les permissions
      const allContentieuxIds = this.config.contentieux.map(c => c.id);
      this.permissionsCtx = buildPermissionsContext(this.currentUser, allContentieuxIds);
      this.ready = true;

      return this.permissionsCtx;
    } catch (error) {
      // Cas critique : serveur injoignable + cache vide. On propage pour que
      // le store affiche une erreur claire au lieu de fallback silencieux.
      if (error instanceof Error && error.message === 'UNREACHABLE_NO_CACHE') {
        throw error;
      }
      console.error('UserManager: erreur lors de l\'initialisation', error);
      return null;
    }
  }

  // ──────────────────────────────────────────────
  // GETTERS
  // ──────────────────────────────────────────────

  public getCurrentUser(): UserProfile | null {
    return this.currentUser;
  }

  public getPermissions(): UserPermissionsContext | null {
    return this.permissionsCtx;
  }

  public getConfig(): UsersConfig | null {
    return this.config;
  }

  /** Retourne uniquement les contentieux activés (pour l'app) */
  public getContentieux(): ContentieuxDefinition[] {
    const all = this.config?.contentieux || DEFAULT_CONTENTIEUX;
    return all.filter(c => c.enabled !== false);
  }

  /** Retourne TOUS les contentieux, y compris désactivés (pour l'admin) */
  public getAllContentieux(): ContentieuxDefinition[] {
    return this.config?.contentieux || DEFAULT_CONTENTIEUX;
  }

  public getContentieuxById(id: ContentieuxId): ContentieuxDefinition | undefined {
    return this.getContentieux().find(c => c.id === id);
  }

  public getAllUsers(): UserProfile[] {
    return this.config?.users || [];
  }

  /**
   * Notifié quand la config arrive du serveur en cours de session (un
   * administrateur a changé les modules, habilitations ou contentieux).
   */
  public onChange(cb: (ctx: UserPermissionsContext) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  // ──────────────────────────────────────────────
  // CRUD UTILISATEURS (admin only)
  // ──────────────────────────────────────────────

  public async addUser(user: Omit<UserProfile, 'createdAt' | 'updatedAt'>): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    const now = new Date().toISOString();
    const newUser: UserProfile = {
      ...user,
      approved: user.approved !== false, // L'admin crée un utilisateur → approuvé par défaut
      createdAt: now,
      updatedAt: now,
    };

    // Vérifier que le username n'existe pas déjà
    if (this.config.users.some(u => u.windowsUsername.toLowerCase() === newUser.windowsUsername.toLowerCase())) {
      console.error(`UserManager: l'utilisateur "${newUser.windowsUsername}" existe déjà`);
      return false;
    }

    this.config.users.push(newUser);
    return this.saveConfig();
  }

  public async updateUser(windowsUsername: string, updates: Partial<UserProfile>): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    const index = this.config.users.findIndex(
      u => u.windowsUsername.toLowerCase() === windowsUsername.toLowerCase()
    );
    if (index === -1) return false;

    this.config.users[index] = {
      ...this.config.users[index],
      ...updates,
      windowsUsername: this.config.users[index].windowsUsername, // ne pas changer le username
      updatedAt: new Date().toISOString(),
    };

    // Si on met à jour l'utilisateur courant, recalculer les permissions
    if (this.currentUser?.windowsUsername.toLowerCase() === windowsUsername.toLowerCase()) {
      this.currentUser = this.config.users[index];
      const allContentieuxIds = this.config.contentieux.map(c => c.id);
      this.permissionsCtx = buildPermissionsContext(this.currentUser, allContentieuxIds);
    }

    return this.saveConfig();
  }

  public async removeUser(windowsUsername: string): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    // Ne pas pouvoir se supprimer soi-même
    if (this.currentUser?.windowsUsername.toLowerCase() === windowsUsername.toLowerCase()) {
      console.error('UserManager: impossible de supprimer son propre compte');
      return false;
    }

    const lengthBefore = this.config.users.length;
    this.config.users = this.config.users.filter(
      u => u.windowsUsername.toLowerCase() !== windowsUsername.toLowerCase()
    );

    if (this.config.users.length === lengthBefore) return false;
    return this.saveConfig();
  }

  /**
   * Réconcilie l'annuaire des habilitations (users-config) avec les comptes
   * serveur réellement enrôlés — la source de vérité de « qui existe ».
   * Édition web uniquement.
   *
   * Objectif unification : un compte serveur et son profil d'habilitations
   * partagent la même identité (username). Si quelqu'un s'enrôle côté serveur
   * sans profil d'habilitations, on lui en crée un (vide) pour qu'il apparaisse
   * dans « Utilisateurs » et reçoive ses contentieux. On ne touche jamais aux
   * habilitations ni au rôle d'un profil existant (l'admin en reste maître).
   *
   * @returns true si la config a été modifiée (et persistée).
   */
  public async reconcileWithAccounts(
    accounts: Array<{ username: string; displayName: string; role: 'admin' | 'member'; tjAdmin?: boolean }>,
  ): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    let changed = false;
    for (const acc of accounts) {
      const profile = this.config.users.find(
        u => u.windowsUsername.toLowerCase() === acc.username.toLowerCase(),
      );

      if (!profile) {
        const now = new Date().toISOString();
        this.config.users.push({
          windowsUsername: acc.username,
          displayName: acc.displayName || acc.username,
          globalRole: (acc.tjAdmin ?? acc.role === 'admin') ? 'admin' : null,
          contentieux: [],
          modules: [],
          approved: true, // l'enrôlement serveur fait foi : pas de double validation
          createdAt: now,
          updatedAt: now,
        });
        changed = true;
        continue;
      }

      // Le compte serveur est autoritaire sur l'identité (nom affiché) et sur
      // l'approbation, mais pas sur les habilitations métier.
      if (acc.displayName && profile.displayName !== acc.displayName) {
        profile.displayName = acc.displayName;
        changed = true;
      }
      if (profile.approved !== true) {
        profile.approved = true;
        changed = true;
      }
      // Rôle administrateur : miroir de l'administration locale côté serveur.
      if (acc.tjAdmin !== undefined) {
        if (acc.tjAdmin && profile.globalRole !== 'admin') {
          profile.globalRole = 'admin';
          changed = true;
        } else if (!acc.tjAdmin && profile.globalRole === 'admin') {
          profile.globalRole = null;
          changed = true;
        }
      }
    }

    if (changed) await this.saveConfig();
    return changed;
  }

  // ──────────────────────────────────────────────
  // GESTION DES MODULES (admin only)
  // ──────────────────────────────────────────────

  public async toggleModule(windowsUsername: string, moduleId: ModuleId, enabled: boolean): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    const user = this.config.users.find(
      u => u.windowsUsername.toLowerCase() === windowsUsername.toLowerCase()
    );
    if (!user) return false;

    if (enabled && !user.modules.includes(moduleId)) {
      user.modules.push(moduleId);
    } else if (!enabled) {
      user.modules = user.modules.filter(m => m !== moduleId);
    }

    user.updatedAt = new Date().toISOString();
    return this.saveConfig();
  }

  // ──────────────────────────────────────────────
  // GESTION DES DÉFINITIONS DE CONTENTIEUX (admin only)
  // ──────────────────────────────────────────────

  public async addContentieux(def: ContentieuxDefinition): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;
    if (this.config.contentieux.some(c => c.id === def.id)) return false;
    this.config.contentieux.push({ ...def, enabled: def.enabled !== false });
    return this.saveConfig();
  }

  public async updateContentieux(id: ContentieuxId, updates: Partial<ContentieuxDefinition>): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;
    const idx = this.config.contentieux.findIndex(c => c.id === id);
    if (idx === -1) return false;
    this.config.contentieux[idx] = { ...this.config.contentieux[idx], ...updates, id };
    return this.saveConfig();
  }

  public async toggleContentieux(id: ContentieuxId, enabled: boolean): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;
    // Ne pas désactiver le dernier contentieux
    if (!enabled) {
      const enabledCount = this.config.contentieux.filter(c => c.enabled !== false && c.id !== id).length;
      if (enabledCount === 0) return false;
    }
    return this.updateContentieux(id, { enabled });
  }

  // ──────────────────────────────────────────────
  // GESTION DES ASSIGNATIONS CONTENTIEUX (admin only)
  // ──────────────────────────────────────────────

  public async assignContentieux(
    windowsUsername: string,
    contentieuxId: ContentieuxId,
    role: ContentieuxRole
  ): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    const user = this.config.users.find(
      u => u.windowsUsername.toLowerCase() === windowsUsername.toLowerCase()
    );
    if (!user) return false;

    const existing = user.contentieux.find(c => c.contentieuxId === contentieuxId);
    if (existing) {
      existing.role = role;
    } else {
      user.contentieux.push({ contentieuxId, role });
    }

    user.updatedAt = new Date().toISOString();
    return this.saveConfig();
  }

  public async unassignContentieux(windowsUsername: string, contentieuxId: ContentieuxId): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;

    const user = this.config.users.find(
      u => u.windowsUsername.toLowerCase() === windowsUsername.toLowerCase()
    );
    if (!user) return false;

    user.contentieux = user.contentieux.filter(c => c.contentieuxId !== contentieuxId);
    user.updatedAt = new Date().toISOString();
    return this.saveConfig();
  }

  // ──────────────────────────────────────────────
  // MÉTHODES PRIVÉES
  // ──────────────────────────────────────────────

  /**
   * Auto-inscription d'un nouvel utilisateur : JA sans contentieux.
   * L'admin lui attribuera ensuite ses contentieux et son rôle.
   */
  private autoRegisterUser(windowsUsername: string): UserProfile {
    const now = new Date().toISOString();
    return {
      windowsUsername,
      displayName: windowsUsername,
      globalRole: null,
      contentieux: [],
      modules: [],
      approved: true, // l'enrôlement serveur fait foi : pas de double validation
      createdAt: now,
      updatedAt: now,
    };
  }

  // ──────────────────────────────────────────────
  // PAPETERIE (en-têtes et signature des documents)
  // ──────────────────────────────────────────────

  /** Fusionne la papeterie du TJ et celle de l'utilisateur courant dans PAPETERIE. */
  private appliquerPapeterie(): void {
    const origine = estTjOrigine();
    appliquerPapeterie({
      tj: this.config?.papeterie,
      nomTj: tjCourantNom(),
      origine,
      nomAffiche: this.currentUser?.displayName || '',
      historique: origine && estSuperAdmin(),
    });
  }

  /** Papeterie du tribunal — administrateur du TJ. */
  public async updatePapeterieTj(papeterie: PapeterieTj): Promise<boolean> {
    if (!this.config || !this.isCurrentUserAdmin()) return false;
    this.config.papeterie = papeterie;
    const ok = await this.saveConfig();
    this.appliquerPapeterie();
    return ok;
  }

  private isCurrentUserAdmin(): boolean {
    return this.currentUser?.globalRole === 'admin';
  }

  private async getWindowsUser(): Promise<{ displayName: string; computerName: string } | null> {
    try {
      if (typeof window !== 'undefined' && (window as any).siralBridge?.getCurrentUser) {
        return await (window as any).siralBridge.getCurrentUser();
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Écriture réservée à l'administrateur du TJ (le serveur le refuse à un membre). */
  private canWrite(): boolean {
    return !identiteSession() || estAdminTj();
  }

  /**
   * Canal `users-config` du moteur : le serveur fait foi, `users_config`
   * n'est que la copie de secours. Écritures conditionnelles (fusion à trois
   * voies : deux administrateurs qui modifient deux utilisateurs différents
   * conservent chacun leur modification), relecture périodique en cours de
   * session.
   */
  private ensureChannel(): void {
    if (this.channelRegistered) return;
    this.channelRegistered = true;
    const empty = (): UsersConfig => ({ version: 1, contentieux: [], users: [], updatedAt: '', updatedBy: '' });
    const normalize = (raw: Partial<UsersConfig> | null | undefined): UsersConfig => ({
      ...empty(),
      ...(raw || {}),
      contentieux: Array.isArray(raw?.contentieux) ? raw!.contentieux : [],
      users: Array.isArray(raw?.users) ? raw!.users : [],
    });
    syncEngine.register<UsersConfig>({
      id: USERS_CHANNEL,
      label: 'Utilisateurs et habilitations',
      vault: () => USERS_CHANNEL,
      // Sans copie locale, on ne pousse jamais (cf. loadUsersConfig).
      readOnly: () => !this.canWrite() || !this.hasLocal,
      prepare: async () => { await SiralBridge.flush(LOCAL_KEY); },
      read: async () => {
        const stored = await SiralBridge.getData<UsersConfig | null>(LOCAL_KEY, null);
        if (stored === null && SiralBridge.didReadFail(LOCAL_KEY)) {
          throw new Error('Copie locale des habilitations illisible');
        }
        this.hasLocal = stored !== null;
        return normalize(stored);
      },
      write: async (value, before) => {
        await SiralBridge.applySync(LOCAL_KEY, before, value);
        this.hasLocal = true;
        this.applyRemote(value);
      },
      decode: payload => normalize(payload as Partial<UsersConfig>),
      encode: value => value,
      // Premier passage de ce poste : la config du serveur fait foi.
      bootstrap: (_local, server) => server,
      merge: {
        arrayKeys: {
          users: (u: UserProfile) => u.windowsUsername?.toLowerCase(),
          // Définitions (id) et affectations d'un utilisateur (contentieuxId).
          contentieux: (c: { id?: string; contentieuxId?: string }) => c.id ?? c.contentieuxId,
        },
        resolve: { updatedAt: latest, updatedBy: (_l, server) => server },
      },
      createOnServer: () => this.hasLocal && this.canWrite(),
    });
  }

  /** Config reçue du serveur en cours de session : permissions recalculées. */
  private applyRemote(config: UsersConfig): void {
    if (!this.ready || !this.currentUser) return;
    this.config = config;
    const name = this.currentUser.windowsUsername.toLowerCase();
    const found = config.users.find(u => u.windowsUsername.toLowerCase() === name);
    if (found) {
      this.currentUser = found;
      // Le rôle administrateur suit le serveur (cf. initialize).
      if (identiteSession()) {
        const admin = estAdminTj();
        if (admin !== (found.globalRole === 'admin')) {
          this.currentUser = { ...found, globalRole: admin ? 'admin' : null };
        }
      }
    }
    this.appliquerPapeterie();
    this.permissionsCtx = buildPermissionsContext(this.currentUser, config.contentieux.map(c => c.id));
    for (const cb of this.listeners) {
      try { cb(this.permissionsCtx); } catch { /* écouteur non bloquant */ }
    }
  }

  /**
   * Charge la config : synchronisation avec le serveur, puis lecture de la
   * copie locale (qui est alors la version du serveur, ou la copie de
   * secours si le serveur est injoignable).
   *
   * Statuts retournés :
   * - 'ok' + config : version serveur, ou copie locale hors ligne
   * - 'missing' + config=null : confirmé absent côté serveur (premier lancement)
   * - 'unreachable' + config=null : serveur injoignable ET pas de copie locale
   *   → l'appelant NE DOIT PAS créer/pousser de config par défaut.
   */
  private async loadUsersConfig(): Promise<{
    status: 'ok' | 'missing' | 'unreachable';
    config: UsersConfig | null;
  }> {
    this.ensureChannel();
    try {
      // Pas de copie locale : repartir de la version du serveur (sans base,
      // le premier passage la reprend telle quelle).
      const existing = await SiralBridge.getData<UsersConfig | null>(LOCAL_KEY, null);
      if (existing === null && !SiralBridge.didReadFail(LOCAL_KEY)) {
        await window.siralBridge?.syncBase_del?.(USERS_CHANNEL);
      }
    } catch { /* la synchronisation tranchera */ }

    const outcome = await syncEngine.sync(USERS_CHANNEL);

    try {
      const local = await SiralBridge.getData<UsersConfig | null>(LOCAL_KEY, null);
      if (local && Array.isArray(local.users)) {
        if (outcome.status !== 'ok') console.log('UserManager: config chargée depuis la copie locale (hors ligne)');
        return { status: 'ok', config: local };
      }
    } catch (error) {
      console.error('UserManager: erreur lecture copie locale', error);
    }
    // Synchro réussie sans rien rapporter : le coffre n'existe pas encore.
    return { status: outcome.status === 'ok' ? 'missing' : 'unreachable', config: null };
  }

  /**
   * Sauvegarde : copie locale, puis transmission au serveur par le moteur
   * (écriture conditionnelle, fusion avec les modifications concurrentes).
   */
  private async saveConfig(): Promise<boolean> {
    if (!this.config) return false;
    // Habilitations : écriture réservée à l'administrateur du TJ (local ou
    // général) — le serveur le refuse de toute façon à un membre.
    if (!this.canWrite()) return false;

    this.config.updatedAt = new Date().toISOString();
    this.config.updatedBy = this.currentUser?.windowsUsername || 'unknown';

    // Toujours sauvegarder en local d'abord (ne doit jamais échouer)
    try {
      await SiralBridge.setData(LOCAL_KEY, this.config);
      await SiralBridge.flush(LOCAL_KEY);
    } catch (error) {
      console.error('UserManager: erreur sauvegarde locale', error);
      return false;
    }

    // Puis transmission au serveur (hors ligne : au prochain cycle du moteur).
    this.ensureChannel();
    await syncEngine.sync(USERS_CHANNEL);
    return true;
  }

  /**
   * Crée une config par défaut pour le premier lancement (migration).
   * L'utilisateur courant devient admin avec accès à tous les contentieux.
   */
  private createDefaultConfig(windowsUsername: string): UsersConfig {
    const now = new Date().toISOString();
    return {
      version: 1,
      contentieux: DEFAULT_CONTENTIEUX,
      users: [
        {
          windowsUsername,
          displayName: `Admin (${windowsUsername})`,
          globalRole: 'admin',
          contentieux: DEFAULT_CONTENTIEUX.map(c => ({ contentieuxId: c.id, role: 'magistrat' as ContentieuxRole })),
          modules: ['air', 'instructions'] as ModuleId[],
          approved: true,
          createdAt: now,
          updatedAt: now,
        },
      ],
      updatedAt: now,
      updatedBy: windowsUsername,
    };
  }
}
