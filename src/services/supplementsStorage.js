// Local persistence + server merge helpers for the user's supplement list.
// Local storage (AsyncStorage) is the source of truth on the device, the same
// pattern the app uses for medications; the backend (/api/supplements) is a
// best-effort mirror used to restore after reinstall.

export const SUPPLEMENTS_STORAGE_KEY = 'AURIC_SUPPLEMENTS';
export const SUPPLEMENT_TOMBSTONES_KEY = 'AURIC_SUPPLEMENT_TOMBSTONES';

const keyOf = (value) => (value == null ? '' : String(value));

export function parseStoredSupplements(raw) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed.filter((s) => s && typeof s === 'object') : [];
  } catch {
    return [];
  }
}

export function parseSupplementTombstones(raw) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed.map(keyOf).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// Ids (local id and database id) of supplements present in `prev` but gone in `next`.
export function removedSupplementKeys(prev, next) {
  const nextKeys = new Set();
  (next || []).forEach((s) => {
    if (!s) return;
    if (s.id != null) nextKeys.add(keyOf(s.id));
    if (s.dbId != null) nextKeys.add(keyOf(s.dbId));
  });
  const removed = [];
  (prev || []).forEach((s) => {
    if (!s) return;
    const ids = [s.dbId, s.id].filter((v) => v != null).map(keyOf);
    if (ids.length && !ids.some((id) => nextKeys.has(id))) removed.push(...ids);
  });
  return removed;
}

export function supplementFromServerRow(row) {
  const dosageValue = keyOf(row.dosage_value);
  const dosageUnit = keyOf(row.dosage_unit);
  const quantityValue = keyOf(row.quantity_value);
  const quantityUnit = keyOf(row.quantity_unit);
  return {
    id: keyOf(row.id),
    dbId: row.id,
    name: row.supplement_name || '',
    brand: row.brand || '',
    dosage: `${dosageValue} ${dosageUnit}`.trim(),
    dosageValue,
    dosageUnit,
    quantity: quantityValue ? `${quantityValue} ${quantityUnit}`.trim() : '',
    quantityValue,
    quantityUnit,
    times: Array.isArray(row.times) ? row.times : [],
    status: row.status || 'taking',
    startDate: row.start_date || '',
    endDate: row.end_date || '',
    notes: row.notes || '',
    dosesLeft: keyOf(row.doses_left),
    remainingQuantity: keyOf(row.remaining_quantity) || '0',
    refillSoon: false,
  };
}

const sameSupplement = (local, serverItem) =>
  keyOf(local.name).trim().toLowerCase() === keyOf(serverItem.name).trim().toLowerCase() &&
  keyOf(local.brand).trim().toLowerCase() === keyOf(serverItem.brand).trim().toLowerCase() &&
  keyOf(local.dosageValue).trim() === keyOf(serverItem.dosageValue).trim() &&
  keyOf(local.dosageUnit).trim() === keyOf(serverItem.dosageUnit).trim();

/**
 * Merge the server's active supplements into the local list.
 * - Local copies win (edits are stored locally only).
 * - Server rows the user deleted locally (tombstones) are not resurrected.
 * - Server rows we don't have yet are added.
 * Returns { merged, toDeleteOnServer, unsynced, remainingTombstones }.
 */
export function mergeSupplements(local, serverRows, tombstones = []) {
  const tomb = new Set((tombstones || []).map(keyOf));
  const merged = (local || []).map((s) => ({ ...s }));
  const toDeleteOnServer = [];
  const serverIds = new Set();

  (serverRows || []).forEach((row) => {
    if (!row || row.id == null) return;
    serverIds.add(keyOf(row.id));
    if (tomb.has(keyOf(row.id))) {
      toDeleteOnServer.push(row.id);
      return;
    }
    const serverItem = supplementFromServerRow(row);
    let match = merged.find((s) => s.dbId != null && keyOf(s.dbId) === keyOf(row.id));
    if (!match) match = merged.find((s) => keyOf(s.id) === keyOf(row.id));
    if (!match) match = merged.find((s) => s.dbId == null && sameSupplement(s, serverItem));
    if (match) {
      if (match.dbId == null) match.dbId = row.id;
    } else {
      merged.push(serverItem);
    }
  });

  const unsynced = merged.filter((s) => s.dbId == null && s.name);
  const remainingTombstones = [...tomb].filter((id) => serverIds.has(id));
  return { merged, toDeleteOnServer, unsynced, remainingTombstones };
}

export function supplementToServerPayload(userId, s) {
  return {
    userId,
    supplementName: s.name,
    brand: s.brand || '',
    dosageValue: keyOf(s.dosageValue),
    dosageUnit: keyOf(s.dosageUnit),
    quantityValue: keyOf(s.quantityValue),
    quantityUnit: keyOf(s.quantityUnit),
    status: s.status || 'taking',
    times: Array.isArray(s.times) ? s.times : [],
    startDate: s.startDate || null,
    endDate: s.endDate || null,
    notes: s.notes || '',
    dosesLeft: keyOf(s.dosesLeft),
    remainingQuantity: keyOf(s.remainingQuantity) || '0',
  };
}
