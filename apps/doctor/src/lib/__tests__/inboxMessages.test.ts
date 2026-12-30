import {
  activeLinkedPatientIds,
  mergeInboxMessages,
  INBOX_MESSAGES_LIMIT,
} from '../inboxMessages';

describe('activeLinkedPatientIds', () => {
  it('keeps only active links, de-duplicated, in order', () => {
    expect(
      activeLinkedPatientIds([
        { patientId: 'p1', status: 'active' },
        { patientId: 'p2', status: 'revoked' },
        { patientId: 'p3', status: 'active' },
        { patientId: 'p1', status: 'active' },
        { patientId: '', status: 'active' },
        { patientId: 42, status: 'active' },
      ])
    ).toEqual(['p1', 'p3']);
  });

  it('handles empty input', () => {
    expect(activeLinkedPatientIds([])).toEqual([]);
    expect(activeLinkedPatientIds(null)).toEqual([]);
    expect(activeLinkedPatientIds(undefined)).toEqual([]);
  });
});

describe('mergeInboxMessages', () => {
  const m = (id: string, createdAt: string) => ({ id, createdAt });

  it('merges per-patient lists newest first across patients', () => {
    const a = [m('a2', '2026-12-03T10:00:00Z'), m('a1', '2026-12-01T10:00:00Z')];
    const b = [m('b1', '2026-12-02T10:00:00Z')];
    expect(mergeInboxMessages([a, b]).map((x) => x.id)).toEqual(['a2', 'b1', 'a1']);
  });

  it('de-duplicates by id and ignores empty lists', () => {
    const a = [m('x', '2026-12-03T10:00:00Z')];
    expect(mergeInboxMessages([a, a, null, undefined, []]).map((x) => x.id)).toEqual(['x']);
  });

  it('caps the merged list at the inbox limit (100 by default)', () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      m(`m${i}`, `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`)
    );
    expect(INBOX_MESSAGES_LIMIT).toBe(100);
    const out = mergeInboxMessages([many]);
    expect(out).toHaveLength(100);
    expect(out[0].id).toBe('m149');
  });
});

describe('doctor app inbox query shape (source check)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const service = fs.readFileSync(path.resolve(__dirname, '../../services/doctorAppService.ts'), 'utf8');
  const app = fs.readFileSync(path.resolve(__dirname, '../../../App.tsx'), 'utf8');

  function methodBody(src: string, name: string): string {
    const start = src.indexOf(`async ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf('\n  async ', start + 10);
    return src.slice(start, next === -1 ? undefined : next);
  }

  it('listMessagesForDoctor filters by doctorId AND patientId per active linked patient', () => {
    const body = methodBody(service, 'listMessagesForDoctor');
    expect(body).toContain("where('doctorId', '==', doctorId)");
    expect(body).toContain("where('patientId', '==', patientId)");
    expect(body).toContain('activeLinkedPatientIds(');
    expect(body).toContain('mergeInboxMessages(');
  });

  it('openInbox catches load failures and shows a localized error', () => {
    const start = app.indexOf('const openInbox = async ()');
    const body = app.slice(start, app.indexOf('const handleQuickReply', start));
    expect(body).toContain('catch');
    expect(body).toContain("localizeError(e, t, 'doctorMode.messaging.inboxLoadFailed')");
  });

  it('inboxLoadFailed exists in both EN and ES', () => {
    const { resources } = require('../../i18n/resources');
    for (const lang of ['en', 'es']) {
      const v = resources[lang].translation.doctorMode.messaging.inboxLoadFailed;
      expect(typeof v).toBe('string');
      expect(v.length).toBeGreaterThan(0);
    }
  });
});
