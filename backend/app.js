import express from 'express'
import helmet from 'helmet'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import cors from 'cors'
import rateLimit from 'express-rate-limit'
import path from 'path'
import fs from 'fs/promises'
import { createReadStream } from 'fs'
import { randomUUID, randomBytes, createHash, createHmac } from 'crypto'
import { imageSize } from 'image-size'
import exifr from 'exifr'
import { createStorage } from './storage/index.js'
import { Revocations } from './revocations.js'

// ── File type helpers ────────────────────────────────────────────────────────
const FILE_TYPES = {
  image:    /\.(jpg|jpeg|png|gif|webp|svg|bmp|tiff|avif|heic|heif)$/i,
  video:    /\.(mp4|mov|avi|mkv|webm|m4v|wmv|flv|ogv)$/i,
  audio:    /\.(mp3|wav|ogg|flac|aac|m4a|wma|opus)$/i,
  document: /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md|csv|odt|ods|odp|rtf)$/i,
  archive:  /\.(zip|tar|gz|rar|7z|bz2|xz)$/i,
}

function getFileType(filename) {
  for (const [type, re] of Object.entries(FILE_TYPES)) {
    if (re.test(filename)) return type
  }
  return 'other'
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(filePath)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

// Nom de fichier reçu du client : un simple nom, sans dossier et sans point initial. Les fichiers internes
// (.api-keys.json, .file-meta.json, .display-names.json…) vivent dans le même dossier que les photos : ils ne
// doivent jamais pouvoir être lus, supprimés ni partagés par un nom venu de l'extérieur.
export function safeName(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return null
  if (raw !== path.basename(raw) || raw.includes('\\') || raw.includes('\0') || raw.startsWith('.')) return null
  return raw
}

// Dimensions d'une image à partir du début du fichier seulement : lire une image entière en mémoire (jusqu'à 200 Mo)
// dépasse la limite du conteneur. On essaie 512 Ko, puis 4 Mo pour les fichiers à gros bloc EXIF.
const ENTETE_OCTETS = [512 * 1024, 4 * 1024 * 1024]
async function dimensionsDepuis(lireDebut) {
  for (const n of ENTETE_OCTETS) {
    const buf = await lireDebut(n)
    try {
      const dim = imageSize(buf)
      if (dim.width && dim.height) return { width: dim.width, height: dim.height }
    } catch { /* en-tête incomplet ou format non supporté */ }
    if (buf.length < n) break // le fichier entier a été lu : inutile de réessayer
  }
  return null
}

async function lireDebutLocal(filePath, n) {
  const fh = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(n)
    const { bytesRead } = await fh.read(buf, 0, n, 0)
    return buf.subarray(0, bytesRead)
  } finally { await fh.close() }
}

// Modèle d'appareil + date de prise de vue réelle, jamais la position GPS —
// `pick` ne fait lire à exifr que les blocs nécessaires aux tags demandés,
// donc le bloc GPS n'est même jamais parsé (pas juste filtré après coup).
async function readExif(filePath) {
  try {
    const tags = await exifr.parse(filePath, { pick: ['Make', 'Model', 'DateTimeOriginal'] })
    if (!tags) return { cameraModel: null, takenAt: null }
    const make = typeof tags.Make === 'string' ? tags.Make.trim() : ''
    const model = typeof tags.Model === 'string' ? tags.Model.trim() : ''
    const cameraModel = model && !model.toLowerCase().startsWith(make.toLowerCase())
      ? [make, model].filter(Boolean).join(' ')
      : (model || make || null)
    const takenAt = tags.DateTimeOriginal instanceof Date ? tags.DateTimeOriginal.getTime() : null
    return { cameraModel: cameraModel || null, takenAt }
  } catch {
    return { cameraModel: null, takenAt: null } // pas d'EXIF ou format non supporté — pas bloquant
  }
}

const SHARE_DEFAULT_TTL = 24 * 60 * 60 * 1000 // 24h
const SHARE_MAX_TTL = 7 * 24 * 60 * 60 * 1000 // 7 jours
const BLOCKED_MIME = /^(application\/(x-msdownload|x-sh|x-bat|x-msdos-program|x-executable|java-archive)|text\/x-shellscript)$/i
const BLOCKED_EXT  = /\.(exe|sh|bat|cmd|com|msi|dll|vbs|ps1|php|php3|php5|phtml|jsp|jspx|asp|aspx|cgi|pl|py|rb|jar|war|ear|class)$/i

export async function createApp() {
  const JWT_SECRET  = process.env.JWT_SECRET
  const AUTH_USER   = process.env.AUTH_USERNAME
  const AUTH_PASS   = process.env.AUTH_PASSWORD
  const CORS_ORIGIN = process.env.CORS_ORIGIN   || ''
  const QUOTA_BYTES = process.env.STORAGE_QUOTA_MB
    ? parseInt(process.env.STORAGE_QUOTA_MB, 10) * 1024 * 1024
    : null

  if (!JWT_SECRET || !AUTH_USER || !AUTH_PASS) {
    console.error('[ERROR] Missing JWT_SECRET / AUTH_USERNAME / AUTH_PASSWORD')
    process.exit(1)
  }
  if (JWT_SECRET.length < 32) {
    console.warn('[WARN] JWT_SECRET fait moins de 32 caractères — génère-en un plus long avec: openssl rand -hex 32')
  }

  // Hash le mot de passe une fois au démarrage — évite de stocker un hash bcrypt
  // avec des $ dans les variables d'environnement (problème d'interpolation Docker)
  const AUTH_HASH = await bcrypt.hash(AUTH_PASS, 12)

  // ── Storage adapter ─────────────────────────────────────────────────────────
  const storage = createStorage()
  const upload = storage.multerMiddleware

  // ── CORS ─────────────────────────────────────────────────────────────────────
  const allowedOrigins = CORS_ORIGIN
    ? CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean)
    : []

  const corsOptions = {
    origin(origin, cb) {
      if (!origin) return cb(null, true)
      if (allowedOrigins.includes(origin)) return cb(null, true)
      cb(new Error(`CORS: origin ${origin} not allowed`))
    },
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
    credentials: true,
  }

  // ── Noms d'affichage personnalisés (le fichier physique n'est jamais renommé) ──
  const NAMES_FILE = '.display-names.json'
  let displayNames = new Map()
  try {
    const raw = await Promise.resolve(storage.readTextFile(NAMES_FILE))
    if (raw) displayNames = new Map(Object.entries(JSON.parse(raw)))
  } catch { /* fichier absent ou corrompu — on repart d'une map vide */ }

  async function saveDisplayNames() {
    await Promise.resolve(storage.writeTextFile(NAMES_FILE, JSON.stringify(Object.fromEntries(displayNames))))
  }

  // ── Clés API (générées depuis l'UI, pour les intégrations externes type AbView) ──
  // On ne stocke jamais la clé en clair : seul son hash sha256 est persisté, la
  // clé elle-même n'est renvoyée qu'une fois, à la création (même logique qu'un
  // token GitHub) — même quelqu'un avec accès au fichier ne peut pas la rejouer.
  const KEYS_FILE = '.api-keys.json'
  let apiKeys = new Map() // id → { id, name, keyHash, createdAt }
  try {
    const raw = await Promise.resolve(storage.readTextFile(KEYS_FILE))
    if (raw) apiKeys = new Map(Object.entries(JSON.parse(raw)))
  } catch { /* fichier absent ou corrompu — on repart d'une map vide */ }

  async function saveApiKeys() {
    await Promise.resolve(storage.writeTextFile(KEYS_FILE, JSON.stringify(Object.fromEntries(apiKeys))))
  }

  function hashApiKey(key) {
    return createHash('sha256').update(key).digest('hex')
  }

  function findApiKeyByHash(hash) {
    for (const entry of apiKeys.values()) if (entry.keyHash === hash) return entry
    return null
  }

  // ── Métadonnées d'upload (nom original, MIME, dimensions, EXIF, empreinte sha256) ──
  // Le sha256 sert à détecter les doublons de contenu à l'upload — les fichiers
  // uploadés avant l'ajout de cette fonctionnalité n'ont pas d'entrée ici, les
  // champs correspondants restent simplement à null pour eux.
  const META_FILE = '.file-meta.json'
  let fileMeta = new Map() // filename → { originalName, mimeType, sha256, width, height, cameraModel, takenAt }
  try {
    const raw = await Promise.resolve(storage.readTextFile(META_FILE))
    if (raw) fileMeta = new Map(Object.entries(JSON.parse(raw)))
  } catch { /* fichier absent ou corrompu — on repart d'une map vide */ }

  async function saveFileMeta() {
    await Promise.resolve(storage.writeTextFile(META_FILE, JSON.stringify(Object.fromEntries(fileMeta))))
  }

  function findDuplicateBySha256(hash) {
    for (const [filename, meta] of fileMeta) if (meta.sha256 === hash) return filename
    return null
  }

  async function listFiles() {
    const raw = await Promise.resolve(storage.listFiles())
    return raw.map(f => {
      const meta = fileMeta.get(f.filename) ?? {}
      return {
        filename: f.filename,
        url: `/uploads/${f.filename}`,
        uploadedAt: f.uploadedAt,
        size: f.size,
        fileType: getFileType(f.filename),
        displayName: displayNames.get(f.filename) ?? null,
        originalName: meta.originalName ?? null,
        mimeType: meta.mimeType ?? null,
        width: meta.width ?? null,
        height: meta.height ?? null,
        cameraModel: meta.cameraModel ?? null,
        takenAt: meta.takenAt ?? null,
      }
    })
  }

  // ── Share tokens (en mémoire : un redémarrage du serveur les efface, les liens cessent alors de marcher) ──
  const shareTokens = new Map() // token → { filename, expiresAt }

  function pruneExpired() {
    const now = Date.now()
    for (const [token, entry] of shareTokens) {
      if (entry.expiresAt < now) shareTokens.delete(token)
    }
  }
  // Avant ce ticker, la purge ne se déclenchait qu'à la création/consultation
  // d'un lien — sans trafic de partage, les tokens expirés restaient en mémoire
  // indéfiniment (fuite lente). `unref()` pour ne pas empêcher le process de
  // s'arrêter proprement (utile notamment dans les tests).
  setInterval(pruneExpired, 60 * 60 * 1000).unref()

  // ── Fichiers servis ─────────────────────────────────────────────────────────
  // Seuls les contenus passifs (images, vidéos, sons, PDF) s'affichent dans la page. Tout le reste (SVG, HTML, texte,
  // documents, archives…) est servi en téléchargement et isolé (CSP sandbox) : un fichier envoyé ne doit jamais pouvoir
  // exécuter de script sous le domaine d'abflow (hameçonnage, vol de session), y compris via un lien de partage public.
  function estPassif(filename) {
    const type = getFileType(filename)
    if (type === 'image') return !/\.svg$/i.test(filename)
    return type === 'video' || type === 'audio' || /\.pdf$/i.test(filename)
  }

  async function servir(res, filename) {
    // Type explicite : le stockage SFTP, lui, n'en envoie aucun.
    res.type(path.extname(filename))
    if (!estPassif(filename)) {
      const nom = String(fileMeta.get(filename)?.originalName ?? filename).replace(/[^\w.\- ]+/g, '_').slice(0, 150) || 'fichier'
      res.setHeader('Content-Disposition', `attachment; filename="${nom}"`)
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
    }
    await Promise.resolve(storage.pipe(filename, res))
  }

  // ── App ─────────────────────────────────────────────────────────────────────
  const app = express()
  // Express 4 ne rattrape pas les promesses rejetées des routes async : une erreur imprévue arrêtait tout le
  // processus. On enveloppe chaque gestionnaire pour que l'erreur aille au gestionnaire d'erreurs final.
  const envelopper = (fn) => (fn.length === 4 ? fn : (req, res, next) => {
    try { Promise.resolve(fn(req, res, next)).catch(next) } catch (err) { next(err) }
  })
  for (const methode of ['get', 'post', 'patch', 'delete', 'put']) {
    const original = app[methode].bind(app)
    // app.get('réglage') avec un seul argument lit un réglage d'Express : on n'y touche pas.
    app[methode] = (...args) => (args.length < 2 ? original(...args) : original(args[0], ...args.slice(1).map(envelopper)))
  }
  // Un seul hop de proxy en prod (Traefik) — nécessaire pour que
  // express-rate-limit et req.ip lisent le bon client derrière X-Forwarded-For.
  app.set('trust proxy', 1)
  app.use(helmet({
    // Par défaut helmet met Cross-Origin-Resource-Policy à "same-origin", ce
    // qui bloquerait précisément l'usage que les clés API sont censées
    // permettre : une app externe (AbView) qui charge des images depuis
    // AbFlow en cross-origin (<img src="https://abflow.../uploads/x.jpg?key=...">).
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }))
  app.use((_req, res, next) => {
    // Pas couvert par défaut dans helmet 8 — désactive l'accès caméra/micro/
    // géoloc pour toute page qui embarquerait ce backend (defense in depth).
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    next()
  })
  app.use(cors(corsOptions))
  app.options('/{*chemin}', cors(corsOptions)) // Express 5 : le joker s'écrit /{*nom}
  app.use(express.json({ limit: '1mb' }))

  // ── Rate limiting ───────────────────────────────────────────────────────────
  const refreshLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
  })
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts, please try again later.' },
  })
  const uploadLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Trop d\'uploads, réessaie dans une minute.' },
  })
  const shareLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Trop de liens de partage créés, réessaie dans une minute.' },
  })

  // ── Session persistante (cookie) ────────────────────────────────────────────
  // Le jeton d'accès dure 24 h. Pour que les utilisateurs n'aient pas à retaper leur mot de passe, la connexion
  // dépose aussi un cookie de session, renouvelé à chaque usage (90 jours sans usage par défaut) mais jamais au-delà
  // d'un an depuis la connexion : un cookie volé ne donne pas un accès éternel. Il est httpOnly (illisible par le
  // JavaScript de la page), SameSite=Strict et n'est envoyé qu'aux routes /api/auth : il ne sert qu'à renouveler le
  // jeton d'accès, jamais à accéder aux fichiers. Changer AUTH_PASSWORD ou JWT_SECRET déconnecte tout le monde ;
  // « Déconnexion » révoque cette session, « Déconnecter tous les appareils » toutes (voir revocations.js).
  const SESSION_COOKIE = 'abflow_session'
  const SESSION_PATH = '/api/auth'
  // Les navigateurs plafonnent un cookie à 400 jours.
  const SESSION_DAYS = Math.min(Math.max(parseInt(process.env.SESSION_DAYS, 10) || 90, 1), 400)
  const SESSION_MAX_DAYS = Math.min(Math.max(parseInt(process.env.SESSION_MAX_DAYS, 10) || 365, SESSION_DAYS), 400)
  const revocations = new Revocations(process.env.DATA_DIR ?? '/data')
  const SESSION_VERSION = createHmac('sha256', JWT_SECRET).update(AUTH_PASS).digest('hex').slice(0, 16)

  function readCookie(req, name) {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const i = part.indexOf('=')
      if (i > 0 && part.slice(0, i).trim() === name) {
        try { return decodeURIComponent(part.slice(i + 1).trim()) } catch { return null }
      }
    }
    return null
  }

  function cookieOptions(req) {
    // Secure : derrière Traefik la requête arrive en https (trust proxy) ; COOKIE_SECURE=false pour un essai en http.
    const secure = process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : req.secure
    return { httpOnly: true, sameSite: 'strict', secure, path: SESSION_PATH }
  }

  // `sid` identifie la session (pour la révoquer), `born` est l'heure de la connexion d'origine (secondes) : le cookie
  // est renouvelé à chaque usage mais s'arrête au plus tard SESSION_MAX_DAYS après elle.
  function setSessionCookie(req, res, username, { sid, born }) {
    const restant = born + SESSION_MAX_DAYS * 86400 - Math.floor(Date.now() / 1000)
    const secondes = Math.max(Math.min(SESSION_DAYS * 86400, restant), 1)
    const value = jwt.sign({ username, typ: 'session', pv: SESSION_VERSION, jti: sid, born, iatMs: Date.now() }, JWT_SECRET, {
      expiresIn: secondes, algorithm: 'HS256',
    })
    res.cookie(SESSION_COOKIE, value, { ...cookieOptions(req), maxAge: secondes * 1000 })
  }

  function signAccessToken(username, sid) {
    return jwt.sign({ username, typ: 'access', sid, iatMs: Date.now() }, JWT_SECRET, { expiresIn: '24h', algorithm: 'HS256' })
  }

  // ── Cookie de média ─────────────────────────────────────────────────────────
  // <img>, <video> et <iframe> ne peuvent pas envoyer d'en-tête Authorization. Plutôt que de mettre le jeton d'accès
  // (24 h, tous les droits) dans l'adresse de chaque média, on dépose un cookie httpOnly, SameSite=Strict, limité au
  // chemin /uploads, qui ne donne que la lecture des fichiers : un lien copié ne contient plus rien de secret, et
  // l'adresse reste stable (donc le cache du navigateur sert).
  const MEDIA_COOKIE = 'abflow_media'
  const MEDIA_PATH = '/uploads'
  const MEDIA_HEURES = 2
  const mediaCookieOptions = (req) => ({ ...cookieOptions(req), path: MEDIA_PATH })

  // Identifiant d'une session. Un cookie d'avant ce correctif n'en porte pas : on le dérive du cookie lui-même, donc
  // stable d'un renouvellement à l'autre (et d'un onglet à l'autre) et révocable comme les autres.
  const sessionIdOf = (session, cookieBrut) => session.jti ?? createHash('sha256').update(cookieBrut).digest('hex').slice(0, 32)

  // ── Auth middlewares ─────────────────────────────────────────────────────────
  function jwtAuth(req, res, next) {
    const h = req.headers.authorization
    if (!h?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' })
    // Sans `algorithms`, jwt.verify accepte l'algorithme déclaré dans le token
    // lui-même — un attaquant qui forge un token avec alg:"none" (ou un autre
    // algo faible) pourrait le faire accepter. On force HS256, le seul utilisé.
    // Le jeton de session (cookie, très longue durée) ne sert qu'à en obtenir un nouveau : jamais accepté ici.
    try {
      const user = jwt.verify(h.slice(7), JWT_SECRET, { algorithms: ['HS256'] })
      // Liste blanche : un jeton d'accès, ou un ancien jeton sans type. Jamais un cookie de session ni un jeton de média.
      if (user.typ !== undefined && user.typ !== 'access') throw new Error('type de jeton refusé')
      if (revocations.isRevoked(user)) throw new Error('session révoquée')
      req.user = user
      next()
    }
    catch { res.status(401).json({ error: 'Invalid or expired token' }) }
  }

  function apiKeyAuth(req, res, next) {
    const key = req.headers['x-api-key']
    if (!key) return res.status(401).json({ error: 'Missing X-API-Key header' })
    const entry = findApiKeyByHash(hashApiKey(String(key)))
    if (!entry) return res.status(401).json({ error: 'Invalid API key' })
    // Une clé peut avoir une date d'expiration ; sans date, elle dure jusqu'à sa suppression.
    if (entry.expiresAt && entry.expiresAt <= Date.now()) return res.status(401).json({ error: 'API key expired' })
    // Une clé API n'a jamais accès qu'aux images (voir /api/images, /api/images/:filename,
    // /uploads/:filename) — c'est le contrat pour les intégrations externes comme AbView.
    req.authViaApiKey = true
    next()
  }

  // Authentification par en-tête uniquement : jeton « Authorization: Bearer … » ou clé « X-API-Key ».
  function anyAuth(req, res, next) {
    const h = req.headers.authorization
    if (h?.startsWith('Bearer ')) return jwtAuth(req, res, next)
    return apiKeyAuth(req, res, next)
  }

  // Les fichiers (/uploads/:filename) sont les seules requêtes qui viennent de balises <img>/<video>/<iframe>, lesquelles
  // ne peuvent pas envoyer d'en-tête : ils acceptent donc en plus la clé d'API dans l'adresse (?key=, lecture seule des
  // images) et, pendant la transition vers le cookie de média, l'ancien jeton dans l'adresse (?token=). Aucune autre
  // route n'accepte rien dans l'adresse.
  const URL_TOKEN_JUSQUA = process.env.ACCEPT_URL_TOKEN === 'false' ? 0 : Date.now() + 24 * 60 * 60 * 1000
  function uploadAuth(req, res, next) {
    if (req.headers.authorization?.startsWith('Bearer ') || req.headers['x-api-key']) return anyAuth(req, res, next)
    // Cookie de média : la voie normale pour les pages d'abflow.
    const cookie = readCookie(req, MEDIA_COOKIE)
    if (cookie) {
      try {
        const media = jwt.verify(cookie, JWT_SECRET, { algorithms: ['HS256'] })
        if (media.typ === 'media' && !revocations.isRevoked(media)) return next()
      } catch { /* cookie expiré ou invalide : on essaie les autres moyens, sinon 401 */ }
    }
    if (typeof req.query.token === 'string' && req.query.token && Date.now() < URL_TOKEN_JUSQUA) {
      req.headers.authorization = `Bearer ${req.query.token}`
      return jwtAuth(req, res, next)
    }
    if (typeof req.query.key === 'string' && req.query.key) {
      req.headers['x-api-key'] = req.query.key
      return apiKeyAuth(req, res, next)
    }
    return anyAuth(req, res, next)
  }

  // ── Auth ─────────────────────────────────────────────────────────────────────
  app.post('/api/auth/login', loginLimiter, async (req, res) => {
    const { username, password } = req.body ?? {}
    // Des valeurs qui ne sont pas du texte (nombre, objet…) faisaient échouer bcrypt et arrêtaient le serveur.
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password || password.length > 1000) {
      return res.status(400).json({ error: 'Missing credentials' })
    }
    const validUser = username === AUTH_USER
    const validPass = await bcrypt.compare(password, AUTH_HASH)
    if (!validUser || !validPass)
      return res.status(401).json({ error: 'Invalid credentials' })
    const sid = randomUUID()
    setSessionCookie(req, res, username, { sid, born: Math.floor(Date.now() / 1000) })
    res.json({ token: signAccessToken(username, sid) })
  })

  // Renouvelle le jeton d'accès à partir du cookie de session (et prolonge le cookie). Sans cookie valide : 401.
  app.post('/api/auth/refresh', refreshLimiter, (req, res) => {
    try {
      const cookieBrut = readCookie(req, SESSION_COOKIE) ?? ''
      const session = jwt.verify(cookieBrut, JWT_SECRET, { algorithms: ['HS256'] })
      if (session.typ !== 'session' || session.pv !== SESSION_VERSION || session.username !== AUTH_USER) {
        throw new Error('session invalide')
      }
      const sid = sessionIdOf(session, cookieBrut)
      if (revocations.isRevoked({ iat: session.iat, iatMs: session.iatMs, sid })) throw new Error('session révoquée')
      // Un cookie d'avant ce correctif n'a ni identifiant ni date d'origine : on lui en donne (sa date d'émission).
      const born = Number.isInteger(session.born) ? session.born : session.iat
      if (Date.now() / 1000 - born > SESSION_MAX_DAYS * 86400) throw new Error('session trop ancienne')
      setSessionCookie(req, res, session.username, { sid, born })
      res.json({ token: signAccessToken(session.username, sid) })
    } catch {
      res.clearCookie(SESSION_COOKIE, cookieOptions(req))
      res.status(401).json({ error: 'No valid session' })
    }
  })

  // Dépose le cookie de média (voir plus haut) pour l'utilisateur connecté ; le frontend le renouvelle avant l'échéance.
  app.post('/api/auth/media-cookie', jwtAuth, (req, res) => {
    const value = jwt.sign({ username: req.user.username, typ: 'media', sid: req.user.sid, iatMs: Date.now() }, JWT_SECRET, {
      expiresIn: `${MEDIA_HEURES}h`, algorithm: 'HS256',
    })
    res.cookie(MEDIA_COOKIE, value, { ...mediaCookieOptions(req), maxAge: MEDIA_HEURES * 3600 * 1000 })
    res.status(204).end()
  })

  // Déconnexion : révoque cette session (son cookie et ses jetons ne marchent plus, même s'ils ont été copiés) et
  // efface le cookie.
  app.post('/api/auth/logout', (req, res) => {
    try {
      const cookieBrut = readCookie(req, SESSION_COOKIE) ?? ''
      const session = jwt.verify(cookieBrut, JWT_SECRET, { algorithms: ['HS256'] })
      if (session.typ === 'session') revocations.revoke(sessionIdOf(session, cookieBrut), session.exp)
    } catch { /* pas de cookie valide : rien à révoquer */ }
    res.clearCookie(SESSION_COOKIE, cookieOptions(req))
    res.clearCookie(MEDIA_COOKIE, mediaCookieOptions(req))
    // Vide le cache du navigateur pour ce site : les photos vues ne restent pas lisibles sur un appareil partagé.
    res.setHeader('Clear-Site-Data', '"cache"')
    res.status(204).end()
  })

  // Déconnecte tous les appareils, celui-ci compris : cookies et jetons émis jusqu'ici ne marchent plus.
  app.post('/api/auth/logout-all', jwtAuth, (req, res) => {
    revocations.revokeAll()
    res.clearCookie(SESSION_COOKIE, cookieOptions(req))
    res.clearCookie(MEDIA_COOKIE, mediaCookieOptions(req))
    res.setHeader('Clear-Site-Data', '"cache"')
    res.status(204).end()
  })

  // ── Images ───────────────────────────────────────────────────────────────────
  app.get('/api/images', anyAuth, async (req, res) => {
    const limit      = Math.min(parseInt(req.query.limit  ?? '50',  10) || 50, 200)
    const offset     = Math.max(parseInt(req.query.offset ?? '0',   10) || 0,  0)
    // Une clé API ne peut jamais lister autre chose que des images, quel que
    // soit le filtre demandé — le contrat "images only" est imposé côté serveur.
    const typeFilter = req.authViaApiKey ? 'image' : (req.query.type ?? null)
    let all = await listFiles()
    if (typeFilter && typeFilter !== 'all') all = all.filter(f => f.fileType === typeFilter)
    res.json({ total: all.length, limit, offset, images: all.slice(offset, offset + limit) })
  })

  app.get('/api/images/:filename', anyAuth, async (req, res) => {
    const filename = safeName(req.params.filename)
    if (!filename) return res.status(404).json({ error: 'Not found' })
    const exists = await Promise.resolve(storage.exists(filename))
    if (!exists) return res.status(404).json({ error: 'Not found' })
    const fileType = getFileType(filename)
    if (req.authViaApiKey && fileType !== 'image') return res.status(404).json({ error: 'Not found' })
    const info = await Promise.resolve(storage.stat(filename))
    const meta = fileMeta.get(filename) ?? {}
    res.json({
      filename, url: `/uploads/${filename}`, ...info, fileType,
      displayName: displayNames.get(filename) ?? null,
      originalName: meta.originalName ?? null,
      mimeType: meta.mimeType ?? null,
      width: meta.width ?? null,
      height: meta.height ?? null,
      cameraModel: meta.cameraModel ?? null,
      takenAt: meta.takenAt ?? null,
    })
  })

  app.patch('/api/images/:filename', jwtAuth, async (req, res) => {
    const filename = safeName(req.params.filename)
    if (!filename) return res.status(404).json({ error: 'Not found' })
    const exists = await Promise.resolve(storage.exists(filename))
    if (!exists) return res.status(404).json({ error: 'Not found' })
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 200) : ''
    if (displayName) displayNames.set(filename, displayName)
    else displayNames.delete(filename)
    await saveDisplayNames()
    res.json({ filename, displayName: displayName || null })
  })

  app.delete('/api/images', jwtAuth, async (req, res) => {
    const filenames = req.body?.filenames
    if (!Array.isArray(filenames) || filenames.length === 0)
      return res.status(400).json({ error: 'filenames array required' })
    const deleted = [], errors = []
    for (const raw of filenames) {
      const name = safeName(raw)
      if (!name) { errors.push(typeof raw === 'string' ? raw : String(raw)); continue }
      const exists = await Promise.resolve(storage.exists(name))
      if (exists) {
        await Promise.resolve(storage.delete(name))
        displayNames.delete(name)
        fileMeta.delete(name)
        deleted.push(name)
      } else errors.push(name)
    }
    if (deleted.length > 0) { await saveDisplayNames(); await saveFileMeta() }
    res.json({ deleted, errors })
  })

  app.delete('/api/images/:filename', jwtAuth, async (req, res) => {
    const filename = safeName(req.params.filename)
    if (!filename) return res.status(404).json({ error: 'Not found' })
    const exists = await Promise.resolve(storage.exists(filename))
    if (!exists) return res.status(404).json({ error: 'Not found' })
    await Promise.resolve(storage.delete(filename))
    displayNames.delete(filename)
    fileMeta.delete(filename)
    await saveDisplayNames()
    await saveFileMeta()
    res.status(204).end()
  })

  // ── Clés API (gestion réservée à l'utilisateur connecté — jamais via clé API) ──
  app.get('/api/keys', jwtAuth, (_req, res) => {
    const keys = [...apiKeys.values()]
      .map(({ id, name, createdAt, expiresAt }) => ({ id, name, createdAt, expiresAt: expiresAt ?? null }))
      .sort((a, b) => b.createdAt - a.createdAt)
    res.json({ keys })
  })

  app.post('/api/keys', jwtAuth, async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 100) : ''
    if (!name) return res.status(400).json({ error: 'name required' })
    // Expiration facultative, en jours (1 à 3650) ; sans elle la clé dure jusqu'à sa suppression.
    const jours = req.body?.expiresInDays
    if (jours !== undefined && jours !== null && (!Number.isInteger(jours) || jours < 1 || jours > 3650)) {
      return res.status(400).json({ error: 'expiresInDays : entier de 1 à 3650 attendu' })
    }
    const id = randomUUID()
    const key = `abf_${randomBytes(32).toString('hex')}`
    const createdAt = Date.now()
    const expiresAt = jours ? createdAt + jours * 24 * 60 * 60 * 1000 : null
    apiKeys.set(id, { id, name, keyHash: hashApiKey(key), createdAt, ...(expiresAt ? { expiresAt } : {}) })
    await saveApiKeys()
    // La clé en clair n'est retournée qu'ici, une seule fois.
    res.status(201).json({ id, name, key, createdAt, expiresAt })
  })

  app.delete('/api/keys/:id', jwtAuth, async (req, res) => {
    if (!apiKeys.has(req.params.id)) return res.status(404).json({ error: 'Not found' })
    apiKeys.delete(req.params.id)
    await saveApiKeys()
    res.status(204).end()
  })

  app.get('/api/stats', anyAuth, async (_req, res) => {
    const files = await listFiles()
    const byType = {}
    for (const f of files) byType[f.fileType] = (byType[f.fileType] ?? 0) + 1
    res.json({
      count: files.length,
      totalSize: files.reduce((s, f) => s + f.size, 0),
      byType,
      quotaBytes: QUOTA_BYTES,
    })
  })

  app.get('/api/health', (_req, res) => res.json({ status: 'ok', ts: Date.now() }))

  // ── Static uploads (auth required) ──────────────────────────────────────────
  app.get('/uploads/:filename', uploadAuth, async (req, res) => {
    const filename = safeName(req.params.filename)
    if (!filename) return res.status(404).end()
    const exists = await Promise.resolve(storage.exists(filename))
    if (!exists) return res.status(404).end()
    if (req.authViaApiKey && getFileType(filename) !== 'image') return res.status(404).end()
    await servir(res, filename)
  })

  // ── Upload ───────────────────────────────────────────────────────────────────
  app.post('/api/images/upload', jwtAuth, uploadLimiter, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' })
    if (BLOCKED_EXT.test(req.file.originalname) || BLOCKED_MIME.test(req.file.mimetype)) {
      // multer a déjà écrit le fichier sur le disque local (y compris pour le backend
      // SFTP, qui passe par un tmpdir) avant qu'on puisse inspecter son type — il faut
      // le supprimer explicitement, sinon il reste orphelin et compte dans le quota.
      await fs.unlink(req.file.path).catch(() => {})
      return res.status(415).json({ error: 'Type de fichier non autorisé' })
    }
    if (QUOTA_BYTES !== null) {
      const files = await listFiles()
      const used = files.reduce((s, f) => s + f.size, 0)
      if (used + req.file.size > QUOTA_BYTES) {
        await fs.unlink(req.file.path).catch(() => {})
        return res.status(413).json({ error: `Quota dépassé (max ${process.env.STORAGE_QUOTA_MB} Mo)` })
      }
    }

    // Empreinte du contenu, calculée pendant que le fichier est encore sur le
    // disque local (req.file.path) — vrai pour les deux backends de stockage,
    // multer écrit toujours localement d'abord, même en SFTP (via un tmpdir).
    const sha256 = await hashFile(req.file.path)
    const duplicateOf = findDuplicateBySha256(sha256)
    if (duplicateOf) {
      await fs.unlink(req.file.path).catch(() => {})
      const label = displayNames.get(duplicateOf) ?? duplicateOf
      return res.status(409).json({ error: `Ce fichier existe déjà ("${label}")`, duplicateOf })
    }

    const fileType = getFileType(req.file.originalname)
    let width = null, height = null, cameraModel = null, takenAt = null
    if (fileType === 'image') {
      const dim = await dimensionsDepuis((n) => lireDebutLocal(req.file.path, n)).catch(() => null)
      if (dim) ({ width, height } = dim)
      ;({ cameraModel, takenAt } = await readExif(req.file.path))
    }

    try {
      const { filename, size, uploadedAt } = await storage.saveUploadedFile(req)
      fileMeta.set(filename, {
        originalName: req.file.originalname, mimeType: req.file.mimetype, sha256,
        width, height, cameraModel, takenAt,
      })
      await saveFileMeta()
      res.status(201).json({
        filename,
        url: `/uploads/${filename}`,
        uploadedAt,
        size,
        fileType,
        displayName: null,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        width,
        height,
        cameraModel,
        takenAt,
      })
    } catch (err) {
      console.error('[upload] échec de l\'enregistrement :', err)
      res.status(500).json({ error: 'Erreur lors de l\'enregistrement du fichier' })
    }
  })

  // ── Share ────────────────────────────────────────────────────────────────────
  app.post('/api/share', jwtAuth, shareLimiter, async (req, res) => {
    const filename = safeName(req.body?.filename)
    if (!filename) return res.status(400).json({ error: 'filename required' })
    const exists = await Promise.resolve(storage.exists(filename))
    if (!exists) return res.status(404).json({ error: 'Not found' })
    pruneExpired()
    // Une durée qui n'est pas un nombre positif donnait NaN : le lien n'expirait jamais.
    const demande = req.body?.ttlMs
    if (demande !== undefined && (typeof demande !== 'number' || !Number.isFinite(demande) || demande <= 0)) {
      return res.status(400).json({ error: 'ttlMs : nombre positif attendu' })
    }
    const ttl = Math.min(demande ?? SHARE_DEFAULT_TTL, SHARE_MAX_TTL)
    const token = randomUUID()
    const expiresAt = Date.now() + ttl
    shareTokens.set(token, { filename, expiresAt })
    res.json({ token, expiresAt, url: `/share/${token}` })
  })

  // Liens de partage actifs, et révocation d'un lien.
  app.get('/api/share', jwtAuth, (_req, res) => {
    pruneExpired()
    const links = [...shareTokens].map(([token, e]) => ({ token, filename: e.filename, expiresAt: e.expiresAt, url: `/share/${token}` }))
    res.json({ links })
  })

  app.delete('/api/share/:token', jwtAuth, (req, res) => {
    if (!shareTokens.delete(req.params.token)) return res.status(404).json({ error: 'Not found' })
    res.status(204).end()
  })

  app.get('/share/:token', async (req, res) => {
    pruneExpired()
    const entry = shareTokens.get(req.params.token)
    if (!entry) return res.status(410).json({ error: 'Lien expiré ou invalide' })
    const filename = safeName(entry.filename)
    if (!filename) return res.status(404).end()
    const exists = await Promise.resolve(storage.exists(filename))
    if (!exists) return res.status(404).end()
    await servir(res, filename)
  })

  // ── Error handler ────────────────────────────────────────────────────────────
  // Jamais le message d'une erreur interne au client (chemins, détails SFTP…) : on le journalise, on répond en général.
  app.use((err, _req, res, _next) => {
    // Réponse déjà commencée (envoi d'un fichier) : on ne peut plus rien renvoyer de propre, on coupe la connexion.
    if (res.headersSent) return res.destroy()
    if (err.message?.startsWith('CORS')) return res.status(403).json({ error: 'Origine non autorisée' })
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large (max 200 MB)' })
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Requête trop volumineuse' })
    // Requête mal formée (JSON invalide, champ de formulaire inattendu…) : une erreur du client, pas du serveur.
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'Requête invalide' })
    if (err.name === 'MulterError') return res.status(400).json({ error: 'Requête invalide' })
    console.error('[erreur]', err)
    res.status(500).json({ error: 'Erreur interne' })
  })

  // Les images envoyées avant l'ajout des métadonnées n'ont pas de dimensions : on les lit une fois au démarrage
  // et on les garde, pour que les intégrations (AbView) connaissent l'orientation de chaque photo.
  async function rattraperDimensions() {
    let change = false
    for (const f of await listFiles()) {
      if (f.fileType !== 'image' || (f.width && f.height)) continue
      try {
        // Début du fichier seulement : une image de 180 Mo lue en entier au démarrage tuait le conteneur en boucle.
        const dim = await dimensionsDepuis((n) => Promise.resolve(storage.readHead(f.filename, n)))
        if (!dim) continue
        fileMeta.set(f.filename, { ...(fileMeta.get(f.filename) ?? {}), width: dim.width, height: dim.height })
        change = true
      } catch { /* format non supporté ou fichier illisible — on réessaiera au prochain démarrage */ }
    }
    if (change) await saveFileMeta()
  }
  await rattraperDimensions()

  return app
}
