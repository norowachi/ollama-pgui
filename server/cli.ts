// Account management for when registration is closed:
//   node server/cli.ts create-user <username>
//   node server/cli.ts set-password <username>
// The password is read from the PASSWORD env var, piped stdin, or a hidden prompt.
import { createUser, ensureLocalUser, isUniqueViolation, setPassword } from './auth.ts'
import { loadConfig } from './config.ts'
import { createPool, migrate, waitForDb } from './db.ts'
import { parseCredentials } from './validate.ts'

async function readPassword(): Promise<string> {
  if (process.env.PASSWORD) return process.env.PASSWORD
  if (!process.stdin.isTTY) {
    let data = ''
    for await (const chunk of process.stdin) data += chunk
    return data.replace(/\r?\n$/, '')
  }
  process.stdout.write('Password: ')
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')
  return new Promise((resolve) => {
    let value = ''
    process.stdin.on('data', (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stdout.write('\n')
          return resolve(value)
        }
        if (ch === '\u0003') process.exit(130)
        if (ch === '\u007f') value = value.slice(0, -1)
        else value += ch
      }
    })
  })
}

const [command, username] = process.argv.slice(2)
if ((command !== 'create-user' && command !== 'set-password') || !username) {
  console.error('Usage: node server/cli.ts <create-user|set-password> <username>')
  process.exit(2)
}

const config = loadConfig()
const pool = createPool(config.databaseUrl)
try {
  await waitForDb(pool, 5)
  await migrate(pool)
  await ensureLocalUser(pool)
  const credentials = parseCredentials(
    { username, password: await readPassword() },
    { strict: command === 'create-user' },
  )
  if (command === 'create-user') {
    await createUser(pool, credentials.username, credentials.password, config.scryptN)
    console.log(`Created user "${credentials.username}"`)
  } else if (
    await setPassword(pool, credentials.username, credentials.password, config.scryptN)
  ) {
    console.log(
      `Password updated for "${credentials.username}" (all sessions signed out)`,
    )
  } else {
    console.error(`No user named "${credentials.username}"`)
    process.exitCode = 1
  }
} catch (error) {
  console.error(
    isUniqueViolation(error) ? 'That username is taken' : (error as Error).message,
  )
  process.exitCode = 1
} finally {
  await pool.end()
}
