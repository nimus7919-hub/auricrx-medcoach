import {
  parseStoredSupplements,
  parseSupplementTombstones,
  removedSupplementKeys,
  mergeSupplements,
  supplementFromServerRow,
  supplementToServerPayload,
} from '../supplementsStorage';

const local = (over = {}) => ({
  id: '1700000000000',
  name: 'Magnesium',
  brand: 'Acme',
  dosageValue: '200',
  dosageUnit: 'mg',
  status: 'taking',
  ...over,
});

describe('supplements persistence helpers', () => {
  it('round-trips a stored list and ignores corrupt data', () => {
    const list = [local()];
    expect(parseStoredSupplements(JSON.stringify(list))).toEqual(list);
    expect(parseStoredSupplements('{not json')).toEqual([]);
    expect(parseStoredSupplements(JSON.stringify({ a: 1 }))).toEqual([]);
    expect(parseStoredSupplements(null)).toEqual([]);
    expect(parseSupplementTombstones('["7", 8]')).toEqual(['7', '8']);
    expect(parseSupplementTombstones('oops')).toEqual([]);
  });

  it('survives a restart: stored supplements (add + edit) come back unchanged', () => {
    const added = local({ dbId: 5 });
    const edited = { ...added, dosageValue: '400', notes: 'with breakfast' };
    const restored = parseStoredSupplements(JSON.stringify([edited]));
    expect(restored[0].dosageValue).toBe('400');
    // a server pull must not overwrite the local edit
    const { merged } = mergeSupplements(restored, [
      { id: 5, supplement_name: 'Magnesium', brand: 'Acme', dosage_value: '200', dosage_unit: 'mg' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].dosageValue).toBe('400');
    expect(merged[0].dbId).toBe(5);
  });

  it('adds server supplements that the device does not have (reinstall restore)', () => {
    const { merged, unsynced } = mergeSupplements([], [
      { id: 9, supplement_name: 'Zinc', brand: '', dosage_value: '15', dosage_unit: 'mg', times: ['08:00'], status: 'taking' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: '9', dbId: 9, name: 'Zinc', dosage: '15 mg', times: ['08:00'] });
    expect(unsynced).toHaveLength(0);
  });

  it('reports local-only supplements as unsynced so they can be pushed', () => {
    const { unsynced } = mergeSupplements([local()], []);
    expect(unsynced).toHaveLength(1);
  });

  it('does not resurrect supplements the user deleted, and retries the server delete', () => {
    const prev = [local({ dbId: 5 })];
    const removed = removedSupplementKeys(prev, []);
    expect(removed.sort()).toEqual(['1700000000000', '5']);
    const { merged, toDeleteOnServer, remainingTombstones } = mergeSupplements(
      [],
      [{ id: 5, supplement_name: 'Magnesium' }],
      removed
    );
    expect(merged).toHaveLength(0);
    expect(toDeleteOnServer).toEqual([5]);
    expect(remainingTombstones).toContain('5');
    // once the server no longer lists it the tombstone is pruned
    expect(mergeSupplements([], [], removed).remainingTombstones).toEqual([]);
  });

  it('removedSupplementKeys ignores edits and keeps untouched items', () => {
    const a = local({ dbId: 1 });
    const b = local({ id: '2', name: 'Zinc' });
    expect(removedSupplementKeys([a, b], [{ ...a, notes: 'x' }, b])).toEqual([]);
  });

  it('builds the POST payload the server expects', () => {
    const p = supplementToServerPayload('uid1', local({ times: ['08:00'] }));
    expect(p).toMatchObject({ userId: 'uid1', supplementName: 'Magnesium', dosageValue: '200', status: 'taking', times: ['08:00'] });
    expect(supplementFromServerRow({ id: 1 }).status).toBe('taking');
  });
});
