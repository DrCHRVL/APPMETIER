/**
 * SIRAL — Attaché de justice · propositions à valider (✓/✗).
 *
 * Quand l'attaché DÉTECTE quelque chose en lisant (document, PV, mail) —
 * un nom nouveau, une demande d'acte, des éléments pour un CR — il ne
 * l'écrit pas directement au dossier : il dépose une PROPOSITION, déjà
 * entièrement construite. Elle apparaît dans le détail du dossier, pour le
 * seul administrateur, avec un ✓ (appliquer) et un ✗ (refuser) discrets.
 *
 * À la validation, l'écriture est signée DU NOM DE L'ADMINISTRATEUR —
 * l'assistant ne laisse aucune trace dans les données partagées. Le
 * dédoublonnage MEC est vérifié deux fois : au dépôt ET à l'application.
 *
 * Un nom simplement VOISIN (« LAACHIRA Medhi » / « LAACHIRRA Mehdi »), ou
 * identique mais connu d'une AUTRE enquête, ne fait pas refuser la proposition :
 * elle est déposée AVEC ses avertissements, affichés sous elle — le magistrat
 * voit le rapprochement et tranche lui-même.
 */
import crypto from 'node:crypto'
import { attacheDir, ensureDir, atomicWrite, readJson, withFileLock } from './store.mjs'
import { encryptJson, decryptJson } from './crypto.mjs'
import { ajouterMec, enregistrerActe, classerNote, getMecNoms, normalizeNom, numeroCanonique, proximiteNoms, mecParNom, creerDossier, dossierExiste } from './dossier.mjs'
import { appendLien, appendDossierExNihilo, dossierExNihiloExiste, appendMecExNihilo, mecExNihiloExiste, appendMecNoteEnrichissement, appendCampAssignments } from './carto.mjs'
import { saveTrame, readTrame, safeTrameName, MODELE_PREFIX } from './trames.mjs'
import { saveSkill, readSkill, safeSkillName, AUTO_SKILL_PREFIX } from './skills.mjs'
import { readInstructionsProjet, writeInstructionsProjet, INSTRUCTIONS_PROJET_MAX } from './instructionsProjet.mjs'
import { audit } from './journal.mjs'
import { verifierDescriptionActe } from './acteTypes.mjs'
import { recordLearningSignal } from './apprentissage.mjs'

const FILE = () => attacheDir('propositions.json')
// Une proposition de méthode porte DEUX textes lus par le magistrat : le
// `resume` (ce que change la révision, en une phrase — affiché en tête) et le
// `motif` (le pourquoi détaillé, sources à l'appui — déplié à la demande).
// Aucun des deux n'est jamais coupé : un résumé trop long est REFUSÉ, l'attaché
// le reformule plus court ; le motif est conservé entier, quelle que soit sa longueur.
const RESUME_MAX = 240
const TYPES = ['mec', 'acte', 'cr', 'lien', 'dossier', 'dossier_carto', 'mec_carto', 'mec_note', 'camp_carto', 'trame', 'skill', 'instructions_projet']
// Types rattachés à un dossier EXISTANT (numéro requis). « dossier » porte le
// numéro du dossier à créer ; « dossier_carto », « mec_carto » et « lien »
// sont globaux (carte — numéro facultatif pour un lien : simple contexte
// d'affichage quand il est détecté dans un dossier précis). « trame » et
// « skill » sont globaux : amélioration d'une méthode du magistrat, appliquée
// d'un ✓ (écriture versionnée) depuis Paramètres → Attaché IA.
const TYPES_DOSSIER = ['mec', 'acte', 'cr']

function lireFichier(keys) {
  const env = readJson(FILE(), null)
  if (!env) return []
  const { propositions } = decryptJson(keys.global, env)
  return Array.isArray(propositions) ? propositions : []
}

function load(keys) {
  try {
    return lireFichier(keys)
  } catch {
    return []
  }
}

/**
 * Enregistre UNE proposition (ajout, ou remplacement par id) sur le fichier RELU
 * à l'instant : le service, le connecteur et les runs déposent en parallèle, et
 * réécrire une liste lue plus tôt effaçait les dépôts faits entre-temps. Un
 * fichier illisible lève une erreur au lieu d'être remplacé.
 */
async function save(keys, prop) {
  await withFileLock('attache-propositions', async () => {
    ensureDir(attacheDir())
    let list = lireFichier(keys)
    const i = list.findIndex((p) => p.id === prop.id)
    if (i >= 0) list[i] = prop
    else list.push(prop)
    // purge douce : on garde 400 entrées max (les traitées les plus anciennes partent)
    if (list.length > 400) {
      const pending = list.filter((p) => p.statut === 'en_attente')
      const done = list.filter((p) => p.statut !== 'en_attente')
      list = [...done.slice(Math.max(0, list.length - 400)), ...pending]
    }
    atomicWrite(FILE(), JSON.stringify(encryptJson(keys.global, { propositions: list }, { savedAt: new Date().toISOString() })))
  })
}

/**
 * Dépose une proposition. type: mec | acte | cr.
 *  - mec  : payload { nom, role?, statut? }
 *  - acte : payload = arguments d'enregistrer_acte (kind, duree, cible, objet, type, description, statut…)
 *  - cr   : payload { titre?, contenu, date? } — contenu en prise de notes
 * `source` : d'où vient la détection (document, mail, CR…) — toujours citer.
 */
export async function addProposition(keys, { numero, type, payload, source, titre }) {
  if (!TYPES.includes(type)) throw new Error(`Type inconnu : ${type}`)
  if (!payload || typeof payload !== 'object') throw new Error('Payload requis')
  if (type === 'acte') verifierDescriptionActe(payload.description)
  // normalisé une fois : jamais de « undefined » littéral stocké (un lien
  // transversal arrive sans numéro).
  numero = String(numero || '').trim()
  if (TYPES_DOSSIER.includes(type)) {
    if (!numero) throw new Error('Numéro de dossier requis')
    // Écriture courte → numéro complet : la fiche filtre sur le numéro exact.
    numero = numeroCanonique(keys, numero)
  }
  const propositions = load(keys)
  // Mises en garde portées par la proposition (rapprochements de noms) :
  // renseignées pour un mis en cause, vides ailleurs.
  let avertissements = []

  // Création d'un NOUVEAU dossier réel : le numéro EST celui à créer.
  if (type === 'dossier') {
    const num = String(payload.numero || numero || '').trim()
    if (!num) throw new Error('Numéro (nom) du dossier requis')
    if (dossierExiste(keys, num)) return { doublon: true, message: `Un dossier « ${num} » existe déjà — création NON déposée` }
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'dossier'
      && String(p.payload?.numero || p.numero).trim() === num)
    if (pendante) return { doublon: true, message: 'Une création de ce dossier est déjà en attente' }
    payload.numero = num
    numero = num
  }

  // Création d'un dossier EX NIHILO sur la carte : global (pas de numéro).
  if (type === 'dossier_carto') {
    const lbl = String(payload.label || '').trim()
    if (!lbl) throw new Error('Libellé du dossier requis')
    if (dossierExNihiloExiste(keys, lbl)) return { doublon: true, message: `Un dossier ex nihilo « ${lbl} » existe déjà — création NON déposée` }
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'dossier_carto'
      && String(p.payload?.label || '').trim().toLowerCase() === lbl.toLowerCase())
    if (pendante) return { doublon: true, message: 'Une création de ce dossier ex nihilo est déjà en attente' }
    numero = ''
  }

  // ENRICHISSEMENT de la fiche d'une personne de la carte : global. Append-only
  // à la validation — jamais de réécriture des notes du magistrat.
  if (type === 'mec_note') {
    const nom = String(payload.nom || '').trim()
    if (!nom) throw new Error('Nom de la personne requis')
    if (!String(payload.notes || '').trim()) throw new Error('Notes à ajouter requises')
    const norm = normalizeNom(nom)
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'mec_note'
      && normalizeNom(p.payload?.nom || '') === norm)
    if (pendante) return { doublon: true, message: 'Un enrichissement de cette fiche est déjà en attente — le magistrat n\'a pas encore tranché' }
    numero = ''
  }

  // CAMP (clan) détecté sur un gros amas : global. À la validation, chaque
  // membre listé reçoit le camp — sans écraser ni ressusciter les choix
  // manuels du magistrat (cf. appendCampAssignments).
  if (type === 'camp_carto') {
    const lbl = String(payload.label || '').trim()
    if (!lbl) throw new Error('Libellé du camp requis')
    if (!Array.isArray(payload.membres) || payload.membres.filter(Boolean).length === 0) {
      throw new Error('Membres du camp requis')
    }
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'camp_carto'
      && String(p.payload?.label || '').trim().toLowerCase() === lbl.toLowerCase())
    if (pendante) return { doublon: true, message: `Un camp « ${lbl} » est déjà en attente de validation` }
    numero = ''
  }

  // Création d'un MEC ex nihilo autonome sur la carte : global (pas de numéro).
  if (type === 'mec_carto') {
    const nom = String(payload.nom || '').trim()
    if (!nom) throw new Error('Nom de la personne requis')
    if (mecExNihiloExiste(keys, nom)) return { doublon: true, message: `« ${nom} » figure déjà (dossier réel ou carte) — proposition NON déposée` }
    const norm = normalizeNom(nom)
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'mec_carto'
      && normalizeNom(p.payload?.nom || '') === norm)
    if (pendante) return { doublon: true, message: 'Une création de cette personne est déjà en attente' }
    numero = ''
  }

  // Amélioration d'une trame ou d'une skill du MAGISTRAT : le contenu complet
  // révisé attend son ✓ — jamais d'écriture directe sur ses méthodes.
  if (type === 'trame' || type === 'skill') {
    const propre = type === 'trame' ? safeTrameName(String(payload.nom || '')) : safeSkillName(String(payload.nom || ''))
    const prefixe = type === 'trame' ? MODELE_PREFIX : AUTO_SKILL_PREFIX
    if (propre.startsWith(prefixe)) {
      throw new Error(`« ${propre} » t'appartient (préfixe ${prefixe}) : écris-la directement (${type === 'trame' ? 'trame_enregistrer' : 'skill_enregistrer'}), pas de proposition`)
    }
    if (!String(payload.contenu || '').trim() || String(payload.contenu).trim().length < 200) {
      throw new Error('Contenu complet requis (≥ 200 caractères) : la proposition porte le texte INTÉGRAL révisé, pas un extrait')
    }
    if (!String(payload.motif || '').trim()) {
      throw new Error('Motif requis : dis POURQUOI (signaux, écart au corpus, fragilité de légalité), sources à l\'appui — le magistrat décide sur cette base')
    }
    const resume = String(payload.resume || '').replace(/\s+/g, ' ').trim()
    if (!resume) {
      throw new Error(`Résumé requis : dis en UNE phrase courte (≤ ${RESUME_MAX} caractères) ce que change la révision — il s'affiche en tête, le motif détaillé se déplie dessous`)
    }
    if (resume.length > RESUME_MAX) {
      throw new Error(`Résumé trop long (${resume.length} caractères, maximum ${RESUME_MAX}) : reformule-le PLUS COURT en une phrase — il n'est jamais coupé. Le détail va dans le motif, conservé entier.`)
    }
    const existante = type === 'trame' ? readTrame(keys, propre) : readSkill(keys, propre)
    if (existante && String(existante.contenu || '').trim() === String(payload.contenu).trim()) {
      return { doublon: true, message: `Le contenu proposé est identique à la ${type} actuelle — proposition NON déposée` }
    }
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === type
      && String(p.payload?.nom || '') === propre)
    if (pendante) return { doublon: true, message: `Une proposition sur cette ${type} est déjà en attente — le magistrat n'a pas encore tranché` }
    payload.nom = propre
    payload.existante = Boolean(existante)
    payload.resume = resume
    payload.motif = String(payload.motif).trim()
    numero = ''
  }

  // Révision des INSTRUCTIONS DU PROJET CLAUDE WEB : texte complet révisé,
  // appliqué d'un ✓ (version archivée) puis collé par le magistrat dans
  // claude.ai — la leçon atterrit là où la rédaction se fait.
  if (type === 'instructions_projet') {
    const contenu = String(payload.contenu || '').trim()
    if (contenu.length < 200) throw new Error('Contenu complet requis (≥ 200 caractères) : la proposition porte le texte INTÉGRAL révisé des instructions, pas un extrait')
    if (contenu.length > INSTRUCTIONS_PROJET_MAX) throw new Error(`Trop long (${contenu.length} caractères, maximum ${INSTRUCTIONS_PROJET_MAX}) : des instructions de projet se lisent à chaque conversation — distille`)
    if (!String(payload.motif || '').trim()) throw new Error('Motif requis : quels actes corrigés ou refusés, quelle règle générale en ressort')
    const resume = String(payload.resume || '').replace(/\s+/g, ' ').trim()
    if (!resume) throw new Error(`Résumé requis : UNE phrase (≤ ${RESUME_MAX} caractères) — ce que change la révision`)
    if (resume.length > RESUME_MAX) throw new Error(`Résumé trop long (${resume.length} caractères, maximum ${RESUME_MAX}) : reformule-le PLUS COURT — le détail va dans le motif`)
    if (readInstructionsProjet(keys).trim() === contenu) return { doublon: true, message: 'Le texte proposé est identique aux instructions actuelles — proposition NON déposée' }
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'instructions_projet')
    if (pendante) return { doublon: true, message: 'Une révision des instructions du projet est déjà en attente — le magistrat n\'a pas encore tranché' }
    payload.contenu = contenu
    payload.resume = resume
    payload.motif = String(payload.motif).trim()
    numero = ''
  }

  if (type === 'mec') {
    const nom = String(payload.nom || '').trim()
    if (!nom) throw new Error('Nom du mis en cause requis')
    const norm = normalizeNom(nom)
    // doublon contre l'existant du dossier…
    const existants = getMecNoms(keys, numero)
    const deja = existants.find((n) => normalizeNom(n) === norm)
    if (deja) return { doublon: true, existant: deja, message: `« ${deja} » figure déjà aux mis en cause — proposition NON déposée` }
    // …et contre les propositions en attente
    const pendante = propositions.find((p) => p.statut === 'en_attente' && p.type === 'mec'
      && String(p.numero).trim() === String(numero).trim() && normalizeNom(p.payload.nom) === norm)
    if (pendante) return { doublon: true, existant: pendante.payload.nom, message: 'Proposition identique déjà en attente' }
    // Rien d'identique ICI : la proposition part — mais elle EMPORTE ses
    // avertissements de rapprochement, affichés sous elle (nom très proche
    // d'un mis en cause du dossier, nom identique ou voisin connu d'une AUTRE
    // enquête). Signaler, jamais refuser : c'est le magistrat qui tranche.
    avertissements = avertissementsMec(keys, { numero, nom, propositions })
  }

  const prop = {
    id: crypto.randomBytes(5).toString('hex'),
    numero: String(numero).trim(),
    type,
    titre: String(titre || defaultTitre(type, payload)).slice(0, 200),
    payload,
    source: String(source || '').slice(0, 300),
    statut: 'en_attente',
    creeLe: new Date().toISOString(),
    // Hors payload : ce sont des mises en garde d'affichage, elles ne doivent
    // pas se retrouver écrites dans la fiche du mis en cause à la validation.
    ...(avertissements.length ? { avertissements } : {}),
  }
  await save(keys, prop)
  await audit(keys, 'proposition_deposee', { id: prop.id, numero: prop.numero, type, titre: prop.titre, source: prop.source, avertissements: avertissements.length || undefined })
  return { id: prop.id, ...(avertissements.length ? { avertissements } : {}) }
}

/**
 * Mises en garde de rapprochement pour un nom proposé, dans l'ordre d'urgence :
 * nom TRÈS PROCHE d'un mis en cause du dossier (risque de doublon immédiat),
 * nom IDENTIQUE connu d'une autre enquête (même personne, à recouper), nom très
 * proche ailleurs, proposition voisine déjà en attente. Six au plus — au-delà,
 * le nom est trop commun pour que la liste éclaire quoi que ce soit.
 */
function avertissementsMec(keys, { numero, nom, propositions }) {
  const norm = normalizeNom(nom)
  const out = []
  for (const existant of getMecNoms(keys, numero)) {
    const motif = proximiteNoms(nom, existant)
    if (motif) out.push(`Nom très proche de « ${existant} », DÉJÀ aux mis en cause de ce dossier (${motif}) — même personne ?`)
  }
  for (const { nom: connu, dossiers } of mecParNom(keys, { exclureNumero: numero })) {
    const ou = dossiers.length ? ` (enquête${dossiers.length > 1 ? 's' : ''} n° ${dossiers.join(', ')})` : ''
    if (normalizeNom(connu) === norm) out.push(`« ${connu} » figure déjà aux mis en cause d'un AUTRE dossier${ou} — même personne ?`)
    else {
      const motif = proximiteNoms(nom, connu)
      if (motif) out.push(`Nom très proche de « ${connu} », mis en cause d'un autre dossier${ou} — ${motif}`)
    }
  }
  for (const p of propositions) {
    if (p.statut !== 'en_attente' || p.type !== 'mec') continue
    if (String(p.numero).trim() !== String(numero).trim()) continue
    const motif = proximiteNoms(nom, String(p.payload?.nom || ''))
    if (motif) out.push(`Nom très proche de « ${p.payload.nom} », proposition déjà en attente sur ce dossier (${motif})`)
  }
  return [...new Set(out)].slice(0, 6)
}

function defaultTitre(type, payload) {
  if (type === 'dossier') {
    const n = (Array.isArray(payload.misEnCause) ? payload.misEnCause.length : 0)
    return `Nouveau dossier : ${payload.numero || '?'}${n ? ` — ${n} mis en cause` : ''}`
  }
  if (type === 'dossier_carto') {
    const n = (Array.isArray(payload.misEnCause) ? payload.misEnCause.length : 0)
    return `Dossier ex nihilo (carte) : ${payload.label || '?'}${n ? ` — ${n} personne(s)` : ''}`
  }
  if (type === 'mec_carto') return `Personne ex nihilo (carte) : ${payload.nom || '?'}${Array.isArray(payload.alias) && payload.alias.length ? ` (alias ${payload.alias.slice(0, 3).join(', ')})` : ''}`
  if (type === 'mec_note') return `Enrichissement de fiche : ${payload.nom || '?'}`
  if (type === 'camp_carto') return `Camp : ${payload.label || '?'} (${Array.isArray(payload.membres) ? payload.membres.length : 0} membres)`
  if (type === 'trame') return payload.existante ? `Trame « ${payload.nom} » — amélioration proposée` : `Nouvelle trame proposée : ${payload.nom}`
  if (type === 'skill') return payload.existante ? `Skill « ${payload.nom} » — amélioration proposée` : `Nouvelle skill proposée : ${payload.nom}`
  if (type === 'instructions_projet') return 'Instructions du projet Claude web — révision proposée'
  if (type === 'lien') return `Lien de renseignement : ${payload.sourceNom} ↔ ${payload.targetNom}${payload.label ? ` (${payload.label})` : ''}`
  if (type === 'mec') return `Nouveau mis en cause : ${payload.nom}${payload.role ? ` (${payload.role})` : ''}`
  if (type === 'acte') {
    const quoi = payload.kind === 'ecoute' ? `interception ${payload.cible || payload.objet || ''}`
      : payload.kind === 'geolocalisation' ? `géolocalisation ${payload.objet || ''}`
      : `${payload.type || 'acte'}`
    return `Nouvel acte : ${quoi}`.trim()
  }
  return `CR : ${String(payload.titre || payload.contenu || '').slice(0, 80)}`
}

export function listPropositions(keys, { numero, enAttente = true } = {}) {
  return load(keys).filter((p) =>
    (!numero || String(p.numero).trim() === String(numero).trim())
    && (!enAttente || p.statut === 'en_attente'))
}

/**
 * L'attaché RETIRE une de ses propositions encore en attente (erreur de saisie,
 * doublon repéré après coup). Ce n'est pas un ✗ du magistrat : aucun signal
 * d'apprentissage. Une proposition déjà tranchée ne se retire plus.
 */
export async function retirerProposition(keys, { id, motif }) {
  const propositions = load(keys)
  const prop = propositions.find((p) => p.id === id)
  if (!prop) throw new Error('Proposition inconnue')
  if (prop.statut !== 'en_attente') throw new Error('Proposition déjà traitée : le magistrat a tranché, elle ne peut plus être retirée')
  prop.statut = 'retiree'
  prop.retireeLe = new Date().toISOString()
  const raison = String(motif || '').replace(/\s+/g, ' ').trim().slice(0, 320)
  if (raison) prop.retraitMotif = raison
  await save(keys, prop)
  await audit(keys, 'proposition_retiree', { id, numero: prop.numero, type: prop.type, titre: prop.titre, ...(raison ? { motif: raison } : {}) })
  return { ok: true, id, statut: 'retiree' }
}

/**
 * CORRIGE une proposition en attente : les champs fournis remplacent ceux du
 * payload (null en retire un), les autres sont conservés. La version corrigée
 * est REDÉPOSÉE avec les mêmes contrôles qu'un dépôt neuf (doublons,
 * avertissements de rapprochement) et l'ancienne est retirée. Si le redépôt
 * est refusé, l'ancienne est rétablie telle quelle.
 */
export async function modifierProposition(keys, { id, payload, source, motif }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Champs à corriger requis (objet)')
  const propositions = load(keys)
  const prop = propositions.find((p) => p.id === id)
  if (!prop) throw new Error('Proposition inconnue')
  if (prop.statut !== 'en_attente') throw new Error('Proposition déjà traitée : le magistrat a tranché, elle ne peut plus être corrigée')
  const corrige = { ...prop.payload }
  for (const [k, v] of Object.entries(payload)) {
    if (v === null) delete corrige[k]
    else corrige[k] = v
  }

  // L'ancienne sort des propositions en attente le temps du redépôt, pour ne
  // pas être prise pour un doublon de sa propre correction.
  prop.statut = 'retiree'
  await save(keys, prop)
  const retablir = async () => {
    const liste = load(keys)
    const p = liste.find((x) => x.id === id)
    if (p) { p.statut = 'en_attente'; await save(keys, p) }
  }
  let res
  try {
    res = await addProposition(keys, { numero: prop.numero, type: prop.type, payload: corrige, source: source || prop.source })
  } catch (e) {
    await retablir()
    throw e
  }
  if (!res?.id) {
    await retablir()
    return { ...res, message: `Correction NON déposée : ${res?.message || 'refusée'} — la proposition d'origine reste en attente` }
  }

  const liste = load(keys)
  const ancienne = liste.find((x) => x.id === id)
  if (ancienne) {
    ancienne.retireeLe = new Date().toISOString()
    ancienne.remplaceePar = res.id
    await save(keys, ancienne)
  }
  const raison = String(motif || '').replace(/\s+/g, ' ').trim().slice(0, 320)
  await audit(keys, 'proposition_corrigee', { id, remplaceePar: res.id, numero: prop.numero, type: prop.type, champs: Object.keys(payload), ...(raison ? { motif: raison } : {}) })
  return { ok: true, ancienne: id, id: res.id, ...(res.avertissements ? { avertissements: res.avertissements } : {}) }
}

/**
 * Décision de l'administrateur. action: valider | refuser.
 * À la validation, l'écriture réelle est faite ICI, signée de son nom.
 */
export async function decideProposition(keys, decision) {
  // Une décision à la fois par proposition : un double clic n'écrit pas deux fois.
  return withFileLock(`proposition:${decision.id}`, () => appliquerDecision(keys, decision))
}

async function appliquerDecision(keys, { id, action, par, motif }) {
  if (action !== 'valider' && action !== 'refuser') throw new Error('Action attendue : valider | refuser')
  const propositions = load(keys)
  const prop = propositions.find((p) => p.id === id)
  if (!prop) throw new Error('Proposition inconnue')
  if (prop.statut !== 'en_attente') throw new Error('Proposition déjà traitée')
  const auteur = String(par || keys.grantedBy || 'admin')
  const motifRefus = action === 'refuser' ? String(motif || '').replace(/\s+/g, ' ').trim().slice(0, 320) : ''

  let applique = null
  if (action === 'valider') {
    if (prop.type === 'mec') {
      applique = await ajouterMec(keys, { numero: prop.numero, ...prop.payload })
    } else if (prop.type === 'acte') {
      applique = await enregistrerActe(keys, { numero: prop.numero, ...prop.payload })
    } else if (prop.type === 'cr') {
      // Signature du CR résolue par classerNote (config.signatureCR — ex. « AUDRAN C » —
      // sinon le nom de l'administrateur) : on force `enqueteur` à undefined pour que
      // la signature configurée l'emporte. `auteur` reste tracé dans l'audit (decidePar).
      applique = await classerNote(keys, { numero: prop.numero, ...prop.payload, enqueteur: undefined })
    } else if (prop.type === 'lien') {
      applique = await appendLien(keys, prop.payload)
    } else if (prop.type === 'dossier') {
      applique = await creerDossier(keys, prop.payload)
    } else if (prop.type === 'dossier_carto') {
      applique = await appendDossierExNihilo(keys, prop.payload)
    } else if (prop.type === 'mec_carto') {
      applique = await appendMecExNihilo(keys, prop.payload)
    } else if (prop.type === 'mec_note') {
      applique = await appendMecNoteEnrichissement(keys, prop.payload)
    } else if (prop.type === 'camp_carto') {
      applique = await appendCampAssignments(keys, prop.payload)
    } else if (prop.type === 'trame') {
      // écriture versionnée : l'ancienne version reste récupérable ; la
      // description existante est conservée si la proposition n'en porte pas
      const courante = readTrame(keys, prop.payload.nom)
      applique = await saveTrame(keys, {
        nom: prop.payload.nom,
        contenu: prop.payload.contenu,
        description: prop.payload.description || courante?.description,
      })
    } else if (prop.type === 'skill') {
      const courante = readSkill(keys, prop.payload.nom)
      applique = await saveSkill(keys, {
        nom: prop.payload.nom,
        contenu: prop.payload.contenu,
        description: prop.payload.description || courante?.description,
      })
    } else if (prop.type === 'instructions_projet') {
      // version archivée ; le magistrat COPIE ensuite le texte dans son projet
      // claude.ai (bouton du panneau) — Claude web le lit aussi par le connecteur
      applique = await writeInstructionsProjet(keys, prop.payload.contenu, auteur)
    }
  }

  prop.statut = action === 'valider' ? 'validee' : 'refusee'
  prop.decideLe = new Date().toISOString()
  prop.decidePar = auteur
  if (motifRefus) prop.refuseMotif = motifRefus
  await save(keys, prop)
  await audit(keys, 'proposition_' + prop.statut, { id, numero: prop.numero, type: prop.type, titre: prop.titre, par: auteur, ...(motifRefus ? { motif: motifRefus } : {}) })
  // Signal d'apprentissage (coût zéro) : un ✗ dit à l'attaché que sa détection
  // manquait de pertinence, un ✓ conforte le réflexe — distillés plus tard.
  // Le MOTIF saisi par le magistrat (facultatif) voyage dans le detail : la
  // consolidation comprend POURQUOI la détection a été rejetée — même richesse
  // que le refus d'un acte rédigé (acte_refuse).
  await recordLearningSignal(keys, {
    type: action === 'valider' ? 'proposition_validee' : 'proposition_refusee',
    dossier: prop.numero || undefined,
    detail: `${prop.type} — ${prop.titre}${motifRefus ? ` — motif du refus : ${motifRefus}` : ''}`,
    source: prop.source || undefined,
  })
  return { ok: true, statut: prop.statut, applique }
}
