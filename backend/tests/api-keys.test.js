import { describe, test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { makeTestApp } from './helpers/testApp.js'

describe('/api/keys — API key management', () => {
  let ctx, token

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'testpass123' })
    token = login.body.token
  })
  after(() => ctx.cleanup())

  test('rejects key creation without a JWT', async () => {
    const res = await request(ctx.app).post('/api/keys').send({ name: 'AbView' })
    assert.equal(res.status, 401)
  })

  test('rejects a missing/empty name', async () => {
    const res = await request(ctx.app)
      .post('/api/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '  ' })
    assert.equal(res.status, 400)
  })

  test('creates a named key and returns the plaintext key once', async () => {
    const res = await request(ctx.app)
      .post('/api/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'AbView' })
    assert.equal(res.status, 201)
    assert.equal(res.body.name, 'AbView')
    assert.match(res.body.key, /^abf_[a-f0-9]{64}$/)
    assert.ok(res.body.id)
  })

  test('lists keys without ever exposing the plaintext key', async () => {
    const res = await request(ctx.app)
      .get('/api/keys')
      .set('Authorization', `Bearer ${token}`)
    assert.equal(res.status, 200)
    assert.equal(res.body.keys.length, 1)
    assert.equal(res.body.keys[0].name, 'AbView')
    assert.equal('key' in res.body.keys[0], false)
    assert.equal('keyHash' in res.body.keys[0], false)
  })

  test('the generated key authenticates on protected endpoints', async () => {
    const created = await request(ctx.app)
      .post('/api/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'second key' })
    const res = await request(ctx.app)
      .get('/api/images')
      .set('X-API-Key', created.body.key)
    assert.equal(res.status, 200)
  })

  test('revoking a key makes it stop working', async () => {
    const created = await request(ctx.app)
      .post('/api/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'to revoke' })

    const del = await request(ctx.app)
      .delete(`/api/keys/${created.body.id}`)
      .set('Authorization', `Bearer ${token}`)
    assert.equal(del.status, 204)

    const res = await request(ctx.app)
      .get('/api/images')
      .set('X-API-Key', created.body.key)
    assert.equal(res.status, 401)
  })

  test('deleting an unknown key id returns 404', async () => {
    const res = await request(ctx.app)
      .delete('/api/keys/does-not-exist')
      .set('Authorization', `Bearer ${token}`)
    assert.equal(res.status, 404)
  })

  test('rejects key management with an API key instead of a JWT', async () => {
    const created = await request(ctx.app)
      .post('/api/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'not an admin' })
    const res = await request(ctx.app)
      .get('/api/keys')
      .set('X-API-Key', created.body.key)
    assert.equal(res.status, 401)
  })
})

describe('API key auth — images-only contract', () => {
  let ctx, token, apiKey

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'testpass123' })
    token = login.body.token

    const keyRes = await request(ctx.app)
      .post('/api/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'AbView' })
    apiKey = keyRes.body.key

    for (const name of ['photo.jpg', 'clip.mp4', 'song.mp3', 'report.pdf']) {
      await request(ctx.app)
        .post('/api/images/upload')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', Buffer.from(name), name)
    }
  })
  after(() => ctx.cleanup())

  test('GET /api/images via API key only ever returns images, even without a type filter', async () => {
    const res = await request(ctx.app).get('/api/images').set('X-API-Key', apiKey)
    assert.equal(res.status, 200)
    assert.equal(res.body.total, 1)
    assert.equal(res.body.images[0].fileType, 'image')
  })

  test('GET /api/images?type=video via API key is ignored — still images only', async () => {
    const res = await request(ctx.app).get('/api/images?type=video').set('X-API-Key', apiKey)
    assert.equal(res.status, 200)
    assert.equal(res.body.total, 1)
    assert.equal(res.body.images[0].fileType, 'image')
  })

  test('GET /api/images?type=all via API key is still images only', async () => {
    const res = await request(ctx.app).get('/api/images?type=all').set('X-API-Key', apiKey)
    assert.equal(res.body.total, 1)
  })

  test('a JWT session is unaffected and sees every type', async () => {
    const res = await request(ctx.app).get('/api/images').set('Authorization', `Bearer ${token}`)
    assert.equal(res.body.total, 4)
  })

  test('GET /api/images/:filename via API key 404s for a non-image file', async () => {
    const list = await request(ctx.app).get('/api/images').set('Authorization', `Bearer ${token}`)
    const video = list.body.images.find(f => f.fileType === 'video')
    const res = await request(ctx.app).get(`/api/images/${video.filename}`).set('X-API-Key', apiKey)
    assert.equal(res.status, 404)
  })
})

// ── Audit #39 : ce que la clé et le jeton ont le droit de faire dans l'adresse ──────────────────────────────────────
describe('clé API et jeton dans l’adresse', () => {
  let ctx, auth, filename, apiKey

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'testpass123' })
    auth = { Authorization: `Bearer ${login.body.token}` }
    const up = await request(ctx.app).post('/api/images/upload').set(auth)
      .attach('file', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'), 'p.png')
    filename = up.body.filename
    const created = await request(ctx.app).post('/api/keys').set(auth).send({ name: 'test' })
    apiKey = created.body.key
  })
  after(() => ctx.cleanup())

  test('?key= ne marche que pour lire un fichier, plus sur la liste ni sur les statistiques', async () => {
    assert.equal((await request(ctx.app).get(`/uploads/${filename}?key=${apiKey}`)).status, 200)
    assert.equal((await request(ctx.app).get(`/api/images?key=${apiKey}`)).status, 401)
    assert.equal((await request(ctx.app).get(`/api/images/${filename}?key=${apiKey}`)).status, 401)
    assert.equal((await request(ctx.app).get(`/api/stats?key=${apiKey}`)).status, 401)
    // l'en-tête continue de marcher partout où la clé est permise
    assert.equal((await request(ctx.app).get('/api/images').set('X-API-Key', apiKey)).status, 200)
  })

  test('?token= ne marche plus que pour lire un fichier, jamais comme jeton d’API', async () => {
    const jeton = auth.Authorization.slice(7)
    assert.equal((await request(ctx.app).get(`/api/images?token=${jeton}`)).status, 401)
    assert.equal((await request(ctx.app).delete(`/api/images/${filename}?token=${jeton}`)).status, 401)
    assert.equal((await request(ctx.app).post(`/api/keys?token=${jeton}`).send({ name: 'x' })).status, 401)
  })

  test('une valeur en tableau (?key=a&key=b) est refusée sans erreur', async () => {
    assert.equal((await request(ctx.app).get(`/uploads/${filename}?key=a&key=b`)).status, 401)
    assert.equal((await request(ctx.app).get(`/uploads/${filename}?token=a&token=b`)).status, 401)
  })

  test('une clé peut avoir une date d’expiration, passée laquelle elle est refusée', async () => {
    const res = await request(ctx.app).post('/api/keys').set(auth).send({ name: 'courte', expiresInDays: 1 })
    assert.equal(res.status, 201)
    assert.ok(res.body.expiresAt > Date.now() && res.body.expiresAt <= Date.now() + 86_400_000 + 1000)
    assert.equal((await request(ctx.app).get('/api/images').set('X-API-Key', res.body.key)).status, 200)

    const liste = await request(ctx.app).get('/api/keys').set(auth)
    assert.equal(liste.body.keys.find((k) => k.id === res.body.id).expiresAt, res.body.expiresAt)
    assert.equal(liste.body.keys.find((k) => k.name === 'test').expiresAt, null)
  })

  test('une clé arrivée à expiration est refusée en en-tête comme dans l’adresse', async () => {
    const res = await request(ctx.app).post('/api/keys').set(auth).send({ name: 'perimee', expiresInDays: 1 })
    const apres = Date.now() + 2 * 86_400_000
    mock.timers.enable({ apis: ['Date'], now: apres })
    try {
      assert.equal((await request(ctx.app).get('/api/images').set('X-API-Key', res.body.key)).status, 401)
      assert.equal((await request(ctx.app).get(`/uploads/${filename}?key=${res.body.key}`)).status, 401)
    } finally { mock.timers.reset() }
  })

  test('une durée d’expiration invalide est refusée (400)', async () => {
    for (const expiresInDays of [0, -1, 3651, 1.5, '7', {}]) {
      assert.equal((await request(ctx.app).post('/api/keys').set(auth).send({ name: 'x', expiresInDays })).status, 400)
    }
  })
})
