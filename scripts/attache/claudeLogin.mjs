/**
 * SIRAL — Attaché de justice · reconnexion guidée à Claude DEPUIS L'APP.
 *
 * Pilote `claude setup-token` sur le serveur, sans terminal ni docker exec :
 *  1. demarrerConnexion() lance le CLI sous un pseudo-terminal (`script`) et
 *     rend l'URL de connexion claude.ai qu'il affiche ;
 *  2. le magistrat l'ouvre, autorise, et recopie dans l'app le code rendu ;
 *  3. validerCode() le transmet au CLI, récupère le jeton « sk-ant-… » et
 *     l'enregistre comme le ferait « Coller un jeton » (chiffré au repos).
 * Une seule connexion en cours à la fois, abandonnée après 10 minutes.
 * Le jeton ne quitte jamais le service.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeClaudeToken, clearAuthFailure } from './claudeAuth.mjs'

const CLAUDE_BIN = process.env.SIRAL_ATTACHE_CLAUDE_BIN || 'claude'
const DUREE_MAX_MS = 10 * 60 * 1000

let enCours = null // { child, home, sortie, timer }

/** Retire les séquences de contrôle du terminal (couleurs, liens OSC 8…). */
export function nettoyer(s) {
  return String(s || '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
}

export function extraireUrl(brut) {
  const m = String(brut || '').match(/https:\/\/claude\.ai\/oauth\/authorize[^\s\x07\x1b]*/)
  return m ? m[0] : null
}

export function extraireJeton(brut) {
  const m = nettoyer(brut).match(/sk-ant-[A-Za-z0-9_-]{20,400}/)
  return m ? m[0] : null
}

export function annulerConnexion() {
  if (!enCours) return false
  const { child, home, timer } = enCours
  enCours = null
  clearTimeout(timer)
  try { child.kill('SIGKILL') } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  return true
}

/** Attend qu'une condition sur la sortie soit remplie (ou la fin du CLI). */
function attendre(session, test, delaiMs) {
  return new Promise((resolve) => {
    const debut = Date.now()
    const tic = setInterval(() => {
      const v = test(session.sortie)
      if (v || session.fini || Date.now() - debut > delaiMs) {
        clearInterval(tic)
        resolve(v || null)
      }
    }, 200)
  })
}

export async function demarrerConnexion() {
  annulerConnexion()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-claude-login-'))
  const env = { ...process.env, HOME: home }
  delete env.CLAUDE_CODE_OAUTH_TOKEN
  delete env.CLAUDE_CONFIG_DIR
  // Terminal large : l'URL et le jeton ne sont pas coupés par un retour à la ligne.
  const commande = `stty cols 1000 rows 50; exec ${CLAUDE_BIN} setup-token`
  let child
  try {
    child = spawn('script', ['-qfc', commande, '/dev/null'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    fs.rmSync(home, { recursive: true, force: true })
    return { ok: false, error: `Lancement impossible : ${e.message}` }
  }
  const session = { child, home, sortie: '', fini: false, timer: null }
  const lire = (c) => { session.sortie = (session.sortie + c.toString('utf8')).slice(-20000) }
  child.stdout.on('data', lire)
  child.stderr.on('data', lire)
  child.on('error', () => { session.fini = true })
  child.on('close', () => { session.fini = true })
  session.timer = setTimeout(() => { if (enCours === session) annulerConnexion() }, DUREE_MAX_MS)
  enCours = session

  const url = await attendre(session, extraireUrl, 30_000)
  if (!url) {
    const detail = nettoyer(session.sortie).replace(/\s+/g, ' ').trim().slice(-300)
    annulerConnexion()
    return { ok: false, error: `Le CLI n'a pas fourni d'URL de connexion${detail ? ' — ' + detail : ''}` }
  }
  return { ok: true, url }
}

export async function validerCode(code, par = 'admin') {
  const session = enCours
  if (!session || session.fini) return { ok: false, error: 'Aucune connexion en cours — relancez « Se reconnecter ».' }
  const valeur = String(code || '').trim()
  if (!valeur || /\s/.test(valeur)) return { ok: false, error: 'Code invalide — collez le code affiché par claude.ai, sans espace.' }

  const avant = session.sortie.length
  session.child.stdin.write(valeur + '\r')
  const jeton = await attendre(session, (s) => extraireJeton(s.slice(avant)), 60_000)
  let detail = nettoyer(session.sortie.slice(avant)).replace(/\s+/g, ' ').trim()
  const i = detail.search(/\w*error:/i)
  detail = (i >= 0 ? detail.slice(i) : detail).replace(/\s*Press\s*Enter.*$/i, '').slice(-300)
  annulerConnexion()
  if (!jeton) return { ok: false, error: `Connexion refusée par Claude${detail ? ' — ' + detail : ''}` }
  writeClaudeToken(jeton, par)
  await clearAuthFailure()
  return { ok: true }
}
