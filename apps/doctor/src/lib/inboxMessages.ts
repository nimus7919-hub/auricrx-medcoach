/**
 * Doctor inbox message loading helpers (pure, no Firestore imports so they are unit-testable).
 *
 * Firestore rules let a doctor read a doctorPatientMessages doc only when the doctor-patient pair
 * link is active (pairLinkActive(doctorId, patientId)). A query filtered by doctorId alone cannot
 * prove that for every possible result, so Firestore rejects it with PERMISSION_DENIED. Querying
 * per active linked patient with both doctorId and patientId is provable, and the per-patient
 * results are merged here.
 */

type LinkLike = { patientId?: unknown; status?: unknown };

/** Unique patient ids of the doctor's ACTIVE links, in link order. */
export function activeLinkedPatientIds(links: ReadonlyArray<LinkLike> | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const link of links || []) {
    if (!link || link.status !== 'active') continue;
    const id = typeof link.patientId === 'string' ? link.patientId.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

type MessageLike = { id?: unknown; createdAt?: unknown };

/**
 * Merge per-patient message lists into one list: de-duplicated by id, newest createdAt first
 * (the old single query used orderBy('createdAt', 'desc')), capped at `max`.
 */
export function mergeInboxMessages<T extends MessageLike>(
  perPatient: ReadonlyArray<ReadonlyArray<T> | null | undefined>,
  max = 100
): T[] {
  const byId = new Map<string, T>();
  const noId: T[] = [];
  for (const list of perPatient) {
    for (const m of list || []) {
      if (!m) continue;
      if (typeof m.id === 'string' && m.id) {
        if (!byId.has(m.id)) byId.set(m.id, m);
      } else {
        noId.push(m);
      }
    }
  }
  const all = [...byId.values(), ...noId];
  all.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return max > 0 ? all.slice(0, max) : all;
}

export const INBOX_MESSAGES_LIMIT = 100;
