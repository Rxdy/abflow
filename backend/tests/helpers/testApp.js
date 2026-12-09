import fs from 'fs'
import os from 'os'
import path from 'path'
import { createApp } from '../../app.js'

const BASE_ENV = {
  AUTH_USERNAME: 'admin',
  AUTH_PASSWORD: 'testpass123',
  JWT_SECRET: 'test_jwt_secret_at_least_32_characters_long',
  CORS_ORIGIN: 'http://localhost:5173',
  STORAGE_TYPE: 'local',
}

export async function makeTestApp(overrides = {}) {
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abflow-test-'))
  for (const [k, v] of Object.entries(BASE_ENV)) process.env[k] = v
  process.env.UPLOADS_DIR = uploadsDir
  // État des sessions (révocations) : un dossier à part, comme en production (jamais dans celui des photos).
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abflow-data-'))
  process.env.DATA_DIR = dataDir
  delete process.env.STORAGE_QUOTA_MB
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v

  const app = await createApp()
  return {
    app,
    uploadsDir,
    dataDir,
    cleanup: () => {
      fs.rmSync(uploadsDir, { recursive: true, force: true })
      fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}
