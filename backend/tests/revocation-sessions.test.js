import { describe, test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { makeTestApp } from './helpers/testApp.js'
import fs from 'node:fs'
import path from 'node:path'
import { createApp } from '../app.js'

const SECRET = 'test_jwt_secret_at_least_32_characters_long'
const cookieDe = (res) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('abflow_session='))
const valeur = (c) => c.split(';')[0]
let ip = 0
const seConnecter = (app) => request(app).post('/api/auth/login').set('X-Forwarded-For', `10.9.0.${++ip}`)
  .send({ username: 'admin', password: 'testpass123' })

// Audit #38 : un cookie ou un jeton copié doit cesser de marcher à la déconnexion.
describe('révocation des sessions', () => {
  let ctx
  before(async () => { ctx = await makeTestApp() })
  after(() => ctx.cleanup())

  test('la connexion donne un jeton d’accès et un cookie qui portent le même identifiant de session', async () => {
    const res = await seConnecter(ctx.app)
    const acces = jwt.decode(res.body.token)
    const session = jwt.decode(valeur(cookieDe(res)).split('=')[1])
    assert.equal(acces.typ, 'access')
    assert.ok(acces.sid)
    assert.equal(session.jti, acces.sid)
    assert.ok(Number.isInteger(session.born))
  })

  test('« Déconnexion » révoque le cookie et le jeton d’accès, même copiés', async () => {
    const res = await seConnecter(ctx.app)
    const cookie = valeur(cookieDe(res))
    const auth = { Authorization: `Bearer ${res.body.token}` }
    assert.equal((await request(ctx.app).get('/api/stats').set(auth)).status, 200)

    assert.equal((await request(ctx.app).post('/api/auth/logout').set('Cookie', cookie)).status, 204)

    assert.equal((await request(ctx.app).post('/api/auth/refresh').set('Cookie', cookie)).status, 401)
    assert.equal((await request(ctx.app).get('/api/stats').set(auth)).status, 401)
  })

  test('« Déconnexion » d’une session ne touche pas les autres', async () => {
    const a = await seConnecter(ctx.app)
    const b = await seConnecter(ctx.app)
    await request(ctx.app).post('/api/auth/logout').set('Cookie', valeur(cookieDe(a)))
    assert.equal((await request(ctx.app).post('/api/auth/refresh').set('Cookie', valeur(cookieDe(b)))).status, 200)
    assert.equal((await request(ctx.app).get('/api/stats').set({ Authorization: `Bearer ${b.body.token}` })).status, 200)
  })

  test('« Déconnecter tous les appareils » coupe toutes les sessions, y compris les anciens jetons sans identifiant', async () => {
    // Application à part : cela change la génération, ce qui refuserait les cookies fabriqués par les autres tests.
    const autre = await makeTestApp()
    try {
      const a = await seConnecter(autre.app)
      const b = await seConnecter(autre.app)
      const ancien = jwt.sign({ username: 'admin' }, SECRET, { expiresIn: '1h', algorithm: 'HS256' }) // avant le correctif
      assert.equal((await request(autre.app).get('/api/stats').set({ Authorization: `Bearer ${ancien}` })).status, 200)

      const tout = await request(autre.app).post('/api/auth/logout-all').set({ Authorization: `Bearer ${a.body.token}` })
      assert.equal(tout.status, 204)
      assert.equal(tout.headers['clear-site-data'], '"cache"') // le navigateur vide aussi son cache de photos

      for (const cookie of [valeur(cookieDe(a)), valeur(cookieDe(b))]) {
        assert.equal((await request(autre.app).post('/api/auth/refresh').set('Cookie', cookie)).status, 401)
      }
      for (const jeton of [a.body.token, b.body.token, ancien]) {
        assert.equal((await request(autre.app).get('/api/stats').set({ Authorization: `Bearer ${jeton}` })).status, 401)
      }
      // une nouvelle connexion fonctionne
      const neuve = await seConnecter(autre.app)
      assert.equal((await request(autre.app).get('/api/stats').set({ Authorization: `Bearer ${neuve.body.token}` })).status, 200)

      // et la coupure survit à un redémarrage
      process.env.DATA_DIR = autre.dataDir
      const redemarre = await createApp()
      assert.equal((await request(redemarre).get('/api/stats').set({ Authorization: `Bearer ${a.body.token}` })).status, 401)
    } finally { autre.cleanup() }
  })

  test('« Déconnecter tous les appareils » demande d’être connecté', async () => {
    assert.equal((await request(ctx.app).post('/api/auth/logout-all')).status, 401)
  })

  test('les révocations survivent à un redémarrage du serveur', async () => {
    const res = await seConnecter(ctx.app)
    await request(ctx.app).post('/api/auth/logout').set('Cookie', valeur(cookieDe(res)))
    process.env.DATA_DIR = ctx.dataDir
    const redemarre = await createApp() // même DATA_DIR : comme après un redémarrage du conteneur
    assert.equal((await request(redemarre).post('/api/auth/refresh').set('Cookie', valeur(cookieDe(res)))).status, 401)
  })

  test('si l’état est perdu, « déconnecter tous les appareils » coupe quand même les jetons déjà émis', async () => {
    const autre = await makeTestApp()
    try {
      const vole = await seConnecter(autre.app) // jeton et cookie « volés »
      await new Promise((r) => setTimeout(r, 5))
      fs.rmSync(path.join(autre.dataDir, 'sessions.json'), { force: true }) // état perdu (conteneur recréé sans volume)
      process.env.DATA_DIR = autre.dataDir
      const redemarre = await createApp()
      const legitime = await seConnecter(redemarre)
      assert.equal((await request(redemarre).get('/api/stats').set({ Authorization: `Bearer ${vole.body.token}` })).status, 200)

      assert.equal((await request(redemarre).post('/api/auth/logout-all').set({ Authorization: `Bearer ${legitime.body.token}` })).status, 204)

      assert.equal((await request(redemarre).get('/api/stats').set({ Authorization: `Bearer ${vole.body.token}` })).status, 401)
      assert.equal((await request(redemarre).post('/api/auth/refresh').set('Cookie', valeur(cookieDe(vole)))).status, 401)
    } finally { autre.cleanup() }
  })

  test('un ancien cookie (sans identifiant) se révoque aussi, quel que soit le nombre de renouvellements', async () => {
    const ancien = jwt.sign({ username: 'admin', typ: 'session', pv: await versionDe(ctx.app) }, SECRET, { expiresIn: '30d', algorithm: 'HS256' })
    const cookie = `abflow_session=${ancien}`
    // deux renouvellements (deux onglets) à partir du même ancien cookie
    assert.equal((await request(ctx.app).post('/api/auth/refresh').set('Cookie', cookie)).status, 200)
    assert.equal((await request(ctx.app).post('/api/auth/refresh').set('Cookie', cookie)).status, 200)
    // la déconnexion présente la copie d'origine : elle est révoquée, un voleur qui la rejoue n'obtient plus rien
    assert.equal((await request(ctx.app).post('/api/auth/logout').set('Cookie', cookie)).status, 204)
    assert.equal((await request(ctx.app).post('/api/auth/refresh').set('Cookie', cookie)).status, 401)
  })

  test('une session révoquée reste retenue au moins 25 h, même si son cookie expire avant', async () => {
    const { Revocations } = await import('../revocations.js')
    const r = new Revocations(ctx.dataDir)
    r.revoke('court', Date.now() / 1000 + 60) // cookie qui expire dans une minute
    assert.ok(r.revoked.get('court') > Date.now() / 1000 + 24 * 3600)
  })

  test('un ancien cookie sans identifiant est accepté puis converti, au lieu de déconnecter tout le monde', async () => {
    // durée différente des autres tests : un cookie identique (même seconde, même contenu) est la même session
    const ancien = jwt.sign({ username: 'admin', typ: 'session', pv: await versionDe(ctx.app) }, SECRET, { expiresIn: '29d', algorithm: 'HS256' })
    const res = await request(ctx.app).post('/api/auth/refresh').set('Cookie', `abflow_session=${ancien}`)
    assert.equal(res.status, 200)
    const neuf = jwt.decode(valeur(cookieDe(res)).split('=')[1])
    assert.ok(neuf.jti)
    assert.ok(Number.isInteger(neuf.born))
  })

  test('un cookie plus vieux que la durée maximale (1 an depuis la connexion) n’est plus renouvelé', async () => {
    const vieux = Math.floor(Date.now() / 1000) - 366 * 86400
    const cookie = jwt.sign({ username: 'admin', typ: 'session', pv: await versionDe(ctx.app), jti: 'x', born: vieux, gen: 0 }, SECRET, { expiresIn: '1d', algorithm: 'HS256' })
    assert.equal((await request(ctx.app).post('/api/auth/refresh').set('Cookie', `abflow_session=${cookie}`)).status, 401)
  })

  test('le renouvellement ne prolonge jamais le cookie au-delà de la durée maximale', async () => {
    const born = Math.floor(Date.now() / 1000) - 360 * 86400 // il reste 5 jours
    const cookie = jwt.sign({ username: 'admin', typ: 'session', pv: await versionDe(ctx.app), jti: 'y', born, gen: 0 }, SECRET, { expiresIn: '1d', algorithm: 'HS256' })
    const res = await request(ctx.app).post('/api/auth/refresh').set('Cookie', `abflow_session=${cookie}`)
    assert.equal(res.status, 200)
    const { exp } = jwt.decode(valeur(cookieDe(res)).split('=')[1])
    assert.ok(exp <= born + 365 * 86400 + 2, 'le cookie ne doit pas dépasser born + 365 jours')
  })

  test('seul un jeton d’accès ouvre l’API : ni le cookie de session, ni un jeton d’un autre type', async () => {
    const res = await seConnecter(ctx.app)
    const session = valeur(cookieDe(res)).split('=')[1]
    const media = jwt.sign({ username: 'admin', typ: 'media', sid: 'z', gen: 0 }, SECRET, { expiresIn: '1h', algorithm: 'HS256' })
    for (const jeton of [session, media]) {
      assert.equal((await request(ctx.app).get('/api/stats').set({ Authorization: `Bearer ${jeton}` })).status, 401)
    }
  })

  test('l’état des sessions n’est pas dans le dossier des photos', async () => {
    await seConnecter(ctx.app).then((r) => request(ctx.app).post('/api/auth/logout').set('Cookie', valeur(cookieDe(r))))
    assert.ok(fs.existsSync(path.join(ctx.dataDir, 'sessions.json')))
    assert.ok(!fs.existsSync(path.join(ctx.uploadsDir, 'sessions.json')))
  })
})

// La version de session (pv) dépend du mot de passe et du secret : on la relit depuis un vrai cookie.
async function versionDe(app) {
  const res = await seConnecter(app)
  return jwt.decode(valeur(cookieDe(res)).split('=')[1]).pv
}
