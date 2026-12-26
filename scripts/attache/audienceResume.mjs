/**
 * SIRAL — Attaché de justice · RÉSUMÉ lisible d'un résultat d'audience.
 *
 * Module feuille (aucun import interne à l'attaché hors cœurs partagés) : lu
 * par audience.mjs (réponse des écritures, lire_dossier) et par instru.mjs
 * (fiche d'un dossier d'instruction). Le garder hors d'audience.mjs rompt le
 * cycle instru → audience → instruEcriture → instru.
 */
import { hasAnySaisies, countConfiscations } from '../../lib/stats/audienceCore.mjs'

export const LIBELLE_ORIENTATION = { 'CRPC-Def': 'CRPC', CI: 'CI', COPJ: 'COPJ', CDD: 'CDD', OI: 'OI', ORTC: 'TC sur renvoi (ORTC)' }

export const dateFr = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '?')

/** Nature d'un résultat existant, pour savoir ce qu'on complète. */
export function natureDe(r) {
  if (!r) return 'aucun'
  if (r.isPreArchiveSaisies) return 'brouillon'
  if (r.isClassement) return 'classement'
  if (r.isOI) return 'oi'
  if (r.isAudiencePending) return 'a_venir'
  return 'jugement'
}

function peineTexte(c) {
  const prison = []
  if (c.peinePrison > 0) prison.push(`${c.peinePrison} mois ferme`)
  if (c.sursisProbatoire > 0) prison.push(`${c.sursisProbatoire} mois sursis probatoire`)
  if (c.sursisSimple > 0) prison.push(`${c.sursisSimple} mois sursis simple`)
  const parts = prison.length ? [prison.join(' + ')] : []
  if (c.peineAmende > 0) parts.push(`amende ${c.peineAmende} €`)
  if (c.interdictionParaitre) {
    const precision = [c.lieuInterdictionParaitre, c.dureeInterdictionParaitre ? `${c.dureeInterdictionParaitre} mois` : ''].filter(Boolean).join(', ')
    parts.push(`interdiction de paraître${precision ? ` (${precision})` : ''}`)
  }
  if (c.interdictionGerer) parts.push(`interdiction de gérer${c.dureeInterdictionGerer ? ` (${c.dureeInterdictionGerer} mois)` : ''}`)
  return parts.join(' · ')
}

const defereTexte = (x) => (x.defere ? `déféré le ${dateFr(x.dateDefere)}` : 'non déféré')


/** Le résultat en lignes lisibles — réponse de l'écriture et bloc de lire_dossier. */
export function resumeResultat(r) {
  const lignes = []
  const nature = natureDe(r)
  if (nature === 'classement') {
    lignes.push(`Classement sans suite le ${dateFr(r.dateAudience)}${r.motifClassement ? ` — motif : ${r.motifClassement}` : ''}`)
  } else if (nature === 'oi') {
    lignes.push(`Ouverture d'information le ${dateFr(r.dateAudience)}`)
  } else if (nature === 'a_venir') {
    lignes.push(`Audience à venir le ${dateFr(r.dateAudience)}${r.nombreDeferes ? ` — ${r.nombreDeferes} déféré(s) le ${dateFr(r.dateDefere)}` : ''}`)
  } else if (nature === 'jugement') {
    const renvois = r.pendingCondamnations || []
    lignes.push(`${renvois.length ? 'Jugement PARTIEL' : 'Jugement'} — audience du ${dateFr(r.dateAudience)}${renvois.length ? ` ; ${renvois.length} personne(s) renvoyée(s)` : ''}`)
    if (r.infractionNatinfCodes?.length) {
      lignes.push(`Infractions : ${r.infractionNatinfCodes.map((c, i) => `NATINF ${c} — ${r.typesInfraction?.[i] || '?'}`).join(' ; ')}`)
    }
  } else {
    return lignes
  }
  for (const c of r.condamnations || []) {
    if (!c) continue
    const decision = c.isRelaxe ? 'RELAXE' : peineTexte(c) || 'peine non chiffrée'
    lignes.push(`${c.nom || '(sans nom)'} — ${LIBELLE_ORIENTATION[c.typeAudience] || c.typeAudience || '?'} — ${defereTexte(c)} — ${decision}`)
  }
  for (const p of r.pendingCondamnations || []) {
    if (!p) continue
    const details = [p.typeAudience ? LIBELLE_ORIENTATION[p.typeAudience] || p.typeAudience : 'orientation non précisée', p.defere === undefined ? null : defereTexte(p)].filter(Boolean)
    lignes.push(`${p.nom} — RENVOI au ${dateFr(p.dateAudiencePending)} — ${details.join(' — ')}`)
  }
  if (nature === 'jugement' && r.nombreDeferes) {
    lignes.push(`Défèrements comptés au dossier : ${r.nombreDeferes} le ${dateFr(r.dateDefere)} (renvoyés compris, jusqu'à leur jugement)`)
  }
  const nbConf = countConfiscations(r.confiscations)
  const nbSaisies = hasAnySaisies(r.saisies) ? countConfiscations(r.saisies) : 0
  if (nbConf || nbSaisies) lignes.push(`Confiscations : ${nbConf} élément(s) · saisies d'enquête : ${nbSaisies} élément(s)`)
  return lignes
}

