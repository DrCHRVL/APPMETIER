// utils/dataSync/engine/SyncEngine.ts
//
// MOTEUR UNIQUE DE SYNCHRONISATION — le serveur fait foi.
//
// Chaque donnée partagée est un CANAL : un coffre serveur (chiffré) et sa copie
// de travail locale. Pour chaque canal, le moteur retient la BASE : la dernière
// version serveur acceptée par ce poste, avec son jeton de version.
//
// Un cycle :
//   1. relecture conditionnelle du coffre (jeton de la base → 304 si inchangé) ;
//   2. fusion à trois points base / local / serveur (merge3) : ce que le poste
//      n'a pas modifié depuis la base suit le serveur ; seules les
//      modifications locales en attente sont réappliquées ; en cas de
//      modification concurrente de la même valeur, le serveur l'emporte ;
//   3. écriture locale de la version fusionnée ;
//   4. s'il reste des modifications locales à transmettre : écriture
//      CONDITIONNELLE (jeton de la version lue). Si le serveur a bougé
//      entre-temps, rien n'est écrit (409) : on recommence au point 1.
//
// Hors ligne : rien n'est lu ni écrit côté serveur ; la copie locale reste la
// version de secours, et ses modifications attendent (écart à la base) d'être
// réappliquées au retour du réseau.

import { merge3, deepEqual, Merge3Options, Merge3Conflict } from './merge3';
import { SiralBridge } from '@/utils/siralBridge';

// ─── Canaux ──────────────────────────────────────────────────────────────────

export interface ChannelSpec<T> {
  /** Identifiant stable du canal (sert aussi de clé de statut). */
  id: string;
  /** Libellé lisible (bandeau, journal). */
  label: string;
  /** Nom du coffre serveur ; null = canal inactif pour l'instant. */
  vault: () => string | null;
  /**
   * Avant chaque cycle : lectures annexes qui peuvent
   * changer le coffre (ex. groupe de partage). Un échec n'interrompt pas le cycle.
   */
  discover?: () => Promise<void>;
  /** Canal en lecture seule : on suit le serveur, on n'écrit jamais. */
  readOnly?: () => boolean;
  /** Persiste les éditions en mémoire en attente (stores temporisés) avant lecture. */
  prepare?: () => Promise<void>;
  /** Copie de travail locale. */
  read: () => Promise<T>;
  /**
   * Remplace la copie de travail par la version synchronisée. `before` : la
   * copie lue au début du cycle (pour rebaser les stores en mémoire).
   */
  write: (value: T, before: T) => Promise<void>;
  /** Contenu métier d'un coffre déchiffré. */
  decode: (payload: unknown) => T;
  /** Coffre à écrire pour un contenu (métadonnées comprises). `previous` : coffre serveur courant. */
  encode: (value: T, previous: unknown | null) => unknown | Promise<unknown>;
  /** Normalisation métier après fusion (vestiges de suppression, dédoublonnage…). Idempotente. */
  normalize?: (value: T) => T;
  /**
   * Fusion du TOUT PREMIER passage de ce poste sur ce coffre (pas encore de
   * base) : on ne sait pas encore ce que le poste a modifié, on reprend
   * l'arbitrage historique du canal (horodatages, unions).
   */
  bootstrap?: (local: T, server: T) => T;
  /** Options de fusion (clés d'identité des tableaux, champs atomiques). */
  merge?: Merge3Options;
  /** Notifié quand la copie locale a changé du fait du serveur. */
  afterApply?: (value: T) => void;
  /** Le canal compte-t-il pour « les données du serveur sont chargées » (démarrage) ? */
  essential?: boolean;
  /** Coffre absent du serveur : le créer avec cette copie locale ? Défaut : oui. */
  createOnServer?: (local: T) => boolean;
  /**
   * Autres coffres dont un changement concerne ce canal (ex. coffres
   * personnels des partenaires d'un partage) : leur signal « coffre modifié »
   * déclenche aussi un cycle de ce canal.
   */
  relatedVaults?: () => string[];
}

/** Segment de nom de coffre, normalisé comme côté pont (lib/web/bridge.ts). */
export function vaultSegment(v: unknown): string {
  return String(v).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
}

interface BaseRecord {
  /** Jeton de la version serveur de référence (null : coffre inexistant). */
  token: string | null;
  /** Coffre serveur de référence, déchiffré (null : coffre inexistant). */
  payload: unknown | null;
  /** Dernière synchronisation réussie avec le serveur. */
  syncedAt: string;
}

export type SyncOutcome =
  | { status: 'ok'; pulled: boolean; pushed: boolean; conflicts: number }
  | { status: 'offline' }
  | { status: 'inactive' }
  | { status: 'error'; error: string };

export interface ChannelStatus {
  id: string;
  label: string;
  syncing: boolean;
  /** Dernière synchronisation réussie (persistée : survit au redémarrage). */
  lastSyncedAt: string | null;
  lastError: string | null;
  essential: boolean;
}

export interface EngineStatus {
  /** Le dernier échange avec le serveur a abouti. */
  online: boolean;
  /** Premier passage de démarrage terminé (données serveur chargées ou échec constaté). */
  started: boolean;
  /** Plus ancienne synchronisation des canaux essentiels (null : jamais). */
  essentialSyncedAt: string | null;
  /** En ligne, et tous les canaux essentiels synchronisés dans cette session. */
  essentialFresh: boolean;
  /** Signal « coffre modifié » reçu du serveur : les changements arrivent aussitôt. */
  live: boolean;
  channels: ChannelStatus[];
}

const MAX_ATTEMPTS = 4;
const DEFAULT_PERIOD_MS = 30_000;
/** Relecture périodique quand le signal serveur fonctionne : simple filet de sécurité. */
const LIVE_PERIOD_MS = 120_000;
const CONFLICT_LOG_KEY = 'sync_conflicts_log';
const CONFLICT_LOG_MAX = 200;

function bridge() {
  return typeof window !== 'undefined' ? window.siralBridge : undefined;
}

function isAvailable(): boolean {
  const b = bridge();
  return !!(b?.sync_vaultGet && b?.sync_vaultPut && b?.syncBase_get && b?.syncBase_set);
}

class OfflineError extends Error {}

// ─── Moteur ──────────────────────────────────────────────────────────────────

class SyncEngine {
  private channels = new Map<string, ChannelSpec<any>>();
  private status = new Map<string, ChannelStatus>();
  private inFlight = new Map<string, Promise<SyncOutcome>>();
  /** Un nouveau cycle a été demandé pendant un cycle en cours. */
  private rerun = new Set<string>();
  private pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Canaux synchronisés avec succès depuis le démarrage de la session. */
  private freshThisSession = new Set<string>();
  private online = false;
  private started = false;
  private periodic: ReturnType<typeof setInterval> | null = null;
  private periodMs = DEFAULT_PERIOD_MS;
  /** Signal « coffre modifié » : abonnement en cours (coffres écoutés). */
  private signal: { key: string; close: () => void } | null = null;
  private signalTimer: ReturnType<typeof setTimeout> | null = null;
  private live = false;
  private listeners = new Set<(s: EngineStatus) => void>();
  private conflictListener: ((label: string, conflicts: Merge3Conflict[]) => void) | null = null;
  private mergedListener: ((label: string) => void) | null = null;
  private wired = false;

  // ── Enregistrement ──

  register<T>(spec: ChannelSpec<T>): void {
    this.channels.set(spec.id, spec);
    if (!this.status.has(spec.id)) {
      this.status.set(spec.id, {
        id: spec.id, label: spec.label, syncing: false,
        lastSyncedAt: null, lastError: null, essential: !!spec.essential,
      });
      // Date de dernière synchro persistée (bandeau « copie locale du … »).
      void this.loadSyncedAt(spec);
    }
    this.wire();
    this.scheduleSignalRefresh();
  }

  unregister(id: string): void {
    this.channels.delete(id);
    this.status.delete(id);
    const t = this.pushTimers.get(id);
    if (t) clearTimeout(t);
    this.pushTimers.delete(id);
    this.emit();
    this.scheduleSignalRefresh();
  }

  has(id: string): boolean {
    return this.channels.has(id);
  }

  // ── Déclencheurs ──

  /** Synchronise un canal maintenant (les appels concurrents sont regroupés). */
  sync(id: string): Promise<SyncOutcome> {
    const running = this.inFlight.get(id);
    if (running) {
      // Une édition peut être arrivée après la lecture du cycle en cours :
      // on en programme un autre à la suite plutôt que de l'ignorer.
      this.rerun.add(id);
      return running;
    }
    const p = this.runWithLock(id).finally(() => {
      this.inFlight.delete(id);
      if (this.rerun.delete(id)) void this.sync(id);
    });
    this.inFlight.set(id, p);
    return p;
  }

  /** Après une édition locale : synchronisation groupée après `delayMs`. */
  schedule(id: string, delayMs = 1500): void {
    const prev = this.pushTimers.get(id);
    if (prev) clearTimeout(prev);
    this.pushTimers.set(id, setTimeout(() => {
      this.pushTimers.delete(id);
      void this.sync(id);
    }, delayMs));
  }

  /** Exécute immédiatement une synchronisation programmée (ou attend celle en cours). */
  async flush(id: string): Promise<void> {
    const t = this.pushTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.pushTimers.delete(id);
      await this.sync(id);
    } else {
      await this.inFlight.get(id);
    }
  }

  /** Synchronise tous les canaux (essentiels d'abord), en parallèle. */
  async syncAll(filter?: (spec: ChannelSpec<any>) => boolean): Promise<Map<string, SyncOutcome>> {
    const out = new Map<string, SyncOutcome>();
    const specs = [...this.channels.values()].filter(s => !filter || filter(s));
    await Promise.all(specs.map(async s => { out.set(s.id, await this.sync(s.id)); }));
    return out;
  }

  /**
   * Passage de démarrage : synchronise les canaux essentiels et attend au
   * plus `timeoutMs`. Au-delà, l'application s'affiche sur la copie locale
   * (le bandeau le signale) et la synchro se poursuit en arrière-plan.
   */
  async initialSync(timeoutMs: number): Promise<boolean> {
    const run = this.syncAll(s => !!s.essential).then(r =>
      [...r.values()].every(o => o.status === 'ok' || o.status === 'inactive'));
    const timeout = new Promise<boolean>(resolve => setTimeout(() => resolve(false), timeoutMs));
    const ok = await Promise.race([run, timeout]);
    this.started = true;
    this.emit();
    // Les autres canaux suivent sans bloquer l'affichage.
    void this.syncAll(s => !s.essential);
    return ok;
  }

  start(periodMs = DEFAULT_PERIOD_MS): void {
    if (this.periodic) return;
    this.periodMs = periodMs;
    this.restartPeriodic();
    this.refreshSignal();
  }

  stop(): void {
    if (this.periodic) clearInterval(this.periodic);
    this.periodic = null;
    for (const t of this.pushTimers.values()) clearTimeout(t);
    this.pushTimers.clear();
    if (this.signalTimer) clearTimeout(this.signalTimer);
    this.signalTimer = null;
    const sig = this.signal;
    this.signal = null;
    sig?.close();
    this.setLive(false);
  }

  /**
   * Signal serveur : le coffre `vault` a changé (jeton `token`, null s'il a
   * été supprimé). Synchronise aussitôt les canaux concernés, sauf si ce
   * poste détient déjà cette version (sa propre écriture).
   */
  async onRemoteChange(vault: string, token: string | null): Promise<void> {
    for (const spec of [...this.channels.values()]) {
      let own: string | null = null;
      let related: string[] = [];
      try { own = spec.vault(); related = spec.relatedVaults?.() ?? []; } catch { continue; }
      if (own === vault) {
        try {
          const base = (await bridge()?.syncBase_get?.(vault)) as BaseRecord | null;
          if (base && token !== null && base.token === token) continue;
        } catch { /* sans base lisible : on synchronise */ }
        void this.sync(spec.id);
      } else if (related.includes(vault)) {
        void this.sync(spec.id);
      }
    }
  }

  private restartPeriodic(): void {
    if (this.periodic) clearInterval(this.periodic);
    const ms = this.live ? Math.max(this.periodMs, LIVE_PERIOD_MS) : this.periodMs;
    this.periodic = setInterval(() => { void this.syncAll(); }, ms);
  }

  private setLive(live: boolean): void {
    if (this.live === live) return;
    this.live = live;
    if (this.periodic) {
      this.restartPeriodic();
      // (Re)connexion : un changement a pu passer pendant la coupure.
      if (live) void this.syncAll();
    }
    this.emit();
  }

  /** Les coffres écoutés suivent les canaux (nouveau contentieux, groupe de partage…). */
  private scheduleSignalRefresh(): void {
    if (!this.periodic || this.signalTimer) return;
    this.signalTimer = setTimeout(() => {
      this.signalTimer = null;
      this.refreshSignal();
    }, 500);
  }

  private refreshSignal(): void {
    if (!this.periodic) return;
    const subscribe = bridge()?.sync_subscribe;
    if (typeof subscribe !== 'function') return;
    const vaults = new Set<string>();
    for (const spec of this.channels.values()) {
      try {
        const v = spec.vault();
        if (v) vaults.add(v);
        for (const r of spec.relatedVaults?.() ?? []) vaults.add(r);
      } catch { /* canal pas encore prêt */ }
    }
    // Onglet en arrière-plan : flux fermé (une connexion par onglet visible
    // seulement ; l'iPhone le couperait de toute façon). Retour au premier
    // plan : réouverture et rattrapage.
    const hidden = typeof document !== 'undefined' && document.hidden;
    const list = hidden ? [] : [...vaults].sort();
    const key = list.join(',');
    if ((this.signal?.key ?? '') === key) return;
    const prev = this.signal;
    this.signal = null;
    prev?.close();
    // Pendant le changement d'abonnement, un signal a pu être manqué : la
    // reconnexion (live) déclenchera un rattrapage.
    this.setLive(false);
    if (!list.length) return;
    const close = subscribe(
      list,
      (vault, token) => { void this.onRemoteChange(vault, token); },
      live => { if (this.signal?.key === key) this.setLive(live); },
    );
    this.signal = { key, close: typeof close === 'function' ? close : () => {} };
  }

  // ── Statut ──

  getStatus(): EngineStatus {
    const channels = [...this.status.values()];
    const essentials = channels.filter(c => c.essential && this.channels.get(c.id)?.vault());
    const dates = essentials.map(c => c.lastSyncedAt);
    const essentialSyncedAt = dates.length && dates.every(Boolean)
      ? dates.reduce((a, b) => (a! < b! ? a : b)) ?? null
      : null;
    return {
      online: this.online,
      started: this.started,
      essentialSyncedAt,
      // Serveur injoignable au dernier échange : on affiche une copie locale.
      essentialFresh: this.online && essentials.every(c => this.freshThisSession.has(c.id)),
      live: this.live,
      channels,
    };
  }

  getChannelStatus(id: string): ChannelStatus | undefined {
    return this.status.get(id);
  }

  subscribe(fn: (s: EngineStatus) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Notification des modifications locales écartées au profit du serveur. */
  onConflicts(fn: ((label: string, conflicts: Merge3Conflict[]) => void) | null): void {
    this.conflictListener = fn;
  }

  /**
   * Écriture refusée (409) parce qu'un collègue venait d'enregistrer, puis
   * réussie après relecture et fusion, sans valeur écartée.
   */
  onMerged(fn: ((label: string) => void) | null): void {
    this.mergedListener = fn;
  }

  /** Oublie la base d'un canal (ex. restauration : on repart de la version serveur). */
  async resetBase(id: string): Promise<void> {
    const vault = this.channels.get(id)?.vault();
    if (vault) await bridge()?.syncBase_del?.(vault);
  }

  /**
   * Impose un contenu au serveur ET à la copie locale, sans fusion
   * (restauration d'une sauvegarde, réparation manuelle). `pick` reçoit la
   * copie locale et rend le contenu à imposer. La version serveur remplacée
   * reste dans l'historique du coffre.
   */
  async replace<T>(id: string, pick: (local: T) => T): Promise<boolean> {
    const spec = this.channels.get(id) as ChannelSpec<T> | undefined;
    const vault = spec?.vault();
    if (!spec || !vault || !isAvailable() || spec.readOnly?.()) return false;
    const b = bridge()!;
    const run = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const cur = await b.sync_vaultGet!(vault, null);
        const current = cur.status === 'ok' ? cur.payload : null;
        if (spec.prepare) await spec.prepare();
        const local = await spec.read();
        let value = pick(local);
        if (spec.normalize) value = spec.normalize(value);
        const payload = await spec.encode(value, current);
        const put = await b.sync_vaultPut!(vault, payload, cur.status === 'missing' ? null : cur.token);
        if (put.status === 'conflict') continue;
        if (!deepEqual(value, local)) {
          await spec.write(value, local);
          spec.afterApply?.(value);
        }
        await b.syncBase_set!(vault, { token: put.token, payload, syncedAt: new Date().toISOString() });
        return true;
      }
      return false;
    };
    if (typeof navigator !== 'undefined' && 'locks' in navigator) {
      return (navigator as Navigator & { locks: LockManager }).locks
        .request(`siral-sync:${vault}`, run) as Promise<boolean>;
    }
    return run();
  }

  // ── Cycle ──

  private async runWithLock(id: string): Promise<SyncOutcome> {
    const spec = this.channels.get(id);
    if (!spec || !isAvailable()) return { status: 'inactive' };
    if (spec.discover) {
      try { await spec.discover(); } catch (e) { console.warn(`Synchro[${spec.label}] : découverte`, e); }
    }
    const vault = spec.vault();
    if (!vault) return { status: 'inactive' };
    // Deux onglets = deux moteurs : le verrou navigateur sérialise les cycles
    // d'un même coffre (la base est partagée entre onglets).
    if (typeof navigator !== 'undefined' && 'locks' in navigator) {
      return (navigator as Navigator & { locks: LockManager }).locks
        .request(`siral-sync:${vault}`, () => this.run(spec, vault)) as Promise<SyncOutcome>;
    }
    return this.run(spec, vault);
  }

  private async run<T>(spec: ChannelSpec<T>, vault: string): Promise<SyncOutcome> {
    const st = this.status.get(spec.id)!;
    st.syncing = true;
    this.emit();
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const outcome = await this.cycle(spec, vault);
        if (outcome) {
          if (attempt > 0 && outcome.status === 'ok' && outcome.pushed && !outcome.conflicts) {
            this.mergedListener?.(spec.label);
          }
          st.lastError = null;
          st.lastSyncedAt = new Date().toISOString();
          this.freshThisSession.add(spec.id);
          this.setOnline(true);
          this.scheduleSignalRefresh();
          return outcome;
        }
        // null : le serveur a changé pendant le cycle → relecture et nouvel essai.
      }
      st.lastError = 'Serveur trop sollicité — nouvel essai au prochain cycle';
      return { status: 'error', error: st.lastError };
    } catch (e) {
      if (e instanceof OfflineError) {
        st.lastError = e.message;
        this.setOnline(false);
        return { status: 'offline' };
      }
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`❌ Synchro[${spec.label}]`, e);
      st.lastError = msg;
      return { status: 'error', error: msg };
    } finally {
      st.syncing = false;
      this.emit();
    }
  }

  /** Un cycle ; null si le serveur a changé entre lecture et écriture. */
  private async cycle<T>(spec: ChannelSpec<T>, vault: string): Promise<SyncOutcome | null> {
    const b = bridge()!;
    const base = (await b.syncBase_get!(vault)) as BaseRecord | null;

    // 1. Version serveur (conditionnelle : rien n'est transféré si inchangée).
    let res: Awaited<ReturnType<NonNullable<typeof b.sync_vaultGet>>>;
    try {
      res = await b.sync_vaultGet!(vault, base?.token ?? null);
    } catch (e) {
      throw new OfflineError(e instanceof Error ? e.message : 'Serveur injoignable');
    }
    let serverPayload: unknown | null;
    let token: string | null;
    if (res.status === 'unchanged') {
      serverPayload = base!.payload;
      token = res.token;
    } else if (res.status === 'missing') {
      serverPayload = null;
      token = null;
    } else {
      serverPayload = res.payload;
      token = res.token;
    }

    // 2. Copie locale, lue APRÈS le réseau : la fenêtre entre lecture et
    //    écriture locale ne contient plus aucune attente réseau.
    if (spec.prepare) await spec.prepare();
    const local = await spec.read();
    const server = serverPayload !== null ? spec.decode(serverPayload) : null;
    const baseValue = base && base.payload !== null && base.payload !== undefined
      ? spec.decode(base.payload) : undefined;

    let merged: T;
    let conflicts: Merge3Conflict[] = [];
    if (server === null) {
      merged = local;                               // coffre à créer : la copie locale en est le contenu
    } else if (baseValue === undefined) {
      merged = spec.bootstrap                       // premier passage de ce poste
        ? spec.bootstrap(local, server)
        : merge3<T>(undefined, local, server, spec.merge).value;
    } else {
      const r = merge3<T>(baseValue, local, server, spec.merge);
      merged = r.value;
      conflicts = r.conflicts;
    }
    if (spec.normalize) merged = spec.normalize(merged);

    // 3. Copie locale ← version fusionnée.
    const pulled = !deepEqual(merged, local);
    if (pulled) await spec.write(merged, local);

    // 4. Modifications locales à transmettre ?
    const readOnly = spec.readOnly?.() ?? false;
    const needPush = !readOnly && (server === null
      ? (spec.createOnServer?.(merged) ?? true)
      : !deepEqual(merged, server));
    let newBase: BaseRecord;
    if (needPush) {
      const payload = await spec.encode(merged, serverPayload);
      let put: Awaited<ReturnType<NonNullable<typeof b.sync_vaultPut>>>;
      try {
        put = await b.sync_vaultPut!(vault, payload, server === null ? null : token);
      } catch (e) {
        throw new OfflineError(e instanceof Error ? e.message : 'Écriture impossible');
      }
      if (put.status === 'conflict') {
        if (pulled) spec.afterApply?.(merged);
        return null;
      }
      newBase = { token: put.token, payload, syncedAt: new Date().toISOString() };
    } else {
      newBase = { token, payload: serverPayload, syncedAt: new Date().toISOString() };
    }
    await b.syncBase_set!(vault, newBase);

    if (pulled) spec.afterApply?.(merged);
    if (conflicts.length) await this.recordConflicts(spec, conflicts);
    return { status: 'ok', pulled, pushed: needPush, conflicts: conflicts.length };
  }

  // ── Interne ──

  private async recordConflicts(spec: ChannelSpec<any>, conflicts: Merge3Conflict[]): Promise<void> {
    // Journal local des valeurs écartées : rien n'est perdu sans trace, la
    // valeur locale reste récupérable (Paramètres → Sauvegardes, ou console).
    try {
      const log = await SiralBridge.getData<Array<Record<string, unknown>>>(CONFLICT_LOG_KEY, []);
      const at = new Date().toISOString();
      const entries = conflicts.map(c => ({ at, canal: spec.label, chemin: c.path, local: c.local, serveur: c.server }));
      await SiralBridge.setData(CONFLICT_LOG_KEY, [...entries, ...(Array.isArray(log) ? log : [])].slice(0, CONFLICT_LOG_MAX));
    } catch { /* journal non bloquant */ }
    this.conflictListener?.(spec.label, conflicts);
  }

  private async loadSyncedAt(spec: ChannelSpec<any>): Promise<void> {
    try {
      const vault = spec.vault();
      if (!vault || !isAvailable()) return;
      const base = (await bridge()!.syncBase_get!(vault)) as BaseRecord | null;
      const st = this.status.get(spec.id);
      if (st && base?.syncedAt && !st.lastSyncedAt) {
        st.lastSyncedAt = base.syncedAt;
        this.emit();
      }
    } catch { /* indicatif */ }
  }

  private setOnline(v: boolean): void {
    if (this.online !== v) {
      this.online = v;
      this.emit();
    }
  }

  private emit(): void {
    const s = this.getStatus();
    for (const fn of this.listeners) {
      try { fn(s); } catch { /* écouteur fautif ignoré */ }
    }
  }

  /** Retour du réseau, retour au premier plan : resynchroniser sans attendre le cycle. */
  private wire(): void {
    if (this.wired || typeof window === 'undefined') return;
    this.wired = true;
    window.addEventListener('online', () => { void this.syncAll(); });
    document.addEventListener('visibilitychange', () => {
      this.refreshSignal();
      if (!document.hidden) void this.syncAll();
    });
  }
}

export const syncEngine = new SyncEngine();
export type { Merge3Conflict };
