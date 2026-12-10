import { expect, test, type Page } from '@playwright/test'
import pg from 'pg'
import { mockOllama, send, synced } from './helpers'

/**
 * Accounts against the real API (AUTH_ENABLED=true, see playwright.config.ts) and PostgreSQL.
 * The rest of the suite runs single-user and never sees the sign-in screen.
 */
const AUTH_URL = 'http://localhost:5181'
test.use({ baseURL: AUTH_URL })

const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgres://postgres@localhost:5432/ollama_gui_e2e'
const PASSWORD = 'correct horse battery'

test.beforeAll(async () => {
  // Start from "no accounts yet" so the first sign-up is the first account. That account adopts
  // whatever single-user mode stored (by design), so empty that too.
  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  await client.query('delete from users where password_hash is not null')
  await client.query('delete from chats')
  await client.end()
})

async function submitAuth(page: Page, username: string, password = PASSWORD) {
  await page.getByTestId('auth-username').fill(username)
  await page.getByTestId('auth-password').fill(password)
  await page.getByTestId('auth-submit').click()
}

/** After signing in, wait until chats and models have loaded (the composer is enabled). */
async function ready(page: Page) {
  await expect(page.getByTestId('chat-textarea')).toBeEnabled()
  await expect(page.getByTestId('model-select')).toContainText('llama3.2')
}

async function openSettings(page: Page) {
  await page.getByTestId('settings-btn').click()
  await expect(page.getByTestId('account-section')).toBeVisible()
}

test.describe.configure({ mode: 'serial' })

test('accounts: registering, session persistence, sign-out and isolation', async ({
  page,
}) => {
  await mockOllama(page)

  await test.step('the app is locked until you sign in', async () => {
    await page.goto('/')
    await expect(page.getByTestId('auth-screen')).toBeVisible()
    await expect(page.getByTestId('chat-textarea')).toHaveCount(0)
    // Ollama is not reachable without a session either: the API refuses
    expect((await page.request.get('/_api/chats')).status()).toBe(401)
  })

  await test.step('creating an account validates and signs you in', async () => {
    await page.getByTestId('auth-switch').click()
    await submitAuth(page, 'ab', 'short')
    await expect(page.getByTestId('auth-error')).toContainText('Username')
    await submitAuth(page, 'alice')
    await ready(page)
  })

  await test.step('chats are saved to the account', async () => {
    await send(page, 'Hello from Alice')
    await expect(page.getByTestId('ai-message')).toHaveAttribute('data-status', 'done')
    await synced(page)
    await openSettings(page)
    await expect(page.getByTestId('account-name')).toHaveText('alice')
    await page.keyboard.press('Escape')
  })

  await test.step('the session survives a reload', async () => {
    await page.reload()
    await expect(page.getByTestId('user-message')).toContainText('Hello from Alice')
    await expect(page.getByTestId('auth-screen')).toHaveCount(0)
  })

  await test.step('signing out clears the screen and locks the app', async () => {
    await openSettings(page)
    await page.getByTestId('sign-out').click()
    await expect(page.getByTestId('auth-screen')).toBeVisible()
    await expect(page.getByText('Hello from Alice')).toHaveCount(0)
    await page.reload()
    await expect(page.getByTestId('auth-screen')).toBeVisible()
  })

  await test.step('a wrong password is refused with a clear message', async () => {
    await submitAuth(page, 'alice', 'not the password')
    await expect(page.getByTestId('auth-error')).toContainText(
      'Wrong username or password',
    )
    await expect(page.getByTestId('chat-textarea')).toHaveCount(0)
  })

  await test.step('another account starts empty', async () => {
    await page.getByTestId('auth-switch').click()
    await submitAuth(page, 'bob')
    await expect(page.getByTestId('chat-textarea')).toBeVisible()
    await expect(page.getByText('Hello from Alice')).toHaveCount(0)
    await expect(page.getByTestId('chat-item')).toHaveCount(0)
    await openSettings(page)
    await page.getByTestId('sign-out').click()
  })

  await test.step("signing back in restores the first account's history", async () => {
    await submitAuth(page, 'alice')
    await expect(page.getByTestId('chat-item')).toHaveCount(1)
    await page.getByTestId('chat-item').click()
    await expect(page.getByTestId('user-message')).toContainText('Hello from Alice')
  })
})

test('accounts: an expired session asks you to sign in again without losing the screen', async ({
  page,
}) => {
  await mockOllama(page)
  await page.goto('/')
  await expect(page.getByTestId('auth-screen')).toBeVisible()
  await submitAuth(page, 'alice')
  await ready(page)

  // The server forgets the session (expired, or signed out on another device)
  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  await client.query('delete from sessions')
  await client.end()

  await send(page, 'written after the session ended')
  await expect(page.getByTestId('auth-screen')).toBeVisible()
  // The message is still on screen under the prompt and is kept for after sign-in
  await expect(page.getByTestId('user-message')).toContainText(
    'written after the session ended',
  )
  // ...and the unsaved writes are held, not dropped
  await expect(page.locator('html')).toHaveAttribute('data-sync', 'paused')

  await submitAuth(page, 'alice')
  await synced(page)
  await page.reload()
  await expect(page.getByTestId('user-message').last()).toContainText(
    'written after the session ended',
  )
})

test('accounts: an expired session closes open dialogs and puts the app out of reach behind the prompt', async ({
  page,
}) => {
  await mockOllama(page)
  await page.goto('/')
  await submitAuth(page, 'alice')
  await ready(page)

  await page.getByTestId('settings-btn').click()
  await expect(page.getByTestId('account-section')).toBeVisible()

  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  await client.query('delete from sessions')
  await client.end()

  // A request made from inside the open dialog discovers the session is gone
  await page.getByTestId('export-chats').click()
  await expect(page.getByTestId('auth-screen')).toBeVisible()
  await expect(page.getByTestId('account-section')).toBeHidden() // the dialog was closed
  // The app underneath can't be reached with the keyboard or assistive tech
  await expect(page.locator('[inert]')).toHaveCount(1)
  await expect(page.getByTestId('auth-username')).toBeFocused()

  await submitAuth(page, 'alice')
  await expect(page.locator('[inert]')).toHaveCount(0)
  await expect(page.getByTestId('chat-textarea')).toBeEnabled()
})
