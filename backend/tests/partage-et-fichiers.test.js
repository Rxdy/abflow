import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { makeTestApp } from './helpers/testApp.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

describe('liens de partage (audit #41)', () => {
  let ctx, auth, filename

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'testpass123' })
    auth = { Authorization: `Bearer ${login.body.token}` }
    const up = await request(ctx.app).post('/api/images/upload').set(auth).attach('file', PNG, 'photo.png')
    filename = up.body.filename
  })
  after(() => ctx.cleanup())

  const partager = (corps) => request(ctx.app).post('/api/share').set(auth).send(corps)

  test('une durée qui n’est pas un nombre positif est refusée (le lien ne devient plus éternel)', async () => {
    for (const ttlMs of ['abc', null, -5, 0, NaN, {}, [1], '3600000', true]) {
      const res = await partager({ filename, ttlMs })
      assert.equal(res.status, 400, JSON.stringify(ttlMs))
    }
    assert.equal((await partager({ filename, ttlMs: 60_000 })).status, 200)
  })

  test('la durée est plafonnée à 7 jours', async () => {
    const res = await partager({ filename, ttlMs: 10 * 365 * 24 * 3600 * 1000 })
    assert.equal(res.status, 200)
    assert.ok(res.body.expiresAt <= Date.now() + 7 * 24 * 3600 * 1000 + 1000)
  })

  test('un lien expiré répond 410', async () => {
    const res = await partager({ filename, ttlMs: 1 })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal((await request(ctx.app).get(`/share/${res.body.token}`)).status, 410)
  })

  test('on liste les liens actifs et on peut les révoquer', async () => {
    const { body: { token } } = await partager({ filename })
    const liste = await request(ctx.app).get('/api/share').set(auth)
    assert.equal(liste.status, 200)
    assert.ok(liste.body.links.some((l) => l.token === token && l.filename === filename))

    assert.equal((await request(ctx.app).get(`/share/${token}`)).status, 200)
    assert.equal((await request(ctx.app).delete(`/api/share/${token}`).set(auth)).status, 204)
    assert.equal((await request(ctx.app).get(`/share/${token}`)).status, 410)
    assert.equal((await request(ctx.app).delete(`/api/share/${token}`).set(auth)).status, 404)
  })

  test('lister et révoquer demandent d’être connecté', async () => {
    assert.equal((await request(ctx.app).get('/api/share')).status, 401)
    assert.equal((await request(ctx.app).delete('/api/share/x')).status, 401)
  })
})

describe('fichiers servis (audit #42)', () => {
  let ctx, auth

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'testpass123' })
    auth = { Authorization: `Bearer ${login.body.token}` }
  })
  after(() => ctx.cleanup())

  const envoyer = async (contenu, nom) => {
    const up = await request(ctx.app).post('/api/images/upload').set(auth).attach('file', contenu, nom)
    assert.equal(up.status, 201, nom)
    return up.body.filename
  }

  test('une image passive s’affiche dans la page (pas de téléchargement forcé)', async () => {
    const f = await envoyer(PNG, 'photo.png')
    const res = await request(ctx.app).get(`/uploads/${f}`).set(auth)
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'], /^image\/png/)
    assert.equal(res.headers['content-disposition'], undefined)
  })

  test('SVG, HTML et texte sont servis en téléchargement et isolés, jamais exécutés sous le domaine', async () => {
    const cas = [
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'dessin.svg'],
      [Buffer.from('<html><script>alert(1)</script></html>'), 'page.html'],
      [Buffer.from('<script>alert(1)</script>'), 'script.js'],
      [Buffer.from('bonjour'), 'notes.txt'],
    ]
    for (const [contenu, nom] of cas) {
      const f = await envoyer(contenu, nom)
      const res = await request(ctx.app).get(`/uploads/${f}`).set(auth)
      assert.equal(res.status, 200, nom)
      assert.match(res.headers['content-disposition'], /^attachment; filename="/, nom)
      assert.match(res.headers['content-security-policy'], /sandbox/, nom)
      assert.equal(res.headers['x-content-type-options'], 'nosniff', nom)
    }
  })

  test('même isolement par un lien de partage public', async () => {
    const f = await envoyer(Buffer.from('<html><script>alert(2)</script></html>'), 'piege.html')
    const { body: { token } } = await request(ctx.app).post('/api/share').set(auth).send({ filename: f })
    const res = await request(ctx.app).get(`/share/${token}`)
    assert.equal(res.status, 200)
    assert.match(res.headers['content-disposition'], /^attachment/)
    assert.match(res.headers['content-security-policy'], /sandbox/)
  })

  test('le nom proposé au téléchargement ne peut pas injecter d’en-tête', async () => {
    const f = await envoyer(Buffer.from('x'), 'a"; b=c\r\nX-Evil: 1.txt')
    const res = await request(ctx.app).get(`/uploads/${f}`).set(auth)
    assert.equal(res.status, 200)
    assert.equal(res.headers['x-evil'], undefined)
    assert.doesNotMatch(res.headers['content-disposition'], /[\r\n]/)
  })
})
