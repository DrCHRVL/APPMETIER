/**
 * SIRAL — Attaché de justice · accès aux dossiers du contentieux confié.
 *
 * Lecture : déchiffre le coffre `ctx-<id>` ({ data: SyncData, metadata }),
 * rend les enquêtes en markdown compact (même esprit que dossierMarkdown.ts)
 * et extrait le texte des documents chiffrés (PDF compris).
 *
 * Écriture : mutations ciblées (acte, prolongation, compte-rendu, todo) qui
 * respectent le contrat de synchronisation de l'app — dateMiseAJour et
 * version bumpées, coffre re-chiffré et archivé avant écrasement — pour que
 * les clients web fusionnent proprement (le plus récent gagne, par enquête).
 */
import crypto from 'node:crypto'
import {
  attacheTj, attacheContentieux, readVault, writeVault,
  listDocsMeta, readDocBlob, docServerKey, patchDocIndex,
  attacheDir, readJson, atomicWrite, readState,
} from './store.mjs'
import { encryptJson, decryptJson, decryptDocBlob } from './crypto.mjs'
import { coffreTags } from './coffresGlobaux.mjs'
import { normNumero, numerosProches } from './numero.mjs'
import { AUTRE_ACTE_TYPES, ajouterDuree, uniteDuree, resolveAutreActeTypeKey, deriveAutreActeFields, verifierDescriptionActe } from './acteTypes.mjs'
import { natinfEntry, natinfLabel } from './natinf.mjs'
import { docCacheBasename } from '../../lib/documents/docCacheCore.mjs'
import { extractPdfText } from './ocr.mjs'
import { extractOfficeText, isOfficeExt, extractSpreadsheetText, isSpreadsheetExt } from './officeText.mjs'

/**
 * Signature des écritures VISIBLES des autres utilisateurs (CR, metadata de
 * synchro, historique) : le NOM DE L'ADMINISTRATEUR qui a remis les clés —
 * jamais « attache-ia ». L'existence de l'assistant ne doit laisser AUCUNE
 * trace dans les données partagées ; l'attribution réelle vit dans le
 * journal d'audit chiffré, visible du seul administrateur.
 */
function authorOf(keys) {
  return keys?.grantedBy || 'admin'
}

/**
 * Signature apposée sur un compte-rendu rédigé par l'attaché. Le magistrat peut
 * la fixer (ex. « AUDRAN C ») dans Paramètres → Attaché IA (config.signatureCR) ;
 * à défaut, on retombe sur le nom de l'administrateur. Le mot « attaché »
 * n'apparaît jamais (l'existence de l'assistant reste invisible des données
 * partagées ; l'attribution réelle vit dans le journal d'audit chiffré).
 */
function crSignature(keys) {
  const sig = String(readState()?.config?.signatureCR || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  if (sig && !/attach[ée]/i.test(sig)) return sig
  return authorOf(keys)
}

function ctxScope() { return `ctx-${attacheContentieux()}` }

function ctxKey(keys) {
  const k = keys.byScope.get(ctxScope())
  if (!k) throw new Error(`Trousseau sans clé ${ctxScope()} — remise des clés requise`)
  return k
}

/** Charge { data, metadata } du contentieux. Coffre absent = pas encore de données. */
export function loadContentieux(keys) {
  const envelope = readVault(attacheTj(), ctxScope())
  if (!envelope) return { data: { enquetes: [], version: 0 }, metadata: null }
  return decryptJson(ctxKey(keys), envelope)
}

async function saveContentieux(keys, payload) {
  const data = payload.data || {}
  data.version = (Number(data.version) || 0) + 1
  const author = authorOf(keys)
  const metadata = {
    lastModified: new Date().toISOString(),
    modifiedBy: author,
    computerName: 'SIRAL',
    version: data.version,
  }
  const envelope = encryptJson(ctxKey(keys), { data, metadata }, {
    savedAt: metadata.lastModified,
    savedBy: author,
  })
  await writeVault(attacheTj(), ctxScope(), envelope, author)
}

function stripHtml(s) {
  return String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Correspondance STRICTE (à l'espace près) — seule règle admise pour les
 *  gardes d'unicité : créer « …GRIVESNES 2 » à côté de « …GRIVESNES » doit rester possible. */
function findEnqueteStrict(data, numero) {
  const wanted = String(numero).trim()
  const list = data.enquetes || []
  return list.find((e) => String(e.numero).trim() === wanted)
    || list.find((e) => String(e.numero).replace(/\s+/g, '') === wanted.replace(/\s+/g, ''))
    || null
}

/**
 * Retrouve une enquête par son numéro, écritures VARIANTES comprises — même
 * tolérance que l'ouverture d'un dossier dans l'app (app/page.tsx) :
 * « 85103/843/2026 » retrouve « 85103/843/2026 - GRIVESNES 2 ». Sans elle,
 * un acte rédigé sous l'écriture courte restait invisible dans l'enquête et
 * lire_dossier répondait « introuvable ». Plusieurs candidates (« …GRIVESNES »
 * et « …GRIVESNES 2 ») : la plus vraisemblable — égalité normalisée d'abord,
 * dossier non archivé ensuite, puis activité la plus récente.
 */
export function findEnquete(data, numero) {
  const strict = findEnqueteStrict(data, numero)
  if (strict) return strict
  const list = data.enquetes || []
  const candidates = list.filter((e) => numerosProches(e.numero, numero))
  if (candidates.length === 0) return null
  const nt = normNumero(numero)
  candidates.sort((a, b) =>
    (Number(normNumero(b.numero) === nt) - Number(normNumero(a.numero) === nt))
    || (Number(a.statut === 'archive') - Number(b.statut === 'archive'))
    || String(b.dateMiseAJour || '').localeCompare(String(a.dateMiseAJour || '')))
  return candidates[0]
}

/**
 * Enquête désignée par un numéro (écriture exacte ou variante) — null si
 * aucune, ou si le trousseau ne couvre pas le contentieux. Sert notamment à
 * CANONISER un numéro avant de s'en servir comme clé de stockage (mémoire,
 * documents) : voir numeroCanonique.
 */
export function resolveEnquete(keys, numero) {
  try {
    const { data } = loadContentieux(keys)
    return findEnquete(data, numero)
  } catch { return null }
}

/**
 * Écriture CANONIQUE d'un numéro de dossier : celle de l'enquête telle
 * qu'elle existe dans SIRAL. Tout ce qui se range sous une clé dérivée du
 * numéro (docServerKey) doit passer par ici — sinon l'écriture courte et
 * l'écriture longue créent deux rangements que l'app ne recoupe jamais.
 * Numéro inconnu (ou pseudo-dossier « _hors-dossier ») : rendu tel quel.
 */
export function numeroCanonique(keys, numero) {
  if (String(numero || '').startsWith('_')) return String(numero)
  const e = resolveEnquete(keys, numero)
  return e?.numero ? String(e.numero) : String(numero)
}

// ── Lecture ──

export const DOSSIERS_PAR_PAGE = 60
export const DOSSIERS_PAR_PAGE_MAX = 300
const DOSSIERS_BUDGET_CHARS = 40_000
const OBJET_COMPACT = 140

/** Comparaison tolérante (casse, accents, espaces) pour le filtre. */
function normTexte(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function ficheEnquete(e, { detail, seuilSansCR, now }) {
  const lastCr = (e.comptesRendus || [])
    .map((c) => Date.parse(c.date))
    .filter(Number.isFinite)
    .sort((x, y) => y - x)[0]
  const joursSansCR = lastCr ? Math.floor((now - lastCr) / 86_400_000) : null
  // « dormant » = aucune activité depuis le seuil. À DÉFAUT de CR, on mesure
  // l'inactivité depuis la dernière mise à jour (ou la création) — surtout
  // PAS depuis « jamais » : un dossier fraîchement créé, sans encore de CR,
  // n'est pas dormant. Le marquer tel faussait la relance (mail d'étape sur
  // un dossier neuf) et brouillait le diagnostic.
  const lastActivite = lastCr
    || Date.parse(e.dateMiseAJour || '') || Date.parse(e.dateCreation || '') || null
  const joursSansActivite = lastActivite ? Math.floor((now - lastActivite) / 86_400_000) : null
  const dormant = e.statut === 'en_cours' && joursSansActivite !== null && joursSansActivite >= seuilSansCR
  const objet = stripHtml(e.description || '')
  if (detail !== 'complet') {
    // L'orientation, rien de plus : de quoi reconnaître le dossier et décider
    // lequel ouvrir. Le reste se tire dossier par dossier (lire_dossier).
    return {
      numero: e.numero,
      objet: objet.slice(0, OBJET_COMPACT),
      statut: e.statut,
      misEnCause: (e.misEnCause || []).length,
      documents: (e.documents || []).length,
      derniereMaj: String(e.dateMiseAJour || '').slice(0, 10) || null,
      ...(dormant ? { dormant: true } : {}),
    }
  }
  return {
    numero: e.numero,
    objet: objet.slice(0, 180),
    statut: e.statut,
    services: e.services || [],
    misEnCause: (e.misEnCause || []).length,
    ecoutes: (e.ecoutes || []).length,
    geolocalisations: (e.geolocalisations || []).length,
    autresActes: (e.actes || []).length,
    comptesRendus: (e.comptesRendus || []).length,
    documents: (e.documents || []).length,
    derniereMaj: e.dateMiseAJour,
    joursSansCR,
    seuilSansCR,
    dormant,
  }
}

/**
 * Liste des enquêtes — COMPACTE, FILTRABLE, PAGINÉE et BORNÉE en caractères.
 *
 * Motif (le même que le rendu par sections d'un dossier, plus bas) : un
 * résultat d'outil trop gros dépasse le plafond de sortie du CLI, qui le
 * déverse alors dans un fichier — que l'attaché (sans outil Read) ne peut PAS
 * rouvrir : la réponse est PERDUE, pas seulement tronquée. C'est ce qui
 * rendait le stock ARCHIVÉ inaccessible à l'agent : `archives:true` ajoutait
 * les archives aux dossiers en cours et la liste complète, servie avec tous
 * ses champs, dépassait le plafond à chaque appel — l'agent concluait qu'il ne
 * pouvait « pas passer les archives au crible ».
 *
 * Trois leviers, ici : `portee` ('en_cours' | 'toutes' | 'archives' — les
 * archives SEULES, population bien plus courte), `filtre` (numéro, objet, mis
 * en cause) et la pagination `offset`/`limit`. Le rendu par défaut ne porte
 * que ce qui sert à s'orienter ; `detail:"complet"` rend les compteurs
 * d'actes, de CR et le délai sans CR. Et quoi qu'on demande, la page est
 * bornée par un budget de caractères : jamais de déversement silencieux.
 *
 * Le caractère « dormant » suit le SEUIL CONFIGURÉ dans SIRAL pour l'alerte
 * « dossier sans CR » (alertRules, type cr_delay) — jamais une valeur
 * arbitraire. À défaut de règle activée : 60 jours.
 */
export function listEnquetes(keys, {
  includeArchived = false,
  portee = null,
  filtre = '',
  offset = 0,
  limit = DOSSIERS_PAR_PAGE,
  detail = 'compact',
} = {}) {
  const { data } = loadContentieux(keys)
  const crRule = (data.alertRules || []).find((r) => r && r.type === 'cr_delay' && r.enabled)
  const seuilSansCR = Number(crRule?.threshold) > 0 ? Number(crRule.threshold) : 60
  const now = Date.now()
  const toutes = data.enquetes || []

  // `archives:true` (écriture historique) = « toutes » ; `portee` tranche
  // finement, et surtout ouvre le mode ARCHIVES SEULES.
  const p = ['en_cours', 'toutes', 'archives'].includes(String(portee)) ? String(portee)
    : includeArchived ? 'toutes' : 'en_cours'
  const archivees = toutes.filter((e) => e.statut === 'archive')
  let retenues = p === 'archives' ? archivees
    : p === 'toutes' ? toutes
    : toutes.filter((e) => e.statut !== 'archive')

  const q = normTexte(filtre)
  if (q) {
    retenues = retenues.filter((e) => normTexte([
      e.numero, stripHtml(e.description || ''),
      (e.misEnCause || []).map((m) => m.nom).join(' '),
      (e.services || []).join(' '),
    ].join(' ')).includes(q))
  }

  const total = retenues.length
  const debut = Math.max(0, Math.floor(Number(offset) || 0))
  const parPage = Math.min(DOSSIERS_PAR_PAGE_MAX, Math.max(1, Math.floor(Number(limit) || DOSSIERS_PAR_PAGE)))
  const page = retenues.slice(debut, debut + parPage)
    .map((e) => ficheEnquete(e, { detail, seuilSansCR, now }))

  // Garde-fou ultime : même une page « autorisée » est coupée si elle dépasse
  // le budget — on préfère une page plus courte, avec son offsetSuivant, à une
  // réponse perdue.
  const dossiers = []
  let reste = DOSSIERS_BUDGET_CHARS
  for (const d of page) {
    const cout = JSON.stringify(d).length + 2
    if (dossiers.length && cout > reste) break
    reste -= cout
    dossiers.push(d)
  }

  const suivant = debut + dossiers.length
  const restants = Math.max(0, total - suivant)
  return {
    portee: p,
    filtre: filtre ? String(filtre) : undefined,
    detail: detail === 'complet' ? 'complet' : 'compact',
    total,
    totalArchives: archivees.length,
    offset: debut,
    affiches: dossiers.length,
    restants,
    ...(restants ? { offsetSuivant: suivant } : {}),
    dossiers,
    note: restants
      ? `${restants} dossier(s) non affiché(s) : rappelle lister_dossiers avec offset:${suivant} (ou affine avec filtre / portee) — rien n'est perdu, la suite se lit page par page.`
      : (p === 'archives' ? 'Archives SEULES — portee:"toutes" pour y ajouter les dossiers en cours.'
        : p === 'toutes' ? 'Dossiers en cours ET archivés.'
          : 'Dossiers en cours seulement — portee:"archives" pour les seules archives, portee:"toutes" pour l\'ensemble.'),
  }
}

function acteLine(kind, a) {
  const flags = []
  if (a.statut) flags.push(a.statut)
  if (a.prolongationsHistory?.length) flags.push(`${a.prolongationsHistory.length} prolongation(s)`)
  const label = kind === 'ecoute' ? `Interception ${a.numero}${a.cible ? ` (${a.cible})` : ''}`
    : kind === 'geoloc' ? `Géolocalisation ${a.objet}`
    : `${a.type || 'Acte'}`
  // Motivation INTÉGRALE, pour tous les actes : un nom ou un rôle peut être n'importe où.
  const motivation = stripHtml(a.description || '').trim()
  return `- [id ${a.id}] ${label} : ${a.dateDebut || '?'} → ${a.dateFin || '?'} (${flags.join(', ') || 'sans statut'})${motivation ? `\n  Motivation : ${motivation}` : ''}`
}

// ── Rendu markdown d'une enquête, PAR SECTIONS ──
// Motif : un résultat d'outil trop gros dépasse le plafond de sortie du CLI,
// qui le déverse alors dans un fichier — que l'attaché (sans outil Read, cf.
// DISALLOWED_TOOLS) ne peut PAS rouvrir : le dossier devient illisible et les
// sous-agents bouclent (error_max_turns). Les comptes-rendus intégraux sont la
// seule partie vraiment volumineuse. On rend donc un APERÇU compact par défaut
// (CR en index daté) et on sert le détail à la demande, borné : section « cr »
// paginée, « fiche » ciblée sur une personne/ligne, etc. — jamais de spill.

const CR_SNIPPET = 220        // longueur d'un extrait de CR dans l'index / la fiche
const APERCU_CR_MAX = 40      // CR les plus récents montrés dans l'index de l'aperçu
const CR_PAGE_BUDGET = 28_000 // budget caractères d'une page de CR intégraux

function sortedCrs(e) {
  return [...(e.comptesRendus || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)))
}

function enTete(e) {
  const parts = [`# Dossier ${e.numero}`]
  if (e.description) parts.push(`**Objet :** ${stripHtml(e.description)}`)
  if (e.services?.length) parts.push(`**Services :** ${e.services.join(', ')}`)
  if (e.dateOP) parts.push(`**Date d'OP :** ${e.dateOP}`)
  parts.push(`**Statut :** ${e.statut} — dernière mise à jour ${e.dateMiseAJour || '?'}`)
  return parts
}

function blocNatinf(e) {
  const natinfs = e.infractionNatinfCodes || []
  if (!natinfs.length) {
    return ['\n## Infractions (NATINF)\n(aucun code enregistré — avant de rédiger un acte, détermine les qualifications : natinf_chercher puis ajouter_natinfs)']
  }
  const parts = ['\n## Infractions (NATINF) — les qualifications OFFICIELLES du dossier, à reprendre telles quelles dans tout acte']
  for (const code of natinfs) {
    const lib = natinfLabel(code)
    parts.push(`- NATINF ${code}${lib ? ` — ${lib}` : ''}`)
  }
  return parts
}

// Dans l'aperçu, les listes potentiellement longues sont bornées (renvoi vers
// la section dédiée) pour garantir qu'un dossier hors norme ne déborde jamais ;
// les sections dédiées (mec, actes, documents) passent max = Infinity.
function trimList(items, max, renvoi) {
  if (!Number.isFinite(max) || items.length <= max) return items
  return [...items.slice(0, max), `_(+${items.length - max} — ${renvoi})_`]
}

function blocMec(e, max = Infinity) {
  if (!e.misEnCause?.length) return []
  const lignes = e.misEnCause.map((m) => `- ${m.nom}${m.role ? ` — ${m.role}` : ''}${m.statut ? ` (${m.statut})` : ''}`)
  return ['\n## Mis en cause', ...trimList(lignes, max, 'section:"mec" pour la liste complète')]
}

function blocActes(e, max = Infinity) {
  const parts = []
  if (e.ecoutes?.length) { parts.push('\n## Interceptions'); parts.push(...trimList(e.ecoutes.map((a) => acteLine('ecoute', a)), max, 'section:"actes"')) }
  if (e.geolocalisations?.length) { parts.push('\n## Géolocalisations'); parts.push(...trimList(e.geolocalisations.map((a) => acteLine('geoloc', a)), max, 'section:"actes"')) }
  if (e.actes?.length) { parts.push('\n## Autres actes'); parts.push(...trimList(e.actes.map((a) => acteLine('autre', a)), max, 'section:"actes"')) }
  return parts
}

function blocAFaire(e) {
  if (!e.toDos?.length) return []
  const parts = ['\n## À faire']
  // L'id figure sur chaque ligne : c'est lui que terminer_todo attend.
  for (const t of e.toDos) parts.push(`- [${t.status === 'completed' ? 'x' : ' '}] ${t.text} (id ${t.id})`)
  return parts
}

function blocDocuments(e, max = Infinity) {
  const docs = e.documents || []
  if (!docs.length) return []
  const lignes = docs.map((d) => `- ${d.cheminRelatif} (${d.type}, ${Math.round((d.taille || 0) / 1024)} Ko, ajouté le ${d.dateAjout?.slice?.(0, 10) || '?'})`)
  return ['\n## Documents déposés', ...trimList(lignes, max, 'dossier_arborescence pour tout, ou section:"documents"')]
}

/** Index daté des CR (le [#i] sert d'offset pour section « cr »). */
function crIndex(crs) {
  const total = crs.length
  const start = Math.max(0, total - APERCU_CR_MAX)
  const parts = ['\n## Comptes-rendus — index chronologique (texte intégral : section:"cr")']
  if (start > 0) parts.push(`_(${start} CR plus anciens masqués — section:"cr" offset:0 pour remonter au début)_`)
  for (let i = start; i < total; i++) {
    const cr = crs[i]
    const snip = stripHtml(cr.description || '').replace(/\s+/g, ' ').slice(0, CR_SNIPPET)
    parts.push(`- [#${i} · id ${cr.id}] ${cr.date}${cr.enqueteur ? ` · ${cr.enqueteur}` : ''} — ${snip}${snip.length >= CR_SNIPPET ? '…' : ''}`)
  }
  return parts
}

/** Page de CR intégraux à partir de `offset`, bornée par nombre et budget caractères. */
function crPage(e, crs, offset, limit) {
  const total = crs.length
  const from = Math.min(Math.max(0, Number.isFinite(offset) ? Math.floor(offset) : 0), Math.max(0, total))
  const maxCount = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : Infinity
  const parts = [`# Dossier ${e.numero} — comptes-rendus (à partir du #${from} sur ${total})`]
  if (!total) { parts.push('\n(aucun compte-rendu)'); return parts }
  let used = 0
  let shown = 0
  let i = from
  for (; i < total && shown < maxCount; i++) {
    const cr = crs[i]
    // Un CR n'est JAMAIS tronqué : un CR plus long que la page est servi seul.
    const block = `\n### [#${i} · id ${cr.id}] CR du ${cr.date}${cr.enqueteur ? ` — ${cr.enqueteur}` : ''}\n${stripHtml(cr.description || '')}`
    if (shown > 0 && used + block.length > CR_PAGE_BUDGET) break
    parts.push(block)
    used += block.length
    shown++
  }
  parts.push(i < total
    ? `\n---\n_Suite : section:"cr" offset:${i} (il reste ${total - i} CR)._`
    : `\n---\n_Fin des comptes-rendus (${total} au total)._`)
  return parts
}

/** Vue ciblée sur une personne / ligne / cible / id d'acte : MEC, actes et mentions dans les CR. */
function blocFiche(e, cible) {
  const q = String(cible || '').trim().toLowerCase()
  const parts = [...enTete(e).slice(0, 2), `\n# Fiche ciblée : « ${cible || ''} »`]
  if (!q) { parts.push('\n_(précisez une cible : nom, ligne, objet ou id d\'acte)_'); return parts }
  const match = (s) => String(s || '').toLowerCase().includes(q)

  const mec = (e.misEnCause || []).filter((m) => match(m.nom) || match(m.role))
  if (mec.length) { parts.push('\n## Mis en cause correspondants'); for (const m of mec) parts.push(`- ${m.nom}${m.role ? ` — ${m.role}` : ''}${m.statut ? ` (${m.statut})` : ''}`) }

  const actes = []
  for (const a of (e.ecoutes || [])) if (match(a.cible) || match(a.description) || String(a.id) === q) actes.push(['ecoute', a])
  for (const a of (e.geolocalisations || [])) if (match(a.objet) || match(a.description) || String(a.id) === q) actes.push(['geoloc', a])
  for (const a of (e.actes || [])) if (match(a.type) || match(a.description) || String(a.id) === q) actes.push(['autre', a])
  if (actes.length) { parts.push('\n## Actes liés'); for (const [k, a] of actes) parts.push(acteLine(k, a)) }

  const crs = sortedCrs(e)
  const hits = []
  for (let i = 0; i < crs.length; i++) {
    const text = stripHtml(crs[i].description || '')
    const idx = text.toLowerCase().indexOf(q)
    if (idx < 0) continue
    const around = text.slice(Math.max(0, idx - 120), idx + 200).replace(/\s+/g, ' ')
    hits.push(`- [#${i}] ${crs[i].date} — …${around}…`)
  }
  if (hits.length) {
    parts.push(`\n## Mentions dans les comptes-rendus (${hits.length})`)
    parts.push(...hits.slice(0, 40))
    if (hits.length > 40) parts.push(`_(+${hits.length - 40} autres mentions — affinez la cible, ou section:"cr" pour le texte entier)_`)
  }
  if (mec.length + actes.length + hits.length === 0) {
    parts.push('\n_Aucune correspondance directe. Vérifiez l\'orthographe, ou consultez l\'aperçu (lire_dossier sans section)._')
  }
  return parts
}

/**
 * Markdown d'une enquête. `opts.section` :
 *   - « apercu » (défaut) : compact — entête, NATINF, MEC, actes, à-faire,
 *     documents, INDEX des CR + rappel des sections. Ne déborde jamais.
 *   - « cr » : CR intégraux paginés (opts.offset = index du 1er CR, opts.limit
 *     = nombre max ; page bornée aussi par un budget caractères).
 *   - « fiche » : tout ce qui concerne opts.cible (MEC, actes, mentions CR).
 *   - « mec » | « actes » | « documents » : la section seule.
 *   - « complet » : tout, CR intégraux inclus (échappatoire — évite sur un gros
 *     dossier, préfère la pagination « cr »).
 * @returns {string|null} null si le numéro n'est pas une enquête du contentieux.
 */
export function dossierMarkdown(keys, numero, opts = {}) {
  const { data } = loadContentieux(keys)
  const e = findEnquete(data, numero)
  if (!e) return null
  const section = String(opts.section || 'apercu').toLowerCase()
  const crs = sortedCrs(e)
  let parts

  switch (section) {
    case 'cr':
    case 'comptes-rendus':
      parts = crPage(e, crs, Number(opts.offset), Number(opts.limit))
      break
    case 'fiche':
      parts = blocFiche(e, opts.cible)
      break
    case 'mec':
    case 'personnes':
      parts = [...enTete(e), ...blocMec(e)]
      break
    case 'actes':
      parts = [...enTete(e), ...blocActes(e)]
      break
    case 'documents':
    case 'pieces':
      parts = [...enTete(e), ...blocDocuments(e)]
      break
    case 'complet': {
      parts = [...enTete(e), ...blocNatinf(e), ...blocMec(e), ...blocActes(e), ...blocAFaire(e), ...blocDocuments(e)]
      if (crs.length) {
        parts.push('\n## Comptes-rendus (chronologique)')
        for (let i = 0; i < crs.length; i++) {
          parts.push(`\n### [#${i} · id ${crs[i].id}] CR du ${crs[i].date}${crs[i].enqueteur ? ` — ${crs[i].enqueteur}` : ''}`)
          parts.push(stripHtml(crs[i].description || ''))
        }
      }
      break
    }
    case 'apercu':
    default:
      parts = [
        ...enTete(e), ...blocNatinf(e), ...blocMec(e, 60), ...blocActes(e, 60), ...blocAFaire(e), ...blocDocuments(e, 80),
        ...(crs.length ? crIndex(crs) : ['\n## Comptes-rendus\n(aucun)']),
        '\n---',
        'Aperçu compact. Pour le détail de CE dossier, sans tout relire :',
        '- un compte-rendu entier / les suivants : `lire_dossier` section:"cr" offset:0 limit:5',
        '- tout sur une personne, une ligne ou une cible : `lire_dossier` section:"fiche" cible:"<nom>"',
        '- une pièce déposée (PDF, PV…) : `dossier_arborescence` puis `lire_document`',
      ]
      break
  }
  // Pas de coupe muette : au-delà du plafond de sortie, l'outil borne AVEC un
  // avertissement (bornerSortie) qui renvoie vers la lecture paginée.
  return parts.join('\n')
}

// ── Cache markdown des documents ──
// Les PDF déposés au dossier sont des ORIGINAUX (souvent signés
// numériquement) : ils ne sont JAMAIS modifiés ni remplacés. Pour épargner
// une ré-extraction à chaque lecture (CPU + tokens), le texte extrait est
// mis en cache dans attache/doccache/ — une enveloppe chiffrée (clé globale)
// par document, indexée par le hash du blob : si le PDF change, le cache
// est régénéré ; le répertoire des documents, synchronisé avec le commun,
// n'est pas touché.

function docCachePath(enqueteKey, cheminRelatif, variante = '') {
  // La formule vit dans lib/documents/docCacheCore.mjs : le serveur web relit
  // ce même cache pour le servir aux navigateurs, et deux copies qui
  // divergeraient rendraient le cache muet sans la moindre erreur.
  return attacheDir('doccache', docCacheBasename(enqueteKey, cheminRelatif, variante) + '.json')
}

// v2 : le cache stocke le texte INTÉGRAL (borné à TEXTE_CACHE_MAX) et la
// lecture pagine au service — un cache v1 (texte déjà tronqué à 200 k) est
// ignoré et régénéré une fois, pour que la pagination atteigne toute la pièce.
// v3 : extraction PAGE PAR PAGE avec OCR des pages images (annexes, captures,
// planches) — les caches v2, extraits sans OCR par page, sont régénérés une fois.
// Un cache v3 PARTIEL (pages images différées, ou au-delà de l'ancien plafond
// de 30 pages OCR) est écarté : la pièce est relue en entier. Aucun plafond de
// taille : le texte est mis en cache intégralement, la lecture pagine.
const DOC_CACHE_V = 3
const CACHE_PARTIEL = /\[page \d+ : image (sans couche texte — )?non océrisée/

function readDocCache(keys, enqueteKey, cheminRelatif, blobHash, variante = '') {
  const env = readJson(docCachePath(enqueteKey, cheminRelatif, variante), null)
  if (!env) return null
  try {
    const c = decryptJson(keys.global, env)
    return c.blobHash === blobHash && c.v === DOC_CACHE_V && !CACHE_PARTIEL.test(String(c.texte || '')) ? c : null
  } catch { return null }
}

function writeDocCache(keys, enqueteKey, cheminRelatif, blobHash, texte, variante = '') {
  const record = { v: DOC_CACHE_V, chemin: cheminRelatif, blobHash, texte: String(texte), extraitLe: new Date().toISOString() }
  atomicWrite(docCachePath(enqueteKey, cheminRelatif, variante), JSON.stringify(encryptJson(keys.global, record)))
}

// ── Pagination du texte servi ──
// Une pièce d'enquête peut dépasser largement la page de 200 000 caractères
// (PV de synthèse, procédure scannée entière) : plutôt que tronquer en
// silence, chaque page indique ce qui reste et l'offset pour continuer.
const TEXTE_PAGE_MAX = 200_000

function pageTexte(texte, { offset, limite } = {}, extra = {}) {
  const s = String(texte || '')
  const start = Math.min(Math.max(0, Number(offset) || 0), s.length)
  const lim = Math.max(1_000, Math.min(TEXTE_PAGE_MAX, Number(limite) || TEXTE_PAGE_MAX))
  const page = s.slice(start, start + lim)
  const reste = s.length - start - page.length
  return {
    ok: true,
    texte: page,
    longueurTotale: s.length,
    ...(start ? { offset: start } : {}),
    ...(reste > 0 ? {
      offsetSuivant: start + page.length,
      note: `Pièce longue : ${reste} caractère(s) restants — relis avec offset:${start + page.length} pour la suite`,
    } : {}),
    ...extra,
  }
}

/** Nettoyage du texte extrait d'un PDF : dé-hyphénation, lignes vides en rafale. */
function tidyPdfText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/([a-zà-ÿ])-\n([a-zà-ÿ])/g, '$1$2')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Copie markdown du navigateur INCOMPLÈTE : pages images non océrisées, ou
// conversion tronquée (ancien plafond de 400 000 caractères).
const COPIE_INCOMPLETE = /\[page \d+ : image sans couche texte\]|…\[conversion tronquée/

/**
 * La source de texte ACTUELLE d'une pièce est-elle incomplète ? — copie
 * markdown du téléversement avec pages images ou tronquée, ou cache
 * d'extraction partiel (ancien plafond OCR, annexes différées). C'est le texte
 * qu'ont lu les fiches et entités faites avant la lecture intégrale : à
 * appeler AVANT de relire la pièce (la relecture remplace le cache partiel).
 */
export function sourceTexteIncomplete(keys, key, cheminRelatif) {
  if (!/\.(txt|html?|md|csv|json|eml)$/i.test(cheminRelatif) && !cheminRelatif.startsWith('MD/')) {
    const mdBlob = readDocBlob(attacheTj(), key, 'MD/' + cheminRelatif.replace(/\.[^./]+$/, '') + '.md')
    const md = mdBlob ? decryptDocBlob(keys.global, mdBlob) : null
    if (md && COPIE_INCOMPLETE.test(md.toString('utf8'))) return true
  }
  const env = readJson(docCachePath(key, cheminRelatif), null)
  if (env) {
    try { if (CACHE_PARTIEL.test(String(decryptJson(keys.global, env)?.texte || ''))) return true } catch { /* cache illisible */ }
  }
  return false
}

/**
 * Texte d'un document chiffré du dossier (PDF → texte, txt/html bruts).
 * L'extraction PDF n'a lieu qu'UNE fois : le résultat est mis en cache
 * (voir ci-dessus) — l'original PDF reste intact sur le serveur.
 * PAGINÉ (`page` = { offset, limite }) : une pièce très longue se lit en
 * plusieurs appels, offsetSuivant en main — jamais de troncature muette.
 * `page.integrale` : ignorer TOUJOURS la copie markdown du téléversement et
 * relire l'original. Sans lui, la copie n'est servie que si elle est COMPLÈTE
 * (ni page image, ni conversion tronquée) — sinon l'original est relu, OCR de
 * toutes les pages images compris.
 */
export async function readDocumentText(keys, numero, cheminRelatif, page = {}) {
  const key = docServerKey(numeroCanonique(keys, numero))
  const res = await texteDocumentIntegral(keys, key, cheminRelatif, { integrale: Boolean(page.integrale) })
  if (!res.ok) return res
  return pageTexte(res.texte, page, res.extra || {})
}

/**
 * Forme canonique d'un chemin de pièce : la fiche migrée de l'application
 * bureau garde « Actes/requête (20).pdf » quand le serveur range
 * « Actes/requete__20_.pdf » — même pièce, écritures différentes.
 */
export function canonRel(rel) {
  return String(rel || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9./]+/g, '_')
}

/** Chemin serveur d'une pièce : exact s'il existe, sinon l'UNIQUE pièce de même forme canonique. */
function resoudreChemin(key, cheminRelatif) {
  const index = listDocsMeta(attacheTj(), key)
  if (index.some((d) => d.rel === cheminRelatif)) return cheminRelatif
  const c = canonRel(cheminRelatif)
  const memes = index.filter((d) => canonRel(d.rel) === c)
  return memes.length === 1 ? memes[0].rel : cheminRelatif
}

/**
 * Texte INTÉGRAL d'une pièce (clé serveur déjà résolue) — cœur commun de
 * lire_document et de pieces_chercher. Ordre : copie MD/ du téléversement →
 * cache d'extraction (hash du blob) → extraction (PDF/Office/tableur, OCR de
 * toutes les pages images). `extraire:false` : ne JAMAIS extraire — servir
 * seulement ce qui existe déjà (MD/, cache, formats bruts) et rendre
 * { ok:false, nonExtrait:true } sinon ; la recherche plein texte borne ainsi
 * son travail et complète l'extraction au fil de ses appels.
 * Rend { ok, texte, extra } — `extra.extraction = true` quand une extraction
 * fraîche a réellement eu lieu (comptabilité des budgets recherche/ingestion).
 * Exporté pour la recherche (pieces_chercher) et l'ingestion (ingest.mjs).
 */
export async function texteDocumentIntegral(keys, key, cheminRelatif, { integrale = false, extraire = true, echeance = null } = {}) {
  cheminRelatif = resoudreChemin(key, cheminRelatif)
  // Copie markdown déposée AU TÉLÉVERSEMENT (MD/<chemin>.md) : servie en
  // priorité pour les formats non textuels — zéro extraction, texte fidèle
  // (conversion navigateur), tokens et CPU économisés. MAIS seulement si elle
  // est COMPLÈTE : la conversion navigateur n'océrise pas (pages images
  // seulement marquées) et pouvait être tronquée — dans ces cas, l'original est
  // relu en entier, OCR compris.
  if (!integrale && !/\.(txt|html?|md|csv|json|eml)$/i.test(cheminRelatif) && !cheminRelatif.startsWith('MD/')) {
    const mdRel = 'MD/' + cheminRelatif.replace(/\.[^./]+$/, '') + '.md'
    const mdBlob = readDocBlob(attacheTj(), key, mdRel)
    if (mdBlob) {
      const plain = decryptDocBlob(keys.global, mdBlob)
      const md = plain ? plain.toString('utf8') : ''
      if (md && !COPIE_INCOMPLETE.test(md)) return { ok: true, texte: md, extra: { source: 'copie markdown du téléversement' } }
    }
  }
  const blob = readDocBlob(attacheTj(), key, cheminRelatif)
  if (!blob) {
    const known = listDocsMeta(attacheTj(), key).map((d) => d.rel)
    return {
      ok: false,
      error: known.length
        ? 'Document introuvable'
        : 'Document introuvable : AUCUN fichier n\'est rangé sous ce dossier sur le serveur, bien que sa fiche puisse lister des pièces — dossier renommé après versement, ou pièces de l\'application bureau jamais recopiées. pieces_introuvables avec ce numéro pour savoir où elles sont.',
      disponibles: known.filter((r) => !r.startsWith('MD/')).slice(0, 60),
    }
  }
  const lower = cheminRelatif.toLowerCase()
  if (lower.endsWith('.pdf')) {
    const blobHash = crypto.createHash('sha256').update(blob).digest('hex')
    const variante = integrale ? 'integrale' : ''
    const cached = readDocCache(keys, key, cheminRelatif, blobHash, variante)
    if (cached) return { ok: true, texte: cached.texte, extra: { cache: true } }
    if (!extraire) return { ok: false, nonExtrait: true, error: 'Texte non encore extrait' }
    const plain = decryptDocBlob(keys.global, blob)
    if (!plain) return { ok: false, error: 'Déchiffrement impossible (format inattendu)' }
    // Couche texte native + OCR de TOUTES les pages images (annexes comprises).
    const res = await extractPdfText(plain, { echeance })
    if (!res.ok) return { ok: false, error: res.error, scanned: res.scanned }
    const texte = tidyPdfText(res.texte)
    // Lecture interrompue par l'échéance : servie telle quelle, jamais mise en cache.
    if (!res.partiel) { try { writeDocCache(keys, key, cheminRelatif, blobHash, texte, variante) } catch { /* cache facultatif */ } }
    return { ok: true, texte, extra: { source: res.source, extraction: true, ...(res.partiel ? { partiel: true } : {}) } }
  }
  const plain = decryptDocBlob(keys.global, blob)
  if (!plain) return { ok: false, error: 'Déchiffrement impossible (format inattendu)' }
  // Seul le HTML est débalisé. Un texte brut est servi TEL QUEL : y retirer
  // « <…> » effaçait tout ce qui sépare un « < » du « > » suivant — des pages
  // entières dans un PV océrisé ou un fichier global (adresses de courriel,
  // chevrons de l'OCR).
  if (/\.html?$/.test(lower)) {
    return { ok: true, texte: stripHtml(plain.toString('utf8')), extra: {} }
  }
  if (/\.(txt|md|csv|json|eml)$/.test(lower)) {
    return { ok: true, texte: plain.toString('utf8').trim(), extra: {} }
  }
  if (isOfficeExt(lower) || isSpreadsheetExt(lower)) {
    // ODT/DOCX/RTF et classeurs Excel/ODS versés par mail (pas de copie
    // markdown MD/ du navigateur). Extrait une fois, mis en cache par hash —
    // comme le PDF. Un classeur arrive en tableaux markdown (une feuille = une
    // section), prêt à être exploité comme des données.
    const blobHash = crypto.createHash('sha256').update(blob).digest('hex')
    const cached = readDocCache(keys, key, cheminRelatif, blobHash)
    if (cached) return { ok: true, texte: cached.texte, extra: { cache: true } }
    if (!extraire) return { ok: false, nonExtrait: true, error: 'Texte non encore extrait' }
    const res = isSpreadsheetExt(lower) ? await extractSpreadsheetText(plain, lower) : extractOfficeText(plain, lower)
    if (!res.ok) return { ok: false, error: res.error }
    try { writeDocCache(keys, key, cheminRelatif, blobHash, res.texte) } catch { /* cache facultatif */ }
    return { ok: true, texte: res.texte, extra: { source: res.source, extraction: true } }
  }
  return { ok: false, error: `Type non textuel (${cheminRelatif.split('.').pop()}) — ${plain.length} octets` }
}

// ── Empreintes de contenu (dédoublonnage STRICT) ──
// Le téléversement calcule désormais le sha256 du CLAIR côté navigateur
// (bridge.ts/docUpload) ; le stock versé avant n'en a pas. L'attaché — seul à
// détenir les clés — complète l'index en local : déchiffrement + hash, zéro
// jeton. Deux pièces ne sont dites « doublon » que sur empreinte ÉGALE
// (contenu identique octet à octet) : jamais de rapprochement approximatif,
// pour ne JAMAIS écarter une pièce simplement voisine.

/**
 * Complète les empreintes manquantes de l'index documents d'un dossier
 * (clé serveur déjà résolue). Les copies MD/ sont ignorées (dérivées, jamais
 * dédupliquées). `max` borne le travail d'un appel — les suivants continuent.
 * Rend { total, calculees, restantes, illisibles }.
 */
export function ensureDocShas(keys, key, { max = Infinity } = {}) {
  const metas = listDocsMeta(attacheTj(), key).filter((d) => !String(d.rel).startsWith('MD/'))
  const manquantes = metas.filter((d) => !/^[a-f0-9]{64}$/.test(String(d.sha || '')))
  const patches = new Map()
  let illisibles = 0
  for (const d of manquantes) {
    if (patches.size >= max) break
    const blob = readDocBlob(attacheTj(), key, d.rel)
    const plain = blob ? decryptDocBlob(keys.global, blob) : null
    if (!plain) { illisibles++; continue }
    patches.set(d.rel, { sha: crypto.createHash('sha256').update(plain).digest('hex') })
  }
  if (patches.size) patchDocIndex(attacheTj(), key, patches)
  return {
    total: metas.length,
    calculees: patches.size,
    restantes: Math.max(0, manquantes.length - patches.size - illisibles),
    illisibles,
  }
}

/**
 * Groupes de doublons EXACTS d'une liste d'entrées d'index : empreinte →
 * chemins (triés), seuls les groupes d'au moins deux pièces sont rendus. Le
 * premier chemin du groupe est le « porteur » ; les autres sont des copies.
 */
export function groupesDoublons(metas) {
  const parSha = new Map()
  for (const d of metas) {
    if (String(d.rel).startsWith('MD/')) continue
    const sha = String(d.sha || '')
    if (!/^[a-f0-9]{64}$/.test(sha)) continue
    if (!parSha.has(sha)) parSha.set(sha, [])
    parSha.get(sha).push(String(d.rel))
  }
  const groupes = []
  for (const [sha, rels] of parSha) {
    if (rels.length < 2) continue
    groupes.push({ sha, pieces: rels.sort((a, b) => a.localeCompare(b)) })
  }
  return groupes.sort((a, b) => a.pieces[0].localeCompare(b.pieces[0]))
}

/**
 * Normalisation ALIGNÉE 1:1 (même longueur que l'original) : minuscules,
 * accents ramenés au caractère de base — les index trouvés dans le texte
 * normalisé désignent les mêmes positions dans l'original, d'où des extraits
 * fidèles (accents et casse d'origine).
 */
export function normAligne(s) {
  const src = String(s || '')
  let out = ''
  for (let i = 0; i < src.length; i++) {
    const n = src[i].normalize('NFKD')
    out += (n[0] || src[i]).toLowerCase()
  }
  return out
}

/**
 * Contrôle de complétude d'un dossier : points d'attention factuels que
 * l'agent commente ensuite (il a le contexte, pas cette fonction).
 */
export function verifierCompletude(keys, numero) {
  const { data } = loadContentieux(keys)
  const e = findEnquete(data, numero)
  if (!e) return null
  const now = Date.now()
  const soon = 7 * 24 * 3600 * 1000
  const findings = []
  const checkActe = (kind, a) => {
    const label = kind === 'ecoute' ? `interception ${a.numero}` : kind === 'geoloc' ? `géolocalisation ${a.objet}` : (a.type || 'acte')
    if (a.dateFin) {
      const end = Date.parse(a.dateFin)
      if (Number.isFinite(end)) {
        if (end < now && a.statut === 'en_cours') findings.push(`⚠️ ${label} [id ${a.id}] : date de fin dépassée (${a.dateFin}) mais statut "en_cours"`)
        else if (end >= now && end - now < soon && a.statut === 'en_cours') findings.push(`⏳ ${label} [id ${a.id}] : expire sous 7 jours (${a.dateFin}) — prolongation à anticiper`)
      }
    }
    if (a.statut === 'prolongation_pending') findings.push(`🕐 ${label} [id ${a.id}] : prolongation en attente JLD${a.prolongationRequestedAt ? ` depuis le ${a.prolongationRequestedAt.slice(0, 10)}` : ''}`)
    if (a.statut === 'autorisation_pending') findings.push(`🕐 ${label} [id ${a.id}] : autorisation initiale en attente JLD`)
  }
  for (const a of e.ecoutes || []) checkActe('ecoute', a)
  for (const a of e.geolocalisations || []) checkActe('geoloc', a)
  for (const a of e.actes || []) checkActe('autre', a)

  const crs = e.comptesRendus || []
  const lastCr = crs.map((c) => Date.parse(c.date)).filter(Number.isFinite).sort((x, y) => y - x)[0]
  if (!crs.length) findings.push('📋 Aucun compte-rendu au dossier')
  else if (lastCr && now - lastCr > 45 * 24 * 3600 * 1000) findings.push(`📋 Dernier CR ancien (${new Date(lastCr).toISOString().slice(0, 10)}) — point d'étape à demander ?`)

  const docsServeur = listDocsMeta(attacheTj(), docServerKey(e.numero)).filter((d) => !String(d.rel).startsWith('MD/'))
  const nbActesJld = (e.ecoutes || []).length + (e.geolocalisations || []).length
  if (nbActesJld > 0 && !docsServeur.length) findings.push(`📎 ${nbActesJld} acte(s) JLD mais aucun document déposé — autorisations manquantes au dossier ?`)

  const todos = (e.toDos || []).filter((t) => t.status === 'active')
  for (const t of todos) findings.push(`☐ À faire ouvert : ${t.text}`)

  return { numero: e.numero, findings, documentsDisponibles: docsServeur.length }
}

/**
 * Santé d'AFFICHAGE / de synchronisation d'un dossier : pourquoi un dossier
 * pourtant présent dans le coffre peut NE PAS apparaître chez le magistrat.
 * Le client fusionne les enquêtes PAR id numérique
 * (DataMergeService.mergeEnquetes) — deux pièges le rendent invisible, quel que
 * soit le rafraîchissement :
 *   1. l'id figure dans deletedIds → le client le filtre comme une enquête
 *      supprimée (résurrection refusée) ;
 *   2. l'id est partagé par une autre enquête → les deux fusionnent en une,
 *      un seul dossier survit.
 * On contrôle aussi l'archivage, hiddenFromJA et l'intégrité de l'id.
 * NB : il n'existe PAS de filtre « dormant » ni de tri qui masquerait un
 * dossier à l'affichage — seul l'archivage le retire de « enquêtes en cours »,
 * et le tri par défaut (date de début décroissante) place un dossier du jour
 * EN TÊTE, pas en fin de liste.
 */
function checkAffichage(data, e) {
  const enquetes = data.enquetes || []
  const deletedIds = new Set((data.deletedIds || []).map(Number).filter(Number.isFinite))
  const id = Number(e.id)
  const memeId = enquetes.filter((x) => Number(x.id) === id)
  const obstacles = []
  if (!Number.isFinite(id)) {
    obstacles.push({ gravite: 'bloquant', cause: `id non numérique (${JSON.stringify(e.id)}) — le client clef le merge et le rendu sur un id numérique.`, remede: 'Réattribuer un id numérique unique.' })
  }
  if (deletedIds.has(id)) {
    obstacles.push({ gravite: 'bloquant', cause: `l'id ${id} figure dans les suppressions (deletedIds) : le client FILTRE ce dossier comme une enquête supprimée — invisible même après rafraîchissement ou recherche.`, remede: 'Recréer le dossier (la création choisit désormais un id neuf, hors tombstones), ou purger ce tombstone côté client.' })
  }
  if (memeId.length > 1) {
    obstacles.push({ gravite: 'bloquant', cause: `l'id ${id} est partagé par ${memeId.length} enquêtes (${memeId.map((x) => x.numero).join(', ')}) : le client fusionne par id — un seul dossier survit.`, remede: 'Réattribuer un id unique à ce dossier.' })
  }
  if (e.statut === 'archive') {
    obstacles.push({ gravite: 'attendu', cause: 'dossier archivé : présent dans la vue « Archives », absent de « enquêtes en cours ».', remede: 'Désarchiver si le dossier doit être actif.' })
  }
  if (e.hiddenFromJA) {
    obstacles.push({ gravite: 'info', cause: 'dossier marqué hiddenFromJA : masqué aux utilisateurs JA (reste visible de l\'administrateur).', remede: '—' })
  }
  const visibleEnCours = Number.isFinite(id) && !deletedIds.has(id) && memeId.length === 1 && e.statut !== 'archive'
  return {
    id,
    visibleDansEnquetesEnCours: visibleEnCours,
    obstacles,
    note: visibleEnCours
      ? 'Aucun obstacle côté données : le dossier doit apparaître dans « enquêtes en cours » après synchronisation. S\'il manque encore : forcer une synchro (rechargement complet), retirer tout filtre/recherche, et vérifier que le contentieux sélectionné est le bon.'
      : 'Obstacle(s) bloquant(s) détecté(s) ci-dessus — le dossier ne s\'affichera pas tant qu\'ils subsistent.',
  }
}

/** Diagnostic d'affichage isolé (outil dédié) — voir checkAffichage. */
export function diagnostiquerAffichage(keys, numero) {
  const { data } = loadContentieux(keys)
  const e = findEnquete(data, numero)
  if (!e) return null
  return { numero: e.numero, statut: e.statut, derniereMaj: e.dateMiseAJour, ...checkAffichage(data, e) }
}

/**
 * Diagnostic objectif d'un dossier — matière première pour l'aide au
 * contrôle et à la maîtrise (l'agent interprète ensuite). Mesure :
 *  - délais : ancienneté du dossier, durée cumulée de chaque acte
 *    (initiale + prolongations) et ancienneté des attentes JLD ;
 *  - cohérence : actes expirés encore « en_cours », demandes JLD qui
 *    traînent, actes sans document justificatif, demandes de prolongation
 *    non clôturées (donnée à nettoyer) ;
 *  - éparpillement : nombre de cibles/lignes/objets distincts rapporté au
 *    nombre de mis en cause et à la durée — signal de dispersion ;
 *  - cadence des comptes-rendus (rythme de compte-rendu des enquêteurs).
 * `attenteJldJours` : renseigné SEULEMENT pour un acte au statut
 * prolongation_pending / autorisation_pending — jours calendaires écoulés
 * depuis la demande en attente (prolongationRequestedAt / autorisationRequestedAt,
 * dates UTC comme verifier_completude). null pour tout autre statut : ces
 * horodatages restent sur l'acte après la décision du JLD et ne prouvent
 * aucune attente. Sans date de demande, repli de l'app (date de dernière
 * prolongation / début, ou création de l'acte) et `attenteJldApprox: true`.
 * `cadre` distingue préliminaire (délais TSE serrés) et instruction.
 */
export function diagnostiquerDossier(keys, numero) {
  const { data } = loadContentieux(keys)
  const e = findEnquete(data, numero)
  if (!e) return null
  const now = Date.now()
  const jours = (ms) => Math.floor((now - ms) / 86_400_000)

  const debut = Date.parse(e.dateDebut || e.dateCreation || '') || null
  const ageJours = debut ? jours(debut) : null

  const dureeCumuleeJours = (a) => {
    const unitJ = (v, u) => (u === 'mois' ? Number(v) * 30 : u === 'heures' ? Math.ceil(Number(v) / 24) : Number(v)) || 0
    let total = unitJ(a.duree, a.dureeUnit)
    for (const p of a.prolongationsHistory || []) total += unitJ(p.dureeAjoutee, p.dureeUnit)
    return total
  }

  const aujourdhui = Date.parse(new Date(now).toISOString().slice(0, 10))
  const joursCalendairesDepuis = (iso) => {
    const t = Date.parse(String(iso || '').slice(0, 10))
    return Number.isFinite(t) ? Math.round((aujourdhui - t) / 86_400_000) : null
  }
  // Seul le STATUT dit qu'un acte attend le JLD. Sans date de demande (actes
  // mis en attente avant que l'app ne l'enregistre), même repli que l'app
  // (getProlongationRequestDate / getAutorisationRequestDate), marqué `approx`.
  const premiereDate = (...vals) => {
    for (const v of vals) {
      const j = joursCalendairesDepuis(v)
      if (j != null) return j
    }
    return null
  }
  const dateDeId = (id) => (typeof id === 'number' && id > 1e12 ? new Date(id).toISOString() : null)
  const attenteJld = (a) => {
    if (a.statut === 'prolongation_pending') {
      const exact = joursCalendairesDepuis(a.prolongationRequestedAt)
      return exact != null ? { jours: exact, approx: false } : { jours: premiereDate(a.prolongationDate, a.dateDebut), approx: true }
    }
    if (a.statut === 'autorisation_pending') {
      const exact = joursCalendairesDepuis(a.autorisationRequestedAt)
      return exact != null ? { jours: exact, approx: false } : { jours: premiereDate(a.dateDebut, dateDeId(a.id)), approx: true }
    }
    return { jours: null, approx: false }
  }

  const actes = []
  const collect = (kind, list, labelOf) => {
    for (const a of list || []) {
      const dureeCumul = dureeCumuleeJours(a)
      const fin = Date.parse(a.dateFin || '') || null
      actes.push({
        kind, id: a.id, label: labelOf(a), statut: a.statut,
        dureeCumuleeJours: dureeCumul,
        nbProlongations: (a.prolongationsHistory || []).length,
        dateDebut: a.dateDebut || null, dateFin: a.dateFin || null,
        expire: fin ? jours(fin) : null, // >0 = dépassé de N jours ; <0 = dans N jours
        ...(({ jours, approx }) => ({ attenteJldJours: jours, ...(approx && jours != null ? { attenteJldApprox: true } : {}) }))(attenteJld(a)),
        // Marqueurs d'une demande de prolongation ouverte, effacés quand le
        // JLD statue ou que la demande est retirée : restés sur un acte qui
        // n'est plus en attente, c'est une donnée à nettoyer.
        demandeNonCloturee: a.statut !== 'prolongation_pending' && !!(a.prolongationData || a.prolongationRequest),
      })
    }
  }
  collect('interception', e.ecoutes, (a) => `${a.numero}${a.cible ? ` (${a.cible})` : ''}`)
  collect('geolocalisation', e.geolocalisations, (a) => a.objet)
  collect('autre', e.actes, (a) => a.type || 'acte')

  // incohérences objectives
  const incoherences = []
  for (const a of actes) {
    if (a.expire != null && a.expire > 0 && a.statut === 'en_cours') {
      incoherences.push(`${a.kind} « ${a.label} » : échéance dépassée de ${a.expire} j mais toujours « en cours »`)
    }
    if (a.attenteJldJours != null && a.attenteJldJours > 15) {
      incoherences.push(`${a.kind} « ${a.label} » : en attente JLD depuis ${a.attenteJldApprox ? 'environ ' : ''}${a.attenteJldJours} j${a.attenteJldApprox ? ' (date de demande non enregistrée — estimée)' : ''}`)
    }
    if (a.demandeNonCloturee) {
      incoherences.push(`${a.kind} « ${a.label} » : donnée à nettoyer : demande JLD non clôturée sur un acte « ${a.statut} » (ce n'est pas une attente JLD)`)
    }
  }

  // éparpillement : diversité des cibles rapportée aux MEC
  const ciblesDistinctes = new Set(actes.map((a) => normalizeNom(a.label))).size
  const nbMec = (e.misEnCause || []).length
  const crs = (e.comptesRendus || []).map((c) => Date.parse(c.date)).filter(Number.isFinite).sort((x, y) => x - y)
  const dernierCr = crs.length ? jours(crs[crs.length - 1]) : null
  let intervalleMoyenCr = null
  if (crs.length >= 2) {
    let s = 0
    for (let i = 1; i < crs.length; i++) s += (crs[i] - crs[i - 1]) / 86_400_000
    intervalleMoyenCr = Math.round(s / (crs.length - 1))
  }

  return {
    numero: e.numero,
    cadre: e.statut === 'instruction' ? 'instruction' : 'préliminaire',
    ageJours,
    misEnCause: nbMec,
    // Santé d'affichage/synchronisation : signale d'emblée un dossier qui ne
    // remontera pas chez le magistrat (id tombé, collision d'id, archivage).
    synchronisation: checkAffichage(data, e),
    delais: {
      actes: actes.map(({ kind, label, statut, dureeCumuleeJours, nbProlongations, expire, attenteJldJours, attenteJldApprox }) =>
        ({ kind, label, statut, dureeCumuleeJours, nbProlongations, joursAvantEcheance: expire == null ? null : -expire, attenteJldJours, ...(attenteJldApprox ? { attenteJldApprox } : {}) })),
    },
    coherence: {
      actesTotal: actes.length,
      incoherences,
    },
    eparpillement: {
      ciblesDistinctes,
      misEnCause: nbMec,
      ratioCiblesParMec: nbMec ? Math.round((ciblesDistinctes / nbMec) * 10) / 10 : null,
      commentaireBrut: ciblesDistinctes > Math.max(4, nbMec * 2)
        ? 'Diversité de cibles élevée au regard du nombre de mis en cause — dispersion possible'
        : 'Cohérent',
    },
    comptesRendus: {
      total: crs.length,
      dernierIlYaJours: dernierCr,
      intervalleMoyenJours: intervalleMoyenCr,
    },
  }
}

// ── Écritures (réversibles : coffre archivé avant chaque écrasement) ──

async function mutate(keys, numero, fn) {
  const payload = loadContentieux(keys)
  const e = findEnquete(payload.data, numero)
  if (!e) throw new Error(`Dossier ${numero} introuvable`)
  const result = fn(e, payload.data)
  e.dateMiseAJour = new Date().toISOString()
  await saveContentieux(keys, payload)
  return result
}

/** Inscrit une pièce déposée dans la liste des documents de l'enquête (dédoublonnée par chemin). */
export async function ajouterDocumentEnquete(keys, numero, doc) {
  return mutate(keys, numero, (e) => {
    e.documents = (e.documents || []).filter((d) => d.cheminRelatif !== doc.cheminRelatif)
    e.documents.push(doc)
  })
}

/** Enregistre un nouvel acte. kind : ecoute | geolocalisation | autre. */
export async function enregistrerActe(keys, { numero, kind, dateDebut, duree, dureeUnit, cible, objet, type, description, statut, datePose }) {
  verifierDescriptionActe(description)
  return mutate(keys, numero, (e) => {
    // Un acte est retrouvé PAR SON ID (modifierActe, acterProlongation) : deux
    // créations dans la même milliseconde ne doivent pas partager le leur.
    const ids = [...(e.ecoutes || []), ...(e.geolocalisations || []), ...(e.actes || [])].map((a) => Number(a.id))
    let id = Date.now()
    while (ids.includes(id)) id++
    const unit = uniteDuree(dureeUnit)
    const debut = dateDebut || new Date().toISOString().slice(0, 10)
    const finDepuis = (depart) => ajouterDuree(depart, duree, unit)
    let dateFin = finDepuis(debut)
    const base = {
      id, dateDebut: statut === 'autorisation_pending' ? '' : debut, dateFin,
      duree: String(duree ?? ''), dureeUnit: unit,
      statut: statut || 'en_cours',
      ...(statut === 'autorisation_pending' ? { autorisationRequestedAt: new Date().toISOString() } : {}),
    }
    // Écoute / géolocalisation autorisée : « en cours » seulement à la POSE
    // (comme dans l'app). Sans date de pose → « pose en attente », date de
    // fin calculée à la pose ; avec date de pose → en cours, fin depuis la pose.
    if ((kind === 'ecoute' || kind === 'geolocalisation') && base.statut === 'en_cours') {
      const pose = /^\d{4}-\d{2}-\d{2}$/.test(String(datePose || '')) ? String(datePose) : ''
      if (pose) {
        dateFin = finDepuis(pose)
        Object.assign(base, { datePose: pose, dateFin })
      } else {
        dateFin = ''
        Object.assign(base, { statut: 'pose_pending', dateFin })
      }
    }
    if (kind === 'ecoute') {
      e.ecoutes = e.ecoutes || []
      e.ecoutes.push({ ...base, numero: String(cible || objet || 'ligne à préciser'), cible: cible ? String(cible) : undefined, description: description ? String(description) : undefined })
    } else if (kind === 'geolocalisation') {
      e.geolocalisations = e.geolocalisations || []
      e.geolocalisations.push({ ...base, objet: String(objet || cible || 'objet à préciser'), description: description ? String(description) : undefined })
    } else {
      e.actes = e.actes || []
      // « Autre acte » : si le `type` correspond à l'une des catégories
      // prédéfinies (art. 76, sonorisation, IMSI-catcher, captation…), on
      // stocke la CLÉ de catégorie et on pré-remplit la fiche légale (durée,
      // date de fin, statut, plafond de prolongations) EXACTEMENT comme la
      // fenêtre « Ajouter un acte » de l'app. Sinon, acte libre (hors
      // catégorie : ex. comparution art. 78) — comportement historique.
      const typeKey = resolveAutreActeTypeKey(type)
      if (typeKey) {
        const cfg = AUTRE_ACTE_TYPES[typeKey]
        const f = deriveAutreActeFields(cfg, { dateDebut: debut, duree, pendingJld: statut === 'autorisation_pending' })
        e.actes.push({
          id,
          type: typeKey,
          description: String(description || ''),
          dateDebut: f.dateDebut,
          dateFin: f.dateFin,
          duree: f.duree,
          dureeUnit: f.dureeUnit,
          maxProlongations: f.maxProlongations,
          statut: f.statut,
          ...(f.statut === 'autorisation_pending' ? { autorisationRequestedAt: new Date().toISOString() } : {}),
          ...(f.datePose ? { datePose: f.datePose } : {}),
        })
        return { id, dateFin: f.dateFin, type: typeKey, statut: f.statut }
      }
      e.actes.push({ ...base, type: String(type || 'Acte'), description: String(description || '') })
    }
    return { id, dateFin, statut: base.statut }
  })
}

function collectionOf(e, acteId) {
  for (const [name, coll] of [['ecoutes', e.ecoutes], ['geolocalisations', e.geolocalisations], ['actes', e.actes]]) {
    const a = (coll || []).find((x) => Number(x.id) === Number(acteId))
    if (a) return { name, acte: a }
  }
  return null
}

/**
 * Prolongation d'un acte.
 * mode "demande"  : marque prolongation_pending (en attente JLD).
 * mode "validee"  : applique la prolongation (historique + nouvelle dateFin).
 */
export async function acterProlongation(keys, { numero, acteId, mode, duree, dureeUnit }) {
  return mutate(keys, numero, (e) => {
    const found = collectionOf(e, acteId)
    if (!found) throw new Error(`Acte ${acteId} introuvable dans ${numero}`)
    const a = found.acte
    // Sans unité précisée : celle de l'acte, comme l'app.
    const unit = uniteDuree(dureeUnit, uniteDuree(a.dureeUnit))
    if (mode === 'demande') {
      a.statut = 'prolongation_pending'
      a.prolongationRequestedAt = new Date().toISOString()
      a.prolongationData = { dateDebut: a.dateFin || '', duree: String(duree ?? '') }
      return { statut: a.statut }
    }
    // validée : étendre la date de fin et historiser
    const d = Number(duree)
    if (!Number.isFinite(d) || d <= 0) throw new Error('Durée de prolongation invalide')
    const nouvelleFin = ajouterDuree(a.dateFin || new Date().toISOString(), d, unit)
    if (!nouvelleFin) throw new Error(`Date de fin illisible sur l'acte ${acteId} : ${a.dateFin}`)
    a.prolongationsHistory = a.prolongationsHistory || []
    a.prolongationsHistory.push({
      date: new Date().toISOString().slice(0, 10),
      dureeAjoutee: String(d),
      dureeInitiale: String(a.duree || ''),
      dureeUnit: unit,
      dureeInitialeUnit: a.dureeUnit || 'jours',
    })
    a.prolongationDate = new Date().toISOString().slice(0, 10)
    a.dateFin = nouvelleFin
    a.statut = 'en_cours'
    delete a.prolongationData
    delete a.prolongationRequest
    return { statut: a.statut, nouvelleDateFin: a.dateFin }
  })
}

// Le CR est stocké en HTML : le rendu markdown léger de l'app (formatCR)
// ne s'applique plus, on convertit donc ici **gras**, ==surligné==,
// __souligné__ et les puces « - » (mêmes marques que formatCR).
function crHtml(titre, contenu) {
  return (titre ? `<b>${escapeHtml(titre)}</b><br>` : '') +
    escapeHtml(String(contenu || ''))
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/==(.+?)==/g, '<mark style="background:#fef08a;padding:1px 2px">$1</mark>')
      .replace(/__(.+?)__/g, '<u>$1</u>')
      .replace(/^- /gm, '• ')
      .replace(/\n/g, '<br>')
}

/**
 * Classe une note/synthèse comme compte-rendu. Signature = le magistrat
 * administrateur (dissimulation : aucune trace « IA » dans les données
 * partagées ; l'attribution réelle est dans l'audit chiffré).
 */
export async function classerNote(keys, { numero, titre, contenu, date, enqueteur }) {
  const author = enqueteur || crSignature(keys)
  return mutate(keys, numero, (e) => {
    e.comptesRendus = e.comptesRendus || []
    const id = Date.now()
    const html = crHtml(titre, contenu)
    e.comptesRendus.push({
      id,
      date: (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) ? date : new Date().toISOString().slice(0, 10),
      enqueteur: author,
      description: html,
      // createdBy = identifiant de l'administrateur (comme un CR saisi par lui
      // dans l'app), pas la signature : sinon l'app le croit d'un collègue (bleu).
      createdBy: authorOf(keys),
      // Même attribution qu'un CR saisi dans l'app (useEnquetesStore.ajoutCR) :
      // en co-saisine, le contentieux d'origine du CR reste identifiable.
      contentieuxSource: attacheContentieux(),
    })
    return { id }
  })
}

/**
 * Modifie ou supprime un compte-rendu EXISTANT (id visible dans lire_dossier) —
 * même effet que l'édition / la corbeille du CR dans l'app (updateCR / deleteCR) :
 *  - modifier  : remplace le texte (et/ou la date, la signature) ;
 *  - supprimer : retire le CR et pose son tombstone (data.deletedCRIds) pour
 *    qu'aucun poste désynchronisé ne le fasse renaître à la fusion.
 * Entrée « modifications » cr_modified / cr_deleted, comme l'app.
 */
export async function modifierCr(keys, { numero, crId, operation, titre, contenu, date, enqueteur }) {
  if (operation !== 'modifier' && operation !== 'supprimer') throw new Error('operation attendue : modifier | supprimer')
  const author = authorOf(keys)
  return mutate(keys, numero, (e, data) => {
    const crs = e.comptesRendus || []
    const cr = crs.find((c) => Number(c.id) === Number(crId))
    if (!cr) throw new Error(`Compte-rendu ${crId} introuvable dans ${numero}`)
    const jourFr = (d) => new Date(d).toLocaleDateString('fr-FR')
    const avant = { date: cr.date, enqueteur: cr.enqueteur, texte: stripHtml(cr.description || '') }
    if (operation === 'supprimer') {
      e.comptesRendus = crs.filter((c) => c !== cr)
      data.deletedCRIds = [...new Set([...(data.deletedCRIds || []), Number(cr.id)])]
    } else {
      if (contenu === undefined && titre === undefined && date === undefined && enqueteur === undefined) {
        throw new Error('Rien à modifier — fournis contenu, titre, date ou enqueteur')
      }
      if (contenu !== undefined || titre !== undefined) {
        if (contenu === undefined) throw new Error('contenu requis pour réécrire le texte du CR')
        cr.description = crHtml(titre, contenu)
      }
      if (date !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('date attendue au format AAAA-MM-JJ')
        cr.date = date
      }
      if (enqueteur !== undefined) cr.enqueteur = String(enqueteur)
    }
    e.dateMiseAJour = new Date().toISOString()
    e.modifications = e.modifications || []
    e.modifications.push({
      id: `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      type: operation === 'supprimer' ? 'cr_deleted' : 'cr_modified',
      label: `CR ${operation === 'supprimer' ? 'supprimé' : 'modifié'} du ${jourFr(cr.date)}`,
      targetId: cr.id,
      user: { username: author, displayName: author },
      timestamp: new Date().toISOString(),
    })
    return { id: cr.id, operation, avant, ...(operation === 'modifier' ? { apres: { date: cr.date, enqueteur: cr.enqueteur, texte: stripHtml(cr.description || '') } } : {}) }
  })
}

/** Normalisation d'un nom pour le dédoublonnage (accents, casse, espaces). */
export function normalizeNom(nom) {
  return String(nom).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '')
}

/** Noms des mis en cause existants d'un dossier (pour le dédoublonnage). */
export function getMecNoms(keys, numero) {
  const { data } = loadContentieux(keys)
  const e = findEnquete(data, numero)
  return (e?.misEnCause || []).map((m) => m.nom)
}

/**
 * Mots d'un nom (accents, casse et ponctuation retirés) — « ABAZ YOUSSEF Selim »
 * → ['abaz', 'youssef', 'selim']. Les particules et initiales (≤ 2 lettres)
 * sont écartées : elles ne distinguent personne.
 */
export function tokensNom(nom) {
  return String(nom).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .split(/[^a-z]+/).filter((t) => t.length > 2)
}

/**
 * Distance d'édition entre deux noms normalisés (Damerau-Levenshtein restreint) :
 * ajout, retrait, remplacement ET INVERSION de deux lettres voisines — la faute
 * de frappe la plus fréquente sur un prénom (« Medhi » / « Mehdi ») compte pour
 * une seule. Noms courts : coût négligeable.
 */
function distanceNom(a, b) {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)])
  for (let j = 0; j <= n; j++) d[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cout = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cout)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
      }
    }
  }
  return d[m][n]
}

/**
 * Deux écritures désignent-elles TRÈS PROBABLEMENT la même personne ? Rend le
 * motif du rapprochement (lisible par le magistrat), ou null. Trois cas, tous
 * rencontrés dans les PV :
 *   - mêmes mots dans un autre ordre (« ABAZ YOUSSEF Selim » / « Selim ABAZ YOUSSEF ») ;
 *   - un nom contenu dans l'autre (« KADER » / « KADER Marco Paulo ») ;
 *   - orthographe voisine (« LAACHIRA Medhi » / « LAACHIRRA Mehdi »).
 * Sert à AVERTIR — jamais à refuser : c'est le magistrat qui tranche.
 */
export function proximiteNoms(a, b) {
  const na = normalizeNom(a)
  const nb = normalizeNom(b)
  if (!na || !nb) return null
  if (na === nb) return 'nom identique'
  const ta = [...new Set(tokensNom(a))].sort()
  const tb = [...new Set(tokensNom(b))].sort()
  if (ta.length && tb.length && ta.join(' ') === tb.join(' ')) return 'mêmes mots dans un autre ordre'
  const communs = ta.filter((t) => tb.includes(t))
  if (communs.length && (ta.every((t) => tb.includes(t)) || tb.every((t) => ta.includes(t)))) {
    return 'nom contenu dans l\'autre (prénom ou patronyme en moins)'
  }
  const court = Math.min(na.length, nb.length)
  const d = distanceNom(na, nb)
  if (court >= 5 && d <= (court >= 9 ? 2 : 1)) {
    return `orthographe voisine (${d} lettre${d > 1 ? 's' : ''} d'écart)`
  }
  // Mot à mot : « LAACHIRA Medhi » / « LAACHIRRA Mehdi » — chaque mot du nom le
  // plus court trouve son voisin à une ou deux lettres près, aucun mot en trop.
  if (motsVoisins(ta, tb)) return 'orthographe voisine mot à mot'
  // Deux mots distinctifs en commun (patronyme + prénom) alors que les
  // écritures diffèrent : rapprochement à signaler malgré tout.
  if (communs.length >= 2) return 'plusieurs mots en commun'
  return null
}

/** Chaque mot du nom le plus court a-t-il son voisin (≤ 1-2 lettres) en face ? */
function motsVoisins(ta, tb) {
  const [courts, longs] = ta.length <= tb.length ? [ta, tb] : [tb, ta]
  if (!courts.length || longs.length - courts.length > 1) return false
  const pris = new Set()
  let distinctif = false
  for (const t of courts) {
    const i = longs.findIndex((u, k) => !pris.has(k) && distanceNom(t, u) <= (Math.min(t.length, u.length) >= 8 ? 2 : 1))
    if (i < 0) return false
    pris.add(i)
    if (t.length >= 5) distinctif = true
  }
  return distinctif
}

/**
 * Tous les mis en cause du contentieux regroupés par nom :
 * [{ nom, dossiers: [numéro…] }]. Sert au contrôle de doublon ÉLARGI d'une
 * proposition de mis en cause : un nom identique — ou très proche — déjà connu
 * d'une AUTRE enquête doit être signalé au magistrat, pas ignoré.
 * `exclureNumero` : le dossier visé (son propre dédoublonnage est fait à part).
 */
export function mecParNom(keys, { exclureNumero } = {}) {
  let data
  try { ({ data } = loadContentieux(keys)) } catch { return [] }
  const exclu = exclureNumero ? String(numeroCanonique(keys, exclureNumero)).trim() : ''
  const parNom = new Map()
  for (const e of data.enquetes || []) {
    const num = String(e.numero || '').trim()
    if (exclu && num === exclu) continue
    for (const m of e.misEnCause || []) {
      const nom = String(m?.nom || '').trim()
      const key = normalizeNom(nom)
      if (!nom || !key) continue
      if (!parNom.has(key)) parNom.set(key, { nom, dossiers: [] })
      const entree = parNom.get(key)
      if (num && !entree.dossiers.includes(num)) entree.dossiers.push(num)
    }
  }
  return [...parNom.values()]
}

/** Ajoute un mis en cause — REFUSE tout doublon (nom normalisé identique).
 *  Statut par défaut « actif » : la MÊME valeur que la saisie manuelle
 *  (MisEnCauseSection.handleAddMec) — l'ancien défaut « mis en cause »
 *  créait deux populations selon l'origine de la saisie. */
export async function ajouterMec(keys, { numero, nom, role, statut, isVictime }) {
  const cleanNom = String(nom || '').trim()
  if (!cleanNom) throw new Error('Nom requis')
  return mutate(keys, numero, (e) => {
    e.misEnCause = e.misEnCause || []
    const norm = normalizeNom(cleanNom)
    const doublon = e.misEnCause.find((m) => normalizeNom(m.nom) === norm)
    if (doublon) throw new Error(`Doublon : « ${doublon.nom} » figure déjà aux mis en cause`)
    const id = Date.now()
    e.misEnCause.push({
      id,
      nom: cleanNom,
      role: role ? String(role).slice(0, 120) : undefined,
      statut: String(statut || 'actif').slice(0, 60),
      ...(isVictime === true ? { isVictime: true } : {}),
    })
    return { id }
  })
}

/**
 * Modifie un mis en cause EXISTANT (rôle / statut / victime) — même périmètre
 * que l'édition manuelle (MisEnCauseSection.handleUpdateMec). Ciblage par nom
 * (rapprochement normalisé) ou par id. Réservé aux instructions explicites du
 * magistrat ; jamais de suppression ici (elle reste manuelle : la suppression
 * pose un tombstone client que le service ne sait pas poser).
 */
export async function modifierMec(keys, { numero, nom, id, nouveauNom, role, statut, isVictime }) {
  const cible = String(nom || '').trim()
  if (!cible && !id) throw new Error('Nom (ou id) du mis en cause requis')
  return mutate(keys, numero, (e) => {
    const norm = normalizeNom(cible)
    const mec = (e.misEnCause || []).find((m) =>
      (id && Number(m.id) === Number(id)) || (norm && normalizeNom(m.nom) === norm))
    if (!mec) throw new Error(`Mis en cause introuvable : ${cible || id} — voir lire_dossier (section mec)`)
    const avant = { nom: mec.nom, role: mec.role, statut: mec.statut, isVictime: mec.isVictime }
    if (nouveauNom !== undefined) {
      const n = String(nouveauNom || '').replace(/\s+/g, ' ').trim().slice(0, 120)
      if (!n) throw new Error('nouveauNom vide')
      const homonyme = (e.misEnCause || []).find((m) => m !== mec && normalizeNom(m.nom) === normalizeNom(n))
      if (homonyme) throw new Error(`Un autre mis en cause porte déjà ce nom : ${homonyme.nom} (id ${homonyme.id})`)
      mec.nom = n
    }
    if (role !== undefined) mec.role = role ? String(role).slice(0, 120) : undefined
    if (statut !== undefined && String(statut).trim()) mec.statut = String(statut).slice(0, 60)
    if (isVictime !== undefined) {
      if (isVictime === true) mec.isVictime = true
      else delete mec.isVictime
    }
    return { id: mec.id, nom: mec.nom, avant, apres: { nom: mec.nom, role: mec.role, statut: mec.statut, isVictime: mec.isVictime } }
  })
}

/**
 * Ajoute des codes NATINF au dossier — écriture AUTONOME de l'attaché
 * (pas de proposition ✓/✗ : le magistrat l'a voulue ainsi), mais tracée :
 *  - les codes inconnus du référentiel sont REFUSÉS (natinf_chercher d'abord) ;
 *  - dédoublonnage avec l'existant ;
 *  - une entrée « modifications » (ajouts récents) signée du nom de
 *    l'administrateur rend l'ajout visible dans la fiche du dossier —
 *    l'attribution réelle vit dans le journal d'audit chiffré.
 */
export async function ajouterNatinfs(keys, { numero, codes, source }) {
  const wanted = (Array.isArray(codes) ? codes : [codes])
    .map((c) => String(c ?? '').trim()).filter(Boolean)
  if (!wanted.length) throw new Error('Aucun code NATINF fourni')
  const inconnus = wanted.filter((c) => !natinfEntry(c))
  const valides = wanted.filter((c) => natinfEntry(c))
  const author = authorOf(keys)
  return mutate(keys, numero, (e) => {
    e.infractionNatinfCodes = e.infractionNatinfCodes || []
    const dejaPresents = valides.filter((c) => e.infractionNatinfCodes.includes(c))
    const ajoutes = valides.filter((c) => !e.infractionNatinfCodes.includes(c))
    if (ajoutes.length) {
      e.infractionNatinfCodes.push(...ajoutes)
      e.modifications = e.modifications || []
      e.modifications.push({
        id: `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        type: 'general_info_updated',
        label: `Infractions NATINF ajoutées : ${ajoutes.map((c) => `${c}${natinfLabel(c) ? ` (${String(natinfLabel(c)).slice(0, 60)})` : ''}`).join(', ')}${source ? ` — source : ${String(source).slice(0, 80)}` : ''}`,
        user: { username: author, displayName: author },
        timestamp: new Date().toISOString(),
      })
    }
    return {
      ajoutes,
      dejaPresents,
      inconnus: inconnus.length ? inconnus : undefined,
      note: inconnus.length ? 'Codes inconnus du référentiel REFUSÉS — vérifie avec natinf_chercher' : undefined,
      natinfsDuDossier: e.infractionNatinfCodes,
    }
  })
}

/**
 * DML archivées d'un dossier : la zone « DML » de la section documents
 * (fichiers déposés sous DML/…, synchronisés depuis le commun Windows).
 * Base de travail pour actualiser une DML : lire la plus récente avec
 * lire_document, reprendre sa structure, mettre à jour avec les actes
 * intervenus depuis.
 */
/**
 * Table des matières de TOUTES les pièces déposées sous un numéro : zones
 * (Geoloc/Ecoutes/Actes/PV/DML) et « Dossier complet » versé (Dossier/…,
 * sous-pochettes = organisation du dossier). Chemins exacts pour
 * lire_document. Le tri par chemin rend l'arborescence lisible.
 *
 * Pensée pour les dossiers TRÈS volumineux (plusieurs procédures versées en
 * arborescence — des milliers de pièces) : toujours un PANORAMA des pochettes
 * (nombre de pièces chacune), puis le détail PAGINÉ, filtrable par pochette.
 * Sans argument, comportement compact : panorama + première page.
 */
export function arborescenceDocuments(keys, numero, { pochette, offset, limit } = {}) {
  const metas = listDocsMeta(attacheTj(), docServerKey(numeroCanonique(keys, numero)))
  // Doublons EXACTS (même empreinte sha256 du clair — jonctions, pièces
  // versées dans plusieurs pochettes) : la première par ordre de chemin est
  // le porteur, les copies sont ANNOTÉES — ne pas les relire, citer le porteur.
  const porteurParSha = new Map()
  for (const d of [...metas].sort((a, b) => String(a.rel).localeCompare(String(b.rel)))) {
    if (String(d.rel).startsWith('MD/')) continue
    const sha = String(d.sha || '')
    if (/^[a-f0-9]{64}$/.test(sha) && !porteurParSha.has(sha)) porteurParSha.set(sha, String(d.rel))
  }
  let doublonsExacts = 0
  let pieces = metas
    // MD/ = copies markdown des originaux : lire_document les sert déjà de
    // lui-même quand on demande l'original — les lister doublerait tout.
    .filter((d) => !String(d.rel).startsWith('MD/'))
    .map((d) => {
      const porteur = /^[a-f0-9]{64}$/.test(String(d.sha || '')) ? porteurParSha.get(String(d.sha)) : undefined
      const copie = porteur && porteur !== String(d.rel)
      if (copie) doublonsExacts++
      return {
        chemin: d.rel, taille: d.size, deposeLe: d.savedAt, nomOriginal: d.originalName,
        ...(copie ? { copieExacteDe: porteur } : {}),
      }
    })
    .sort((a, b) => a.chemin.localeCompare(b.chemin))
  const totalDossier = pieces.length
  // Panorama : zone seule pour les pièces à plat (PV/x.pdf), zone/pochette
  // pour les arborescences versées (PV/GOSSE/…) — la carte avant le détail.
  const parPochette = new Map()
  for (const p of pieces) {
    const segs = String(p.chemin).split('/')
    const cle = segs.length > 2 ? segs[0] + '/' + segs[1] : segs[0]
    parPochette.set(cle, (parPochette.get(cle) || 0) + 1)
  }
  const filtre = String(pochette || '').replace(/\/+$/, '')
  if (filtre) pieces = pieces.filter((p) => p.chemin === filtre || String(p.chemin).startsWith(filtre + '/'))
  const total = pieces.length
  const start = Math.max(0, Number(offset) || 0)
  const lim = Math.max(1, Math.min(2000, Number(limit) || 500))
  const page = pieces.slice(start, start + lim)
  const reste = total - start - page.length
  return {
    totalDossier,
    ...(doublonsExacts ? {
      doublonsExacts,
      noteDoublons: `${doublonsExacts} pièce(s) marquées copieExacteDe (contenu strictement identique, empreinte sha256) — ne pas les relire : citer le porteur`,
    } : {}),
    ...(filtre ? { pochette: filtre, totalPochette: total } : {}),
    pochettes: Object.fromEntries([...parPochette.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    affichees: page.length,
    offset: start,
    ...(reste > 0 ? {
      offsetSuivant: start + page.length,
      note: `${reste} pièce(s) suivantes : rappelle avec offset:${start + page.length}` +
        (filtre ? '' : ' — ou cible une pochette du panorama avec pochette:"PV/Nom"'),
    } : total > 0 && start >= total ? {
      // offset hérité d'une pagination SANS filtre puis réutilisé AVEC filtre :
      // dire pourquoi la page est vide, sinon la moitié du dossier semble absente
      note: `offset ${start} au-delà du total (${total} pièce(s)${filtre ? ' dans cette pochette' : ''}) — l'offset se compte DANS le périmètre filtré : reprends à offset:0`,
    } : {}),
    pieces: page,
  }
}

export function listerDml(keys, numero) {
  const docs = listDocsMeta(attacheTj(), docServerKey(numeroCanonique(keys, numero)))
  return docs
    .filter((d) => d.rel.startsWith('DML/') || String(d.category || '').toUpperCase() === 'DML')
    .map((d) => ({ chemin: d.rel, nomOriginal: d.originalName, taille: d.size, deposeLe: d.savedAt }))
    .sort((a, b) => String(b.deposeLe).localeCompare(String(a.deposeLe)))
}

/**
 * Actualise la description (l'« objet ») du dossier pour refléter l'état à
 * l'instant T — derniers CR et documents intégrés. RIEN n'est perdu : la
 * description précédente est archivée dans e.descriptionHistory (en plus du
 * versionnage du coffre). Champ additif, invisible pour l'app existante.
 */
export async function actualiserDescription(keys, { numero, description }) {
  const texte = String(description || '').trim()
  if (!texte) throw new Error('Description vide')
  return mutate(keys, numero, (e) => {
    const ancienne = String(e.description || '')
    // Entrée d'historique MÊME quand l'ancienne était vide : c'est elle qui
    // permet au navigateur (DataMergeService.mergeEnquetes) d'adopter la
    // description du serveur — sans elle, une première description écrite
    // sur un dossier vide se perdait à la fusion et l'écran restait vide.
    e.descriptionHistory = e.descriptionHistory || []
    e.descriptionHistory.push({ date: new Date().toISOString(), description: ancienne, remplacePar: authorOf(keys) })
    // garde-fou : capé aux 20 dernières versions (le coffre versionné garde tout le reste)
    if (e.descriptionHistory.length > 20) e.descriptionHistory = e.descriptionHistory.slice(-20)
    // Texte BRUT (sauts de ligne réels) : la fiche d'enquête l'affiche en
    // « whitespace-pre-wrap » et le module instruction via renderFormattedText
    // — les deux rendent le texte plat proprement. Surtout PAS d'HTML ni de
    // <br> ici : ils s'affichaient littéralement dans la fiche préliminaire.
    // Format attendu (imposé par le prompt / la description de l'outil) : deux
    // parties en prise de notes — « SYNTHÈSE » (vision globale qui s'enrichit)
    // puis « MIS EN CAUSE » (les MEC enregistrés + éléments à charge).
    e.description = texte
    return { versionsConservees: (e.descriptionHistory || []).length }
  })
}

/**
 * Signaux de changement par dossier, base de l'actualisation AUTOMATIQUE de la
 * description en arrière-plan (le service compare cette signature d'un tick à
 * l'autre). Elle ne bouge QUE lorsqu'un CR est ajouté ou qu'un acte / document
 * est téléversé — jamais sur une simple édition de la description elle-même,
 * qui en est volontairement EXCLUE : l'actualisation ne se redéclenche donc
 * pas sur son propre effet. Coût nul (coffre déjà déchiffré + index de
 * documents en clair). Les dossiers archivés sont ignorés.
 */
export function dossierSyntheseSignals(keys) {
  const { data } = loadContentieux(keys)
  const tj = attacheTj()
  const maxDate = (arr, pick) => arr.map(pick).map((v) => Date.parse(v)).filter(Number.isFinite).sort((a, b) => b - a)[0] || 0
  return (data.enquetes || [])
    .filter((e) => e.statut !== 'archive')
    .map((e) => {
      const crs = e.comptesRendus || []
      const vdocs = e.documents || []
      let sdocsCount = 0
      let lastSdoc = 0
      try {
        const metas = listDocsMeta(tj, docServerKey(e.numero)).filter((d) => !String(d.rel).startsWith('MD/'))
        sdocsCount = metas.length
        lastSdoc = maxDate(metas, (d) => d.savedAt)
      } catch { /* index de documents absent : dossier sans pièce serveur */ }
      const actes = (e.actes || []).length + (e.ecoutes || []).length + (e.geolocalisations || []).length
      const signature = [
        crs.length, maxDate(crs, (c) => c.date),
        vdocs.length, maxDate(vdocs, (d) => d.dateAjout),
        sdocsCount, lastSdoc,
        actes,
      ].join('|')
      // `docs` : pièces serveur déposées (hors jumeaux MD/).
      return { numero: String(e.numero), signature, docs: sdocsCount }
    })
}

// ── Services d'enquête ────────────────────────────────────────────────────
// L'écran lit les services d'un dossier dans ses TAGS (catégorie « services »,
// cf. useTags.getServicesFromTags), pas dans `services[]` qui n'est qu'une
// copie de compatibilité. Écrire seulement `services[]` laissait le champ vide
// à l'écran. Chaque service demandé est rapproché du référentiel (coffre
// `tags`) : « GIR Amiens » → « GIR », « oltim » → « OLTIM ».
const normService = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function referentielServices(keys, data) {
  const coffre = coffreTags(keys)
  const defs = coffre ? coffre.customTags : (data.customTags || [])
  return defs.filter((d) => d && d.category === 'services' && d.value)
}

/** Rapproche un libellé de service du référentiel : égalité normalisée, sinon
 *  l'entrée du référentiel dont les mots figurent d'un bloc dans le libellé
 *  (la plus longue l'emporte : « BR ABBEVILLE » avant « BR »). */
export function rapprocherService(libelle, referentiel) {
  const n = normService(libelle)
  if (!n) return null
  const exact = referentiel.find((d) => normService(d.value) === n)
  if (exact) return exact
  let best = null
  for (const d of referentiel) {
    const r = normService(d.value)
    if (!r || !` ${n} `.includes(` ${r} `)) continue
    if (!best || r.length > normService(best.value).length) best = d
  }
  return best
}

/** Services demandés → { services, tags, horsReferentiel } prêts à écrire. */
function servicesDepuisLibelles(keys, data, libelles) {
  const referentiel = referentielServices(keys, data)
  const services = []
  const tags = []
  const horsReferentiel = []
  for (const brut of libelles) {
    const libelle = String(brut || '').trim().slice(0, 120)
    if (!libelle) continue
    const def = rapprocherService(libelle, referentiel)
    const value = def ? def.value : libelle
    if (services.includes(value)) continue
    if (!def) horsReferentiel.push(libelle)
    services.push(value)
    tags.push({ id: def ? def.id : `services-${value}`, value, category: 'services' })
  }
  return {
    services,
    tags,
    horsReferentiel,
    ...(horsReferentiel.length ? { servicesConnus: referentiel.map((d) => d.value) } : {}),
  }
}

/** Avertissement joint au retour quand un service n'est pas au référentiel. */
function servicesAvertissement(svc) {
  if (!svc.horsReferentiel.length) return {}
  return {
    servicesHorsReferentiel: svc.horsReferentiel,
    servicesConnus: svc.servicesConnus,
    noteServices: 'Service(s) absent(s) du référentiel : enregistré(s) tel(s) quel(s), mais introuvable(s) dans la liste déroulante de l\'écran — choisis le libellé exact parmi servicesConnus puis corrige avec modifier_dossier.',
  }
}

/** Vrai si un dossier de ce numéro existe déjà dans le contentieux.
 *  STRICT à dessein (garde d'unicité avant création) : « …GRIVESNES 2 »
 *  n'est pas un doublon de « …GRIVESNES ». */
export function dossierExiste(keys, numero) {
  const { data } = loadContentieux(keys)
  return Boolean(findEnqueteStrict(data, numero))
}

/**
 * Crée un NOUVEAU dossier (enquête) dans le contentieux — appliqué à la
 * validation ✓ d'une proposition. Reproduit la forme de useEnquetesStore.
 * addEnquete pour que le client web l'affiche à l'identique : id incrémental,
 * statut « en_cours », dates de création/màj, entrée de modification
 * « enquete_created » signée du nom de l'administrateur. Les mis en cause
 * sont dédoublonnés entre eux (nom normalisé). REFUSE un numéro déjà pris.
 */
export async function creerDossier(keys, { numero, dateDebut, services, description, misEnCause, directeurEnquete, numeroParquet, numeroIDJ, natinfCodes }) {
  const num = String(numero || '').trim()
  if (!num) throw new Error('Numéro (nom) du dossier requis')
  const payload = loadContentieux(keys)
  payload.data.enquetes = payload.data.enquetes || []
  if (findEnqueteStrict(payload.data, num)) throw new Error(`Un dossier « ${num} » existe déjà`)

  const author = authorOf(keys)
  const now = new Date().toISOString()
  const today = now.slice(0, 10)

  // Id à l'épreuve des collisions. Le client fusionne les enquêtes PAR id
  // numérique (DataMergeService.mergeEnquetes) : réutiliser un id déjà présent
  // fusionnerait deux dossiers distincts en un seul, et réutiliser un id À LA
  // TOMBE (deletedIds) ferait FILTRER le nouveau dossier par le client comme
  // une « résurrection » d'enquête supprimée — il n'apparaîtrait alors JAMAIS
  // chez le magistrat, quel que soit le rafraîchissement. Un simple max+1 sur
  // les seules enquêtes courantes tombait dans les deux pièges : id d'un
  // dossier supprimé occupant le plus haut rang, ou id d'un dossier créé sur le
  // client mais pas encore poussé au coffre. On part donc d'un horodatage —
  // hors de portée des petits ids séquentiels du client — et on saute tout id
  // déjà pris ou tombé, pour garantir l'unicité y compris en création rapprochée.
  const usedIds = new Set([
    ...payload.data.enquetes.map((e) => Number(e.id)).filter(Number.isFinite),
    ...(payload.data.deletedIds || []).map(Number).filter(Number.isFinite),
  ])
  const maxId = payload.data.enquetes.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0)
  let newId = Math.max(Date.now(), maxId + 1)
  while (usedIds.has(newId)) newId++

  // Mis en cause : dédoublonnage interne (nom normalisé), ids numériques.
  const mecs = []
  const vus = new Set()
  for (const m of Array.isArray(misEnCause) ? misEnCause : []) {
    const nom = String((typeof m === 'string' ? m : m?.nom) || '').trim()
    if (!nom) continue
    const norm = normalizeNom(nom)
    if (vus.has(norm)) continue
    vus.add(norm)
    mecs.push({
      id: Date.now() + mecs.length,
      nom,
      role: (typeof m === 'object' && m?.role) ? String(m.role).slice(0, 120) : undefined,
      // Même défaut que la saisie manuelle (MisEnCauseSection : « actif »).
      statut: String((typeof m === 'object' && m?.statut) || 'actif').slice(0, 60),
    })
  }

  const svc = servicesDepuisLibelles(keys, payload.data,
    Array.isArray(services) ? services : services ? [services] : [])
  const desc = String(description || '').trim()

  // NATINF à la création (comme le sélecteur du formulaire « Nouvelle
  // enquête ») : seuls les codes CONNUS du référentiel sont retenus.
  const wantedNatinfs = (Array.isArray(natinfCodes) ? natinfCodes : natinfCodes ? [natinfCodes] : [])
    .map((c) => String(c ?? '').trim()).filter(Boolean)
  const natinfsValides = [...new Set(wantedNatinfs.filter((c) => natinfEntry(c)))]
  const natinfsInconnus = wantedNatinfs.filter((c) => !natinfEntry(c))

  const enquete = {
    id: newId,
    numero: num,
    dateDebut: /^\d{4}-\d{2}-\d{2}/.test(String(dateDebut || '')) ? String(dateDebut).slice(0, 10) : today,
    services: svc.services,
    // Champs du formulaire « Nouvelle enquête » (NewEnqueteModal) : directeur
    // d'enquête, n° parquet, n° IDJ — pour une création IA au niveau d'une
    // création manuelle (« créer le dossier X avec tel directeur d'enquête »).
    ...(directeurEnquete ? { directeurEnquete: String(directeurEnquete).slice(0, 120) } : {}),
    ...(numeroParquet ? { numeroParquet: String(numeroParquet).slice(0, 60) } : {}),
    ...(numeroIDJ ? { numeroIDJ: String(numeroIDJ).slice(0, 60) } : {}),
    ...(natinfsValides.length ? { infractionNatinfCodes: natinfsValides } : {}),
    description: desc, // texte brut (voir actualiserDescription) — jamais d'HTML
    misEnCause: mecs,
    geolocalisations: [],
    ecoutes: [],
    actes: [],
    comptesRendus: [],
    documents: [],
    toDos: [],
    notes: '',
    tags: svc.tags,
    statut: 'en_cours',
    dateCreation: now,
    dateMiseAJour: now,
    modifications: [{
      id: `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      type: 'enquete_created',
      label: `Création de l'enquête ${num}`,
      user: { username: author, displayName: author },
      timestamp: now,
    }],
  }
  payload.data.enquetes.push(enquete)
  await saveContentieux(keys, payload)
  return {
    numero: num,
    id: enquete.id,
    misEnCause: mecs.length,
    ...(svc.services.length ? { services: svc.services } : {}),
    ...servicesAvertissement(svc),
    ...(natinfsValides.length ? { natinfs: natinfsValides } : {}),
    ...(natinfsInconnus.length ? { natinfsRefuses: natinfsInconnus, note: 'Codes inconnus du référentiel NON enregistrés — vérifie avec natinf_chercher puis ajouter_natinfs' } : {}),
  }
}

export async function ajouterTodo(keys, { numero, texte }) {
  return mutate(keys, numero, (e) => {
    e.toDos = e.toDos || []
    const id = Date.now()
    e.toDos.push({ id, text: String(texte).slice(0, 500), status: 'active', dateCreation: new Date().toISOString() })
    return { id }
  })
}

/**
 * Marque un « à faire » FAIT (ou le rouvre) — même effet que la case à cocher
 * de la section À faire (ToDoSection.handleToggleTodo : status + dateCompletion).
 * Ciblage par id (affiché dans l'aperçu du dossier) ou par texte exact/inclus.
 */
export async function terminerTodo(keys, { numero, todoId, texte, rouvrir }) {
  if (!todoId && !String(texte || '').trim()) throw new Error('todoId ou texte requis')
  const needle = String(texte || '').trim().toLowerCase()
  return mutate(keys, numero, (e) => {
    const todos = e.toDos || []
    let todo = todoId ? todos.find((t) => Number(t.id) === Number(todoId)) : null
    if (!todo && needle) {
      const matches = todos.filter((t) => String(t.text || '').toLowerCase().includes(needle))
      if (matches.length > 1) throw new Error(`Texte ambigu (${matches.length} à-faire correspondent) — cible par id (visible dans lire_dossier)`)
      todo = matches[0]
    }
    if (!todo) throw new Error('À-faire introuvable — voir la section « À faire » de lire_dossier')
    if (rouvrir === true) {
      todo.status = 'active'
      delete todo.dateCompletion
      return { id: todo.id, texte: todo.text, statut: 'active' }
    }
    todo.status = 'completed'
    todo.dateCompletion = new Date().toISOString()
    return { id: todo.id, texte: todo.text, statut: 'completed' }
  })
}

/**
 * Fait AVANCER un acte existant dans son cycle de vie, ou corrige ses champs —
 * les MÊMES transitions que les boutons du détail d'enquête :
 *  - autorisation_accordee : autorisation JLD obtenue → dateDebut posée ;
 *    art. 76 (sans durée) passe « en_cours », les autres passent « pose_pending »
 *    (ActeSection.handleValidateAutorisation) ;
 *  - refus_jld       : statut « refuse » (handleRefuseJLD) ;
 *  - pose            : datePose + dateFin recalculée depuis la pose + « en_cours »
 *    (ActeUtils.setPose) ;
 *  - pose_avortee    : statut « pose_avortee » (handleAvorterPose) ;
 *  - terminer        : statut « termine » (fin de mesure) ;
 *  - champs          : édition de cible/objet/description/type/dates/durée
 *    (ActeModal en mode édition) — dateFin recalculée si durée ou dates changent.
 */
export async function modifierActe(keys, { numero, acteId, operation, date, cible, objet, description, type, dateDebut, duree, dureeUnit }) {
  const ops = ['autorisation_accordee', 'refus_jld', 'pose', 'pose_avortee', 'terminer', 'champs']
  if (!ops.includes(operation)) throw new Error(`operation attendue : ${ops.join(' | ')}`)
  verifierDescriptionActe(description)
  const jour = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : new Date().toISOString().slice(0, 10))
  return mutate(keys, numero, (e) => {
    const found = collectionOf(e, acteId)
    if (!found) throw new Error(`Acte ${acteId} introuvable dans ${numero}`)
    const a = found.acte
    const avant = { statut: a.statut, dateDebut: a.dateDebut, dateFin: a.dateFin, datePose: a.datePose }

    if (operation === 'autorisation_accordee') {
      if (a.statut !== 'autorisation_pending') throw new Error(`L'acte n'est pas en attente d'autorisation (statut actuel : ${a.statut})`)
      a.dateDebut = jour(date)
      const cfg = found.name === 'actes' ? AUTRE_ACTE_TYPES[a.type] : null
      a.statut = cfg && cfg.hasDuree === false ? 'en_cours' : 'pose_pending'
    } else if (operation === 'refus_jld') {
      a.statut = 'refuse'
    } else if (operation === 'pose') {
      const pose = jour(date)
      if (a.dateDebut && pose < a.dateDebut) throw new Error(`Date de pose (${pose}) antérieure à la date de début (${a.dateDebut})`)
      const fin = ajouterDuree(pose, a.duree, a.dureeUnit || 'jours')
      if (!fin) throw new Error('Durée de l\'acte absente ou invalide : impossible de calculer la date de fin depuis la pose')
      a.datePose = pose
      a.dateFin = fin
      a.statut = 'en_cours'
    } else if (operation === 'pose_avortee') {
      a.statut = 'pose_avortee'
    } else if (operation === 'terminer') {
      a.statut = 'termine'
    } else {
      // champs : édition ciblée, sans toucher au reste
      if (found.name === 'ecoutes') {
        if (cible !== undefined) { a.numero = String(cible || a.numero); a.cible = cible ? String(cible) : a.cible }
        if (objet !== undefined && !cible) a.numero = String(objet || a.numero)
      } else if (found.name === 'geolocalisations') {
        if (objet !== undefined) a.objet = String(objet || a.objet)
        if (cible !== undefined && !objet) a.objet = String(cible || a.objet)
      } else if (type !== undefined) {
        a.type = resolveAutreActeTypeKey(type) || String(type)
      }
      if (description !== undefined) a.description = String(description)
      if (dateDebut !== undefined) a.dateDebut = jour(dateDebut)
      if (duree !== undefined) {
        a.duree = String(duree)
        if (dureeUnit) a.dureeUnit = uniteDuree(dureeUnit)
      }
      // dateFin recalculée depuis la pose uniquement, comme l'app : le délai ne
      // court qu'à compter de la pose, un acte non posé n'a pas d'échéance —
      // seulement hors prolongations (leur chaîne se rejoue côté app).
      if ((duree !== undefined || dateDebut !== undefined) && a.datePose && !(a.prolongationsHistory?.length)) {
        const fin = ajouterDuree(a.datePose, a.duree, a.dureeUnit || 'jours')
        if (fin) a.dateFin = fin
      }
      if (a.statut === 'pose_pending' || a.statut === 'autorisation_pending') a.dateFin = ''
    }
    return { id: a.id, rubrique: found.name, avant, apres: { statut: a.statut, dateDebut: a.dateDebut, dateFin: a.dateFin, datePose: a.datePose } }
  })
}

/**
 * Modifie les MÉTADONNÉES du dossier — les mêmes champs que l'en-tête du
 * détail d'enquête (EnqueteHeader) : directeur d'enquête, services (unités),
 * date de début, numéro de parquet, numéro IDJ. Chaque changement laisse une
 * entrée « modifications » signée du nom de l'administrateur (visible dans la
 * fiche), comme une édition manuelle. Réservé aux instructions explicites.
 */
export async function modifierDossier(keys, { numero, directeurEnquete, services, dateDebut, numeroParquet, numeroIDJ }) {
  const author = authorOf(keys)
  let svc = null
  return mutate(keys, numero, (e, data) => {
    const changes = []
    if (directeurEnquete !== undefined) {
      e.directeurEnquete = String(directeurEnquete || '').slice(0, 120) || undefined
      changes.push(`directeur d'enquête : ${e.directeurEnquete || '(effacé)'}`)
    }
    if (services !== undefined) {
      svc = servicesDepuisLibelles(keys, data, Array.isArray(services) ? services : [services])
      e.services = svc.services
      // Les tags « services » sont ce que l'écran affiche : on les remplace,
      // les autres catégories de tags restent intactes.
      e.tags = [...(e.tags || []).filter((t) => t?.category !== 'services'), ...svc.tags]
      changes.push(`service(s) : ${e.services.join(', ') || '(aucun)'}`)
    }
    if (dateDebut !== undefined && /^\d{4}-\d{2}-\d{2}/.test(String(dateDebut))) {
      e.dateDebut = String(dateDebut).slice(0, 10)
      changes.push(`date de début : ${e.dateDebut}`)
    }
    if (numeroParquet !== undefined) {
      e.numeroParquet = String(numeroParquet || '').slice(0, 60) || undefined
      changes.push(`n° parquet : ${e.numeroParquet || '(effacé)'}`)
    }
    if (numeroIDJ !== undefined) {
      e.numeroIDJ = String(numeroIDJ || '').slice(0, 60) || undefined
      changes.push(`n° IDJ : ${e.numeroIDJ || '(effacé)'}`)
    }
    if (!changes.length) throw new Error('Aucun champ à modifier — fournis directeurEnquete, services, dateDebut, numeroParquet ou numeroIDJ')
    e.modifications = e.modifications || []
    e.modifications.push({
      id: `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      type: 'general_info_updated',
      label: `Informations mises à jour — ${changes.join(' · ')}`,
      user: { username: author, displayName: author },
      timestamp: new Date().toISOString(),
    })
    return { numero: e.numero, modifie: changes, ...(svc ? servicesAvertissement(svc) : {}) }
  })
}

/**
 * Archive ou désarchive un dossier — même effet que archiveEnquete /
 * unarchiveEnquete du client : statut, marqueur horodaté (dateArchivage ou
 * dateDesarchivage — c'est le plus récent des deux qui tranche le statut lors
 * de la fusion de synchro), entrée de modification. Réservé aux instructions
 * explicites.
 */
export async function archiverDossier(keys, { numero, mode }) {
  if (mode !== 'archiver' && mode !== 'desarchiver') throw new Error('mode attendu : archiver | desarchiver')
  const author = authorOf(keys)
  return mutate(keys, numero, (e) => {
    const now = new Date().toISOString()
    if (mode === 'archiver') {
      if (e.statut === 'archive') return { numero: e.numero, statut: e.statut, note: 'déjà archivé' }
      e.statut = 'archive'
      e.dateArchivage = now
    } else {
      if (e.statut !== 'archive') return { numero: e.numero, statut: e.statut, note: 'pas archivé' }
      e.statut = 'en_cours'
      e.dateDesarchivage = now
    }
    e.modifications = e.modifications || []
    e.modifications.push({
      id: `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      type: mode === 'archiver' ? 'enquete_archived' : 'enquete_unarchived',
      label: mode === 'archiver' ? 'Enquête archivée' : 'Enquête désarchivée',
      user: { username: author, displayName: author },
      timestamp: now,
    })
    return { numero: e.numero, statut: e.statut }
  })
}
