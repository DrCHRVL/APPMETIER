/**
 * SIRAL — signal « coffre modifié ».
 *
 * Prévient aussitôt les postes connectés qu'un coffre de leur tribunal vient
 * de changer : son nom et son jeton de version, jamais son contenu. Le poste
 * relit ensuite ce coffre par la voie habituelle (lecture conditionnelle,
 * chiffrée de bout en bout).
 *
 * Deux sources de changements :
 *  - les écritures faites par ce serveur (writeVault / deleteVault) : signal
 *    immédiat ;
 *  - les écritures faites directement dans les fichiers par l'attaché (autre
 *    conteneur, même volume de données) : relevé du dossier des coffres chaque
 *    seconde, seulement pour les tribunaux qui ont un poste à l'écoute.
 *
 * S'y ajoute le signal « nouvel événement partagé » (journal events.jsonl).
 * État partagé via globalThis : un seul relevé par processus, quel que soit
 * le module de route qui l'importe.
 */
import fs from 'fs'
import path from 'path'
import { tjDataDir, onVaultChange, readJson, vaultToken, isSafeName, type VaultEnvelope } from './store'

export type Signal =
  | { type: 'vault', name: string, token: string | null }
  | { type: 'events' }
type Listener = (s: Signal) => void

interface TjWatch {
  listeners: Set<Listener>
  /** Empreinte (date de modification + taille) de chaque coffre connu. */
  files: Map<string, string>
}

interface Hub {
  tjs: Map<string, TjWatch>
  timer: ReturnType<typeof setInterval> | null
  hooked: boolean
}

const hub: Hub = ((globalThis as { __siralVaultSignals?: Hub }).__siralVaultSignals ??= {
  tjs: new Map(), timer: null, hooked: false,
})

export const SCAN_MS = 1000

const vaultFile = (tj: string, name: string) => path.join(tjDataDir(tj, 'vaults'), name + '.json')

function fingerprint(file: string): string | null {
  try {
    const st = fs.statSync(file)
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : null
  } catch {
    return null
  }
}

function listFiles(tj: string): Map<string, string> {
  const out = new Map<string, string>()
  let names: string[]
  try { names = fs.readdirSync(tjDataDir(tj, 'vaults')) } catch { return out }
  for (const f of names) {
    if (!f.endsWith('.json')) continue
    const name = f.slice(0, -5)
    const fp = fingerprint(vaultFile(tj, name))
    if (fp) out.set(name, fp)
  }
  return out
}

function emit(w: TjWatch, s: Signal) {
  for (const l of w.listeners) {
    try { l(s) } catch { /* écouteur non bloquant */ }
  }
}

/** Relevé : coffres créés, modifiés ou supprimés hors de ce serveur. */
export function scanVaults(): void {
  for (const [tj, w] of hub.tjs) {
    const now = listFiles(tj)
    for (const [name, fp] of now) {
      if (w.files.get(name) === fp) continue
      const env = readJson<VaultEnvelope | null>(vaultFile(tj, name), null)
      if (!env) continue // illisible pour l'instant : on réessaiera au prochain relevé
      w.files.set(name, fp)
      emit(w, { type: 'vault', name, token: vaultToken(env) })
    }
    for (const name of [...w.files.keys()]) {
      if (now.has(name)) continue
      w.files.delete(name)
      emit(w, { type: 'vault', name, token: null })
    }
  }
}

function ensureHooked() {
  if (hub.hooked) return
  hub.hooked = true
  onVaultChange((tj, name, token) => {
    const w = hub.tjs.get(tj)
    if (!w) return
    // Empreinte à jour : le relevé suivant ne signalera pas une 2e fois.
    const fp = fingerprint(vaultFile(tj, name))
    if (fp) w.files.set(name, fp)
    else w.files.delete(name)
    emit(w, { type: 'vault', name, token })
  })
}

/** Écoute les signaux d'un tribunal. Rend la fonction de désabonnement. */
export function subscribeSignals(tj: string, listener: Listener): () => void {
  ensureHooked()
  let w = hub.tjs.get(tj)
  if (!w) {
    w = { listeners: new Set(), files: listFiles(tj) }
    hub.tjs.set(tj, w)
  }
  const watch = w
  watch.listeners.add(listener)
  if (!hub.timer) {
    hub.timer = setInterval(scanVaults, SCAN_MS)
    hub.timer.unref?.()
  }
  return () => {
    watch.listeners.delete(listener)
    if (!watch.listeners.size && hub.tjs.get(tj) === watch) hub.tjs.delete(tj)
    if (!hub.tjs.size && hub.timer) {
      clearInterval(hub.timer)
      hub.timer = null
    }
  }
}

/**
 * Coffres dont un poste peut recevoir le signal. Plus strict que la lecture :
 * rien sur le trousseau ou l'invitation d'autrui, ni sur le séquestre et les
 * indicateurs scellés (dont le seul rythme d'écriture est déjà une information).
 */
export function signalAutorise(username: string, name: string): boolean {
  if (!isSafeName(name)) return false
  const perso = /^(keyring|grant)-(.+)$/.exec(name)
  if (perso) return perso[2] === username
  return !name.startsWith('escrow') && !name.startsWith('indicateurs-')
}

/** Un événement partagé vient d'être ajouté au journal du tribunal. */
export function signalEvents(tj: string): void {
  const w = hub.tjs.get(tj)
  if (w) emit(w, { type: 'events' })
}

/** Nombre de postes à l'écoute (diagnostic, tests). */
export function listenerCount(): number {
  let n = 0
  for (const w of hub.tjs.values()) n += w.listeners.size
  return n
}
