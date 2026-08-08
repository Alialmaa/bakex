/**
 * Stands in for lib/email.ts while the tests run.
 *
 * scripts/test.mjs copies the compiled version of this file over
 * .test-build/lib/email.js, the same way it does for the database. Intercepting
 * the network instead does not work: the Resend SDK binds its transport
 * internally, so replacing globalThis.fetch leaves it failing with "Unable to
 * fetch data" rather than delivering to the stub.
 *
 * Like the database stub, this imports nothing relative — after the copy its
 * own path has changed — and keeps its records on globalThis.
 */

interface SentMail {
  kind: 'verification' | 'password-reset'
  to: string
  link: string
}

function outbox(): SentMail[] {
  const g = globalThis as any
  if (!g.__bakexMail) g.__bakexMail = []
  return g.__bakexMail
}

/** Set `globalThis.__bakexMailFails` to a message to make the next send throw. */
function maybeFail() {
  const reason = (globalThis as any).__bakexMailFails
  if (reason) throw new Error(String(reason))
}

export async function sendVerificationEmail(to: string, verifyLink: string) {
  maybeFail()
  outbox().push({ kind: 'verification', to, link: verifyLink })
}

export async function sendPasswordResetEmail(to: string, resetLink: string) {
  maybeFail()
  outbox().push({ kind: 'password-reset', to, link: resetLink })
}
