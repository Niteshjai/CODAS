import { api, type ApiResponse } from './api';
import { saveBlob } from './assets';

export const DOCUMENT_CATEGORIES = ['will', 'estate', 'recovery', 'identity', 'property', 'insurance', 'other'] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<DocumentCategory, string> = {
  will: 'Will',
  estate: 'Estate',
  recovery: 'Recovery',
  identity: 'Identity',
  property: 'Property',
  insurance: 'Insurance',
  other: 'Other',
};

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const ALLOWED_DOCUMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];

export interface VaultDocument {
  id: string;
  category: DocumentCategory;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  linkedEntityType: string | null;
  linkedEntityId: string | null;
  createdAt: string;
}

/** Returns a user-facing reason the file cannot be uploaded, or null when it is fine. */
export function validateDocumentFile(file: File): string | null {
  const okType = ALLOWED_DOCUMENT_TYPES.includes(file.type) || /\.(pdf|jpe?g|png)$/i.test(file.name);
  if (!okType) return 'Only PDF, JPG and PNG files are accepted.';
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_DOCUMENT_BYTES) return 'Files must be 10 MB or smaller.';
  return null;
}

export async function listDocuments(): Promise<VaultDocument[]> {
  const res = await api.get<ApiResponse<{ documents: VaultDocument[] }>>('/documents');
  return res.data.data?.documents ?? [];
}

export async function uploadDocument(file: File, category: DocumentCategory): Promise<VaultDocument> {
  const form = new FormData();
  form.append('category', category);
  form.append('file', file);
  const res = await api.post<ApiResponse<{ document: VaultDocument }>>('/documents', form);
  return res.data.data!.document;
}

export async function fetchDocumentBlob(id: string): Promise<Blob> {
  const res: any = await api.get(`/documents/${id}/download`, { responseType: 'blob' });
  return res.data as Blob;
}

/** Downloads through a temporary object URL that saveBlob revokes afterwards. */
export async function downloadDocument(doc: VaultDocument): Promise<void> {
  const blob = await fetchDocumentBlob(doc.id);
  saveBlob(new Blob([blob], { type: doc.mimeType }), doc.fileName);
}

export async function deleteDocument(id: string): Promise<void> {
  await api.delete(`/documents/${id}`);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
