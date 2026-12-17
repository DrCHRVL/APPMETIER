/**
 * SIRAL — jugements sur ORDONNANCE DE RENVOI (après information judiciaire).
 *
 * Les dossiers d'instruction portent leur résultat d'audience dans le dossier
 * lui-même (`resultatAudience`). Ce module les projette dans la population des
 * statistiques d'audience (condamnations, peines, amendes, interdictions,
 * confiscations), et rattache chaque dossier à son enquête d'origine.
 *
 * Règle de comptage : un jugement sur renvoi n'est NI une procédure terminée
 * NI une orientation — l'enquête d'origine a déjà été comptée en « ouverture
 * d'information » l'année où elle a été orientée. Les fonctions de la section
 * « Statistiques générales » ne reçoivent donc jamais ces résultats ; seules
 * celles de la section « Résultats d'audience » les reçoivent.
 *
 * Module PUR, partagé par l'écran (components/stats/AudienceStats.tsx), le PDF
 * (components/pdf/ExportPdfButton.tsx) et le connecteur
 * (scripts/attache/statsEcran.mjs, scripts/attache/statistiques.mjs).
 */
import { mecSortedKey } from '../recoupements/nomsCore.mjs'

/**
 * Résultats d'audience des dossiers d'instruction, marqués
 * `isInstructionResult`. Retenus : les résultats DATÉS, ni classement ni OI
 * (sans objet après une information). Le contentieux retenu est celui du
 * DOSSIER (l'appelant passe déjà les dossiers du contentieux affiché).
 */
export function resultatsInstruction(dossiers) {
  const out = []
  for (const d of dossiers || []) {
    const r = d?.resultatAudience
    if (!r || !r.dateAudience || r.isClassement || r.isOI) continue
    out.push({
      ...r,
      enqueteId: d.id,
      contentieuxId: d.contentieuxId || r.contentieuxId,
      isInstructionResult: true,
      isDirectResult: false,
      dossierInstructionId: d.id,
      numeroInstruction: d.numeroInstruction,
      ...(d.serviceEnqueteur ? { service: d.serviceEnqueteur } : {}),
    })
  }
  return out
}

/** Population de la section « Résultats d'audience » : enquêtes + instruction. */
export function avecResultatsInstruction(resultats, dossiers) {
  const base = Array.isArray(resultats) ? resultats : Object.values(resultats || {})
  return [...base, ...resultatsInstruction(dossiers)]
}

const chiffres = (s) => String(s || '').replace(/[^0-9]/g, '')
const jour = 24 * 60 * 60 * 1000
const date = (s) => {
  const t = s ? Date.parse(s) : NaN
  return Number.isFinite(t) ? t : null
}

/**
 * Enquête d'origine d'un dossier d'instruction.
 *  1. `explicite` : le dossier porte `enquetePreliminaireId` (lien saisi).
 *  2. `numero` : même n° de parquet (chiffres seuls, 8 au moins).
 *  3. `mis_en_cause` : au moins un nom commun entre mis en examen et mis en
 *     cause, et chronologie cohérente (l'enquête commence avant l'ouverture
 *     de l'information). Le meilleur candidat : le plus de noms communs, puis
 *     l'enquête orientée en OI, puis la plus proche de l'ouverture.
 * Renvoie null si rien ne ressort. Une détection (2 ou 3) reste une
 * PROPOSITION : elle ne modifie aucun dossier.
 */
export function enqueteOrigineDuDossier(dossier, enquetes, resultats = []) {
  const liste = enquetes || []
  if (dossier?.enquetePreliminaireId != null) {
    const e = liste.find((x) => x.id === dossier.enquetePreliminaireId)
    return {
      mode: 'explicite',
      enqueteId: dossier.enquetePreliminaireId,
      numero: e?.numero || dossier.enquetePreliminaireNumero || null,
      trouvee: Boolean(e),
    }
  }

  const pq = chiffres(dossier?.numeroParquet)
  if (pq.length >= 8) {
    const e = liste.find((x) => chiffres(x.numero) === pq || (chiffres(x.numero).length >= 8 && chiffres(x.numero).includes(pq)))
    if (e) return { mode: 'numero', enqueteId: e.id, numero: e.numero, trouvee: true }
  }

  const nomsMex = new Set((dossier?.misEnExamen || []).map((m) => mecSortedKey(m?.nom || '')).filter(Boolean))
  if (!nomsMex.size) return null
  const ouverture = date(dossier?.dateOuverture || dossier?.dateRI)
  const tous = Array.isArray(resultats) ? resultats : Object.values(resultats || {})
  let meilleur = null
  for (const e of liste) {
    const communs = [...new Set((e.misEnCause || []).map((m) => mecSortedKey(m?.nom || '')).filter((k) => nomsMex.has(k)))]
    if (!communs.length) continue
    const debut = date(e.dateDebut || e.dateCreation)
    if (ouverture != null && debut != null && debut > ouverture + jour) continue
    const r = tous.find((x) => x && x.enqueteId === e.id && !x.isDirectResult && !x.isInstructionResult)
    const oi = e.statut === 'instruction' || Boolean(r?.isOI)
    const ecart = ouverture != null && r?.dateAudience ? Math.abs(date(r.dateAudience) - ouverture) / jour : Infinity
    const c = { e, communs, oi, ecart }
    if (!meilleur
      || c.communs.length > meilleur.communs.length
      || (c.communs.length === meilleur.communs.length && c.oi && !meilleur.oi)
      || (c.communs.length === meilleur.communs.length && c.oi === meilleur.oi && c.ecart < meilleur.ecart)) {
      meilleur = c
    }
  }
  if (!meilleur) return null
  return {
    mode: 'mis_en_cause',
    enqueteId: meilleur.e.id,
    numero: meilleur.e.numero,
    trouvee: true,
    nomsCommuns: meilleur.communs.length,
    orienteeEnOI: meilleur.oi,
  }
}

/** Jours d'audience d'un jugement sur renvoi (1 si non renseigné). */
export const joursAudienceDe = (r) => Math.max(1, Math.floor(Number(r?.joursAudience) || 1))

/**
 * Audiences sur renvoi de PLUSIEURS jours : on ne signale rien pour une
 * audience d'un jour (cas courant) ; au-delà, nombre d'audiences longues et
 * total des jours qu'elles ont occupés.
 */
export function audiencesLongues(jugements) {
  const longues = (jugements || []).filter((j) => j.joursAudience > 1)
  return {
    nombre: longues.length,
    totalJours: longues.reduce((n, j) => n + j.joursAudience, 0),
    totalJoursToutesAudiences: (jugements || []).reduce((n, j) => n + j.joursAudience, 0),
    dossiers: longues.map((j) => ({ numeroInstruction: j.numeroInstruction, dateAudience: j.dateAudience, joursAudience: j.joursAudience })),
  }
}

/**
 * Détail des jugements sur renvoi d'une période : un élément par dossier
 * jugé, avec le nombre de condamnés et relaxés, la prison ferme et l'enquête
 * d'origine (rattachée ou détectée). `selecteur(r)` filtre par date.
 */
export function jugementsSurRenvoi(dossiers, enquetes, resultats, selecteur) {
  const parId = new Map((dossiers || []).map((d) => [d.id, d]))
  return resultatsInstruction(dossiers)
    .filter((r) => !r.isAudiencePending && selecteur(r))
    .map((r) => {
      const d = parId.get(r.dossierInstructionId)
      const jugees = (r.condamnations || []).filter((c) => c && !c.isPending)
      const condamnes = jugees.filter((c) => !c.isRelaxe)
      return {
        dossierId: r.dossierInstructionId,
        numeroInstruction: r.numeroInstruction,
        numeroParquet: d?.numeroParquet,
        dateAudience: String(r.dateAudience).slice(0, 10),
        condamnes: condamnes.length,
        relaxes: jugees.length - condamnes.length,
        moisFerme: condamnes.reduce((s, c) => s + (Number(c.peinePrison) || 0), 0),
        joursAudience: joursAudienceDe(r),
        typesAudience: [...new Set(jugees.map((c) => c.typeAudience).filter(Boolean))],
        enqueteOrigine: enqueteOrigineDuDossier(d, enquetes, resultats),
      }
    })
    .sort((a, b) => a.dateAudience.localeCompare(b.dateAudience))
}
