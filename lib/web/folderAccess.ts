/**
 * SIRAL — dossier commun local (édition web).
 *
 * Implémente le « chemin externe » (copie vers le dossier commun) avec la File System
 * Access API : l'utilisateur choisit une fois le dossier (le commun Windows
 * monté sur son poste, par exemple), le navigateur en garde la poignée, et
 * chaque document téléversé y est aussi déposé EN CLAIR — règle 3-2-1 :
 * serveur chiffré + commun du service + cache local.
 *
 * Quand le dossier n'est pas joignable (iPhone, domicile…), les copies sont
 * mises en file d'attente et rejouées à la prochaine session où il l'est.
 *
 * Un chemin web a la forme `fsa://<nom du dossier>` ; la poignée correspondante
 * vit dans IndexedDB (magasin `handles`).
 */
import { idb } from './idb'

export const FSA_PREFIX = 'fsa://'
const PENDING_KEY = '__pending_copies__'

export interface PendingCopy {
  enquete: string
  token: string
  rel: string            // chemin interne (catégorie/nom)
  originalName: string
  category: string
  useSubfolder: boolean
  queuedAt: string
}

type DirHandle = FileSystemDirectoryHandle

export function isFsaToken(p: unknown): boolean {
  return typeof p === 'string' && p.startsWith(FSA_PREFIX)
}

export function isFsaSupported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window
}

function sanitizeSegment(s: string): string {
  return s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || '_'
}

/** Fait choisir un dossier et mémorise sa poignée. Retourne le jeton `fsa://…`. */
export async function pickFolder(): Promise<string | null> {
  if (!isFsaSupported()) return null
  try {
    const picker = (window as unknown as { showDirectoryPicker: (o?: unknown) => Promise<DirHandle> }).showDirectoryPicker
    const handle = await picker({ mode: 'readwrite' })
    const token = FSA_PREFIX + handle.name
    await idb.set('handles', token, handle)
    return token
  } catch {
    return null // annulation utilisateur
  }
}

async function getHandle(token: string): Promise<DirHandle | null> {
  if (!isFsaToken(token)) return null
  try {
    return (await idb.get<DirHandle>('handles', token)) || null
  } catch { return null }
}

/** Le dossier est-il joignable maintenant (poignée connue + permission accordée) ? */
export async function validateFolder(token: string): Promise<boolean> {
  const handle = await getHandle(token)
  if (!handle) return false
  try {
    const h = handle as DirHandle & {
      queryPermission?: (d: { mode: string }) => Promise<string>
      requestPermission?: (d: { mode: string }) => Promise<string>
    }
    let perm = h.queryPermission ? await h.queryPermission({ mode: 'readwrite' }) : 'granted'
    if (perm === 'prompt' && h.requestPermission) {
      try { perm = await h.requestPermission({ mode: 'readwrite' }) } catch { /* hors geste utilisateur */ }
    }
    if (perm !== 'granted') return false
    // le partage réseau peut être démonté alors que la permission persiste
    for await (const _ of (handle as unknown as AsyncIterable<unknown>)) break
    return true
  } catch { return false }
}

/** Descend (en créant au besoin) vers le sous-dossier cible : [enquête]/[catégorie]. */
async function resolveDir(handle: DirHandle, enquete: string, useSubfolder: boolean, category: string): Promise<DirHandle> {
  let dir = handle
  const segments: string[] = []
  if (useSubfolder) segments.push(sanitizeSegment(enquete))
  if (category) segments.push(sanitizeSegment(category))
  for (const seg of segments) {
    dir = await dir.getDirectoryHandle(seg, { create: true })
  }
  return dir
}

/** Écrit un fichier dans le dossier commun. Lève en cas d'échec. */
export async function writeToFolder(token: string, enquete: string, useSubfolder: boolean, category: string, fileName: string, bytes: Uint8Array): Promise<void> {
  const handle = await getHandle(token)
  if (!handle) throw new Error('Dossier non configuré sur cet appareil')
  const dir = await resolveDir(handle, enquete, useSubfolder, category)
  const fh = await dir.getFileHandle(sanitizeSegment(fileName), { create: true })
  const w = await (fh as FileSystemFileHandle & { createWritable: () => Promise<{ write: (b: Uint8Array) => Promise<void>, close: () => Promise<void> }> }).createWritable()
  await w.write(bytes)
  await w.close()
}

export async function deleteFromFolder(token: string, enquete: string, useSubfolder: boolean, category: string, fileName: string): Promise<boolean> {
  const handle = await getHandle(token)
  if (!handle) return false
  try {
    const dir = await resolveDir(handle, enquete, useSubfolder, category)
    await dir.removeEntry(sanitizeSegment(fileName))
    return true
  } catch { return false }
}

/** Liste les fichiers d'une catégorie dans le dossier commun (vide si injoignable). */
export async function listFolderFiles(token: string, enquete: string, useSubfolder: boolean, category: string): Promise<string[]> {
  const handle = await getHandle(token)
  if (!handle) return []
  try {
    let dir = handle
    const segments: string[] = []
    if (useSubfolder) segments.push(sanitizeSegment(enquete))
    if (category) segments.push(sanitizeSegment(category))
    for (const seg of segments) dir = await dir.getDirectoryHandle(seg) // sans create
    const out: string[] = []
    for await (const [name, entry] of (dir as unknown as AsyncIterable<[string, { kind: string }]>)) {
      if (entry.kind === 'file') out.push(name)
    }
    return out
  } catch { return [] }
}

export async function readFromFolder(token: string, enquete: string, useSubfolder: boolean, category: string, fileName: string): Promise<Uint8Array | null> {
  const handle = await getHandle(token)
  if (!handle) return null
  try {
    let dir = handle
    if (useSubfolder) dir = await dir.getDirectoryHandle(sanitizeSegment(enquete))
    if (category) dir = await dir.getDirectoryHandle(sanitizeSegment(category))
    const fh = await dir.getFileHandle(sanitizeSegment(fileName))
    const f = await fh.getFile()
    return new Uint8Array(await f.arrayBuffer())
  } catch { return null }
}

// ── File d'attente : copies à rejouer quand le dossier redevient joignable ──

// Verrou mémoire sérialisant les lectures-modifications-écritures de la liste
// en attente. enqueueCopy et la réécriture finale de flushPendingCopies font
// un read-modify-write non atomique sur `__pending_copies__`, et bridge.ts
// déclenche flushPendingCopies depuis trois endroits qui peuvent se chevaucher :
// sans ce verrou, un flush qui a lu l'ancienne liste écrase une copie tout
// juste mise en file → le document ne rejoint jamais le dossier commun.
let pendingChain: Promise<unknown> = Promise.resolve()
function withPendingLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = pendingChain.then(fn, fn)
  pendingChain = run.catch(() => {})
  return run
}

const copyKey = (j: Pick<PendingCopy, 'token' | 'enquete' | 'rel'>) => `${j.token}\u0000${j.enquete}\u0000${j.rel}`

export async function enqueueCopy(job: Omit<PendingCopy, 'queuedAt'>): Promise<void> {
  await withPendingLock(async () => {
    const list = (await idb.get<PendingCopy[]>('handles', PENDING_KEY)) || []
    if (!list.some((j) => j.token === job.token && j.enquete === job.enquete && j.rel === job.rel)) {
      list.push({ ...job, queuedAt: new Date().toISOString() })
      await idb.set('handles', PENDING_KEY, list)
    }
  })
}

export async function pendingCopies(): Promise<PendingCopy[]> {
  return (await idb.get<PendingCopy[]>('handles', PENDING_KEY)) || []
}

/**
 * Rejoue les copies en attente. `download` fournit les octets en clair d'un
 * document (déchiffré depuis le serveur). Retourne le nombre de copies réussies.
 */
export async function flushPendingCopies(download: (enquete: string, rel: string) => Promise<Uint8Array | null>): Promise<number> {
  const list = await pendingCopies()
  if (!list.length) return 0
  // Les copies traitées (réussies ou abandonnées) sont retirées par leur clé,
  // les échecs restent en file. Les octets sont téléchargés/écrits HORS verrou
  // (opérations longues) ; seule la réécriture finale est verrouillée et
  // re-lit la liste pour préserver ce qui a pu être mis en file entre-temps.
  const handled = new Set<string>()
  let done = 0
  for (const job of list) {
    try {
      if (!(await validateFolder(job.token))) continue // dossier injoignable : on laisse en file
      const bytes = await download(job.enquete, job.rel)
      if (!bytes) { handled.add(copyKey(job)); done++; continue } // document supprimé entre-temps
      await writeToFolder(job.token, job.enquete, job.useSubfolder, job.category, job.originalName, bytes)
      handled.add(copyKey(job))
      done++
    } catch {
      // échec transitoire : on laisse le job en file pour le prochain flush
    }
  }
  if (handled.size) {
    await withPendingLock(async () => {
      const current = (await idb.get<PendingCopy[]>('handles', PENDING_KEY)) || []
      await idb.set('handles', PENDING_KEY, current.filter((j) => !handled.has(copyKey(j))))
    })
  }
  return done
}
