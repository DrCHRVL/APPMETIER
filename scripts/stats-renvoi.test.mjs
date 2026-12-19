/**
 * SIRAL — jugements sur ORDONNANCE DE RENVOI dans les statistiques.
 *
 * Un dossier d'instruction jugé (résultat porté par le dossier) doit :
 *  - entrer dans les condamnations, les peines, les amendes et la carte
 *    « Peines moyennes par type d'audience » (type ORTC) ;
 *  - ne JAMAIS entrer dans les orientations ni les procédures terminées
 *    (l'enquête d'origine y figure déjà en ouverture d'information) ;
 *  - retrouver son enquête d'origine : lien saisi, sinon n° de parquet, sinon
 *    mis en cause communs avec une chronologie cohérente ;
 *  - signaler les audiences de plusieurs jours.
 *
 *   node scripts/stats-renvoi.test.mjs
 */
import {
  statsAudienceAnnee,
  proceduresTerminees,
  totalOrientations,
  peinesParTypeAudience,
  comparatifAnneePrecedente,
} from '../lib/stats/ecranCore.mjs'
import {
  resultatsInstruction,
  avecResultatsInstruction,
  enqueteOrigineDuDossier,
  jugementsSurRenvoi,
  audiencesLongues,
} from '../lib/stats/renvoiCore.mjs'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) {
    failures++
    console.error(`❌ ${label}\n   attendu : ${JSON.stringify(expected)}\n   obtenu  : ${JSON.stringify(actual)}`)
  } else {
    console.log(`✅ ${label}`)
  }
}

const peine = (nom, prison, extra = {}) => ({
  nom, peinePrison: prison, sursisProbatoire: 0, sursisSimple: 0, peineAmende: 0,
  interdictionParaitre: false, interdictionGerer: false, typeAudience: 'ORTC', defere: false, ...extra,
})

// Enquêtes : une CI jugée en 2026, une orientée en OI en 2024 (origine du dossier).
const enquetes = [
  { id: 1, numero: '26.010.001', statut: 'archive', dateDebut: '2026-01-02', misEnCause: [{ nom: 'X' }] },
  { id: 2, numero: '24.050.010 - RESEAU', statut: 'archive', dateDebut: '2024-01-10', misEnCause: [{ nom: 'ZEMMOUR Abdelkader' }, { nom: 'LECLABART Steve' }] },
  { id: 3, numero: '22.000.999 - AUTRE', statut: 'archive', dateDebut: '2022-01-01', misEnCause: [{ nom: 'Steve LECLABART' }] },
]
const resultats = [
  { enqueteId: 1, contentieuxId: 'crimorg', dateAudience: '2026-02-10', condamnations: [peine('X', 12, { typeAudience: 'CI', defere: true })], confiscations: {} },
  { enqueteId: 2, contentieuxId: 'crimorg', dateAudience: '2024-03-01', isOI: true, condamnations: [], confiscations: {} },
]

// Dossiers d'instruction : un jugé en mars 2026 sur 3 jours (13 prévenus
// ramenés à 3 ici), un non jugé, un jugé en OI (ignoré : sans objet).
const dossiers = [
  {
    id: 500, contentieuxId: 'crimorg', numeroInstruction: 'JI CABJI2 23000009', numeroParquet: '23082000064',
    dateOuverture: '2024-03-05', serviceEnqueteur: 'OFAST',
    misEnExamen: [{ nom: 'ZEMMOUR Abdelkader' }, { nom: 'LECLABART Steve' }, { nom: 'TIERS Paul' }],
    resultatAudience: {
      enqueteId: 500, contentieuxId: 'instructions', dateAudience: '2026-03-02', joursAudience: 3,
      condamnations: [peine('ZEMMOUR Abdelkader', 96, { peineAmende: 50000 }), peine('LECLABART Steve', 60), peine('TIERS Paul', 0, { isRelaxe: true })],
      confiscations: {},
    },
  },
  { id: 501, contentieuxId: 'crimorg', numeroInstruction: '1/25/04', numeroParquet: '25.064.061', misEnExamen: [] },
  { id: 502, contentieuxId: 'crimorg', numeroInstruction: '9/26/01', resultatAudience: { dateAudience: '2026-05-01', isOI: true, condamnations: [] } },
]

const projetes = resultatsInstruction(dossiers)
check('seul le dossier jugé est projeté', projetes.map((r) => r.enqueteId), [500])
check('marqué jugement d\'instruction, contentieux du dossier, service du dossier',
  [projetes[0].isInstructionResult, projetes[0].contentieuxId, projetes[0].service], [true, 'crimorg', 'OFAST'])

const population = avecResultatsInstruction(resultats, dossiers)
const sEnquetes = statsAudienceAnnee(resultats, enquetes, 2026)
const s = statsAudienceAnnee(population, enquetes, 2026)
check('condamnations : 1 (CI) + 2 (renvoi), relaxe à part', [s.nombreCondamnations, s.nombreRelaxes], [3, 1])
check('prison ferme : 12 + 96 + 60', s.totalPeinePrison, 168)
check('orientations INCHANGÉES par le renvoi', totalOrientations(s), totalOrientations(sEnquetes))
check('1 dossier jugé sur renvoi, aucun défèrement ajouté', [s.nombreORTC, s.nombreDeferements], [1, sEnquetes.nombreDeferements])
check('durée moyenne d\'enquête non faussée', s.dureeMoyenneEnquete, sEnquetes.dureeMoyenneEnquete)
check('procédures terminées : le renvoi n\'en est pas une',
  proceduresTerminees(resultats, enquetes, 2026, new Date('2026-12-15')).total, 1)
check('peines par type d\'audience : ligne ORTC',
  peinesParTypeAudience(population, 2026).map((t) => [t.type, t.total]), [['CI', 1], ['ORTC', 2]])
const cmp = comparatifAnneePrecedente(resultats, enquetes, 2026, new Date('2026-12-15'), { resultatsAudience: population })
check('comparatif N-1 : condamnations avec renvoi, procédures terminées sans',
  [cmp.condamnations.annee, cmp.proceduresTerminees.annee], [3, 1])

// Ancien résultat d'instruction saisi avec les défauts d'avant ORTC (« CI »,
// déféré) ou CRPC sur renvoi art. 180-1 : toujours un jugement sur renvoi,
// jamais une orientation ni un défèrement.
const dossiersAnciens = [{
  id: 600, contentieuxId: 'crimorg', numeroInstruction: '7/24/02', misEnExamen: [],
  resultatAudience: {
    enqueteId: 600, dateAudience: '2026-06-01', nombreDeferes: 2,
    condamnations: [peine('A', 24, { typeAudience: 'CI', defere: true }), peine('B', 12, { typeAudience: 'CRPC-Def', defere: true })],
    confiscations: {},
  },
}]
const sAnciens = statsAudienceAnnee(avecResultatsInstruction(resultats, dossiersAnciens), enquetes, 2026)
check('ancien renvoi typé CI/CRPC : orientations et défèrements inchangés, compté ORTC',
  [totalOrientations(sAnciens), sAnciens.nombreDeferements, sAnciens.nombreORTC, sAnciens.nombreCondamnations],
  [totalOrientations(sEnquetes), sEnquetes.nombreDeferements, 1, 3])

// Rattachement à l'enquête d'origine
check('lien saisi : explicite',
  enqueteOrigineDuDossier({ enquetePreliminaireId: 2, misEnExamen: [] }, enquetes).mode, 'explicite')
check('même n° de parquet : détecté',
  enqueteOrigineDuDossier({ numeroParquet: '26 010 001', misEnExamen: [] }, enquetes), { mode: 'numero', enqueteId: 1, numero: '26.010.001', trouvee: true })
const parNoms = enqueteOrigineDuDossier(dossiers[0], enquetes, resultats)
check('mis en cause communs : la plus recoupée, orientée en OI', [parNoms.mode, parNoms.enqueteId, parNoms.nomsCommuns, parNoms.orienteeEnOI], ['mis_en_cause', 2, 2, true])
check('chronologie incohérente : écartée',
  enqueteOrigineDuDossier({ dateOuverture: '2021-01-01', misEnExamen: [{ nom: 'LECLABART Steve' }] }, enquetes), null)

// Audiences de plusieurs jours
const jugements = jugementsSurRenvoi(dossiers, enquetes, resultats, (r) => r.dateAudience.startsWith('2026'))
check('détail du jugement', [jugements.length, jugements[0].condamnes, jugements[0].relaxes, jugements[0].moisFerme, jugements[0].joursAudience],
  [1, 2, 1, 156, 3])
check('audiences longues comptées', audiencesLongues(jugements), {
  nombre: 1, totalJours: 3, totalJoursToutesAudiences: 3,
  dossiers: [{ numeroInstruction: 'JI CABJI2 23000009', dateAudience: '2026-03-02', joursAudience: 3 }],
})
check('audience d\'un jour : rien à signaler',
  audiencesLongues([{ joursAudience: 1 }]).nombre, 0)

if (failures) {
  console.error(`\n${failures} échec(s).`)
  process.exit(1)
}
console.log('\nTous les tests passent.')
