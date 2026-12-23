/**
 * SIRAL — stockage serveur.
 *
 * Toutes les données métier arrivent CHIFFRÉES côté client (E2EE) : le serveur
 * ne manipule que des enveloppes opaques. Ce module fournit :
 *  - un répertoire de données configurable (SIRAL_DATA_DIR, défaut ./srv-data)
 *  - des écritures atomiques (tmp + rename) sérialisées par fichier
 *  - le versionnage immuable des coffres : chaque PUT archive la version
 *    précédente dans .versions/<nom>/ (jamais d'écrasement d'historique)
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

const DATA_DIR = process.env.SIRAL_DATA_DIR || path.join(process.cwd(), 'srv-data')

// ── Cloisonnement par tribunal (TJ) ──
// Chaque TJ dispose de son propre espace de données (coffres, documents,
// événements, présence, kdf…). Le TJ « default » (historique — TJ d'origine)
// reste sur les chemins legacy pour ne toucher à AUCUNE donnée existante ;
// les autres TJ vivent sous tj/<id>/.
export const DEFAULT_TJ_ID = 'default'

const TJ_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
export function isSafeTjId(id: string): boolean {
  return TJ_ID_RE.test(id) && !id.includes('..')
}

/** Chemin d'un fichier/dossier dans l'espace du TJ donné. */
export function tjDataDir(tj: string, ...segments: string[]): string {
  if (!isSafeTjId(tj)) throw new Error('Identifiant de TJ invalide')
  return tj === DEFAULT_TJ_ID ? dataDir(...segments) : dataDir('tj', tj, ...segments)
}

/** Nom de fichier relatif (journaux) dans l'espace du TJ donné. */
export function tjFile(tj: string, name: string): string {
  if (!isSafeTjId(tj)) throw new Error('Identifiant de TJ invalide')
  return tj === DEFAULT_TJ_ID ? name : path.join('tj', tj, name)
}

// Rétention des versions : tout < 48 h, puis 1/jour sur 30 j, puis 1/semaine sur 1 an.
const RETENTION_FULL_MS = 48 * 3600 * 1000
const RETENTION_DAILY_MS = 30 * 24 * 3600 * 1000
const RETENTION_WEEKLY_MS = 365 * 24 * 3600 * 1000

export function dataDir(...segments: string[]): string {
  const p = path.join(DATA_DIR, ...segments)
  return p
}

export function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

// ── Sérialisation des écritures par fichier (évite les courses) ──
const locks = new Map<string, Promise<unknown>>()
export async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) || Promise.resolve()
  let release: () => void
  const gate = new Promise<void>((r) => { release = r })
  // On stocke `gate` (et non `prev.then(() => gate)`) pour que le test
  // `locks.get(key) === gate` du finally réussisse et purge la Map une fois
  // le dernier verrou relâché — sinon une entrée résolue fuit par clé.
  locks.set(key, gate)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release!()
    if (locks.get(key) === gate) locks.delete(key)
  }
}

export function atomicWrite(filePath: string, content: string | Buffer) {
  ensureDir(path.dirname(filePath))
  const tmp = filePath + '.tmp-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, filePath)
}

export function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback
    const raw = fs.readFileSync(filePath, 'utf8')
    if (!raw.trim()) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function writeJson(filePath: string, value: unknown) {
  atomicWrite(filePath, JSON.stringify(value, null, 2))
}

// ── Validation des noms (anti path-traversal) ──
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,120}$/
export function isSafeName(name: string): boolean {
  return NAME_RE.test(name) && !name.includes('..')
}

// Segments de chemins de documents : les fichiers viennent de Windows
// (espaces, accents, parenthèses…) et les enquêtes migrées de l'app bureau
// les référencent tels quels — on accepte donc tout caractère imprimable,
// en gardant l'anti-traversal strict (pas de '..', pas de segment caché :
// `.index.json` vit dans le même dossier).
const DOC_SEGMENT_RE = /^(?!\.)[^\\/\x00-\x1f]{1,160}$/
export function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.length > 600) return false
  if (rel.includes('..') || rel.includes('\\') || path.isAbsolute(rel)) return false
  return rel.split('/').every((seg) => DOC_SEGMENT_RE.test(seg))
}

// ════════════════════════════════════════════════════════════════════════
// COFFRES (vaults) — enveloppes chiffrées versionnées
// ════════════════════════════════════════════════════════════════════════

export interface VaultEnvelope {
  v: number
  encrypted: boolean
  iv?: string
  ct?: string
  // métadonnées en clair, non sensibles, utiles à la synchro
  savedAt?: string
  savedBy?: string
  receivedAt?: string
  [k: string]: unknown
}

function vaultPath(tj: string, name: string) { return tjDataDir(tj, 'vaults', name + '.json') }
function versionsDir(tj: string, name: string) { return tjDataDir(tj, 'vaults', '.versions', name) }

export function readVault(tj: string, name: string): VaultEnvelope | null {
  if (!isSafeName(name)) throw new Error('Nom de coffre invalide')
  return readJson<VaultEnvelope | null>(vaultPath(tj, name), null)
}

/** Élagage de l'historique : conserve tout < 48 h, 1/jour 30 j, 1/sem 1 an. */
function pruneVersions(tj: string, name: string) {
  const dir = versionsDir(tj, name)
  if (!fs.existsSync(dir)) return
  const now = Date.now()
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      // nom = "<ISO avec _ pour :>~<user>.json" ; un timestamp illisible vaut
      // « maintenant » : on CONSERVE dans le doute, jamais de purge aveugle
      const stamp = f.split('~')[0].replace(/_/g, ':')
      const parsed = Date.parse(stamp)
      return { f, ts: Number.isFinite(parsed) && parsed > 0 ? parsed : now }
    })
    .sort((a, b) => b.ts - a.ts)
  const keep = new Set<string>()
  const dayKept = new Set<string>()
  const weekKept = new Set<string>()
  for (const { f, ts } of files) {
    const age = now - ts
    if (age < RETENTION_FULL_MS) { keep.add(f); continue }
    if (age < RETENTION_DAILY_MS) {
      const day = new Date(ts).toISOString().slice(0, 10)
      if (!dayKept.has(day)) { dayKept.add(day); keep.add(f) }
      continue
    }
    if (age < RETENTION_WEEKLY_MS) {
      const d = new Date(ts)
      const week = `${d.getUTCFullYear()}-w${Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / (7 * 24 * 3600 * 1000))}`
      if (!weekKept.has(week)) { weekKept.add(week); keep.add(f) }
    }
  }
  for (const { f } of files) {
    if (!keep.has(f)) { try { fs.unlinkSync(path.join(dir, f)) } catch {} }
  }
}

/**
 * Jeton de version d'un coffre : l'IV de son enveloppe, tiré au hasard à
 * chaque chiffrement — deux écritures n'ont donc jamais le même jeton, quel
 * que soit l'écrivain (application, attaché), sans compteur à tenir.
 */
export function vaultToken(envelope: VaultEnvelope | null): string | null {
  if (!envelope) return null
  return envelope.iv || envelope.receivedAt || null
}

// Écouteurs des changements de coffres faits par ce serveur (signal « coffre
// modifié », cf. vaultSignals.ts). Partagés via globalThis : un même jeu
// d'écouteurs quel que soit le module qui écrit.
type VaultChangeHook = (tj: string, name: string, token: string | null) => void
const vaultChangeHooks: Set<VaultChangeHook> =
  ((globalThis as { __siralVaultChangeHooks?: Set<VaultChangeHook> }).__siralVaultChangeHooks ??= new Set())

export function onVaultChange(fn: VaultChangeHook): () => void {
  vaultChangeHooks.add(fn)
  return () => { vaultChangeHooks.delete(fn) }
}

function vaultChanged(tj: string, name: string, token: string | null) {
  for (const fn of vaultChangeHooks) {
    try { fn(tj, name, token) } catch { /* écouteur non bloquant */ }
  }
}

/** Écriture refusée : le coffre a changé depuis la version sur laquelle le client s'appuie. */
export class VaultConflictError extends Error {
  constructor(public readonly current: string | null) {
    super('Le coffre a changé depuis votre dernière lecture')
  }
}

/**
 * Écrit la nouvelle version d'un coffre. L'ancienne version courante est
 * archivée AVANT toute écriture — l'historique ne peut jamais être écrasé.
 *
 * `expected` (écriture conditionnelle) : jeton de la version sur laquelle
 * l'écrivain s'appuie ; `null` = le coffre ne doit pas encore exister. Si le
 * coffre a changé entre-temps, rien n'est écrit (VaultConflictError) : le
 * serveur reste l'arbitre, l'écrivain relit et refusionne. Sans `expected`,
 * écriture inconditionnelle (anciens clients).
 */
export async function writeVault(
  tj: string, name: string, envelope: VaultEnvelope, savedBy: string,
  opts?: { expected?: string | null },
): Promise<{ version: string, token: string | null }> {
  if (!isSafeName(name)) throw new Error('Nom de coffre invalide')
  return withFileLock(`vault:${tj}:${name}`, async () => {
    const current = readVault(tj, name)
    if (opts && opts.expected !== undefined && vaultToken(current) !== opts.expected) {
      throw new VaultConflictError(vaultToken(current))
    }
    const stamp = new Date().toISOString().replace(/:/g, '_')
    if (current) {
      const vdir = versionsDir(tj, name)
      ensureDir(vdir)
      const archName = `${stamp}~${crypto.randomBytes(4).toString('hex')}~${(current.savedBy || 'inconnu').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`
      atomicWrite(path.join(vdir, archName), JSON.stringify(current))
      pruneVersions(tj, name)
    }
    const toStore: VaultEnvelope = { ...envelope, receivedAt: new Date().toISOString(), savedBy }
    writeJson(vaultPath(tj, name), toStore)
    vaultChanged(tj, name, vaultToken(toStore))
    return { version: stamp, token: vaultToken(toStore) }
  })
}

export function listVaultVersions(tj: string, name: string): Array<{ filename: string, mtime: string, size: number }> {
  if (!isSafeName(name)) throw new Error('Nom de coffre invalide')
  const dir = versionsDir(tj, name)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f))
      return { filename: f, mtime: st.mtime.toISOString(), size: st.size }
    })
    .sort((a, b) => (a.filename < b.filename ? 1 : -1))
}

export function readVaultVersion(tj: string, name: string, filename: string): VaultEnvelope | null {
  if (!isSafeName(name) || !/^[\w.~-]+\.json$/.test(filename) || filename.includes('..')) {
    throw new Error('Nom invalide')
  }
  return readJson<VaultEnvelope | null>(path.join(versionsDir(tj, name), filename), null)
}

/**
 * Supprime la version courante d'un coffre (révocation d'un trousseau ou
 * d'une invitation). L'historique `.versions/` est conservé : la suppression
 * est elle-même archivée, rien n'est perdu définitivement.
 */
export async function deleteVault(tj: string, name: string): Promise<boolean> {
  if (!isSafeName(name)) throw new Error('Nom de coffre invalide')
  return withFileLock(`vault:${tj}:${name}`, async () => {
    const current = readVault(tj, name)
    if (!current) return false
    const vdir = versionsDir(tj, name)
    ensureDir(vdir)
    const stamp = new Date().toISOString().replace(/:/g, '_')
    const archName = `${stamp}~${crypto.randomBytes(4).toString('hex')}~${(current.savedBy || 'inconnu').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`
    atomicWrite(path.join(vdir, archName), JSON.stringify(current))
    fs.unlinkSync(vaultPath(tj, name))
    vaultChanged(tj, name, null)
    return true
  })
}

export function listVaults(tj: string): string[] {
  const dir = tjDataDir(tj, 'vaults')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
}

// ════════════════════════════════════════════════════════════════════════
// DOCUMENTS — fichiers binaires chiffrés, par enquête
// ════════════════════════════════════════════════════════════════════════

export function docPath(tj: string, enquete: string, rel: string): string {
  if (!isSafeName(enquete) || !isSafeRelPath(rel)) throw new Error('Chemin de document invalide')
  return tjDataDir(tj, 'docs', enquete, rel + '.enc')
}

export function docMetaPath(tj: string, enquete: string): string {
  if (!isSafeName(enquete)) throw new Error('Nom invalide')
  return tjDataDir(tj, 'docs', enquete, '.index.json')
}

// `sha` : empreinte sha256 (hex) du contenu EN CLAIR, calculée côté client
// avant chiffrement — le blob chiffré ne peut pas servir d'empreinte (IV
// aléatoire : le même fichier versé deux fois donne deux blobs différents).
// Base du dédoublonnage STRICT (contenu identique octet à octet, jamais de
// rapprochement flou) : signalement au versement, pièces comptées une seule
// fois dans les chantiers d'analyse. Absente sur le stock ancien — l'attaché
// la complète en tâche de fond (il détient les clés).
export interface DocMeta { rel: string, size: number, savedAt: string, savedBy: string, category?: string, originalName?: string, sha?: string }

export async function saveDoc(tj: string, enquete: string, rel: string, content: Buffer, meta: Omit<DocMeta, 'rel' | 'size' | 'savedAt'>): Promise<DocMeta> {
  const p = docPath(tj, enquete, rel)
  return withFileLock(`docs:${tj}:${enquete}`, async () => {
    atomicWrite(p, content)
    const index = readJson<DocMeta[]>(docMetaPath(tj, enquete), [])
    const entry: DocMeta = { rel, size: content.length, savedAt: new Date().toISOString(), ...meta }
    const next = index.filter((d) => d.rel !== rel).concat(entry)
    writeJson(docMetaPath(tj, enquete), next)
    return entry
  })
}

export function readDoc(tj: string, enquete: string, rel: string): Buffer | null {
  const p = docPath(tj, enquete, rel)
  return fs.existsSync(p) ? fs.readFileSync(p) : null
}

/**
 * Déplace / renomme une pièce SANS toucher à son contenu (l'original chiffré
 * est renommé sur place, jamais réécrit) : chemin et catégorie (= premier
 * segment du chemin) changent, tout le reste de l'entrée d'index (empreinte
 * sha comprise) est conservé. Le jumeau markdown `MD/<chemin>.md` suit, s'il
 * existe et que sa place est libre. Refuse d'écraser une pièce existante.
 */
export async function moveDoc(tj: string, enquete: string, from: string, to: string): Promise<DocMeta> {
  const src = docPath(tj, enquete, from)
  const dst = docPath(tj, enquete, to) // valide aussi `to` (anti-traversal)
  return withFileLock(`docs:${tj}:${enquete}`, async () => {
    if (from === to) throw new Error('Chemin inchangé')
    if (!fs.existsSync(src)) throw new Error('Pièce introuvable')
    if (fs.existsSync(dst)) throw new Error('Une pièce existe déjà sous ce chemin')
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.renameSync(src, dst)
    const index = readJson<DocMeta[]>(docMetaPath(tj, enquete), [])
    const entry = index.find((d) => d.rel === from)
    const moved: DocMeta = {
      ...(entry || { size: fs.statSync(dst).size, savedAt: new Date().toISOString(), savedBy: '' }),
      rel: to,
      category: to.split('/')[0],
    }
    let next = index.filter((d) => d.rel !== from && d.rel !== to).concat(moved)
    // jumeau markdown : même déplacement, même règle (jamais d'écrasement)
    const mdFrom = 'MD/' + from.replace(/\.[^./]+$/, '') + '.md'
    const mdTo = 'MD/' + to.replace(/\.[^./]+$/, '') + '.md'
    try {
      const mdSrc = docPath(tj, enquete, mdFrom)
      const mdDst = docPath(tj, enquete, mdTo)
      if (mdFrom !== mdTo && fs.existsSync(mdSrc) && !fs.existsSync(mdDst)) {
        fs.mkdirSync(path.dirname(mdDst), { recursive: true })
        fs.renameSync(mdSrc, mdDst)
        next = next.map((d) => (d.rel === mdFrom ? { ...d, rel: mdTo } : d))
      }
    } catch { /* le jumeau est un confort : l'original a bougé, c'est l'essentiel */ }
    writeJson(docMetaPath(tj, enquete), next)
    // pochette d'origine devenue vide : ménage silencieux (jamais la racine)
    try {
      let dir = path.dirname(src)
      const racine = tjDataDir(tj, 'docs', enquete)
      while (dir !== racine && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir)
        dir = path.dirname(dir)
      }
    } catch { /* best-effort */ }
    return moved
  })
}

/**
 * Transfère une pièce d'un dossier à un AUTRE (pièce versée au mauvais
 * endroit). Comme moveDoc, le contenu chiffré n'est jamais réécrit — toutes
 * les pièces d'un TJ sont chiffrées avec la même clé, l'original est déplacé
 * tel quel. L'entrée d'index (empreinte, date de dépôt, auteur) suit, le
 * jumeau markdown aussi. Refuse d'écraser une pièce du dossier cible.
 * Verrous pris dans un ordre stable : deux transferts croisés ne s'attendent
 * pas mutuellement.
 */
export async function transferDoc(tj: string, fromEnquete: string, rel: string, toEnquete: string, toRel: string = rel): Promise<DocMeta> {
  if (fromEnquete === toEnquete) throw new Error('Dossier cible identique au dossier d\'origine')
  const src = docPath(tj, fromEnquete, rel)
  const dst = docPath(tj, toEnquete, toRel)
  const [a, b] = [fromEnquete, toEnquete].sort()
  return withFileLock(`docs:${tj}:${a}`, () => withFileLock(`docs:${tj}:${b}`, async () => {
    if (!fs.existsSync(src)) throw new Error('Pièce introuvable')
    if (fs.existsSync(dst)) throw new Error('Une pièce existe déjà sous ce chemin dans le dossier cible')
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.renameSync(src, dst)
    const indexSrc = readJson<DocMeta[]>(docMetaPath(tj, fromEnquete), [])
    const indexDst = readJson<DocMeta[]>(docMetaPath(tj, toEnquete), [])
    const entry = indexSrc.find((d) => d.rel === rel)
    const moved: DocMeta = {
      ...(entry || { size: fs.statSync(dst).size, savedAt: new Date().toISOString(), savedBy: '' }),
      rel: toRel,
      category: toRel.split('/')[0],
    }
    let nextSrc = indexSrc.filter((d) => d.rel !== rel)
    let nextDst = indexDst.filter((d) => d.rel !== toRel).concat(moved)
    // jumeau markdown : même transfert, même règle (jamais d'écrasement)
    const mdFrom = 'MD/' + rel.replace(/\.[^./]+$/, '') + '.md'
    const mdTo = 'MD/' + toRel.replace(/\.[^./]+$/, '') + '.md'
    try {
      const mdSrc = docPath(tj, fromEnquete, mdFrom)
      const mdDst = docPath(tj, toEnquete, mdTo)
      if (fs.existsSync(mdSrc) && !fs.existsSync(mdDst)) {
        fs.mkdirSync(path.dirname(mdDst), { recursive: true })
        fs.renameSync(mdSrc, mdDst)
        const md = nextSrc.find((d) => d.rel === mdFrom)
        nextSrc = nextSrc.filter((d) => d.rel !== mdFrom)
        if (md) nextDst = nextDst.filter((d) => d.rel !== mdTo).concat({ ...md, rel: mdTo })
      }
    } catch { /* le jumeau est un confort : l'original a bougé, c'est l'essentiel */ }
    writeJson(docMetaPath(tj, fromEnquete), nextSrc)
    writeJson(docMetaPath(tj, toEnquete), nextDst)
    // pochette d'origine devenue vide : ménage silencieux (jamais la racine)
    try {
      let dir = path.dirname(src)
      const racine = tjDataDir(tj, 'docs', fromEnquete)
      while (dir !== racine && fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir)
        dir = path.dirname(dir)
      }
    } catch { /* best-effort */ }
    return moved
  }))
}

/**
 * Le NUMÉRO du dossier est la clé de rangement de ses pièces (serverKey côté
 * client). Quand le magistrat renomme le dossier, les pièces doivent suivre —
 * sinon la fiche les liste toujours mais le serveur répond « introuvable »
 * sous la nouvelle clé, alors qu'elles dorment intactes sous l'ancienne.
 * Clé cible vierge : le répertoire est renommé d'un bloc. Clé cible déjà
 * occupée : fusion pièce par pièce, JAMAIS d'écrasement — une pièce homonyme
 * reste sous l'ancienne clé et est rendue dans `conflits`. Contenu chiffré
 * jamais réécrit. Verrous dans un ordre stable (cf. transferDoc).
 */
export async function rekeyDocs(tj: string, fromEnquete: string, toEnquete: string): Promise<{ deplacees: number, conflits: string[] }> {
  if (!isSafeName(fromEnquete) || !isSafeName(toEnquete)) throw new Error('Nom invalide')
  if (fromEnquete === toEnquete) return { deplacees: 0, conflits: [] }
  const srcDir = tjDataDir(tj, 'docs', fromEnquete)
  const dstDir = tjDataDir(tj, 'docs', toEnquete)
  const [a, b] = [fromEnquete, toEnquete].sort()
  return withFileLock(`docs:${tj}:${a}`, () => withFileLock(`docs:${tj}:${b}`, async () => {
    if (!fs.existsSync(srcDir)) return { deplacees: 0, conflits: [] }
    const indexSrc = readJson<DocMeta[]>(docMetaPath(tj, fromEnquete), [])
    if (!fs.existsSync(dstDir)) {
      ensureDir(path.dirname(dstDir))
      fs.renameSync(srcDir, dstDir)
      return { deplacees: indexSrc.length, conflits: [] }
    }
    const indexDst = readJson<DocMeta[]>(docMetaPath(tj, toEnquete), [])
    const restants: DocMeta[] = []
    const conflits: string[] = []
    let deplacees = 0
    for (const d of indexSrc) {
      const src = docPath(tj, fromEnquete, d.rel)
      const dst = docPath(tj, toEnquete, d.rel)
      if (!fs.existsSync(src)) continue // entrée d'index sans blob : rien à déplacer
      if (fs.existsSync(dst)) { restants.push(d); conflits.push(d.rel); continue }
      ensureDir(path.dirname(dst))
      fs.renameSync(src, dst)
      indexDst.push(d)
      deplacees++
    }
    writeJson(docMetaPath(tj, toEnquete), indexDst)
    writeJson(docMetaPath(tj, fromEnquete), restants)
    return { deplacees, conflits }
  }))
}

export async function deleteDoc(tj: string, enquete: string, rel: string): Promise<boolean> {
  const p = docPath(tj, enquete, rel)
  return withFileLock(`docs:${tj}:${enquete}`, async () => {
    let existed = false
    if (fs.existsSync(p)) { fs.unlinkSync(p); existed = true }
    const index = readJson<DocMeta[]>(docMetaPath(tj, enquete), [])
    writeJson(docMetaPath(tj, enquete), index.filter((d) => d.rel !== rel))
    return existed
  })
}

export function listDocs(tj: string, enquete: string): DocMeta[] {
  if (!isSafeName(enquete)) throw new Error('Nom invalide')
  return readJson<DocMeta[]>(docMetaPath(tj, enquete), [])
}

// ════════════════════════════════════════════════════════════════════════
// JOURNAUX append-only (audit, événements partagés)
// ════════════════════════════════════════════════════════════════════════

export async function appendLog(file: string, entry: unknown) {
  const p = dataDir(file)
  await withFileLock('log:' + file, async () => {
    ensureDir(path.dirname(p))
    fs.appendFileSync(p, JSON.stringify(entry) + '\n')
  })
}

/**
 * Queue d'un journal append-only, SANS relire le fichier entier.
 *
 * Ces journaux ne tournent jamais : ils grossissent indéfiniment, et ils sont
 * relus à chaque requête — `/api/events` est sondé toutes les 20 s par chaque
 * onglet ouvert. Relire et parser tout le fichier faisait payer à CHAQUE
 * sondage un coût qui montait avec l'âge de l'installation, en bloquant le
 * serveur pendant ce temps : un ralentissement qui s'aggrave semaine après
 * semaine, sans qu'aucun changement récent ne l'explique. On ne lit plus que
 * les derniers octets — largement de quoi couvrir les fenêtres servies
 * (24 h / 500 entrées), pour un coût désormais constant.
 */
const LOG_TAIL_BYTES = 2 * 1024 * 1024

export function readLogTailLines(p: string, maxBytes = LOG_TAIL_BYTES): string[] {
  const size = fs.statSync(p).size
  if (size <= maxBytes) return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)
  const fd = fs.openSync(p, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    fs.readSync(fd, buf, 0, maxBytes, size - maxBytes)
    const lines = buf.toString('utf8').split('\n')
    lines.shift() // la première ligne est presque sûrement coupée en deux
    return lines.filter(Boolean)
  } finally {
    fs.closeSync(fd)
  }
}

export function readLog<T>(file: string, opts?: { sinceMs?: number, max?: number }): T[] {
  const p = dataDir(file)
  if (!fs.existsSync(p)) return []
  const lines = readLogTailLines(p)
  let entries: T[] = []
  for (const line of lines) {
    try { entries.push(JSON.parse(line)) } catch {}
  }
  if (opts?.sinceMs) {
    entries = entries.filter((e) => {
      const t = (e as { timestamp?: number | string }).timestamp
      const ms = typeof t === 'number' ? t : Date.parse(String(t || 0))
      return ms >= opts.sinceMs!
    })
  }
  if (opts?.max && entries.length > opts.max) entries = entries.slice(-opts.max)
  return entries
}
