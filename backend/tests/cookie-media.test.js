import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { makeTestApp } from './helpers/testApp.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const SECRET = 'test_jwt_secret_at_least_32_characters_long'
const cookieDe = (res, nom) => (res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${nom}=`))
const valeur = (c) => c.split(';')[0]

// Audit #36 : le jeton d'accès ne doit plus voyager dans l'adresse des images, vidéos et PDF.
describe('cookie de média', () => {
  let ctx, auth, jeton, filename

  before(async () => {
    ctx = await makeTestApp()
    const login = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'testpass123' })
    jeton = login.body.token
    auth = { Authorization: `Bearer ${jeton}` }
    filename = (await request(ctx.app).post('/api/images/upload').set(auth).attach('file', PNG, 'p.png')).body.filename
  })
  after(() => ctx.cleanup())

  const poser = async () => {
    const res = await request(ctx.app).post('/api/auth/media-cookie').set(auth)
    assert.equal(res.status, 204)
    return valeur(cookieDe(res, 'abflow_media'))
  }

  test('il faut être connecté pour obtenir le cookie', async () => {
    assert.equal((await request(ctx.app).post('/api/auth/media-cookie')).status, 401)
  })

  test('le cookie est httpOnly, SameSite=Strict, limité à /uploads et dure 2 h', async () => {
    const res = await request(ctx.app).post('/api/auth/media-cookie').set(auth)
    const c = cookieDe(res, 'abflow_media')
    assert.match(c, /HttpOnly/i)
    assert.match(c, /SameSite=Strict/i)
    assert.match(c, /Path=\/uploads(;|$)/)
    const { exp, iat, typ } = jwt.decode(c.split(';')[0].split('=')[1])
    assert.equal(typ, 'media')
    assert.equal(exp - iat, 2 * 3600)
  })

  test('avec le cookie, on lit un fichier sans rien dans l’adresse ; sans lui, 401', async () => {
    const cookie = await poser()
    assert.equal((await request(ctx.app).get(`/uploads/${filename}`).set('Cookie', cookie)).status, 200)
    assert.equal((await request(ctx.app).get(`/uploads/${filename}`)).status, 401)
  })

  test('le cookie ne donne que la lecture de fichiers : rien d’autre dans l’API', async () => {
    const cookie = await poser()
    for (const [methode, url] of [
      ['get', '/api/images'], ['get', `/api/images/${filename}`], ['get', '/api/stats'], ['get', '/api/keys'],
      ['post', '/api/keys'], ['delete', `/api/images/${filename}`], ['get', '/api/share'],
    ]) {
      assert.equal((await request(ctx.app)[methode](url).set('Cookie', cookie)).status, 401, `${methode} ${url}`)
    }
    // et il n'est pas non plus accepté comme jeton « Bearer »
    const brut = cookie.split('=')[1]
    assert.equal((await request(ctx.app).get('/api/stats').set({ Authorization: `Bearer ${brut}` })).status, 401)
  })

  test('un cookie falsifié ou expiré est refusé', async () => {
    const faux = jwt.sign({ typ: 'media', username: 'admin', gen: 0 }, 'autre_secret_de_plus_de_32_caracteres_x', { expiresIn: '1h' })
    const expire = jwt.sign({ typ: 'media', username: 'admin', gen: 0 }, SECRET, { expiresIn: -10, algorithm: 'HS256' })
    const accesCommeMedia = jwt.sign({ typ: 'access', username: 'admin', gen: 0 }, SECRET, { expiresIn: '1h', algorithm: 'HS256' })
    for (const valeur of [faux, expire, accesCommeMedia]) {
      assert.equal((await request(ctx.app).get(`/uploads/${filename}`).set('Cookie', `abflow_media=${valeur}`)).status, 401)
    }
  })

  test('la déconnexion révoque le cookie de média, même copié', async () => {
    const login = await request(ctx.app).post('/api/auth/login').set('X-Forwarded-For', '10.7.7.7').send({ username: 'admin', password: 'testpass123' })
    const session = valeur(cookieDe(login, 'abflow_session'))
    const res = await request(ctx.app).post('/api/auth/media-cookie').set({ Authorization: `Bearer ${login.body.token}` })
    const media = valeur(cookieDe(res, 'abflow_media'))
    assert.equal((await request(ctx.app).get(`/uploads/${filename}`).set('Cookie', media)).status, 200)

    const sortie = await request(ctx.app).post('/api/auth/logout').set('Cookie', session)
    assert.equal(sortie.status, 204)
    assert.ok((sortie.headers['set-cookie'] ?? []).some((c) => c.startsWith('abflow_media=;')), 'le cookie de média est effacé')
    assert.equal((await request(ctx.app).get(`/uploads/${filename}`).set('Cookie', media)).status, 401)
  })

  test('la déconnexion demande au navigateur de vider son cache (photos sur un appareil partagé)', async () => {
    const res = await request(ctx.app).post('/api/auth/logout')
    assert.equal(res.headers['clear-site-data'], '"cache"')
  })

  test('la clé API continue de marcher en en-tête, et le jeton Bearer aussi', async () => {
    assert.equal((await request(ctx.app).get(`/uploads/${filename}`).set(auth)).status, 200)
    const cle = (await request(ctx.app).post('/api/keys').set(auth).send({ name: 'k' })).body.key
    assert.equal((await request(ctx.app).get(`/uploads/${filename}`).set('X-API-Key', cle)).status, 200)
  })
})

describe('transition : l’ancien jeton dans l’adresse', () => {
  test('accepté sur /uploads pendant la transition, refusé tout de suite avec ACCEPT_URL_TOKEN=false', async () => {
    for (const [reglage, attendu] of [[undefined, 200], ['false', 401]]) {
      const ctx = await makeTestApp(reglage ? { ACCEPT_URL_TOKEN: reglage } : {})
      try {
        const login = await request(ctx.app).post('/api/auth/login').send({ username: 'admin', password: 'testpass123' })
        const auth = { Authorization: `Bearer ${login.body.token}` }
        const f = (await request(ctx.app).post('/api/images/upload').set(auth).attach('file', PNG, 'p.png')).body.filename
        assert.equal((await request(ctx.app).get(`/uploads/${f}?token=${login.body.token}`)).status, attendu, String(reglage))
      } finally {
        ctx.cleanup()
        delete process.env.ACCEPT_URL_TOKEN
      }
    }
  })
})
