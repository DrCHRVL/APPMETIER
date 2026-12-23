// utils/dataSync/engine/partnerSync.ts
//
// Module PRIVÉ par utilisateur, partageable sur déclaration RÉCIPROQUE
// (instruction, AIR). Un canal du moteur :
//   - sans partage : coffre personnel `<prefix>-<user>` ;
//   - partage actif (A cite B et B cite A) : coffre de groupe
//     `<prefix>-shared__a__b`, données communes des membres. Le coffre
//     personnel reste tenu à jour (miroir) : il porte `shareWith`, la poignée
//     de main lue par les partenaires.
// Le serveur fait foi (fusion à trois points du moteur). Les suppressions sont
// des vestiges horodatés : l'élément disparaît, sauf s'il a été modifié après.

import { SiralBridge } from '@/utils/siralBridge';
import { getCurrentUserInfo } from '../globalSyncCommon';
import { syncEngine, SyncOutcome } from './SyncEngine';
import { localStore, asArray } from './localStore';
import { deepEqual, Merge3Options } from './merge3';

export interface PartnerSyncStatus {
  configured: boolean;
  isOnline: boolean;
  isSync: boolean;
  lastSuccessfulSync: string | null;
}

export interface PartnerSyncResult {
  success: boolean;
  error?: string;
}

/** Configuration de partage locale d'un utilisateur. */
export interface PartnerShareConfig {
  /** Partenaires que j'accepte (= j'invite / j'accepte leur invitation). */
  partners: string[];
  /** Invitations entrantes que j'ai explicitement refusées (pour ne plus les afficher). */
  declined: string[];
}

export type PartnerShareLinkStatus = 'shared' | 'pending';

export interface PartnerShareState {
  /** Capacité de partage disponible. */
  enabled: boolean;
  /** Mes partenaires déclarés, avec le statut de la liaison. */
  partners: Array<{ username: string; status: PartnerShareLinkStatus }>;
  /** Invitations entrantes (quelqu'un m'a cité, je ne l'ai pas encore accepté ni refusé). */
  incoming: string[];
  /** Membres effectifs du groupe partagé (moi + partenaires réciproques). */
  groupMembers: string[];
}

export interface PartnerSyncOptions<Item, Tomb> {
  id: string;
  label: string;
  /** Préfixe des coffres (`instructions`, `air`). */
  prefix: string;
  /** Base des clés locales (`<base>__<user>`, `<base>_deleted__<user>`, `<base>_share__<user>`). */
  storageBase: string;
  /** Champs du coffre portant les éléments et les vestiges. */
  itemsField: string;
  tombsField: string;
  /** Champ d'identité d'un élément (et de son vestige). */
  keyField: string;
  /** Horodatage de dernière modification d'un élément (ms). */
  itemTime: (item: Item) => number;
  /** Événement émis quand la copie locale a changé du fait du serveur. */
  syncEvent: string;
  /** Événement émis quand l'état de partage a changé. */
  shareEvent: string;
  /** Liste des coffres personnels (découverte des invitations). */
  listUsers: () => Promise<string[]> | undefined;
  /** Lecture d'une version antérieure du coffre personnel. */
  listBackups: (user: string) => Promise<string[]> | undefined;
  readBackup: (user: string, filename: string) => Promise<unknown> | undefined;
}

/** Normalise un username comme les noms de coffre. */
export function sanitizeUser(u: string): string {
  return String(u || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
}

function sharedGroupKey(members: string[]): string {
  const uniq = Array.from(new Set(members.map(sanitizeUser))).filter(Boolean).sort();
  return `shared__${uniq.join('__')}`.slice(0, 64);
}

const DISCOVERY_PERIOD_MS = 120_000;

interface Content<Item, Tomb> {
  items: Item[];
  tombs: Tomb[];
  /** Mes partenaires déclarés (synchronisés entre mes postes via le coffre personnel). */
  shareWith: string[];
}

export class PartnerSyncService<Item extends object, Tomb extends { deletedAt: string }> {
  private username: string | null = null;
  private registered = false;
  private shareConfig: PartnerShareConfig = { partners: [], declined: [] };
  /** Membres réciproques effectifs (moi + partenaires qui me citent en retour). */
  private groupMembers: string[] = [];
  /** Invitations entrantes détectées à la dernière découverte. */
  private incoming: string[] = [];
  private lastDiscovery = 0;
  /** Coffres annexes lus (partenaires, personnel) : jeton + contenu, pour relire en conditionnel. */
  private peek = new Map<string, { token: string | null; payload: unknown }>();
  private readonly store;

  constructor(private readonly o: PartnerSyncOptions<Item, Tomb>) {
    this.store = localStore<{ items: Item[]; tombs: Tomb[] }>({
      items: { key: () => `${o.storageBase}__${this.username}`, fallback: [], sanitize: asArray },
      tombs: { key: () => `${o.storageBase}_deleted__${this.username}`, fallback: [], sanitize: asArray },
    }, this.mergeOptions());
  }

  // ── Fusion ──

  private keyOf = (x: unknown): string | null => {
    const k = (x as Record<string, unknown> | null)?.[this.o.keyField];
    return typeof k === 'string' || typeof k === 'number' ? String(k) : null;
  };

  private mergeOptions(): Merge3Options {
    return {
      arrayKeys: { items: this.o.keyField, tombs: this.o.keyField },
      resolve: {
        dateMiseAJour: (a, b) => (String(a ?? '') > String(b ?? '') ? a : b),
        deletedAt: (a, b) => (String(a ?? '') > String(b ?? '') ? a : b),
      },
    };
  }

  /** Vestige appliqué : élément retiré, sauf s'il a été modifié après la suppression. Idempotent. */
  private applyTombs(c: Content<Item, Tomb>): Content<Item, Tomb> {
    const tombByKey = new Map(c.tombs.map(t => [this.keyOf(t), t]));
    const items = c.items.filter(i => {
      const t = tombByKey.get(this.keyOf(i));
      return !t || this.o.itemTime(i) > Date.parse(t.deletedAt);
    });
    const alive = new Set(items.map(this.keyOf));
    const tombs = c.tombs.filter(t => !alive.has(this.keyOf(t)));
    return items.length === c.items.length && tombs.length === c.tombs.length ? c : { ...c, items, tombs };
  }

  /** Premier passage sur un coffre : union, la version la plus récente de chaque élément. */
  private union(a: Content<Item, Tomb>, b: Content<Item, Tomb>): Content<Item, Tomb> {
    const items = new Map<string, Item>();
    for (const i of [...b.items, ...a.items]) {
      const k = this.keyOf(i);
      if (k === null) continue;
      const cur = items.get(k);
      if (!cur || this.o.itemTime(i) > this.o.itemTime(cur)) items.set(k, i);
    }
    const tombs = new Map<string, Tomb>();
    for (const t of [...b.tombs, ...a.tombs]) {
      const k = this.keyOf(t);
      if (k === null) continue;
      const cur = tombs.get(k);
      if (!cur || Date.parse(t.deletedAt) > Date.parse(cur.deletedAt)) tombs.set(k, t);
    }
    return { items: [...items.values()], tombs: [...tombs.values()], shareWith: a.shareWith };
  }

  // ── Coffres ──

  private personalVault(user = this.username!): string {
    return `${this.o.prefix}-${sanitizeUser(user)}`;
  }

  private get groupActive(): boolean {
    return this.groupMembers.length > 1;
  }

  private dataVault(): string | null {
    if (!this.username) return null;
    return this.groupActive
      ? `${this.o.prefix}-${sharedGroupKey(this.groupMembers)}`
      : this.personalVault();
  }

  private myPartners(): string[] {
    const me = sanitizeUser(this.username || '');
    return Array.from(new Set(this.shareConfig.partners.map(sanitizeUser))).filter(p => p && p !== me).sort();
  }

  /** Lecture conditionnelle d'un coffre annexe (null : absent ou illisible). */
  private async peekVault(name: string): Promise<unknown | null> {
    const b = window.siralBridge!;
    const known = this.peek.get(name);
    const res = await b.sync_vaultGet!(name, known?.token ?? null);
    if (res.status === 'missing') { this.peek.delete(name); return null; }
    if (res.status === 'unchanged') return known?.payload ?? null;
    this.peek.set(name, { token: res.token, payload: res.payload });
    return res.payload;
  }

  private citesMe(payload: unknown): boolean {
    const me = sanitizeUser(this.username || '');
    const sw = (payload as { shareWith?: unknown } | null)?.shareWith;
    return Array.isArray(sw) && sw.map(String).map(sanitizeUser).includes(me);
  }

  /** Groupe de partage (partenaires réciproques), invitations, miroir personnel. */
  private async discover(): Promise<void> {
    if (!this.username || !window.siralBridge?.sync_vaultGet) return;
    const me = sanitizeUser(this.username);
    const partners = this.myPartners();

    const reciprocal: string[] = [];
    await Promise.all(partners.map(async p => {
      try {
        if (this.citesMe(await this.peekVault(this.personalVault(p)))) reciprocal.push(p);
      } catch { /* partenaire injoignable : ignoré pour ce tour */ }
    }));

    if (Date.now() - this.lastDiscovery > DISCOVERY_PERIOD_MS) {
      this.lastDiscovery = Date.now();
      const declined = new Set(this.shareConfig.declined.map(sanitizeUser));
      const incoming: string[] = [];
      try {
        const others = ((await this.o.listUsers()) ?? [])
          .map(sanitizeUser)
          .filter(u => u && u !== me && !partners.includes(u) && !declined.has(u));
        await Promise.all(others.map(async u => {
          try {
            if (this.citesMe(await this.peekVault(this.personalVault(u)))) incoming.push(u);
          } catch { /* ignoré */ }
        }));
        if (!deepEqual(incoming.sort(), this.incoming)) {
          this.incoming = incoming;
          this.emitShareChanged();
        }
      } catch { /* découverte indisponible */ }
    }

    const members = reciprocal.length ? Array.from(new Set([me, ...reciprocal])).sort() : [me];
    if (!deepEqual(members, this.groupMembers)) {
      this.groupMembers = members;
      this.emitShareChanged();
    }

    if (this.groupActive) await this.mirrorPersonal();
  }

  /** Partage actif : le coffre personnel reflète les données et porte ma poignée de main. */
  private async mirrorPersonal(): Promise<void> {
    const b = window.siralBridge!;
    const name = this.personalVault();
    const current = await this.peekVault(name);
    const local = await this.store.read();
    const cur = (current ?? {}) as Record<string, unknown>;
    const shareWith = this.myPartners();
    if (current
      && deepEqual(cur[this.o.itemsField], local.items)
      && deepEqual(cur[this.o.tombsField], local.tombs)
      && deepEqual(cur.shareWith, shareWith)) return;
    const payload = await this.encode({ ...local, shareWith }, current);
    const put = await b.sync_vaultPut!(name, payload, current ? this.peek.get(name)?.token ?? null : null);
    if (put.status === 'ok') this.peek.set(name, { token: put.token, payload });
    else this.peek.delete(name);   // modifié ailleurs : on relira au prochain tour
  }

  private decode(payload: unknown): Content<Item, Tomb> {
    const p = (payload ?? {}) as Record<string, unknown>;
    return {
      items: asArray<Item>(p[this.o.itemsField]),
      tombs: asArray<Tomb>(p[this.o.tombsField]),
      // Coffre de groupe : `shareWith` y est sans objet (chaque membre a le
      // sien), on ne le fusionne pas.
      shareWith: this.groupActive
        ? this.myPartners()
        : asArray<string>(p.shareWith).map(sanitizeUser).filter(Boolean).sort(),
    };
  }

  private async encode(value: Content<Item, Tomb>, previous: unknown | null): Promise<unknown> {
    const user = await getCurrentUserInfo();
    return {
      version: (Number((previous as { version?: unknown } | null)?.version) || 0) + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: user.displayName,
      computerName: user.computerName,
      windowsUsername: this.username,
      [this.o.itemsField]: value.items,
      [this.o.tombsField]: value.tombs,
      shareWith: value.shareWith,
    };
  }

  private register(): void {
    if (this.registered) return;
    this.registered = true;
    syncEngine.register<Content<Item, Tomb>>({
      id: this.o.id,
      label: this.o.label,
      vault: () => this.dataVault(),
      discover: () => this.discover(),
      // Coffres personnels des partenaires (acceptation, retrait du partage)
      // et, en groupe, mon propre coffre personnel (modifié depuis un autre poste).
      relatedVaults: () => [
        ...this.myPartners().map(p => this.personalVault(p)),
        ...(this.groupActive ? [this.personalVault()] : []),
      ],
      read: async () => ({ ...(await this.store.read()), shareWith: this.myPartners() }),
      write: async (value, before) => {
        await this.store.write(value, before);
        if (!deepEqual(value.shareWith, this.myPartners())) {
          // Partenaires modifiés depuis un autre de mes postes.
          this.shareConfig.partners = value.shareWith;
          await this.saveShareConfig();
        }
        if (!deepEqual(value.items, before.items) && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(this.o.syncEvent));
        }
      },
      decode: p => this.decode(p),
      encode: (v, prev) => this.encode(v, prev),
      normalize: c => ({ ...this.applyTombs(c), shareWith: [...c.shareWith].sort() }),
      bootstrap: (local, server) => this.union(local, server),
      merge: this.mergeOptions(),
      createOnServer: c => c.items.length > 0 || c.tombs.length > 0 || c.shareWith.length > 0,
    });
  }

  // ── API ──

  /** Utilisateur connecté (null : module désactivé). */
  configure(username: string | null): void {
    const changed = this.username !== (username || null);
    this.username = username || null;
    if (!changed) return;
    this.groupMembers = [];
    this.incoming = [];
    this.lastDiscovery = 0;
    this.peek.clear();
    if (!this.username) {
      if (this.registered) syncEngine.unregister(this.o.id);
      this.registered = false;
      return;
    }
    void this.loadShareConfig().then(() => {
      this.register();
      void syncEngine.sync(this.o.id);
    });
  }

  getStatus(): PartnerSyncStatus {
    const st = syncEngine.getChannelStatus(this.o.id);
    return {
      configured: !!this.username,
      isOnline: syncEngine.getStatus().online && !st?.lastError,
      isSync: st?.syncing ?? false,
      lastSuccessfulSync: st?.lastSyncedAt ?? null,
    };
  }

  /** Après une modification locale : transmission groupée. */
  schedulePush(): void {
    if (this.registered) syncEngine.schedule(this.o.id, 2000);
  }

  /** Enregistre la suppression d'un élément (vestige) pour propagation. */
  async recordDeletion(key: string | number): Promise<void> {
    if (!this.username || key === '' || key === null || key === undefined) return;
    const storageKey = `${this.o.storageBase}_deleted__${this.username}`;
    const existing = await SiralBridge.getData<Tomb[]>(storageKey, []);
    const arr = Array.isArray(existing) ? existing : [];
    if (!arr.some(t => this.keyOf(t) === String(key))) {
      arr.push({ [this.o.keyField]: key, deletedAt: new Date().toISOString() } as unknown as Tomb);
      await SiralBridge.setData(storageKey, arr);
    }
  }

  /** Synchronisation immédiate (bouton « Synchroniser »). */
  async triggerSync(): Promise<PartnerSyncResult> {
    if (!this.username || !this.registered) return { success: false, error: 'Synchronisation indisponible' };
    this.lastDiscovery = 0;
    await syncEngine.flush(this.o.id);
    const o: SyncOutcome = await syncEngine.sync(this.o.id);
    if (o.status === 'ok') return { success: true };
    if (o.status === 'offline') return { success: false, error: 'Serveur inaccessible' };
    if (o.status === 'error') return { success: false, error: o.error };
    return { success: false, error: 'Synchronisation indisponible' };
  }

  async sync(): Promise<void> {
    if (this.registered) await syncEngine.sync(this.o.id);
  }

  /** Versions antérieures du coffre personnel (du plus récent au plus ancien). */
  async listBackups(): Promise<string[]> {
    if (!this.username) return [];
    try { return (await this.o.listBackups(this.username)) ?? []; } catch { return []; }
  }

  /** Restaure une version antérieure : elle devient la version serveur ET locale. */
  async restoreFromBackup(filename: string): Promise<boolean> {
    if (!this.username) return false;
    try {
      const backup = await this.o.readBackup(this.username, filename);
      if (!backup) return false;
      const restored = this.decode(backup);
      return await syncEngine.replace<Content<Item, Tomb>>(this.o.id, local => ({ ...restored, shareWith: local.shareWith }));
    } catch (error) {
      console.error(`❌ ${this.o.label} : restauration échouée`, error);
      return false;
    }
  }

  // ── Partage ──

  private shareKey(): string {
    return `${this.o.storageBase}_share__${this.username}`;
  }

  private emitShareChanged(): void {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(this.o.shareEvent));
  }

  private async loadShareConfig(): Promise<void> {
    try {
      const raw = await SiralBridge.getData<PartnerShareConfig>(this.shareKey(), { partners: [], declined: [] });
      this.shareConfig = {
        partners: Array.isArray(raw?.partners) ? raw.partners.map(sanitizeUser).filter(Boolean) : [],
        declined: Array.isArray(raw?.declined) ? raw.declined.map(sanitizeUser).filter(Boolean) : [],
      };
    } catch {
      this.shareConfig = { partners: [], declined: [] };
    }
    this.emitShareChanged();
  }

  private async saveShareConfig(): Promise<void> {
    if (!this.username) return;
    await SiralBridge.setData(this.shareKey(), this.shareConfig);
    this.emitShareChanged();
  }

  getShareState(): PartnerShareState {
    const members = new Set(this.groupMembers);
    return {
      enabled: !!this.username && !!window.siralBridge?.sync_vaultGet,
      partners: this.myPartners().map(username => ({
        username,
        status: (members.has(username) ? 'shared' : 'pending') as PartnerShareLinkStatus,
      })),
      incoming: [...this.incoming],
      groupMembers: this.groupActive ? [...this.groupMembers] : [sanitizeUser(this.username || '')],
    };
  }

  /** Remplace la liste des partenaires déclarés puis resynchronise. */
  async setPartners(usernames: string[]): Promise<void> {
    const me = sanitizeUser(this.username || '');
    const clean = Array.from(new Set(usernames.map(sanitizeUser))).filter(p => p && p !== me);
    this.shareConfig.partners = clean;
    // Un partenaire ré-ajouté ne doit plus être considéré comme refusé.
    this.shareConfig.declined = this.shareConfig.declined.filter(d => !clean.includes(sanitizeUser(d)));
    await this.saveShareConfig();
    await this.triggerSync().catch(() => {});
  }

  async addPartner(username: string): Promise<void> {
    const u = sanitizeUser(username);
    if (u && !this.shareConfig.partners.map(sanitizeUser).includes(u)) {
      await this.setPartners([...this.shareConfig.partners, u]);
    }
  }

  /** Accepte une invitation entrante (équivaut à ajouter le partenaire). */
  async acceptInvite(username: string): Promise<void> {
    await this.addPartner(username);
  }

  /** Retire un partenaire (rompt le partage de mon côté). */
  async removePartner(username: string): Promise<void> {
    const u = sanitizeUser(username);
    await this.setPartners(this.shareConfig.partners.filter(p => sanitizeUser(p) !== u));
  }

  /** Refuse une invitation entrante : ne la propose plus tant qu'elle n'est pas relancée. */
  async declineInvite(username: string): Promise<void> {
    const u = sanitizeUser(username);
    if (!u) return;
    if (!this.shareConfig.declined.map(sanitizeUser).includes(u)) this.shareConfig.declined.push(u);
    this.incoming = this.incoming.filter(i => sanitizeUser(i) !== u);
    await this.saveShareConfig();
  }
}
