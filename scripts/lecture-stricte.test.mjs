/**
 * SIRAL — un fichier illisible n'est jamais pris pour un fichier absent.
 *
 *   npx tsx scripts/lecture-stricte.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-lecture-'))
process.env.SIRAL_DATA_DIR = DIR
const ns = await import('../lib/server/store.ts')
const { readJsonStrict, saveDoc, docMetaPath, writeVault, readVault } = ns.default ?? ns

const f = path.join(DIR, 'x.json')
assert.deepEqual(readJsonStrict(f, []), [], 'absent : valeur par défaut')
fs.writeFileSync(f, '[1]')
assert.deepEqual(readJsonStrict(f, []), [1])
for (const casse of ['', '[1, ']) {
  fs.writeFileSync(f, casse)
  assert.throws(() => readJsonStrict(f, []), /illisible/)
}

await saveDoc('amiens', 'dossier', 'PV/D1.pdf', Buffer.from('a'), { savedBy: 'test' })
const index = docMetaPath('amiens', 'dossier')
fs.writeFileSync(index, '[{"rel":')
await assert.rejects(saveDoc('amiens', 'dossier', 'PV/D2.pdf', Buffer.from('b'), { savedBy: 'test' }))
assert.equal(fs.readFileSync(index, 'utf8'), '[{"rel":', 'index abîmé laissé en l\'état')

await writeVault('amiens', 'ctx-test', { a: 1 }, 'test')
assert.ok(readVault('amiens', 'ctx-test'))
assert.equal(readVault('amiens', 'ctx-absent'), null)

fs.rmSync(DIR, { recursive: true, force: true })
console.log('OK — lecture stricte')
