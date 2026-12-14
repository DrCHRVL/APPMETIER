/**
 * SIRAL — test de la RECONNEXION GUIDÉE (scripts/attache/claudeLogin.mjs).
 *
 * Un faux CLI imite « claude setup-token » : URL en lien OSC 8, attente du
 * code, puis jeton « sk-ant-… » (ou refus). On vérifie l'URL rendue, le
 * jeton enregistré (chiffré, relu) et le refus d'un mauvais code.
 *
 *   node scripts/attache-login.test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-login-test-'))
process.env.SIRAL_DATA_DIR = path.join(SCRATCH, 'data')
process.env.SIRAL_ATTACHE_MASTER_KEY = crypto.randomBytes(32).toString('hex')

const JETON = 'sk-ant-oat01-' + 'A'.repeat(90) + '_bC-9'
const FAUX = path.join(SCRATCH, 'faux-claude')
fs.writeFileSync(FAUX, `#!/usr/bin/env node
process.stdout.write('\\x1b[1mWelcome\\x1b[0m\\n')
process.stdout.write('\\x1b]8;id=1;https://claude.ai/oauth/authorize?abc_DEF-123\\x07https://claude.ai/oauth/authorize?abc_DEF-123\\x1b]8;;\\x07\\n')
process.stdout.write('Paste code here if prompted > ')
let buf = ''
process.stdin.on('data', (c) => {
  buf += c.toString()
  if (!/[\\r\\n]/.test(buf)) return
  const code = buf.trim()
  if (code === 'bon#code') process.stdout.write('\\n\\x1b[32mYour OAuth token:\\x1b[0m\\n\\n${JETON}\\n')
  else process.stdout.write('\\nOAuth error: Invalid code\\n')
  setTimeout(() => process.exit(0), 100)
})
`, { mode: 0o755 })
process.env.SIRAL_ATTACHE_CLAUDE_BIN = FAUX

const { demarrerConnexion, validerCode, extraireJeton, nettoyer } = await import('./attache/claudeLogin.mjs')
const { readTokenOverride } = await import('./attache/claudeAuth.mjs')

let echecs = 0
function attendu(nom, ok, detail = '') {
  console.log(`${ok ? '✅' : '❌'} ${nom}${detail ? ' — ' + detail : ''}`)
  if (!ok) echecs++
}

attendu('jeton extrait malgré les couleurs', extraireJeton(`\x1b[32m${JETON}\x1b[0m\r\n`) === JETON)
attendu('séquences OSC retirées', nettoyer('\x1b]8;;http://x\x07lien\x1b]8;;\x07') === 'lien')

attendu('code sans connexion en cours : refus', !(await validerCode('bon#code')).ok)

let r = await demarrerConnexion()
attendu('URL rendue', r.ok && r.url === 'https://claude.ai/oauth/authorize?abc_DEF-123', r.url || r.error)
r = await validerCode('mauvais#code')
attendu('mauvais code : refus explicite', !r.ok && /Invalid code/.test(r.error), r.error)
attendu('mauvais code : aucun jeton enregistré', !readTokenOverride())

r = await demarrerConnexion()
attendu('relance : URL rendue', r.ok, r.error)
r = await validerCode('bon#code', 'test')
attendu('bon code : succès', r.ok, r.error)
attendu('jeton enregistré et relu', readTokenOverride()?.token === JETON)

fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log(echecs ? `\n❌ ${echecs} ÉCHEC(S)` : '\n✅ TOUS LES TESTS PASSENT')
process.exit(echecs ? 1 : 0)
