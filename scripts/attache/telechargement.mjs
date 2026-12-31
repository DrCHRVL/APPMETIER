/**
 * SIRAL — Attaché de justice · liens de téléchargement du connecteur Claude web.
 *
 * lire_document ne rend que le TEXTE d'une pièce. Ici l'outil rend un lien
 * temporaire vers l'ORIGINAL, octet pour octet (un PDF signé garde sa
 * signature) : Claude le récupère (curl) depuis son environnement d'exécution,
 * sans que le contenu passe par la conversation.
 *
 * Le jeton (256 bits) est la seule autorisation du lien : il ne permet que de
 * lire UNE pièce. Registre distinct de celui des téléversements : un lien de
 * dépôt n'ouvre aucune lecture. Gardé haché, en mémoire du service : un
 * redémarrage périme les liens en cours.
 */
import crypto from 'node:crypto'
import { attacheTj, listDocsMeta, readDocBlob, docServerKey } from './store.mjs'
import { decryptDocBlob } from './crypto.mjs'
import { resolveEnquete, canonRel } from './dossier.mjs'
import { numeroDocsInstruction, nomSur } from './instruPieces.mjs'

const DUREE_MS = 10 * 60 * 1000
const MAX_TELECHARGEMENTS = 3

const liens = new Map()
const hacher = (jeton) => crypto.createHash('sha256').update(String(jeton)).digest('hex')
const nomDe = (rel) => String(rel).split('/').pop()

/** Pièces (hors copies MD/) rangées sous ce numéro — enquête et/ou instruction. */
function piecesDuDossier(keys, numero) {
  const numeros = new Set()
  const e = resolveEnquete(keys, numero)
  if (e) numeros.add(String(e.numero))
  try {
    numeros.add(String(numeroDocsInstruction(keys, numero)))
  } catch (err) {
    if (!e) throw new Error(`Dossier ${numero} : aucune enquête à ce numéro (lister_dossiers) ; ${err.message}`)
  }
  return [...numeros].flatMap((dossier) => listDocsMeta(attacheTj(), docServerKey(dossier))
    .filter((d) => !String(d.rel).startsWith('MD/'))
    .map((d) => ({ dossier, rel: String(d.rel), noms: [nomDe(d.rel), String(d.originalName || '')] })))
}

/** L'UNIQUE pièce désignée par son chemin ou son nom ; jamais de choix silencieux entre homonymes. */
function trouverPiece(keys, numero, fichier) {
  const pieces = piecesDuDossier(keys, numero)
  const f = String(fichier).trim()
  const c = canonRel(f)
  const criteres = [
    (p) => p.rel === f,
    (p) => canonRel(p.rel) === c,
    (p) => p.noms.includes(f),
    (p) => p.noms.some((n) => canonRel(n) === c),
  ]
  const trouvees = criteres.map((critere) => pieces.filter(critere)).find((l) => l.length) || []
  if (trouvees.length === 1) return trouvees[0]
  const liste = (l) => l.slice(0, 30).map((p) => `${p.rel} (dossier ${p.dossier})`).join(' · ')
  if (trouvees.length) throw new Error(`« ${f} » désigne ${trouvees.length} pièces — rappeler avec le chemin exact, ou le numéro exact du dossier : ${liste(trouvees)}`)
  const radical = canonRel(nomDe(f).replace(/\.[^.]+$/, ''))
  const proches = pieces.filter((p) => p.noms.some((n) => canonRel(n).includes(radical)))
  throw new Error(`Pièce « ${f} » introuvable dans le dossier ${numero} (${pieces.length} pièce(s) sur le serveur)`
    + (proches.length ? ` — noms proches : ${liste(proches)}` : ' — voir dossier_arborescence, ou pieces_introuvables si la fiche la liste'))
}

function lireOriginal(keys, { dossier, rel }) {
  const blob = readDocBlob(attacheTj(), docServerKey(dossier), rel)
  if (!blob) throw new Error(`Fichier absent du serveur : ${rel} — voir pieces_introuvables`)
  const octets = decryptDocBlob(keys.global, blob)
  if (!octets) throw new Error(`Déchiffrement impossible : ${rel}`)
  return octets
}

/** Crée le lien. `connexion` (origine publique, compte, client OAuth) vient de l'app. */
export function creerLienTelechargement(keys, { numero, fichier } = {}, connexion) {
  if (!connexion?.origine) throw new Error('Adresse publique de SIRAL inconnue : application plus ancienne que le service attaché — relancer Paramètres → Mise à jour')
  if (!keys?.global) throw new Error('Trousseau sans clé globale — remise des clés requise')
  if (!numero || !fichier) throw new Error('numero et fichier requis')
  const { dossier, rel, noms } = trouverPiece(keys, numero, fichier)
  const octets = lireOriginal(keys, { dossier, rel })
  for (const [h, l] of liens) if (l.exp < Date.now()) liens.delete(h)
  const jeton = crypto.randomBytes(32).toString('base64url')
  const exp = Date.now() + DUREE_MS
  liens.set(hacher(jeton), { dossier, rel, exp, restants: MAX_TELECHARGEMENTS, user: connexion.user, clientId: connexion.clientId })
  const url = `${connexion.origine}/api/mcp/telechargement/${jeton}`
  return {
    ok: true, dossier, chemin: rel, nomOriginal: noms[1] || noms[0], taille: octets.length,
    sha256: crypto.createHash('sha256').update(octets).digest('hex'), url,
    commande: `curl -sS -f -o "${nomSur(noms[0])}" "${url}"`,
    expireA: new Date(exp).toISOString(), telechargementsMax: MAX_TELECHARGEMENTS,
    ...(rel.startsWith('Dossier/') && /\.(md|txt)$/i.test(rel) ? { avertissement: 'Pièce du « Dossier complet », versée en TEXTE : SIRAL n\'a pas conservé de PDF d\'origine.' } : {}),
    note: 'Lancer la commande depuis l\'environnement d\'exécution de code, puis vérifier taille et sha256 : ne pas annoncer le fichier récupéré sans cela. Si le réseau refuse l\'hôte, le magistrat doit autoriser le domaine de SIRAL dans claude.ai → Paramètres → Capacités → exécution de code → accès réseau.',
  }
}

/** Lien en cours de validité, ou null. */
export function lireLienTelechargement(jeton) {
  const lien = liens.get(hacher(jeton))
  return lien && lien.exp >= Date.now() && lien.restants > 0 ? lien : null
}

/** Rend l'original par le lien ; une lecture en échec ne consomme rien. */
export function telecharger(keys, lien) {
  const octets = lireOriginal(keys, lien)
  lien.restants--
  return { octets, nom: nomDe(lien.rel) }
}
