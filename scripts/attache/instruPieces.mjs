/**
 * SIRAL — Attaché de justice · joindre un document à un dossier d'INSTRUCTION
 * ou d'ENQUÊTE (zone « Actes », listée dans la fiche de l'enquête).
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
import { attacheTj, listDocsMeta, writeDocBlob, docServerKey, withFileLock } from './store.mjs'
import { encryptDocBlob } from './crypto.mjs'
import { allInstructionDossiers } from './instru.mjs'
import { resolveEnquete, ajouterDocumentEnquete } from './dossier.mjs'

const MAX_OCTETS = 10 * 1024 * 1024
const EXTENSIONS = ['.pdf', '.doc', '.docx', '.odt']

const normNum = (v) => String(v ?? '').trim().replace(/\s+/g, '')

/**
 * Numéro sous lequel l'application range les pièces du dossier (n° d'instruction,
 * à défaut de parquet). Même périmètre que le reste du module instruction :
 * coffres du magistrat et de son groupe, fusionnés par id, suppressions appliquées.
 */
export function numeroDocsInstruction(keys, numero) {
  const w = normNum(numero)
  const trouves = new Map()
  for (const d of allInstructionDossiers(keys)) {
    if (normNum(d.numeroInstruction) === w || normNum(d.numeroParquet) === w) trouves.set(d.id, d.numeroInstruction || d.numeroParquet)
  }
  if (!trouves.size) throw new Error(`Dossier d'instruction ${numero} introuvable — voir instru_lister`)
  if (trouves.size > 1) throw new Error(`Numéro ${numero} ambigu : ${trouves.size} dossiers d'instruction distincts — préciser le n° d'instruction`)
  return [...trouves.values()][0]
}

/** Même assainissement du nom que le client web (encodeDocSegment). */
export function nomSur(nom) {
  return String(nom).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/ +/g, '_').slice(0, 120)
}

/** Valide le nom et le contenu ; rend { nom, ext, octets }. */
function validerFichier(nomFichier, octets) {
  const nom = String(nomFichier || '').trim()
  const ext = (nom.match(/\.[^.]+$/)?.[0] || '').toLowerCase()
  if (!EXTENSIONS.includes(ext)) throw new Error(`nomFichier doit finir par ${EXTENSIONS.join(', ')}`)
  // Un .docx/.odt est un zip, un .pdf commence par %PDF : refuse un contenu manifestement tronqué ou erroné.
  const zip = octets[0] === 0x50 && octets[1] === 0x4b
  if ((ext === '.docx' || ext === '.odt') && !zip) throw new Error(`Le contenu n'est pas un fichier ${ext} (zip attendu) — fichier tronqué ?`)
  if (ext === '.pdf' && octets.subarray(0, 4).toString('latin1') !== '%PDF') throw new Error('Le contenu n\'est pas un PDF — fichier tronqué ?')
  return { nom, ext, octets }
}

function decoderBase64(contenuBase64) {
  const b64 = String(contenuBase64 || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '')
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('contenuBase64 vide ou invalide')
  const octets = Buffer.from(b64, 'base64')
  if (octets.length > MAX_OCTETS) throw new Error(`Document trop volumineux (${MAX_OCTETS / 1024 / 1024} Mo max en base64) — passer par lien_televersement`)
  return octets
}

/** Dépose le fichier chiffré sous `<categorie>/<nom>` (suffixe _1, _2… si homonyme). */
function deposer(keys, numeroDocs, categorie, { nom, ext, octets }) {
  const cle = docServerKey(numeroDocs)
  return withFileLock(`docs:${cle}`, () => {
    // Radical et extension assainis à part : un nom long ne perd pas son
    // extension (déjà validée) à la troncature à 120 caractères.
    const radical = nomSur(nom.slice(0, -ext.length)).slice(0, 120 - ext.length)
    const existants = new Set(listDocsMeta(attacheTj(), cle).map((d) => d.rel))
    let rel = `${categorie}/${radical}${ext}`
    for (let i = 1; existants.has(rel); i++) rel = `${categorie}/${radical}_${i}${ext}`
    const sha = crypto.createHash('sha256').update(octets).digest('hex')
    const entry = writeDocBlob(attacheTj(), cle, rel, encryptDocBlob(keys.global, octets), {
      savedBy: keys.grantedBy || 'admin', category: categorie, originalName: nom, sha,
    })
    return { rel, savedAt: entry.savedAt }
  })
}

/** Zones de la section documents d'une enquête (mêmes noms que l'application). */
export const ZONES_ENQUETE = ['Actes', 'PV', 'Ecoutes', 'Geoloc', 'DML']

/**
 * Dossier et zone de rangement. Instruction : toujours l'« Archive DML ».
 * Enquête : zone « Actes » par défaut (comme bridge.saveDocuments).
 */
export function resolveCibleDepot(keys, { numero, module, zone } = {}) {
  if (!keys?.global) throw new Error('Trousseau sans clé globale — remise des clés requise')
  if (!numero) throw new Error('numero requis')
  if (module === 'instruction') return { module, numero: numeroDocsInstruction(keys, numero), zone: 'DML' }
  if (module !== 'enquete') throw new Error('module doit valoir "enquete" ou "instruction"')
  if (zone && !ZONES_ENQUETE.includes(zone)) throw new Error(`zone inconnue — attendu : ${ZONES_ENQUETE.join(', ')}`)
  const e = resolveEnquete(keys, numero)
  if (!e) throw new Error(`Enquête ${numero} introuvable — voir lister_dossiers (pour un dossier d'instruction : instru_lister)`)
  return { module, numero: e.numero, zone: zone || 'Actes' }
}

/**
 * Dépose le fichier dans la cible. Pour une ENQUÊTE, la pièce est aussi
 * inscrite dans la liste des documents : c'est elle que la fiche affiche.
 */
export async function deposerFichier(keys, cible, nomFichier, octets) {
  if (!keys?.global) throw new Error('Trousseau sans clé globale — remise des clés requise')
  const fichier = validerFichier(nomFichier, octets)
  const { rel, savedAt } = await deposer(keys, cible.numero, cible.zone, fichier)
  if (cible.module === 'enquete') {
    await ajouterDocumentEnquete(keys, cible.numero, {
      id: Date.now(),
      nom: rel.split('/').pop(),
      nomOriginal: fichier.nom,
      extension: fichier.ext,
      taille: octets.length,
      dateAjout: savedAt || new Date().toISOString(),
      cheminRelatif: rel,
      type: fichier.ext === '.pdf' ? 'pdf' : 'word',
    })
  }
  const lieu = cible.module === 'enquete' ? `à la zone « ${cible.zone} » de l'enquête` : 'à l\'« Archive DML » du dossier d\'instruction'
  return {
    ok: true, dossier: cible.numero, chemin: rel, taille: octets.length,
    note: `Document joint ${lieu} (original intact, ouvrable depuis l'application). Relisible par lire_document avec ce chemin.`,
    deposeLe: savedAt,
  }
}

export async function joindreDocumentInstruction(keys, { numero, nomFichier, contenuBase64 } = {}) {
  const cible = resolveCibleDepot(keys, { numero, module: 'instruction' })
  return deposerFichier(keys, cible, nomFichier, decoderBase64(contenuBase64))
}

export async function joindreDocumentEnquete(keys, { numero, nomFichier, contenuBase64 } = {}) {
  const cible = resolveCibleDepot(keys, { numero, module: 'enquete' })
  return deposerFichier(keys, cible, nomFichier, decoderBase64(contenuBase64))
}
