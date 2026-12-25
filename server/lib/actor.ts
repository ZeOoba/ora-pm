// Who is making this request, for the change history the database keeps (migration 0059).
//
// The email travels to Postgres as a header on every call the request makes, so no route has to pass it on, and a
// route added later is covered without knowing about it. It is keyed by the request's own env object: requests share
// an isolate, so a module-level "current admin" could put one person's name on another's change.
export const ACTOR_HEADER = 'x-ora-actor'

const actors = new WeakMap<object, string>()

/** Gives the request its own env object and remembers who it is for. */
export function setActor(c: { env: unknown }, email: string): void {
  c.env = { ...(c.env as object) }
  actors.set(c.env as object, email)
}

/** An email as the header, and so the database, holds it: anything a header cannot carry becomes `?`. */
export const headerSafe = (email: string) => email.replace(/[^\x20-\x7e]/g, '?')

/** The admin this env belongs to, as a legal header value; null for a job, the portal or a webhook. */
export function actorOf(env: object): string | null {
  const email = actors.get(env)
  return email === undefined ? null : headerSafe(email)
}
