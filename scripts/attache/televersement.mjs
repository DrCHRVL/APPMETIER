/**
 * SIRAL — Attaché de justice · liens de téléversement du connecteur Claude web.
 *
 * Passer un PDF en base64 dans un appel d'outil oblige le modèle à recopier
 * tout le fichier : impraticable au-delà de quelques dizaines de Ko. Ici
 * l'outil rend un lien temporaire, lié à UN dossier et UNE zone, et Claude y
 * envoie les fichiers eux-mêmes (curl) depuis son environnement d'exécution.
 *
 * Le jeton (256 bits) est la seule autorisation du lien : il ne permet que
 * d'AJOUTER des pièces au dossier visé, jamais de lire. Gardé haché, en
 * mémoire du service : un redémarrage périme les liens en cours.
 */
import crypto from 'node:crypto'
import { resolveCibleDepot, deposerFichier } from './instruPieces.mjs'

const DUREE_MS = 30 * 60 * 1000
const MAX_FICHIERS = 20

const liens = new Map()
const hacher = (jeton) => crypto.createHash('sha256').update(String(jeton)).digest('hex')

/** Crée le lien. `connexion` (origine publique, compte, client OAuth) vient de l'app. */
export function creerLienTeleversement(keys, { numero, module, zone } = {}, connexion) {
  if (!connexion?.origine) throw new Error('Adresse publique de SIRAL inconnue : application plus ancienne que le service attaché — relancer Paramètres → Mise à jour')
  const cible = resolveCibleDepot(keys, { numero, module, zone })
  for (const [h, l] of liens) if (l.exp < Date.now()) liens.delete(h)
  const jeton = crypto.randomBytes(32).toString('base64url')
  const exp = Date.now() + DUREE_MS
  liens.set(hacher(jeton), { cible, exp, restants: MAX_FICHIERS, user: connexion.user, clientId: connexion.clientId })
  const url = `${connexion.origine}/api/mcp/televersement/${jeton}`
  return {
    ok: true, dossier: cible.numero, module: cible.module, zone: cible.zone, url,
    commande: `curl -sS -F "fichier=@/chemin/du/fichier.pdf" "${url}"`,
    expireA: new Date(exp).toISOString(), fichiersMax: MAX_FICHIERS,
    note: 'Lancer la commande depuis l\'environnement d\'exécution de code, UN fichier par appel (50 Mo max ; .pdf, .docx, .doc, .odt). La réponse JSON confirme chaque dépôt (ok, chemin) : ne pas annoncer un fichier déposé sans elle. Si le réseau refuse l\'hôte, le magistrat doit autoriser le domaine de SIRAL dans claude.ai → Paramètres → Capacités → exécution de code → accès réseau.',
  }
}

/** Lien en cours de validité, ou null. */
export function lireLien(jeton) {
  const lien = liens.get(hacher(jeton))
  return lien && lien.exp >= Date.now() && lien.restants > 0 ? lien : null
}

/** Dépose un fichier par le lien ; un dépôt refusé ne consomme rien. */
export async function televerser(keys, lien, nomFichier, octets) {
  lien.restants--
  try {
    return await deposerFichier(keys, lien.cible, nomFichier, octets)
  } catch (e) {
    lien.restants++
    throw e
  }
}
