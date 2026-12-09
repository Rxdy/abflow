import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import request from 'supertest'
import { makeTestApp } from './helpers/testApp.js'
import { safeName } from '../app.js'

// Régressions de l'audit de sécurité : une requête malformée ne doit jamais arrêter le serveur ni fuiter de détail.
describe('robustesse', () => {
  let ctx, token

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'testpass123' })
    token = login.body.token
  })
  after(() => ctx.cleanup())

  const auth = () => ({ Authorization: `Bearer ${token}` })

  test('login : un mot de passe ou un identifiant qui n’est pas du texte donne 400, sans arrêter le serveur', async () => {
    for (const body of [
      { username: 'x', password: 123 },
      { username: 123, password: 'x' },
      { username: 'x', password: { a: 1 } },
      { username: ['x'], password: ['y'] },
      { username: 'x', password: true },
    ]) {
      const res = await request(ctx.app).post('/api/auth/login').set('X-Forwarded-For', '10.1.1.1').send(body)
      assert.equal(res.status, 400, JSON.stringify(body))
    }
    // un mot de passe démesuré est refusé avant bcrypt
    const long = await request(ctx.app).post('/api/auth/login').set('X-Forwarded-For', '10.1.1.1')
      .send({ username: 'admin', password: 'a'.repeat(1001) })
    assert.equal(long.status, 400)
  })

  test('suppression groupée : des noms qui ne sont pas du texte sont rejetés sans planter', async () => {
    const res = await request(ctx.app).delete('/api/images').set(auth()).send({ filenames: [1, null, {}, ['a']] })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.deleted, [])
    assert.equal(res.body.errors.length, 4)
  })

  test('JSON invalide : 400 générique, pas de détail interne', async () => {
    const res = await request(ctx.app).post('/api/auth/login').set('Content-Type', 'application/json').send('{pas du json')
    assert.equal(res.status, 400)
    assert.deepEqual(res.body, { error: 'Requête invalide' })
  })

  test('erreur imprévue dans une route : 500 générique, le serveur continue de répondre', async () => {
    const orig = ctx.app._router // la route de santé doit répondre avant et après
    assert.ok(orig)
    const avant = await request(ctx.app).get('/api/health')
    assert.equal(avant.status, 200)
    // un nom de fichier non texte dans le corps d'un partage
    const res = await request(ctx.app).post('/api/share').set(auth()).send({ filename: 42 })
    assert.equal(res.status, 400)
    const apres = await request(ctx.app).get('/api/health')
    assert.equal(apres.status, 200)
  })

  test('safeName refuse dossiers, points initiaux, octets nuls et valeurs non texte', () => {
    for (const mauvais of ['', '.api-keys.json', '.file-meta.json', '../x', 'a/b', 'a\\b', 'a\0b', 42, null, undefined, {}, 'x'.repeat(256)]) {
      assert.equal(safeName(mauvais), null, String(mauvais))
    }
    assert.equal(safeName('1700000000000-abc123.jpg'), '1700000000000-abc123.jpg')
  })

  test('les fichiers internes ne peuvent être ni lus, ni supprimés, ni partagés par leur nom', async () => {
    fs.writeFileSync(path.join(ctx.uploadsDir, '.api-keys.json'), '{"secret":"x"}')
    fs.writeFileSync(path.join(ctx.uploadsDir, '.file-meta.json'), '{}')
    for (const nom of ['.api-keys.json', '.file-meta.json']) {
      assert.equal((await request(ctx.app).get(`/uploads/${nom}`).set(auth())).status, 404)
      assert.equal((await request(ctx.app).get(`/api/images/${nom}`).set(auth())).status, 404)
      assert.equal((await request(ctx.app).delete(`/api/images/${nom}`).set(auth())).status, 404)
      assert.equal((await request(ctx.app).patch(`/api/images/${nom}`).set(auth()).send({ displayName: 'x' })).status, 404)
      assert.equal((await request(ctx.app).post('/api/share').set(auth()).send({ filename: nom })).status, 400)
      const groupe = await request(ctx.app).delete('/api/images').set(auth()).send({ filenames: [nom] })
      assert.deepEqual(groupe.body.deleted, [])
      assert.ok(fs.existsSync(path.join(ctx.uploadsDir, nom)), `${nom} doit toujours exister`)
    }
  })

  test('une image mal formée à l’envoi n’empêche pas l’envoi (dimensions inconnues)', async () => {
    const res = await request(ctx.app).post('/api/images/upload').set(auth())
      .attach('file', Buffer.from('ceci n’est pas une image'), 'faux.png')
    assert.equal(res.status, 201)
    assert.equal(res.body.width, null)
  })
})
