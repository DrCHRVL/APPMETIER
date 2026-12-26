/**
 * SIRAL — test de diagnostic_dossier : seule une attente JLD RÉELLE (statut
 * prolongation_pending / autorisation_pending) porte un attenteJldJours et
 * une incohérence « en attente JLD ». Les horodatages de demande restés sur un
 * acte terminé, prolongé, refusé ou à la pose avortée ne prouvent rien.
 *
 *   node scripts/attache-diagnostic-attente-jld.test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-diagnostic-jld-test-'))
const DATA_DIR = path.join(SCRATCH, 'siral-test-data')
fs.mkdirSync(path.join(DATA_DIR, 'vaults'), { recursive: true })

process.env.SIRAL_DATA_DIR = DATA_DIR
process.env.SIRAL_ATTACHE_MASTER_KEY = crypto.randomBytes(32).toString('hex')

const { encryptJson } = await import(`${REPO}/scripts/attache/crypto.mjs`)
const { grantKeyring, loadKeyring } = await import(`${REPO}/scripts/attache/keyring.mjs`)

const keyGlobal = crypto.randomBytes(32)
const keyCtx = crypto.randomBytes(32)
grantKeyring({ global: keyGlobal.toString('base64'), 'ctx-crimorg': keyCtx.toString('base64') }, 'Audran CHEVALIER')
const keys = loadKeyring()

const ilYa = (j) => new Date(Date.now() - j * 86_400_000).toISOString()
const jour = (j) => ilYa(j).slice(0, 10)

fs.writeFileSync(path.join(DATA_DIR, 'vaults', 'ctx-crimorg.json'), JSON.stringify(encryptJson(keyCtx, {
  data: {
    enquetes: [{
      id: 1, numero: '2026/700', dateDebut: jour(120), statut: 'en_cours', description: '', comptesRendus: [],
      ecoutes: [
        // terminé, avec une ancienne demande d'autorisation et de prolongation
        { id: 101, numero: '0600000001', statut: 'termine', dateDebut: jour(120), dateFin: jour(60), duree: '30',
          autorisationRequestedAt: ilYa(125), prolongationRequestedAt: ilYa(95),
          prolongationsHistory: [{ date: jour(90), dureeAjoutee: '30', dureeUnit: 'jours' }] },
        // en cours, prolongé (la demande a été honorée)
        { id: 102, numero: '0600000002', statut: 'en_cours', dateDebut: jour(40), dateFin: jour(-20), duree: '30',
          autorisationRequestedAt: ilYa(45), prolongationRequestedAt: ilYa(20),
          prolongationsHistory: [{ date: jour(10), dureeAjoutee: '30', dureeUnit: 'jours' }] },
        // vraie attente : prolongation demandée il y a 3 jours
        { id: 103, numero: '0600000003', statut: 'prolongation_pending', dateDebut: jour(27), dateFin: jour(-3), duree: '30',
          prolongationRequestedAt: ilYa(3), prolongationData: { dateDebut: jour(-3), duree: '30' } },
        // attente ANCIENNE, mise en attente avant l'horodatage des demandes :
        // repli de l'app sur la date de dernière prolongation (40 j), approx
        { id: 108, numero: '0600000008', statut: 'prolongation_pending', dateDebut: jour(70), dateFin: jour(-5), duree: '30',
          prolongationDate: jour(40), prolongationData: { dateDebut: jour(-5), duree: '30' } },
        // terminé, mais demande de prolongation jamais clôturée (marqueur resté)
        { id: 105, numero: '0600000005', statut: 'termine', dateDebut: jour(80), dateFin: jour(50), duree: '30',
          prolongationRequestedAt: ilYa(52), prolongationData: { dateDebut: jour(50), duree: '30' } },
      ],
      geolocalisations: [
        // pose avortée, autorisation demandée il y a 28 jours
        { id: 104, objet: 'VEHICULE A', statut: 'pose_avortee', dateDebut: jour(28), dateFin: '', duree: '15',
          autorisationRequestedAt: ilYa(28) },
        // vraie attente longue : autorisation demandée il y a 20 jours
        { id: 106, objet: 'VEHICULE B', statut: 'autorisation_pending', dateDebut: '', dateFin: '', duree: '15',
          autorisationRequestedAt: ilYa(20) },
        // vraie attente : prolongation demandée HIER en fin de journée (< 24 h)
        { id: 107, objet: 'VEHICULE C', statut: 'prolongation_pending', dateDebut: jour(14), dateFin: jour(-1), duree: '15',
          prolongationRequestedAt: `${jour(1)}T23:59:59.000Z`, prolongationData: { dateDebut: jour(-1), duree: '1' } },
      ],
    }],
    customTags: [], version: 1,
  },
  metadata: { lastModified: new Date().toISOString(), modifiedBy: 'test', version: 1 },
})))

const { diagnostiquerDossier, verifierCompletude } = await import(`${REPO}/scripts/attache/dossier.mjs`)

const echecs = []
function attendu(nom, cond, detail) {
  console.log(`${cond ? '✅' : '❌'} ${nom}${detail ? ' — ' + detail : ''}`)
  if (!cond) echecs.push(nom)
}

const diag = diagnostiquerDossier(keys, '2026/700')
const acte = (label) => diag.delais.actes.find((a) => a.label === label)
const inco = diag.coherence.incoherences
const attenteSur = (label) => inco.some((i) => i.includes(`« ${label} »`) && i.includes('en attente JLD'))

attendu('terminé avec ancienne demande JLD : pas d\'attente', acte('0600000001').attenteJldJours === null, String(acte('0600000001').attenteJldJours))
attendu('terminé avec ancienne demande JLD : pas d\'incohérence « en attente JLD »', !attenteSur('0600000001'))

attendu('en cours prolongé : pas d\'attente', acte('0600000002').attenteJldJours === null, String(acte('0600000002').attenteJldJours))
attendu('en cours prolongé : pas d\'incohérence « en attente JLD »', !attenteSur('0600000002'))

attendu('pose avortée : pas d\'attente', acte('VEHICULE A').attenteJldJours === null, String(acte('VEHICULE A').attenteJldJours))
attendu('pose avortée : pas d\'incohérence « en attente JLD »', !attenteSur('VEHICULE A'))

attendu('prolongation_pending demandée il y a 3 jours : attenteJldJours = 3', acte('0600000003').attenteJldJours === 3, String(acte('0600000003').attenteJldJours))

attendu('prolongation_pending demandée hier (moins de 24 h) : attenteJldJours = 1, pas 0', acte('VEHICULE C').attenteJldJours === 1, String(acte('VEHICULE C').attenteJldJours))

attendu('autorisation_pending depuis 20 jours : attenteJldJours = 20', acte('VEHICULE B').attenteJldJours === 20, String(acte('VEHICULE B').attenteJldJours))
attendu('autorisation_pending depuis 20 jours : incohérence « en attente JLD depuis 20 j »',
  inco.includes('geolocalisation « VEHICULE B » : en attente JLD depuis 20 j'), JSON.stringify(inco))

attendu('demande non clôturée sur un acte terminé : pas d\'attente', acte('0600000005').attenteJldJours === null)
attendu('demande non clôturée sur un acte terminé : libellé « donnée à nettoyer » distinct',
  inco.some((i) => i.includes('« 0600000005 »') && i.includes('donnée à nettoyer : demande JLD non clôturée sur un acte « termine »'))
  && !attenteSur('0600000005'), JSON.stringify(inco))

attendu('attente sans date de demande : repli sur la dernière prolongation, marquée approx',
  acte('0600000008').attenteJldJours === 40 && acte('0600000008').attenteJldApprox === true, JSON.stringify(acte('0600000008')))
attendu('attente sans date de demande : alerte émise (estimée)',
  inco.some((i) => i.includes('« 0600000008 »') && i.includes('environ 40 j') && i.includes('estimée')), JSON.stringify(inco))
attendu('date de demande connue : pas de marque approx', acte('0600000003').attenteJldApprox === undefined)

// Mêmes actes en attente JLD que verifier_completude (qui lit le statut).
const enAttenteDiag = diag.delais.actes.filter((a) => /_pending$/.test(a.statut) && a.statut !== 'pose_pending').length
const enAttenteVerif = verifierCompletude(keys, '2026/700').findings.filter((f) => f.startsWith('🕐')).length
attendu('mêmes actes en attente JLD que verifier_completude', enAttenteDiag === 4 && enAttenteVerif === 4, `diagnostic ${enAttenteDiag}, verifier ${enAttenteVerif}`)
attendu('attenteJldJours renseigné uniquement sur ces actes', diag.delais.actes.filter((a) => a.attenteJldJours != null).length === enAttenteDiag)

fs.rmSync(SCRATCH, { recursive: true, force: true })
if (echecs.length) { console.error(`\n${echecs.length} échec(s)`); process.exit(1) }
console.log('\nTous les contrôles passent.')
