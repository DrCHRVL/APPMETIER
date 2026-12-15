/**
 * SIRAL — le connecteur lit le module instruction UNE fois par dossier.
 *
 * Le connecteur ne lit que les coffres du magistrat qui a remis les clés
 * et de son groupe de partage réciproque, comme son app.
 *
 * Un même dossier vit dans plusieurs coffres `instructions-*` (coffre
 * personnel de chaque magistrat + coffre de groupe partagé). Le connecteur
 * doit les fusionner comme l'app (InstructionSyncService.mergeMany) : union
 * par id, la `dateMiseAJour` la plus récente gagne, tombstones appliquées.
 * Sans cela, chaque total de « Statistiques instruction » est multiplié par
 * le nombre de copies.
 *
 *   node scripts/attache-instru-doublons.test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'siral-instru-doublons-')), 'data')
const VAULTS = path.join(DATA_DIR, 'vaults')
fs.mkdirSync(VAULTS, { recursive: true })
process.env.SIRAL_DATA_DIR = DATA_DIR
process.env.SIRAL_ATTACHE_MASTER_KEY = crypto.randomBytes(32).toString('hex')

const { encryptJson } = await import(`${REPO}/scripts/attache/crypto.mjs`)
const { allInstructionDossiers, listInstructionDossiers } = await import(`${REPO}/scripts/attache/instru.mjs`)
const { computeInstructionStats } = await import(`${REPO}/lib/stats/instructionCore.mjs`)

const keyGlobal = crypto.randomBytes(32)
const keys = { global: keyGlobal, grantedBy: 'audran' }
const ecrire = (name, payload) => fs.writeFileSync(path.join(VAULTS, `${name}.json`), JSON.stringify(encryptJson(keyGlobal, payload)))

const base = {
  numeroParquet: '85103/843/2026', cabinetId: 'cab-1', dateOuverture: '2024-01-20', dateCreation: '2024-01-20',
  etatReglement: 'en_cours', saisine: [], suspects: [], victimes: [], ops: [], debatsJLD: [], notesPerso: [], verifications: [], evenements: [],
}
const mex = (id, type) => ({ id, nom: `MEX ${id}`, infractions: [], elementsPersonnalite: [], mesureSurete: { type }, dmls: [] })
const A_recent = { ...base, id: 1, numeroInstruction: 'A', dateMiseAJour: '2026-06-01T00:00:00Z', cotesTomes: 100, misEnExamen: [mex(1, 'detenu'), mex(2, 'cj')] }
const A_ancien = { ...A_recent, dateMiseAJour: '2025-01-01T00:00:00Z', cotesTomes: 40, misEnExamen: [mex(1, 'detenu')] }
const B = { ...base, id: 2, numeroInstruction: 'B', dateMiseAJour: '2026-05-01T00:00:00Z', cotesTomes: 50, misEnExamen: [mex(3, 'detenu')] }
const C_supprime = { ...base, id: 3, numeroInstruction: 'C', dateMiseAJour: '2026-01-01T00:00:00Z', cotesTomes: 999, misEnExamen: [] }

// Trois copies : celle d'Audran (à jour), celle de la collègue (ancienne
// version de A, et C qu'Audran a supprimé ensuite), le coffre de groupe.
ecrire('instructions-audran', { dossiers: [A_recent, B], deletedIds: [{ id: 3, deletedAt: '2026-02-01T00:00:00Z' }], shareWith: ['jade', 'paul'] })
ecrire('instructions-jade', { dossiers: [A_ancien, B, C_supprime], deletedIds: [], shareWith: ['audran'] })
// Hors groupe : Paul ne partage pas en retour, Zoé ne partage avec personne.
const D = { ...base, id: 4, numeroInstruction: 'D', dateMiseAJour: '2026-01-01T00:00:00Z', cotesTomes: 7, misEnExamen: [mex(9, 'detenu')] }
ecrire('instructions-paul', { dossiers: [D], deletedIds: [], shareWith: [] })
ecrire('instructions-zoe', { dossiers: [D], deletedIds: [] })
ecrire('instructions-shared__audran__jade', { dossiers: [A_recent, B], deletedIds: [{ id: 3, deletedAt: '2026-02-01T00:00:00Z' }] })

let fails = 0
const check = (cond, msg) => { console.log(`${cond ? 'OK ' : 'KO '} ${msg}`); if (!cond) fails++ }

const all = allInstructionDossiers(keys)
check(all.length === 2, `2 dossiers lus (obtenu ${all.length})`)
const a = all.find((d) => d.id === 1)
check(a?.cotesTomes === 100 && a?.misEnExamen.length === 2, 'la copie la plus récente de A gagne')
check(!all.some((d) => d.id === 3), 'le dossier supprimé (tombstone) est écarté')

check(!all.some((d) => d.id === 4), 'les cabinets hors groupe (partage non réciproque, aucun partage) sont exclus')
check(allInstructionDossiers({ global: keyGlobal, grantedBy: 'zoe' }).map((d) => d.id).join() === '4', 'un magistrat sans groupe ne voit que son coffre')

const st = computeInstructionStats(all)
check(st.cotesTotal === 150, `cotes totales 150 (obtenu ${st.cotesTotal})`)
check(st.nbDetenus === 2, `2 détenus (obtenu ${st.nbDetenus})`)

const liste = listInstructionDossiers(keys)
check(liste.length === 2, `instru_lister rend 2 lignes (obtenu ${liste.length})`)

if (fails) { console.error(`\n${fails} échec(s)`); process.exit(1) }
console.log('\nTous les contrôles passent.')
