// types/siralBridge.d.ts — contrat du pont de données window.siralBridge
// (implémenté par lib/web/bridge.ts, installé en avance par le stub du layout).
import { DocumentEnquete } from './interfaces';

// Interface pour les résultats de synchronisation
export interface SyncResult {
  totalInternal: number;
  totalExternal: number;
  addedToInternal: string[];
  addedToExternal: string[];
  errors: string[];
  externalAccessible: boolean;
}

interface SiralBridgeApi {
  // API de base pour le stockage de données
  getData: <T>(key: string, defaultValue?: T) => Promise<T>;
  setData: <T>(key: string, value: T) => Promise<boolean>;
  clearData: (key: string) => Promise<boolean>;
  getAllKeys: () => Promise<string[]>;

  openFileDialog: (options: any) => Promise<string | null>;
  openExternalFile: (filePath: string) => Promise<boolean>;
  openExternalUrl: (url: string) => Promise<boolean>;

  // API pour la gestion des fichiers de sauvegarde
  saveFile: (folder: string, filename: string, content: string) => Promise<boolean>;
  readFile: (folder: string, filename: string) => Promise<string | null>;
  listFiles: (folder: string) => Promise<string[]>;
  deleteFile: (folder: string, filename: string) => Promise<boolean>;
  saveFileDialog: (defaultName: string, content: string) => Promise<boolean>;

  // APIS POUR DATA.JSON
  copyDataJson: (backupFileName: string) => Promise<boolean>;
  restoreDataJson: (backupFileName: string) => Promise<boolean>;
  getDataJsonInfo: () => Promise<{
    size: number;
    lastModified: string;
    path: string;
  } | null>;
  compareWithDataJson: (backupFileName: string) => Promise<{
    dataJsonExists: boolean;
    backupExists: boolean;
    dataJsonSize: number;
    backupSize: number;
    sizeDifference: number;
  } | null>;
  listDataJsonBackups: () => Promise<string[]>;
  getBackupStats: () => Promise<{
    dataJsonExists: boolean;
    dataJsonSize: number;
    dataJsonLastModified: string | null;
    totalBackups: number;
    dataJsonBackups: number;
    selectiveBackups: number;
    totalBackupSize: number;
  } | null>;
  cleanOldBackups: (keepCount?: number) => Promise<{
    success: boolean;
    removed?: number;
    error?: string;
  }>;

  // API POUR DOCUMENTS AVEC CATÉGORIES
  saveDocuments: (
    enqueteNumero: string,
    files: Array<{name: string, arrayBuffer: ArrayBuffer}>,
    category: string
  ) => Promise<DocumentEnquete[]>;

  /** Dépose un document sous un chemin relatif COMPLET (sous-pochettes permises)
   *  — versements d'arborescences et copies markdown MD/. Retourne le chemin nettoyé. */
  depositDocument: (
    enqueteNumero: string,
    rel: string,
    bytes: ArrayBuffer,
    category?: string,
    originalName?: string
  ) => Promise<string>;

  // API POUR GESTION EXTERNE AVEC SUPPORT USESUBFOLDER
  copyToExternalPath: (
    enqueteNumero: string,
    externalPath: string,
    files: DocumentEnquete[],
    category: string,
    useSubfolder?: boolean
  ) => Promise<boolean>;

  validatePath: (pathToValidate: string) => Promise<boolean>;
  selectFolder: () => Promise<string | null>;

  // API POUR SYNCHRONISATION DES DONNÉES (DataSyncManager)
  // Note : toujours appelées avec optional chaining (?.).
  dataSync_checkAccess?: () => Promise<boolean>;
  dataSync_pull?: () => Promise<{ data: import('./dataSyncTypes').SyncData; metadata: import('./dataSyncTypes').SyncMetadata } | null>;
  dataSync_push?: (data: import('./dataSyncTypes').SyncData, metadata: import('./dataSyncTypes').SyncMetadata) => Promise<boolean>;

  // MOTEUR DE SYNCHRONISATION (utils/dataSync/engine) — coffres à jeton de
  // version explicite et base de synchronisation locale.
  /** Lecture conditionnelle d'un coffre. `known` : jeton détenu (→ 'unchanged'). Lève si injoignable/illisible. */
  sync_vaultGet?: (name: string, known: string | null) => Promise<
    | { status: 'ok'; payload: unknown; token: string | null }
    | { status: 'unchanged'; token: string }
    | { status: 'missing' }
  >;
  /** Écriture conditionnelle : `expected` = jeton de la version de référence, null = le coffre ne doit pas exister. */
  sync_vaultPut?: (name: string, payload: unknown, expected: string | null, meta?: { savedAt?: string; savedBy?: string }) => Promise<
    { status: 'ok'; token: string | null } | { status: 'conflict'; token: string | null }
  >;
  syncBase_get?: (name: string) => Promise<unknown | null>;
  syncBase_set?: (name: string, value: unknown) => Promise<boolean>;
  syncBase_del?: (name: string) => Promise<boolean>;

  // Fichiers globaux partagés (tag-data.json, audience-data.json)
  globalSync_pullTags?: () => Promise<import('./globalSyncTypes').TagSyncFile | null>;
  globalSync_pushTags?: (payload: import('./globalSyncTypes').TagSyncFile) => Promise<boolean>;
  globalSync_pullAudience?: () => Promise<import('./globalSyncTypes').AudienceSyncFile | null>;
  globalSync_pushAudience?: (payload: import('./globalSyncTypes').AudienceSyncFile) => Promise<boolean>;
  globalSync_pullAlerts?: () => Promise<import('./globalSyncTypes').AlertSyncFile | null>;
  globalSync_pushAlerts?: (payload: import('./globalSyncTypes').AlertSyncFile) => Promise<boolean>;
  globalSync_pullDeletedIds?: () => Promise<import('./globalSyncTypes').DeletedIdsSyncFile | null>;
  globalSync_pushDeletedIds?: (payload: import('./globalSyncTypes').DeletedIdsSyncFile) => Promise<boolean>;
  /** Texte d'une pièce déjà extrait par le service attaché (océrisation
   *  comprise), déchiffré ici. `null` : à extraire localement, comme avant. */
  docTexte_serveur?: (enquete: string, cheminRelatif: string) => Promise<string | null>;
  /** Résultat du chantier de recoupements produit par le service attaché.
   *  Lecture seule : l'application ne calcule ni n'écrit plus de signaux. */
  globalSync_pullRecoupements?: () => Promise<import('./recoupementTypes').RecoupementsSyncFile | null>;
  globalSync_pullCartographie?: () => Promise<import('./globalSyncTypes').CartographieOverlaySyncFile | null>;
  globalSync_pushCartographie?: (payload: import('./globalSyncTypes').CartographieOverlaySyncFile) => Promise<boolean>;
  globalSync_pullCartographieConfig?: () => Promise<import('./globalSyncTypes').CartographieConfigSyncFile | null>;
  globalSync_pushCartographieConfig?: (payload: import('./globalSyncTypes').CartographieConfigSyncFile) => Promise<boolean>;
  globalSync_pullAIRConfig?: () => Promise<import('./globalSyncTypes').AIRConfigSyncFile | null>;
  globalSync_pushAIRConfig?: (payload: import('./globalSyncTypes').AIRConfigSyncFile) => Promise<boolean>;
  /** Registre partagé du module Entraide. Lève une erreur si le serveur est injoignable
   *  (distinct de null = coffre encore inexistant) : jamais d'écrasement sur une lecture ratée. */
  globalSync_pullEntraide?: () => Promise<import('./entraideTypes').EntraideSyncFile | null>;
  globalSync_pushEntraide?: (payload: import('./entraideTypes').EntraideSyncFile) => Promise<boolean>;
  globalSync_pullCartographieContributions?: () => Promise<import('./globalSyncTypes').CartographieContributionsSyncFile | null>;
  globalSync_pushCartographieContributions?: (payload: import('./globalSyncTypes').CartographieContributionsSyncFile) => Promise<boolean>;
  globalSync_readLegacyAppData?: () => Promise<any | null>;
  globalSync_pullUserPreferences?: (username: string) => Promise<import('./globalSyncTypes').UserPreferencesFile | null>;
  globalSync_pushUserPreferences?: (username: string, payload: import('./globalSyncTypes').UserPreferencesFile) => Promise<boolean>;
  globalSync_pullContentieuxAlerts?: (contentieuxId: string) => Promise<import('./globalSyncTypes').ContentieuxAlertsSyncFile | null>;
  globalSync_pushContentieuxAlerts?: (contentieuxId: string, payload: import('./globalSyncTypes').ContentieuxAlertsSyncFile) => Promise<boolean>;
  /** Liste les fichiers backup admin (admin/backups/) avec parsing du nom. */
  dataSync_listAdminBackups?: () => Promise<Array<{ filename: string; kind: 'user-preferences' | 'contentieux-alerts' | 'tag-data' | 'audience-data' | 'alerts-data' | 'deleted-ids'; identifier: string | null; rawTimestamp: string }>>;
  /** Restaure un backup admin vers son emplacement d'origine. Backup automatique de l'état courant avant écrasement. */
  dataSync_restoreAdminBackup?: (filename: string) => Promise<boolean>;
  /** Copie le fichier sync serveur actuel vers un fichier backup avec le nom fourni (ou écrase l'unique backup si aucun nom). */
  dataSync_backupServer?: (filename?: string) => Promise<boolean>;
  /** Supprime un fichier backup du dossier serveur. */
  dataSync_deleteServerBackup?: (filename: string) => Promise<boolean>;
  /** Lit un fichier backup serveur (.json) et retourne son contenu parsé. */
  dataSync_readServerBackup?: (filename: string) => Promise<{ data: import('./dataSyncTypes').SyncData; metadata: import('./dataSyncTypes').SyncMetadata } | null>;
  /** Liste les fichiers backup présents dans le dossier serveur (app-data-backup-*.json). */
  dataSync_listServerBackups?: () => Promise<string[]>;
  /** Liste les backups d'un contentieux ({id}-backup-*.json), du plus récent au plus ancien. */
  dataSync_listContentieuxBackups?: (contentieuxId: string) => Promise<string[]>;
  /** Lit un backup d'un contentieux (.json) et retourne son contenu parsé { data, metadata }. */
  dataSync_readContentieuxBackup?: (contentieuxId: string, filename: string) => Promise<{ data: import('./dataSyncTypes').SyncData; metadata: import('./dataSyncTypes').SyncMetadata | null } | null>;
  getCurrentUser?: () => Promise<{ displayName: string; computerName: string }>;

  // Snapshot complet personnel (mode web) : sauvegarde ponctuelle de tout le
  // local chiffré dans le coffre serveur snapshot-<user> (versionné auto).
  /** Pousse un snapshot complet chiffré sur le serveur (archive auto le précédent). */
  fullSnapshot_push?: (payload: unknown) => Promise<boolean>;
  /** Métadonnées du snapshot courant (existence + date), sans déchiffrer. */
  fullSnapshot_info?: () => Promise<{ exists: boolean; savedAt?: string | null; savedBy?: string | null }>;
  /** Liste les versions archivées du snapshot personnel (plus récent en premier). */
  fullSnapshot_listVersions?: () => Promise<string[]>;
  /** Lit le snapshot courant (déchiffré) ou null si absent/injoignable. */
  fullSnapshot_readCurrent?: () => Promise<unknown | null>;
  /** Lit une version archivée du snapshot personnel (déchiffrée). */
  fullSnapshot_readVersion?: (filename: string) => Promise<unknown | null>;

  // Synchronisation module instruction (sauvegarde réseau privée par utilisateur).
  // basePath = dossier réseau choisi par l'utilisateur dans les paramètres.
  /** Vérifie que le dossier réseau instruction est accessible. */
  instructionSync_check?: (basePath: string) => Promise<boolean>;
  /** Lit le fichier <user>-instructions.json du dossier réseau. */
  instructionSync_pull?: (basePath: string, username: string) => Promise<import('./instructionSyncTypes').InstructionSyncFile | null>;
  /** Écrit le fichier <user>-instructions.json (backup automatique avant écrasement). */
  instructionSync_push?: (basePath: string, username: string, payload: import('./instructionSyncTypes').InstructionSyncFile) => Promise<boolean>;
  /** Liste les backups instruction de l'utilisateur, du plus récent au plus ancien. */
  instructionSync_listBackups?: (basePath: string, username: string) => Promise<string[]>;
  /** Lit un backup instruction et retourne son contenu parsé. */
  instructionSync_readBackup?: (basePath: string, username: string, filename: string) => Promise<import('./instructionSyncTypes').InstructionSyncFile | null>;
  /** Liste les usernames ayant un fichier d'instruction sur le dossier réseau (découverte des invitations de partage). */
  instructionSync_listUsers?: (basePath: string) => Promise<string[]>;

  // Synchronisation module AIR (sauvegarde réseau privée par utilisateur, partage réciproque).
  // basePath = dossier réseau historique ; ignoré en mode web (coffre serveur `air-<user>`).
  /** Vérifie que le dossier réseau / serveur AIR est accessible. */
  airSync_check?: (basePath: string) => Promise<boolean>;
  /** Lit le fichier <user>-air.json du dossier réseau (ou le coffre `air-<user>`). */
  airSync_pull?: (basePath: string, username: string) => Promise<import('./airSyncTypes').AIRSyncFile | null>;
  /** Écrit le fichier <user>-air.json (backup automatique avant écrasement). */
  airSync_push?: (basePath: string, username: string, payload: import('./airSyncTypes').AIRSyncFile) => Promise<boolean>;
  /** Liste les backups AIR de l'utilisateur, du plus récent au plus ancien. */
  airSync_listBackups?: (basePath: string, username: string) => Promise<string[]>;
  /** Lit un backup AIR et retourne son contenu parsé. */
  airSync_readBackup?: (basePath: string, username: string, filename: string) => Promise<import('./airSyncTypes').AIRSyncFile | null>;
  /** Liste les usernames ayant un fichier AIR sur le dossier réseau (découverte des invitations de partage). */
  airSync_listUsers?: (basePath: string) => Promise<string[]>;

  // Heartbeat
  writeHeartbeat?: (username: string, heartbeat: any) => Promise<boolean>;
  removeHeartbeat?: (username: string) => Promise<boolean>;
  readAllHeartbeats?: () => Promise<any[]>;

  // Événements partagés
  writeSharedEvent?: (event: any) => Promise<boolean>;
  cleanupSharedEvents?: (ttlMs: number) => Promise<boolean>;
  startEventsWatcher?: () => Promise<boolean>;
  onSharedEvent?: (callback: (event: any) => void) => void;

  // Journal d'audit
  appendAuditLog?: (entry: any, maxEntries: number) => Promise<boolean>;
  readAuditLog?: () => Promise<any[]>;

  // MISE À JOUR DE L'APPLICATION
  checkAppUpdate?: (forceRefresh?: boolean) => Promise<{
    hasUpdate: boolean;
    commits: number;
    error?: string;
    localSha?: string | null;
    remoteSha?: string | null;
    approvedSha?: string | null;
    approvedBy?: string | null;
    approvedAt?: string | null;
  }>;
  applyAppUpdate?: () => Promise<{ success: boolean; error?: string; needsInstall?: boolean; needsRebuild?: boolean }>;
  getUpdateChangelog?: (localSha: string, remoteSha: string) => Promise<{
    success: boolean;
    error?: string;
    commits: Array<{ sha: string; message: string; author: string; date: string | null; url: string | null }>;
  }>;
  // NOUVELLES API POUR SYNCHRONISATION
  syncDocuments: (
    enqueteNumero: string,
    externalPath: string,
    useSubfolder?: boolean
  ) => Promise<SyncResult>;

  // API DOCUMENTS EXISTANTES
  deleteFromExternalPath: (
    externalPath: string,
    enqueteNumero: string,
    cheminRelatif: string
  ) => Promise<boolean>;

  deleteDocument: (
    enqueteNumero: string,
    cheminRelatif: string,
    externalPath?: string | null,
    useSubfolder?: boolean
  ) => Promise<boolean>;

  openDocument: (enqueteNumero: string, cheminRelatif: string) => Promise<boolean>;
  documentExists: (enqueteNumero: string, cheminRelatif: string) => Promise<boolean>;
  getDocumentSize: (enqueteNumero: string, cheminRelatif: string) => Promise<number>;

  /** Index serveur des documents d'un dossier (chemins + tailles chiffrées) —
   *  base de la déduplication/reprise des versements d'arborescences et de la
   *  zone DML du module instruction. */
  listServerDocuments: (enqueteNumero: string) => Promise<Array<{
    rel: string; size: number; savedAt: string; category?: string; originalName?: string; sha?: string;
  }>>;

  /** Déplace/renomme une pièce sur le serveur (explorateur) — l'original
   *  chiffré est renommé sur place, le jumeau markdown suit. Rend le chemin
   *  final (segments nettoyés). Refuse d'écraser une pièce existante. */
  moveDocument: (enqueteNumero: string, from: string, to: string) => Promise<string>;

  /** Le dossier a changé de numéro : ses pièces suivent sous la nouvelle clé
   *  serveur. Jamais d'écrasement (homonymes rendus dans `conflits`). */
  rekeyDocuments: (fromNumero: string, toNumero: string) => Promise<{ deplacees: number; conflits: string[] }>;

  /** Transfère une pièce vers un AUTRE dossier (pièce mal classée) — même
   *  chemin dans le dossier cible, jumeau markdown compris. Refuse d'écraser.
   *  Rend l'entrée d'index de la pièce déplacée. */
  transferDocument: (fromNumero: string, rel: string, toNumero: string) => Promise<{
    rel: string; size: number; savedAt: string; originalName?: string;
  }>;

  // Documents : octets déchiffrés (base64) et texte extrait d'un PDF —
  // utilisés par la recherche dans les documents et les aperçus.
  readDocumentData: (enqueteNumero: string, cheminRelatif: string) => Promise<string | null>;
  readDocumentText: (enqueteNumero: string, cheminRelatif: string) => Promise<string>;
}

declare global {
  interface Window {
    siralBridge: SiralBridgeApi;
  }
}

export {};
