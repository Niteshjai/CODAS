import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, FileImage, Upload, Download, Eye, Trash2, Loader2, ShieldCheck, FolderLock } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ErrorCard } from '@/components/errors/ErrorCard';
import { CardSkeleton } from '@/components/loading/CardSkeleton';
import { selectClass } from '@/components/will/WillBeneficiaryForm';
import {
  CATEGORY_LABELS, DOCUMENT_CATEGORIES, deleteDocument, downloadDocument, fetchDocumentBlob, formatBytes,
  listDocuments, uploadDocument, validateDocumentFile, type DocumentCategory, type VaultDocument,
} from '@/services/documents';

const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

export default function DocumentVault() {
  const [docs, setDocs] = useState<VaultDocument[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [category, setCategory] = useState<DocumentCategory>('identity');
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState<{ doc: VaultDocument; url: string | null } | null>(null);
  const [toDelete, setToDelete] = useState<VaultDocument | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setDocs(await listDocuments());
    } catch (err) {
      setLoadError(err);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Free the preview object URL whenever it is replaced or the view unmounts
  useEffect(() => {
    const url = preview?.url;
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [preview?.url]);

  const handleFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0 || uploadingName) return;
    for (const file of list) {
      const problem = validateDocumentFile(file);
      if (problem) { toast.error(`${file.name}: ${problem}`); continue; }
      setUploadingName(file.name);
      try {
        const doc = await uploadDocument(file, category);
        setDocs((prev) => [doc, ...(prev ?? [])]);
        toast.success(`${doc.fileName} saved to your vault`);
      } catch (err: any) {
        toast.error(err?.userMessage || err?.message || 'The upload failed. Please try again.');
      }
    }
    setUploadingName(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const openPreview = async (doc: VaultDocument) => {
    setPreview({ doc, url: null });
    try {
      const blob = await fetchDocumentBlob(doc.id);
      setPreview((cur) => (cur?.doc.id === doc.id ? { doc, url: URL.createObjectURL(new Blob([blob], { type: doc.mimeType })) } : cur));
    } catch (err: any) {
      setPreview(null);
      toast.error(err?.userMessage || err?.message || 'The preview could not be loaded.');
    }
  };

  const handleDownload = async (doc: VaultDocument) => {
    setBusyId(doc.id);
    try {
      await downloadDocument(doc);
    } catch (err: any) {
      toast.error(err?.userMessage || err?.message || 'The download failed. Please try again.');
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    const doc = toDelete;
    if (!doc) return;
    setBusyId(doc.id);
    try {
      await deleteDocument(doc.id);
      setDocs((prev) => (prev ?? []).filter((d) => d.id !== doc.id));
      toast.success('Document deleted');
    } catch (err: any) {
      toast.error(err?.userMessage || err?.message || 'The document could not be deleted.');
    } finally {
      setBusyId(null);
      setToDelete(null);
    }
  };

  const grouped = useMemo(() => {
    const map = new Map<DocumentCategory, VaultDocument[]>();
    for (const d of docs ?? []) map.set(d.category, [...(map.get(d.category) ?? []), d]);
    return DOCUMENT_CATEGORIES.filter((c) => map.has(c)).map((c) => ({ category: c, items: map.get(c)! }));
  }, [docs]);

  if (loadError) return <ErrorCard error={loadError} onRetry={load} />;
  if (!docs) return <CardSkeleton />;

  return (
    <div className="space-y-6 max-w-[64rem]">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-foreground">Document Vault</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Keep death certificates, IDs, property papers and policies together, encrypted and only visible to you.
        </p>
      </div>

      {/* Upload */}
      <Card className="rounded-2xl border-border bg-card shadow-none">
        <CardContent className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <label htmlFor="doc-category" className="text-sm font-medium text-foreground shrink-0">Save under</label>
            <select
              id="doc-category"
              value={category}
              onChange={(e) => setCategory(e.target.value as DocumentCategory)}
              className={`${selectClass} sm:max-w-[14rem]`}
              disabled={!!uploadingName}
            >
              {DOCUMENT_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
            </select>
          </div>

          <div
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => { e.preventDefault(); setDragging(false); void handleFiles(e.dataTransfer.files); }}
            className={`rounded-2xl border-2 border-dashed px-4 py-8 text-center transition-colors ${
              dragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/30'
            }`}
          >
            {uploadingName ? (
              <div className="flex flex-col items-center gap-2" role="status" aria-live="polite">
                <Loader2 className="size-6 animate-spin text-muted-foreground" />
                <p className="text-sm font-medium text-foreground break-all">Encrypting and uploading {uploadingName}</p>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <Upload className="size-6 text-muted-foreground" strokeWidth={1.75} />
                <p className="text-sm text-foreground">Drag a file here, or choose one</p>
                <p className="text-xs text-muted-foreground">PDF, JPG or PNG, up to 10 MB</p>
                <Button type="button" variant="outline" onClick={() => inputRef.current?.click()}>
                  <Upload /> Choose file
                </Button>
              </div>
            )}
            <input
              ref={inputRef}
              type="file"
              multiple
              accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
              className="sr-only"
              aria-label="Choose documents to upload"
              onChange={(e) => e.target.files && void handleFiles(e.target.files)}
            />
          </div>
        </CardContent>
      </Card>

      {/* List */}
      {grouped.length === 0 ? (
        <Card className="rounded-2xl border-border bg-card shadow-none">
          <CardContent className="py-12 px-6 flex flex-col items-center text-center gap-3">
            <div className="size-12 rounded-full bg-muted flex items-center justify-center">
              <FolderLock className="size-6 text-muted-foreground" strokeWidth={1.5} />
            </div>
            <h3 className="text-[15px] font-semibold text-foreground">Your vault is empty</h3>
            <p className="text-sm text-muted-foreground max-w-[28rem]">
              Every file you add is encrypted before it is stored. Even our storage provider cannot read it, and every download is recorded in your audit trail.
            </p>
          </CardContent>
        </Card>
      ) : (
        grouped.map(({ category: cat, items }) => (
          <section key={cat} aria-labelledby={`cat-${cat}`}>
            <h3 id={`cat-${cat}`} className="text-[13px] font-medium text-muted-foreground uppercase tracking-wider mb-2.5">
              {CATEGORY_LABELS[cat]} ({items.length})
            </h3>
            <div className="space-y-2.5">
              {items.map((doc) => {
                const Icon = doc.mimeType === 'application/pdf' ? FileText : FileImage;
                const busy = busyId === doc.id;
                return (
                  <div key={doc.id} className="flex flex-col sm:flex-row sm:items-center gap-3 p-3.5 rounded-2xl border border-border bg-card">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="size-9 rounded-full bg-muted flex items-center justify-center shrink-0">
                        <Icon className="size-4 text-muted-foreground" strokeWidth={1.75} />
                      </div>
                      <div className="min-w-0">
                        <p className="text-[14px] font-medium text-foreground truncate">{doc.fileName}</p>
                        <p className="text-xs text-muted-foreground">
                          {formatBytes(doc.sizeBytes)} · {dateFmt.format(new Date(doc.createdAt))}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-auto">
                      <Button variant="ghost" size="icon" aria-label={`Preview ${doc.fileName}`} onClick={() => void openPreview(doc)} disabled={busy}>
                        <Eye />
                      </Button>
                      <Button variant="ghost" size="icon" aria-label={`Download ${doc.fileName}`} onClick={() => void handleDownload(doc)} disabled={busy}>
                        {busy ? <Loader2 className="animate-spin" /> : <Download />}
                      </Button>
                      <Button variant="ghost" size="icon" aria-label={`Delete ${doc.fileName}`} onClick={() => setToDelete(doc)} disabled={busy}
                        className="text-red-600 hover:text-red-600 dark:text-red-400">
                        <Trash2 />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}

      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <ShieldCheck className="size-4 shrink-0" strokeWidth={1.75} />
        Files are encrypted with AES-256 before storage. Downloads and deletions are recorded in your audit trail.
      </p>

      {/* Preview */}
      <Dialog open={!!preview} onOpenChange={(open) => { if (!open) setPreview(null); }}>
        <DialogContent className="max-w-[56rem] w-[calc(100vw-2rem)]">
          <DialogHeader>
            <DialogTitle className="truncate pr-6">{preview?.doc.fileName}</DialogTitle>
            <DialogDescription>Decrypted for this preview only. Nothing is saved to your device.</DialogDescription>
          </DialogHeader>
          <div className="h-[70vh] rounded-xl border border-border bg-muted/30 overflow-auto flex items-center justify-center">
            {!preview?.url ? (
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            ) : preview.doc.mimeType === 'application/pdf' ? (
              <iframe src={preview.url} title={preview.doc.fileName} className="w-full h-full" />
            ) : (
              <img src={preview.url} alt={preview.doc.fileName} className="max-w-full max-h-full object-contain" />
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <AlertDialog open={!!toDelete} onOpenChange={(open) => { if (!open) setToDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this document?</AlertDialogTitle>
            <AlertDialogDescription>
              {toDelete?.fileName} will be permanently removed from your vault. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
