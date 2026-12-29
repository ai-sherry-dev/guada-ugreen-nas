/**
 * 访问令牌的加密存储。
 *
 * GuaDa 没有给插件的凭据服务，configSchema 的 password 字段会明文回显给前端，
 * 所以令牌不走设置组：
 *   <dataDir>/secrets.json   AES-256-GCM 密文（iv + authTag + data，均 base64）
 *   <dataDir>/secret.key     32 字节随机密钥，与密文分离存放
 *
 * Windows/NTFS 上 chmod 0600 不生效，安全性靠「密文 + 独立密钥文件」而不是
 * 文件权限位。写入一律 tmp → rename，避免写一半断电把凭据库写坏。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const CIPHER = 'aes-256-gcm'
const DATA_VERSION = 1
const KEY_BYTES = 32
const IV_BYTES = 12

/** 抹掉所有形如 ugpoa_v1.<id>.<secret> 的令牌串，日志与错误文案统一走它。 */
const TOKEN_RE = /ugpoa_v1\.[A-Za-z0-9]+[.\-][A-Za-z0-9._-]+/g
function redact(text) {
  return String(text ?? '').replace(TOKEN_RE, 'ugpoa_v1.***')
}

class SecretStore {
  /** @param {string} dataDir 插件数据目录（ctx.plugin.dataDir） */
  constructor(dataDir) {
    this.dataDir = dataDir
    this.dataPath = path.join(dataDir, 'secrets.json')
    this.keyPath = path.join(dataDir, 'secret.key')
  }

  ensureDir() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
  }

  readKey({ create = false } = {}) {
    if (fs.existsSync(this.keyPath)) {
      const key = fs.readFileSync(this.keyPath)
      if (key.length !== KEY_BYTES) throw new Error('密钥文件长度异常，无法解密已保存的令牌')
      return key
    }
    if (!create) return null
    this.ensureDir()
    const key = crypto.randomBytes(KEY_BYTES)
    fs.writeFileSync(this.keyPath, key, { mode: 0o600 })
    return key
  }

  readAll() {
    try {
      if (!fs.existsSync(this.dataPath)) return {}
      const file = JSON.parse(fs.readFileSync(this.dataPath, 'utf8'))
      if (file.version !== DATA_VERSION || file.cipher !== CIPHER) return {}
      const key = this.readKey()
      if (!key) return {}
      const decipher = crypto.createDecipheriv(CIPHER, key, Buffer.from(file.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(file.tag, 'base64'))
      const plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()])
      const parsed = JSON.parse(plain.toString('utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      // 密钥丢失或密文损坏：当作未配置，让用户重新填令牌，而不是让插件崩掉。
      return {}
    }
  }

  writeAll(state) {
    this.ensureDir()
    const key = this.readKey({ create: true })
    const iv = crypto.randomBytes(IV_BYTES)
    const cipher = crypto.createCipheriv(CIPHER, key, iv)
    const plain = Buffer.from(JSON.stringify(state ?? {}), 'utf8')
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
    const file = {
      version: DATA_VERSION,
      cipher: CIPHER,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64'),
    }
    const tmp = `${this.dataPath}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 })
    fs.renameSync(tmp, this.dataPath)
  }

  getToken() {
    const value = this.readAll().accessToken
    return typeof value === 'string' ? value : ''
  }

  setToken(token) {
    const state = this.readAll()
    const next = String(token || '').trim()
    if (next) state.accessToken = next
    else delete state.accessToken
    this.writeAll(state)
  }

  clear() {
    try {
      if (fs.existsSync(this.dataPath)) fs.unlinkSync(this.dataPath)
    } catch {
      /* ignore */
    }
  }
}

/** 令牌尾 4 位，给设置页做「已保存」提示，不泄漏有效部分。 */
function tokenHint(token) {
  const value = String(token || '')
  if (!value) return ''
  return value.slice(-4)
}

module.exports = { SecretStore, redact, tokenHint }
