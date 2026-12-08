jest.mock('expo-file-system', () => ({
  documentDirectory: 'file:///data/',
  readAsStringAsync: jest.fn(),
}));
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system';
import LabDocumentService from '../labDocumentService';

const service = LabDocumentService.getInstance();

beforeEach(() => {
  (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);
  (FileSystem.readAsStringAsync as jest.Mock).mockReset();
});

test('a PDF saved under Documents > Lab Results shows in the Lab Organizer', async () => {
  (FileSystem.readAsStringAsync as jest.Mock).mockResolvedValue(JSON.stringify([
    { id: '1', name: 'Lab Results - PDF Document', category: 'lab_results', type: 'single', uri: 'enc://x', createdAt: '2026-12-08T07:40:00.000Z' },
    { id: '2', name: 'INE', category: 'photo_id', type: 'front', uri: 'enc://y', createdAt: '2026-12-08T07:41:00.000Z' },
  ]));
  const docs = await service.getOrganizerDocuments();
  expect(FileSystem.readAsStringAsync).toHaveBeenCalledWith('file:///data/medical_documents.json');
  expect(docs).toHaveLength(1);
  expect(docs[0]).toEqual(expect.objectContaining({ id: 'medical:1', title: 'Lab Results - PDF Document', type: 'lab' }));
  expect(docs[0].uri).toBe(''); // never exposes the stored file path
});

test('merges organizer entries and Documents lab entries, newest first', async () => {
  (AsyncStorage.getItem as jest.Mock).mockResolvedValue(JSON.stringify([
    { id: 'doc_a', title: 'Old', type: 'lab', date: '2026-01-01T00:00:00.000Z', uri: '', createdAt: '' },
  ]));
  (FileSystem.readAsStringAsync as jest.Mock).mockResolvedValue(JSON.stringify([
    { id: '9', name: 'New lab', category: 'lab_results', createdAt: '2026-12-01T00:00:00.000Z' },
  ]));
  const docs = await service.getOrganizerDocuments();
  expect(docs.map(d => d.title)).toEqual(['New lab', 'Old']);
});

test('no Documents index yet -> empty, no crash', async () => {
  (FileSystem.readAsStringAsync as jest.Mock).mockRejectedValue(new Error('ENOENT'));
  await expect(service.getOrganizerDocuments()).resolves.toEqual([]);
});
