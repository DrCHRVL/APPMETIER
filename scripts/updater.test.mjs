/**
 * SIRAL — service de mise à jour (scripts/updater.sh) : étape Caddy.
 *
 * Lance le vrai script, sur de vrais dépôts git temporaires, avec un faux
 * `docker` qui journalise les commandes reçues. Vérifie :
 *  - Caddyfile modifié et valide : vérifié AVANT la reconstruction, rechargé
 *    à chaud APRÈS le redémarrage de l'app, avec le contenu du dépôt ;
 *  - Caddyfile invalide : mise à jour annulée avant toute reconstruction, dépôt
 *    ramené à la version en service, erreur affichée dans l'app ;
 *  - rechargement refusé par Caddy : erreur affichée (l'app, elle, est à jour) ;
 *  - Caddy absent : mise à jour normale, rien d'exécuté dans Caddy ;
 *  - « Reconstruire » passe aussi par la vérification et le rechargement.
 *
 * Par défaut, le faux Caddy juge invalide un Caddyfile contenant « INVALIDE ».
 * Avec CADDY_BIN=/chemin/vers/caddy, la vérification passe par le vrai Caddy.
 *
 *   node scripts/updater.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-updater-'))
const ORIGIN = path.join(TMP, 'origin.git')
const WORK = path.join(TMP, 'work')     // poste du développeur : pousse sur origin
const REPO = path.join(TMP, 'repo')     // dépôt du serveur (monté dans l'updater)
const FAKE = path.join(TMP, 'fake')
const BIN = path.join(TMP, 'bin')
const HOME = path.join(TMP, 'home')
for (const d of [FAKE, BIN, HOME]) fs.mkdirSync(d, { recursive: true })

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log('  ✓', label)
  else { failed++; console.log('  ✗', label, detail ? `— ${detail}` : '') }
}

const env = { ...process.env, HOME, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// Faux docker : journalise, simule compose (ps/build/up) et Caddy (exec).
fs.writeFileSync(path.join(BIN, 'docker'), `#!/bin/sh
F="${FAKE}"
echo "$*" >> "$F/calls.log"
case "$*" in
  *"ps -q caddy"*) [ -f "$F/caddy-running" ] && echo caddy123; exit 0 ;;
  *"ps -a --services"*) printf 'siral\\nocr\\n'; exit 0 ;;
  "compose "*" build "*) [ -f "$F/build-fail" ] && exit 1; exit 0 ;;
  "compose "*" up -d "*) exit 0 ;;
  "image prune"*|"builder prune"*) exit 0 ;;
  "exec -i caddy123 sh -c"*) cat > "$F/staged"; exit 0 ;;
  "exec caddy123 caddy validate"*)
    if [ -n "\${CADDY_BIN:-}" ]; then
      SIRAL_DOMAINE=siral.example.fr "$CADDY_BIN" validate --config "$F/staged" --adapter caddyfile; exit $?
    fi
    if grep -q INVALIDE "$F/staged"; then echo "Error: adapting config using caddyfile: INVALIDE" >&2; exit 1; fi
    echo "Valid configuration"; exit 0 ;;
  "exec caddy123 caddy reload"*)
    if [ -f "$F/reload-fail" ]; then echo "Error: sending configuration to instance: refused" >&2; exit 1; fi
    cp "$F/staged" "$F/loaded"; exit 0 ;;
esac
echo "faux docker : commande inattendue : $*" >&2
exit 0
`, { mode: 0o755 })

// Dépôts : origin (nu), poste de travail, dépôt du serveur.
const caddyOk = fs.readFileSync(path.join(REPO_SRC, 'Caddyfile'), 'utf8')
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', ORIGIN], { env })
execFileSync('git', ['clone', '-q', ORIGIN, WORK], { env, stdio: 'ignore' })
git(WORK, 'checkout', '-q', '-b', 'main')
fs.writeFileSync(path.join(WORK, 'Caddyfile'), caddyOk)
fs.writeFileSync(path.join(WORK, 'docker-compose.yml'), 'services: {}\n')
git(WORK, 'add', '.')
git(WORK, 'commit', '-q', '-m', 'initial')
git(WORK, 'push', '-q', 'origin', 'main')
execFileSync('git', ['clone', '-q', '-b', 'main', ORIGIN, REPO], { env })

function pushCaddyfile(content, msg) {
  fs.writeFileSync(path.join(WORK, 'Caddyfile'), content)
  git(WORK, 'commit', '-q', '-am', msg)
  git(WORK, 'push', '-q', 'origin', 'main')
  return git(WORK, 'rev-parse', 'HEAD')
}

/** Lance l'updater, dépose la demande, attend la fin, rend l'état final. */
async function run(action, { caddy = true, reloadFail = false } = {}) {
  for (const f of ['calls.log', 'staged', 'loaded', 'caddy-running', 'reload-fail']) fs.rmSync(path.join(FAKE, f), { force: true })
  if (caddy) fs.writeFileSync(path.join(FAKE, 'caddy-running'), '')
  if (reloadFail) fs.writeFileSync(path.join(FAKE, 'reload-fail'), '')
  const STATE = fs.mkdtempSync(path.join(TMP, 'state-'))
  const proc = spawn('sh', [path.join(REPO_SRC, 'scripts/updater.sh')], {
    env: { ...env, PATH: `${BIN}:${process.env.PATH}`, REPO_DIR: REPO, STATE_DIR: STATE, SIRAL_BRANCH: 'main', COMPOSE_PROJECT_NAME: 'siral' },
    stdio: 'ignore',
  })
  try {
    const statusFile = path.join(STATE, 'status.json')
    const deadline = Date.now() + 10_000
    while (!fs.existsSync(statusFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    fs.writeFileSync(path.join(STATE, 'request.json'), JSON.stringify({ action }))
    const end = Date.now() + 30_000
    let status = null
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 200))
      try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')) } catch { continue }
      if (status.state === 'done' || status.state === 'error') break
    }
    const calls = fs.existsSync(path.join(FAKE, 'calls.log')) ? fs.readFileSync(path.join(FAKE, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []
    const at = (motif) => calls.findIndex((c) => c.includes(motif))
    const log = fs.readFileSync(path.join(STATE, 'update.log'), 'utf8')
    const loaded = fs.existsSync(path.join(FAKE, 'loaded')) ? fs.readFileSync(path.join(FAKE, 'loaded'), 'utf8') : null
    return { status, calls, at, log, loaded }
  } finally {
    proc.kill()
  }
}

try {
  console.log('Caddyfile modifié et valide')
  {
    const nouveau = caddyOk.replace('Referrer-Policy "same-origin"', 'Referrer-Policy "no-referrer"')
    const sha = pushCaddyfile(nouveau, 'caddy : nouvelle politique de référent')
    const r = await run('apply')
    check('mise à jour terminée', r.status?.state === 'done', JSON.stringify(r.status))
    check('dépôt du serveur avancé', git(REPO, 'rev-parse', 'HEAD') === sha)
    check('vérification avant la reconstruction', r.at('caddy validate') >= 0 && r.at('caddy validate') < r.at(' build '), r.calls.join(' | '))
    check('rechargement après le redémarrage de l’app', r.at('caddy reload') > r.at(' up -d '))
    check('Caddy charge le contenu du dépôt (pas l’ancien fichier monté)', r.loaded === nouveau)
  }

  console.log('Caddyfile invalide')
  {
    const avant = git(REPO, 'rev-parse', 'HEAD')
    pushCaddyfile(caddyOk.replace('reverse_proxy siral:3000 {', 'INVALIDE reverse_proxy siral:3000 {'), 'caddy : erreur de frappe')
    const r = await run('apply')
    if (process.env.CADDY_BIN) console.log('    message :', r.status?.message)
    check('erreur affichée dans l’app', r.status?.state === 'error' && r.status.step === 'caddy' && /invalide/i.test(r.status.message) && /rien n.a été modifié/.test(r.status.message), JSON.stringify(r.status))
    check('cause donnée par Caddy reprise dans le message', /Error: .*(INVALIDE|unrecognized)/.test(r.status?.message || ''), r.status?.message)
    check('aucune reconstruction lancée', r.at(' build ') === -1 && r.at(' up -d ') === -1)
    check('Caddy non rechargé', r.at('caddy reload') === -1 && r.loaded === null)
    check('dépôt ramené à la version en service', git(REPO, 'rev-parse', 'HEAD') === avant)
    pushCaddyfile(caddyOk, 'caddy : correction')
  }

  console.log('Rechargement refusé par Caddy')
  {
    const r = await run('apply', { reloadFail: true })
    check('erreur affichée (l’app est à jour, Caddy garde l’ancienne config)', r.status?.state === 'error' && r.status.step === 'caddy' && /Reconstruire/.test(r.status.message), JSON.stringify(r.status))
    check('cause donnée par Caddy reprise', /Error: sending configuration/.test(r.status?.message || ''), r.status?.message)
    check('app reconstruite et redémarrée', r.at(' build ') >= 0 && r.at(' up -d ') >= 0)
    check('dépôt à jour (cohérent avec l’app)', git(REPO, 'rev-parse', 'HEAD') === git(WORK, 'rev-parse', 'HEAD'))
  }

  console.log('« Reconstruire »')
  {
    const r = await run('rebuild')
    check('terminée', r.status?.state === 'done', JSON.stringify(r.status))
    check('vérification puis rechargement de Caddy', r.at('caddy validate') >= 0 && r.at('caddy validate') < r.at(' build ') && r.at('caddy reload') > r.at(' up -d '))
    check('configuration du dépôt chargée', r.loaded === caddyOk)
  }

  console.log('Déploiement sans Caddy')
  {
    pushCaddyfile(caddyOk + '\n', 'caddy : fin de ligne')
    const r = await run('apply', { caddy: false })
    check('mise à jour terminée', r.status?.state === 'done', JSON.stringify(r.status))
    check('rien exécuté dans Caddy', !r.calls.some((c) => c.startsWith('exec')))
    check('signalé au journal', /Caddy absent ou arrêté/.test(r.log))
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failed) { console.log(`\n${failed} échec(s)`); process.exit(1) }
console.log('\nTous les tests passent.')
