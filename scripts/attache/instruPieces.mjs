/**
 * SIRAL — Attaché de justice · joindre un document à un dossier d'INSTRUCTION.
 *
 * Le connecteur Claude web rédige un acte (.docx, .pdf, .odt) mais ne pouvait
 * pas le ranger : le magistrat devait le téléverser lui-même. Ici le fichier,
 * reçu en base64, est chiffré au format document du client web (SIR1) et
 * déposé dans l'« Archive DML » du dossier — la seule zone de l'écran
 * instruction qui conserve les ORIGINAUX intacts et les rouvre tels quels.
 * Même contrat que le dépôt depuis l'application (bridge.saveDocuments) :
 * chemin `DML/<nom>`, suffixe _1, _2… en cas d'homonyme, jamais d'écrasement.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { attacheTj, tjDataDir, readVault, listDocsMeta, writeDocBlob, docServerKey, withFileLock } from './store.mjs'
import { decryptJson, encryptDocBlob } from './crypto.mjs'

const MAX_OCTETS = 10 * 1024 * 1024
const EXTENSIONS = ['.pdf', '.doc', '.docx', '.odt']

const normNum = (v) => String(v ?? '').trim().replace(/\s+/g, '')

/** Numéro sous lequel l'application range les pièces du dossier (n° d'instruction, à défaut de parquet). */
function numeroDocsInstruction(keys, numero) {
  const w = normNum(numero)
  const dir = tjDataDir(attacheTj(), 'vaults')
  const noms = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('instructions-') && f.endsWith('.json')) : []
  const trouves = new Map()
  for (const f of noms) {
    const env = readVault(attacheTj(), f.slice(0, -'.json'.length))
    if (!env) continue
    let payload
    try { payload = decryptJson(keys.global, env) } catch { continue }
    for (const d of payload?.dossiers || []) {
      if (normNum(d.numeroInstruction) === w || normNum(d.numeroParquet) === w) trouves.set(d.id, d.numeroInstruction || d.numeroParquet)
    }
  }
  if (!trouves.size) throw new Error(`Dossier d'instruction ${numero} introuvable — voir instru_lister`)
  if (trouves.size > 1) throw new Error(`Numéro ${numero} ambigu : ${trouves.size} dossiers d'instruction distincts — préciser le n° d'instruction`)
  return [...trouves.values()][0]
}

/** Même assainissement du nom que le client web (encodeDocSegment). */
function nomSur(nom) {
  return String(nom).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/ +/g, '_').slice(0, 120)
}

export async function joindreDocumentInstruction(keys, { numero, nomFichier, contenuBase64 } = {}) {
  if (!keys?.global) throw new Error('Trousseau sans clé globale — remise des clés requise')
  if (!numero) throw new Error('numero requis')
  const nom = String(nomFichier || '').trim()
  const ext = (nom.match(/\.[^.]+$/)?.[0] || '').toLowerCase()
  if (!EXTENSIONS.includes(ext)) throw new Error(`nomFichier doit finir par ${EXTENSIONS.join(', ')}`)
  const b64 = String(contenuBase64 || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('contenuBase64 vide ou invalide')
  const octets = Buffer.from(b64, 'base64')
  if (octets.length > MAX_OCTETS) throw new Error(`Document trop volumineux (${MAX_OCTETS / 1024 / 1024} Mo max par le connecteur)`)
  // Un .docx/.odt est un zip, un .pdf commence par %PDF : refuse un contenu manifestement tronqué ou erroné.
  const zip = octets[0] === 0x50 && octets[1] === 0x4b
  if ((ext === '.docx' || ext === '.odt') && !zip) throw new Error(`Le contenu n'est pas un fichier ${ext} (zip attendu) — base64 tronqué ?`)
  if (ext === '.pdf' && octets.subarray(0, 4).toString('latin1') !== '%PDF') throw new Error('Le contenu n\'est pas un PDF — base64 tronqué ?')

  const numeroDocs = numeroDocsInstruction(keys, numero)
  const cle = docServerKey(numeroDocs)
  return withFileLock(`docs:${cle}`, () => {
    const base = nomSur(nom)
    const existants = new Set(listDocsMeta(attacheTj(), cle).map((d) => d.rel))
    let rel = `DML/${base}`
    for (let i = 1; existants.has(rel); i++) {
      const dot = base.lastIndexOf('.')
      rel = `DML/${base.slice(0, dot)}_${i}${base.slice(dot)}`
    }
    const sha = crypto.createHash('sha256').update(octets).digest('hex')
    const entry = writeDocBlob(attacheTj(), cle, rel, encryptDocBlob(keys.global, octets), {
      savedBy: keys.grantedBy || 'admin', category: 'DML', originalName: nom, sha,
    })
    return {
      ok: true, dossier: numeroDocs, chemin: rel, taille: octets.length,
      note: 'Document joint à l\'« Archive DML » du dossier d\'instruction (original intact, ouvrable depuis l\'application). Relisible par lire_document avec ce chemin.',
      deposeLe: entry.savedAt,
    }
  })
}
