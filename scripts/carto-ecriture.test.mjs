/**
 * SIRAL — test des ÉCRITURES DIRECTES du connecteur sur la cartographie
 * (carto_dossier, carto_personne, carto_lien, carto_camp, carto_marquer,
 * carto_aire, carto_zone) : chaque modification est appliquée, horodatée, et
 * chaque suppression pose sa tombstone (sinon un poste la ressusciterait).
 *
 *   node scripts/carto-ecriture.test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-carto-ecriture-'))
const DATA_DIR = path.join(SCRATCH, 'siral-test-data')
fs.mkdirSync(path.join(DATA_DIR, 'vaults'), { recursive: true })
process.env.SIRAL_DATA_DIR = DATA_DIR
process.env.SIRAL_ATTACHE_MASTER_KEY = crypto.randomBytes(32).toString('hex')

const { encryptJson } = await import(`${REPO}/scripts/attache/crypto.mjs`)
const { grantKeyring, loadKeyring } = await import(`${REPO}/scripts/attache/keyring.mjs`)
const keyGlobal = crypto.randomBytes(32)
const keyCtx = crypto.randomBytes(32)
grantKeyring({ global: keyGlobal.toString('base64'), 'ctx-crimorg': keyCtx.toString('base64') }, 'Test')
const keys = loadKeyring()

const enquetes = [{
  id: 1, numero: '1/2026', dateDebut: '2026-01-05', statut: 'en_cours',
  tags: [], actes: [], comptesRendus: [], ecoutes: [], geolocalisations: [],
  misEnCause: [{ id: 101, nom: 'DUPONT Jean', statut: 'actif' }],
}]
fs.writeFileSync(
  path.join(DATA_DIR, 'vaults', 'ctx-crimorg.json'),
  JSON.stringify(encryptJson(keyCtx, { data: { enquetes, audienceResultats: {}, customTags: [], alertRules: [], version: 1 }, metadata: { lastModified: new Date().toISOString(), modifiedBy: 'test', version: 1 } }))
)

const { loadOverlay, listerFiches } = await import(`${REPO}/scripts/attache/carto.mjs`)
const E = await import(`${REPO}/scripts/attache/cartoEcriture.mjs`)

const echecs = []
function attendu(nom, cond, detail) {
  console.log(`${cond ? '✅' : '❌'} ${nom}${detail && !cond ? ' — ' + detail : ''}`)
  if (!cond) echecs.push(nom)
}
async function refus(fn) { try { await fn(); return '' } catch (e) { return e.message } }
const ov = () => loadOverlay(keys)
const LBL = 'Série de tirs Amiens — novembre 2026'

// Dossier ex nihilo : création puis modification de la fiche
await E.cartoDossier(keys, { action: 'creer', label: LBL, notes: 'Trois tirs.', ajouterPersonnes: ['Jean Dupont', 'X dit Le Chat'] })
let d = ov().dossiersExNihilo[0]
attendu('dossier créé, MEC réel rattaché à son nœud', d.label === LBL && d.mecIds.includes('dupont jean'), JSON.stringify(d))
attendu('personne inconnue créée ex nihilo', ov().mecsExNihilo.some((m) => m.displayName === 'X dit Le Chat'))
const avant = d.updatedAt
await new Promise((r) => setTimeout(r, 5))
await E.cartoDossier(keys, {
  action: 'modifier', dossier: LBL.toUpperCase(), dateApprox: 'nov. 2026', notes: 'Quatrième tir le 28.', notesMode: 'ajouter',
  natinfCodes: ['7148'], retirerPersonnes: ['X dit Le Chat'], verserDocuments: [{ nom: 'synthese.md', texte: 'Synthèse' }],
})
d = ov().dossiersExNihilo[0]
attendu('fiche du dossier modifiée', d.dateApprox === 'nov. 2026' && d.notes === 'Trois tirs.\n\nQuatrième tir le 28.' && d.natinfCodes[0] === '7148', JSON.stringify(d))
attendu('personne retirée du dossier', !d.mecIds.includes('x dit le chat'))
attendu('document versé', d.documents?.[0]?.nom === 'synthese.md')
attendu('updatedAt rafraîchi (gagne le merge)', d.updatedAt > avant)
await E.cartoDossier(keys, { action: 'modifier', dossier: d.id, label: 'Tirs Amiens nov. 2026', notes: '' })
d = ov().dossiersExNihilo[0]
attendu('renommage + effacement des notes', d.label === 'Tirs Amiens nov. 2026' && d.notes === undefined)
attendu('création en double refusée', (await refus(() => E.cartoDossier(keys, { action: 'creer', label: 'tirs amiens NOV. 2026' }))).includes('existe déjà'))

// Personne : modification, renommage propagé
await E.cartoPersonne(keys, { action: 'modifier', nom: 'le chat x dit', statut: 'dormant', ajouterAlias: ['Minou'], notes: 'Guetteur', notesMode: 'ajouter' })
await E.cartoLien(keys, { action: 'creer', source: 'X dit Le Chat', cible: 'Tirs Amiens nov. 2026', label: 'tireur présumé' })
await E.cartoCamp(keys, { action: 'assigner', camp: 'Nord', membres: ['X dit Le Chat', 'Jean DUPONT'] })
await E.cartoMarquer(keys, { personne: 'X dit Le Chat', bonus: 10, role: 'lieutenant', epingle: true })
await E.cartoPersonne(keys, { action: 'modifier', nom: 'X dit Le Chat', nouveauNom: 'Karim LECHAT' })
let o = ov()
attendu('fiche renommée, notes et alias conservés', o.mecsExNihilo.some((m) => m.id === 'karim lechat' && m.statut === 'dormant' && m.alias.includes('Minou') && m.notes === 'Guetteur'))
attendu('lien suit le renommage', o.liensRenseignement[0].source === 'karim lechat')
attendu('camp, score, épingle suivent', o.mecCamps.some((c) => c.mecId === 'karim lechat') && o.mecScoreBoosts[0].mecId === 'karim lechat' && o.pinnedMecIds.includes('karim lechat'))
attendu('tombstone de l\'ancienne fiche', o.deletedMecExNihiloIds.some((t) => t.id === 'x dit le chat' && typeof t.deletedAt === 'string'))
attendu('renommer un MEC réel refusé', (await refus(() => E.cartoPersonne(keys, { action: 'modifier', nom: 'Jean Dupont', nouveauNom: 'Paul Dupont' }))).includes('modifier_mec'))

// Lien / camp / marquage / aire / zone
await E.cartoLien(keys, { action: 'modifier', source: 'Karim Lechat', cible: 'Tirs Amiens nov. 2026', label: 'tireur' })
attendu('lien modifié', ov().liensRenseignement[0].label === 'tireur')
await E.cartoCamp(keys, { action: 'modifier', camp: 'Nord', nouveauLibelle: 'Clan Nord', couleur: '#123456' })
attendu('camp renommé et recoloré', ov().mecCamps.every((c) => c.label === 'Clan Nord' && c.color === '#123456'))
await E.cartoCamp(keys, { action: 'retirer', membres: ['Jean Dupont'] })
attendu('membre retiré + tombstone', !ov().mecCamps.some((c) => c.mecId === 'dupont jean') && ov().deletedMecCampIds.some((t) => t.id === 'dupont jean'))
await E.cartoMarquer(keys, { personne: 'Karim Lechat', bonus: 0, role: '', epingle: false })
o = ov()
attendu('score et épingle retirés + tombstones', o.mecScoreBoosts.length === 0 && !o.pinnedMecIds.includes('karim lechat') && o.deletedMecScoreBoostIds.some((t) => t.id === 'karim lechat') && o.deletedPinnedMecIds.some((t) => t.id === 'karim lechat'))
await E.cartoAire(keys, { action: 'creer', label: 'Équipe tirs', membres: ['Karim Lechat', 'Tirs Amiens nov. 2026'] })
await E.cartoAire(keys, { action: 'modifier', aire: 'équipe tirs', ajouterMembres: ['Jean Dupont'], notes: 'à suivre' })
attendu('aire créée et modifiée', ov().clusterAnnotations[0].nodeIds.length === 3 && ov().clusterAnnotations[0].notes === 'à suivre')
await E.cartoZone(keys, { tag: 'SRPJ', zone: 'NE' })
await E.cartoZone(keys, { tag: 'SRPJ', zone: '' })
attendu('zone posée puis retirée + tombstone', ov().tagZones.length === 0 && ov().deletedTagZones.some((t) => t.id === 'SRPJ'))
const fiches = listerFiches(keys)
attendu('carto_lire_fiches expose ids, aires, scores', fiches.dossiersExNihilo[0].id && fiches.aires.length === 1 && Array.isArray(fiches.scores))

// Documents : jamais coupés (plus de plafond par document ni par dossier) ;
// seule borne, le total des documents de la carte — refus en entier au-delà.
const LONG = 'x'.repeat(1_200_000)
await E.cartoDossier(keys, { action: 'modifier', dossier: 'Tirs Amiens nov. 2026', verserDocuments: [{ nom: 'dossier-complet.txt', texte: LONG }, { nom: 'tome-2.txt', texte: LONG }] })
const docsLongs = ov().dossiersExNihilo[0].documents.filter((x) => x.texte.length === LONG.length)
attendu('documents de 1,2 M de caractères versés en entier (2 dans le même dossier)', docsLongs.length === 2)
const msgTotal = await refus(() => E.cartoDossier(keys, { action: 'modifier', dossier: 'Tirs Amiens nov. 2026', verserDocuments: [{ nom: 'enorme.txt', texte: 'y'.repeat(29_000_000) }] }))
attendu('total de la carte borné : refus en entier, rien de coupé', /trop volumineux/.test(msgTotal) && !ov().dossiersExNihilo[0].documents.some((x) => x.nom === 'enorme.txt'), msgTotal)
await E.cartoDossier(keys, { action: 'modifier', dossier: 'Tirs Amiens nov. 2026', retirerDocuments: ['dossier-complet.txt', 'tome-2.txt'] })

// Suppressions en cascade
await E.cartoDossier(keys, { action: 'supprimer', dossier: 'Tirs Amiens nov. 2026' })
o = ov()
attendu('dossier supprimé + liens et tombstones', o.dossiersExNihilo.length === 0 && o.liensRenseignement.length === 0 && o.deletedDossierExNihiloIds.length === 1 && o.deletedLienIds.length >= 1)
await E.cartoPersonne(keys, { action: 'supprimer', nom: 'Karim Lechat' })
attendu('fiche supprimée + tombstone', !ov().mecsExNihilo.some((m) => m.id === 'karim lechat') && ov().deletedMecExNihiloIds.some((t) => t.id === 'karim lechat'))

fs.rmSync(SCRATCH, { recursive: true, force: true })
if (echecs.length) {
  console.error(`\n${echecs.length} test(s) en échec : ${echecs.join(' · ')}`)
  process.exit(1)
}
console.log('\nTous les tests passent.')
