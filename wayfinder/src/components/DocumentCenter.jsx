import React, { useState, useRef, useEffect } from 'react';
import { useWayfinder } from '../context/WayfinderContext';
import { saveLocalDocumentFile, getLocalDocumentFile } from '../utils/documentStorage';
import { getApiUrl } from '../utils/api';
import { BookingImportChannels } from './BookingImportChannels';
import { parseBookingMetadata } from './itinerary/PrivateBookingCard';
import { polandJourney } from '../data/poland-2026';
import {
  UploadCloud, File, FileText, Download, Eye, ShieldCheck, Loader2,
  CheckCircle2, AlertTriangle, X, Check, RefreshCw, ArrowRight, Upload,
  Plane, Train, Building2, Utensils, Ticket, Compass, Copy, Calendar, MapPin, ExternalLink,
  Trash2, ShoppingCart, CreditCard, Edit2, Pencil
} from 'lucide-react';

function buildManualEntryFields(file) {
  const filename = (file?.name || '').toLowerCase();
  const baseTitle = (file?.name || '').replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();

  if (filename.includes('hotel') || filename.includes('accommodation') || filename.includes('booking') || filename.includes('lodging')) {
    return {
      provider: '',
      docType: 'hotel',
      fields: [
        { field_name: 'hotel_name', extracted_value: baseTitle, confidence: 'low' },
        { field_name: 'hotel_address', extracted_value: '', confidence: 'low' },
        { field_name: 'check_in_date', extracted_value: '', confidence: 'low' },
        { field_name: 'check_out_date', extracted_value: '', confidence: 'low' },
        { field_name: 'confirmation_number', extracted_value: '', confidence: 'low' },
        { field_name: 'total_cost', extracted_value: '', confidence: 'low' }
      ]
    };
  }

  if (filename.includes('train') || filename.includes('pkp') || filename.includes('rail') || filename.includes('intercity')) {
    return {
      provider: '',
      docType: 'rail',
      fields: [
        { field_name: 'carrier', extracted_value: '', confidence: 'low' },
        { field_name: 'origin_station', extracted_value: '', confidence: 'low' },
        { field_name: 'destination_station', extracted_value: '', confidence: 'low' },
        { field_name: 'departure_date', extracted_value: '', confidence: 'low' },
        { field_name: 'departure_time', extracted_value: '', confidence: 'low' },
        { field_name: 'confirmation_number', extracted_value: '', confidence: 'low' },
        { field_name: 'total_cost', extracted_value: '', confidence: 'low' }
      ]
    };
  }

  if (filename.includes('flight') || filename.includes('airline') || filename.includes('boarding')) {
    return {
      provider: '',
      docType: 'flight',
      fields: [
        { field_name: 'airline', extracted_value: '', confidence: 'low' },
        { field_name: 'flight_number', extracted_value: '', confidence: 'low' },
        { field_name: 'origin_airport', extracted_value: '', confidence: 'low' },
        { field_name: 'destination_airport', extracted_value: '', confidence: 'low' },
        { field_name: 'departure_date', extracted_value: '', confidence: 'low' },
        { field_name: 'departure_time', extracted_value: '', confidence: 'low' },
        { field_name: 'confirmation_number', extracted_value: '', confidence: 'low' },
        { field_name: 'total_cost', extracted_value: '', confidence: 'low' }
      ]
    };
  }

  if (filename.includes('restaurant') || filename.includes('dining') || filename.includes('table')) {
    return {
      provider: '',
      docType: 'restaurant',
      fields: [
        { field_name: 'restaurant_name', extracted_value: baseTitle, confidence: 'low' },
        { field_name: 'address', extracted_value: '', confidence: 'low' },
        { field_name: 'reservation_date', extracted_value: '', confidence: 'low' },
        { field_name: 'reservation_time', extracted_value: '', confidence: 'low' },
        { field_name: 'confirmation_number', extracted_value: '', confidence: 'low' },
        { field_name: 'total_cost', extracted_value: '', confidence: 'low' }
      ]
    };
  }

  return {
    provider: '',
    docType: 'excursion',
    fields: [
      { field_name: 'title', extracted_value: baseTitle, confidence: 'low' },
      { field_name: 'provider', extracted_value: '', confidence: 'low' },
      { field_name: 'local_date', extracted_value: '', confidence: 'low' },
      { field_name: 'local_time', extracted_value: '', confidence: 'low' },
      { field_name: 'location', extracted_value: '', confidence: 'low' },
      { field_name: 'confirmation_number', extracted_value: '', confidence: 'low' },
      { field_name: 'total_cost', extracted_value: '', confidence: 'low' }
    ]
  };
}

export function DocumentCenter({ journeyId = 'poland-christmas-2026', agendaRole = null, initialDocId = null }) {
  const isViewer = agendaRole === 'viewer';
  const { 
    itinerary = [],
    documents, 
    jobs, 
    isLoading: isWayfinderLoading,
    uploadDocument, 
    deleteDocument,
    renameDocument,
    fetchDocuments, 
    fetchJobs,
    fetchItinerary,
    getJobFields, 
    parseDocument,
    saveExtractedFields, 
    approveImportJob, 
    rejectImportJob 
  } = useWayfinder();
  
  const [isUploading, setIsUploading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const [selectedDoc, setSelectedDoc] = useState(null);
  const [selectedBooking, setSelectedBooking] = useState(null);
  const [copiedConf, setCopiedConf] = useState(false);
  
  const [docToDelete, setDocToDelete] = useState(null);
  const [isDeletingDoc, setIsDeletingDoc] = useState(false);

  const [docToRename, setDocToRename] = useState(null);
  const [renameInputTitle, setRenameInputTitle] = useState('');
  const [isRenamingDoc, setIsRenamingDoc] = useState(false);

  const [reviewingJob, setReviewingJob] = useState(null);
  const [reviewFields, setReviewFields] = useState([]);
  const [fieldOverrides, setFieldOverrides] = useState({});
  const [isProcessingJob, setIsProcessingJob] = useState(false);
  const [actionSuccessMessage, setActionSuccessMessage] = useState(null);
  const [modalError, setModalError] = useState(null);
  const [pdfPreviewDoc, setPdfPreviewDoc] = useState(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState(null);
  const [iframeError, setIframeError] = useState(false);
  const [missingDocNotice, setMissingDocNotice] = useState(null);

  const fileInputRef = useRef(null);
  const reattachInputRef = useRef(null);
  const localDocBlobs = useRef(new Map());
  const handledDocIdRef = useRef(null);

  useEffect(() => {
    const blobMap = localDocBlobs.current;
    return () => {
      const seen = new Set(blobMap.values());
      seen.forEach((url) => {
        if (typeof url === 'string' && url.startsWith('blob:')) {
          URL.revokeObjectURL(url);
        }
      });
      blobMap.clear();
    };
  }, []);

  const handleConfirmDeleteDoc = async () => {
    if (!docToDelete) return;
    setIsDeletingDoc(true);
    setUploadError(null);
    try {
      if (deleteDocument) {
        await deleteDocument(docToDelete.id, 'poland-christmas-2026');
      }
      if (selectedDoc?.id === docToDelete.id) {
        setSelectedDoc(null);
      }
      if (pdfPreviewDoc?.id === docToDelete.id) {
        setPdfPreviewDoc(null);
        setPdfPreviewUrl(null);
      }
      setActionSuccessMessage(`Document "${docToDelete.safe_display_name || docToDelete.filename}" and its linked booking have been deleted. You can now re-import a clean copy.`);
      setTimeout(() => setActionSuccessMessage(null), 5000);
      setDocToDelete(null);
    } catch (err) {
      console.error('[DocumentCenter] delete error:', err);
      setUploadError('Failed to delete document: ' + (err.message || 'Error occurred'));
    } finally {
      setIsDeletingDoc(false);
    }
  };

  const handleOpenRename = (doc) => {
    setDocToRename(doc);
    setRenameInputTitle(doc.safe_display_name || doc.filename || '');
  };

  const handleSaveRename = async (e) => {
    if (e) e.preventDefault();
    if (!docToRename || !renameInputTitle.trim()) return;
    setIsRenamingDoc(true);
    setUploadError(null);
    try {
      const trimmed = renameInputTitle.trim();
      if (renameDocument) {
        await renameDocument(docToRename.id, trimmed, 'poland-christmas-2026');
      }
      if (selectedDoc?.id === docToRename.id) {
        setSelectedDoc(prev => prev ? { ...prev, safe_display_name: trimmed, filename: trimmed } : null);
      }
      if (pdfPreviewDoc?.id === docToRename.id) {
        setPdfPreviewDoc(prev => prev ? { ...prev, safe_display_name: trimmed, filename: trimmed } : null);
      }
      setActionSuccessMessage(`Document renamed to "${trimmed}".`);
      setTimeout(() => setActionSuccessMessage(null), 4000);
      setDocToRename(null);
    } catch (err) {
      console.error('[DocumentCenter] rename error:', err);
      setUploadError('Failed to rename document: ' + (err.message || 'Error occurred'));
    } finally {
      setIsRenamingDoc(false);
    }
  };

  const getDayNumber = (dateStr) => {
    if (!dateStr) return 1;
    const match = String(dateStr).match(/2026-12-(\d{2})/);
    if (!match) return 1;
    const d = parseInt(match[1], 10) - 3; // Dec 4 = Day 1
    return d >= 1 && d <= 10 ? d : 1;
  };

  const getCityForDate = (dateStr) => {
    if (!dateStr) return 'Kraków';
    const dayMatch = polandJourney.itinerary?.find(d => d.date === dateStr);
    if (dayMatch) return dayMatch.cityName;
    if (dateStr < '2026-12-07') return 'Kraków';
    if (dateStr <= '2026-12-08') return 'Wrocław';
    if (dateStr === '2026-12-09') return 'Poznań';
    if (dateStr === '2026-12-10') return 'Toruń';
    if (dateStr <= '2026-12-12') return 'Gdańsk';
    return 'Warszawa';
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    setUploadError(null);
    try {
      await Promise.all([
        fetchDocuments ? fetchDocuments('poland-christmas-2026') : Promise.resolve(),
        fetchJobs ? fetchJobs() : Promise.resolve(),
        fetchItinerary ? fetchItinerary('poland-christmas-2026') : Promise.resolve()
      ]);
      setActionSuccessMessage('Refreshed travel documents, extraction jobs, and bookings.');
      setTimeout(() => setActionSuccessMessage(null), 3500);
    } catch (err) {
      console.error('[DocumentCenter] refresh error:', err);
      setUploadError('Failed to refresh documents: ' + err.message);
    } finally {
      setIsRefreshing(false);
    }
  };

  // Check URL query or route parameter for selected doc
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const idFromQuery = params.get('id');
    const targetDocId = initialDocId || idFromQuery;

    if (!targetDocId) {
      setMissingDocNotice(null);
      handledDocIdRef.current = null;
      return;
    }

    const lowerTarget = targetDocId.toLowerCase();
    const docMatch = (documents || []).find(d =>
      d.id === targetDocId ||
      (d.original_filename || '').toLowerCase() === lowerTarget ||
      (d.filename || '').toLowerCase() === lowerTarget
    );

    if (docMatch) {
      setMissingDocNotice(null);
      if (handledDocIdRef.current !== docMatch.id) {
        handledDocIdRef.current = docMatch.id;
        if (idFromQuery && !initialDocId) {
          setSelectedDoc(docMatch);
        } else {
          openPdfPreview(docMatch);
        }
      }
      return;
    }

    const bookingMatch = (itinerary || []).find(item =>
      item.id === targetDocId || item.source_document_id === targetDocId
    );
    if (bookingMatch) {
      setMissingDocNotice(null);
      if (handledDocIdRef.current !== targetDocId) {
        handledDocIdRef.current = targetDocId;
        setSelectedBooking(bookingMatch);
      }
      return;
    }

    if (!isWayfinderLoading) {
      setMissingDocNotice(`Document "${targetDocId}" was not found in your vault or is not shared with this account.`);
    }
  }, [initialDocId, documents, itinerary, isWayfinderLoading]);

  // ESC key closes PDF preview modal
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setPdfPreviewDoc(null);
        setPdfPreviewUrl(null);
        setIframeError(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleFileChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Cache local blob URL immediately for fast, reliable client-side preview
    const blobUrl = URL.createObjectURL(file);
    localDocBlobs.current.set(file.name, blobUrl);
    localDocBlobs.current.set(file.name.toLowerCase(), blobUrl);

    // Save to browser IndexedDB
    await saveLocalDocumentFile(file.name, file);
    await saveLocalDocumentFile(file.name.toLowerCase(), file);

    setIsUploading(true);
    setUploadError(null);
    setActionSuccessMessage(null);
    try {
      // 1. Upload document metadata to backend
      const uploadRes = await uploadDocument('poland-christmas-2026', file, 'booking_pdf');
      const docId = uploadRes.document_id;
      if (docId) {
        localDocBlobs.current.set(docId, blobUrl);
        await saveLocalDocumentFile(docId, file);
      }
      if (uploadRes.safe_display_name) {
        localDocBlobs.current.set(uploadRes.safe_display_name, blobUrl);
        localDocBlobs.current.set(uploadRes.safe_display_name.toLowerCase(), blobUrl);
        await saveLocalDocumentFile(uploadRes.safe_display_name, file);
        await saveLocalDocumentFile(uploadRes.safe_display_name.toLowerCase(), file);
      }
      
      // 2. Perform intelligent serverless Gemini 2.5 Flash / 3.8 Flash extraction
      let extractionDone = false;
      try {
        const parseRes = await parseDocument(docId, file);
        if (parseRes && parseRes.success) {
          extractionDone = true;
        }
      } catch (parseErr) {
        console.warn('[DocumentCenter] Serverless Gemini parse failed, falling back to local heuristic:', parseErr);
      }

      if (!extractionDone) {
        const manualTemplate = buildManualEntryFields(file);
        await saveExtractedFields(docId, manualTemplate.fields, manualTemplate.provider, manualTemplate.docType);
        setActionSuccessMessage('Document uploaded. Automatic parsing was unavailable, so please verify or enter the booking fields manually.');
      }
      
      if (fileInputRef.current) fileInputRef.current.value = '';
      
      // 3. Open review modal automatically
      openReviewModal(docId);
    } catch (err) {
      console.error('[DocumentCenter] upload error:', err);
      setUploadError(err.message || 'Failed to upload and extract document.');
    } finally {
      setIsUploading(false);
    }
  };

  const handleReattachFile = async (e, docId, docName) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const blobUrl = URL.createObjectURL(file);
    localDocBlobs.current.set(file.name, blobUrl);
    localDocBlobs.current.set(file.name.toLowerCase(), blobUrl);
    if (docName) {
      localDocBlobs.current.set(docName, blobUrl);
      localDocBlobs.current.set(docName.toLowerCase(), blobUrl);
    }
    if (docId) localDocBlobs.current.set(docId, blobUrl);

    await saveLocalDocumentFile(file.name, file);
    await saveLocalDocumentFile(file.name.toLowerCase(), file);
    if (docName) {
      await saveLocalDocumentFile(docName, file);
      await saveLocalDocumentFile(docName.toLowerCase(), file);
    }
    if (docId) await saveLocalDocumentFile(docId, file);

    let uploadedRemote = false;
    if (docId) {
      try {
        const formData = new FormData();
        formData.append('file', file);
        const res = await fetch(
          getApiUrl(`/api/wayfinder/documents/${encodeURIComponent(docId)}/file`),
          { method: 'POST', credentials: 'include', body: formData }
        );
        uploadedRemote = res.ok;
        if (uploadedRemote && fetchDocuments) {
          await fetchDocuments(journeyId);
        }
      } catch (err) {
        console.warn('[DocumentCenter] Remote blob attach failed, using local IndexedDB copy:', err);
      }
    }

    setPdfPreviewUrl(blobUrl);
    setIframeError(false);
    setActionSuccessMessage(
      uploadedRemote
        ? 'Original document file attached to your vault and cached locally.'
        : 'Original document file attached and stored locally in browser storage.'
    );
  };

  const openReviewModal = async (docId) => {
    setIsProcessingJob(true);
    setUploadError(null);
    setModalError(null);
    try {
      const jobData = await getJobFields(docId);
      setReviewingJob({ docId, ...jobData.job });
      setReviewFields(jobData.fields || []);
      const initialOverrides = {};
      (jobData.fields || []).forEach(f => {
        initialOverrides[f.field_name] = f.user_value || f.extracted_value || '';
      });
      setFieldOverrides(initialOverrides);
    } catch (err) {
      setUploadError('Failed to load extraction details: ' + err.message);
      setModalError('Failed to load extraction details: ' + err.message);
    } finally {
      setIsProcessingJob(false);
    }
  };

  const handleApprove = async () => {
    if (!reviewingJob?.docId) return;
    setIsProcessingJob(true);
    setUploadError(null);
    setModalError(null);
    try {
      const result = await approveImportJob(reviewingJob.docId, 'poland-christmas-2026', fieldOverrides);
      if (result?.expense_skip_reason === 'settled_splits_preserved') {
        setActionSuccessMessage('Booking updated on itinerary. Existing settled splits in Expense Ledger were preserved.');
      } else if (result?.expense_synced) {
        setActionSuccessMessage('Document approved! Booking attached to your itinerary and synced to the Expense Ledger.');
      } else if (result?.expense_skip_reason === 'missing_price') {
        setActionSuccessMessage('Booking added to itinerary. No price was found, so no Expense Ledger entry was created: edit Total Cost or add it manually in Expense Ledger.');
      } else {
        setActionSuccessMessage('Document approved! Booking item has been attached to your itinerary timeline.');
      }
      setReviewingJob(null);
      setReviewFields([]);
    } catch (err) {
      const msg = err.message || 'Failed to approve document extraction.';
      setUploadError(msg);
      setModalError(msg);
    } finally {
      setIsProcessingJob(false);
    }
  };

  const handleReject = async () => {
    if (!reviewingJob?.docId) return;
    setIsProcessingJob(true);
    setUploadError(null);
    setModalError(null);
    try {
      await rejectImportJob(reviewingJob.docId);
      setActionSuccessMessage('Document extraction rejected.');
      setReviewingJob(null);
      setReviewFields([]);
    } catch (err) {
      const msg = err.message || 'Failed to reject extraction.';
      setUploadError(msg);
      setModalError(msg);
    } finally {
      setIsProcessingJob(false);
    }
  };

  const closeViewer = () => {
    setSelectedDoc(null);
    window.history.pushState({}, '', window.location.pathname);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const closePdfPreview = () => {
    setPdfPreviewDoc(null);
    setPdfPreviewUrl(null);
    setIframeError(false);
  };

  const openPdfPreview = async (doc) => {
    setIframeError(false);
    const fname = doc.filename || doc.safe_display_name || doc.original_filename || '';
    
    // 1. Check in-memory map
    let cachedBlob = localDocBlobs.current.get(doc.id) ||
                     localDocBlobs.current.get(fname) ||
                     localDocBlobs.current.get(fname.toLowerCase()) ||
                     (doc.original_filename ? localDocBlobs.current.get(doc.original_filename) : null);
    
    // 2. Check IndexedDB persistent store
    if (!cachedBlob) {
      try {
        const dbFile = (await getLocalDocumentFile(doc.id)) ||
                       (await getLocalDocumentFile(fname)) ||
                       (doc.original_filename ? await getLocalDocumentFile(doc.original_filename) : null) ||
                       (doc.safe_display_name ? await getLocalDocumentFile(doc.safe_display_name) : null);
        if (dbFile) {
          cachedBlob = URL.createObjectURL(dbFile);
          localDocBlobs.current.set(doc.id, cachedBlob);
          localDocBlobs.current.set(fname, cachedBlob);
        }
      } catch (err) {
        console.warn('Could not read from IndexedDB:', err);
      }
    }

    const rawCandidate = doc.file_url || (doc.has_blob && doc.id ? `/api/wayfinder/documents/${encodeURIComponent(doc.id)}/file` : null);
    let resolvedUrl = cachedBlob || null;
    if (!resolvedUrl && rawCandidate && !rawCandidate.includes('/Poland-2026/docs/')) {
      if (rawCandidate.startsWith('blob:') || rawCandidate.startsWith('data:')) {
        resolvedUrl = rawCandidate;
      } else {
        try {
          const res = await fetch(getApiUrl(rawCandidate), { method: 'GET', credentials: 'include' });
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (!res.ok || ct.includes('text/html')) {
            setPdfPreviewUrl(null);
            setIframeError(true);
            setPdfPreviewDoc(doc);
            return;
          }
          const blob = await res.blob();
          resolvedUrl = URL.createObjectURL(blob);
          localDocBlobs.current.set(doc.id, resolvedUrl);
          if (fname) localDocBlobs.current.set(fname, resolvedUrl);
        } catch (_) {
          setPdfPreviewUrl(null);
          setIframeError(true);
          setPdfPreviewDoc(doc);
          return;
        }
      }
    }

    if (!resolvedUrl) {
      setPdfPreviewUrl(null);
      setIframeError(true);
      setPdfPreviewDoc(doc);
      return;
    }

    setPdfPreviewUrl(resolvedUrl);
    setPdfPreviewDoc(doc);
  };

  const getDocStatusBadge = (status) => {
    switch (status) {
      case 'imported':
        return <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">Imported</span>;
      case 'needs_review':
        return <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-wf-amber/20 text-wf-amber border border-wf-amber/30">Needs Review</span>;
      case 'rejected':
        return <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-wf-cranberry/20 text-wf-cranberry border border-wf-cranberry/30">Rejected</span>;
      default:
        return <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-wf-blue/20 text-wf-blue-lt border border-wf-blue/30">Pending</span>;
    }
  };

  const importedItems = (itinerary || []).filter(item => 
    !item.notes?.includes('gmail:') && (
      item.status === 'imported' || 
      item.status === 'confirmed' || 
      Boolean(item.source_document_id) || 
      item.import_source === 'email-forward' ||
      (item.notes && item.notes.includes('email-forward'))
    )
  );

  const displayDocuments = documents;

  return (
    <div className="space-y-8">
      {missingDocNotice && (
        <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-3 shadow-sm">
          <div className="flex items-center space-x-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
            <span>{missingDocNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setMissingDocNotice(null)}
            className="text-amber-300 hover:text-white p-1 rounded-lg transition-colors cursor-pointer"
            aria-label="Dismiss notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {isViewer && (
        <div className="p-3.5 rounded-2xl bg-sky-500/10 border border-sky-500/25 text-sky-300 text-xs flex items-center space-x-2.5 shadow-sm">
          <ShieldCheck className="w-4 h-4 shrink-0 text-sky-400" />
          <span>Viewing shared expedition documents, vouchers, and booking confirmations (read-only collaborator access).</span>
        </div>
      )}

      {/* Automated Booking Importer (Trip Forwarding Inbox) */}
      {!isViewer && <BookingImportChannels />}

      {/* Synced Bookings & Itinerary Items Section */}
      {importedItems.length > 0 && (
        <div className="glass-panel p-6 rounded-3xl border border-emerald-500/30 space-y-4 shadow-xl bg-gradient-to-br from-wf-navy-mid via-slate-900 to-slate-950">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/10 pb-4">
            <div className="flex items-center space-x-3">
              <div className="p-2.5 rounded-2xl bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white flex items-center space-x-2">
                  <span>Synced Trip Confirmations</span>
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-xs font-black">
                    {importedItems.length} Bookings
                  </span>
                </h3>
                <p className="text-xs text-slate-400">
                  Parsed directly from your forwarding inbox into your private Poland 2026 itinerary.
                </p>
              </div>
            </div>

            <a
              href="/wayfinder/poland-christmas-2026/private"
              onClick={(e) => {
                e.preventDefault();
                window.history.pushState({}, '', '/wayfinder/poland-christmas-2026/private');
                window.dispatchEvent(new PopStateEvent('popstate'));
              }}
              className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center space-x-1.5 transition-all shadow-md shrink-0 self-start sm:self-auto"
            >
              <span>View on Itinerary Timeline</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </a>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            {importedItems.map((item) => (
              <div
                key={item.id}
                onClick={() => setSelectedBooking(item)}
                className="p-3.5 rounded-2xl bg-slate-950/70 border border-white/10 hover:border-emerald-500/50 hover:bg-slate-900/90 transition-all flex items-start justify-between gap-3 cursor-pointer group shadow-sm hover:shadow-emerald-500/10"
              >
                <div className="min-w-0 flex items-start space-x-3">
                  <div className="p-2.5 rounded-xl bg-white/5 border border-white/10 text-emerald-400 group-hover:border-emerald-500/40 group-hover:bg-emerald-500/10 shrink-0 mt-0.5 transition-colors">
                    {item.item_type === 'flight' ? <Plane className="w-4 h-4 text-sky-400" /> :
                     item.item_type === 'rail' || item.item_type === 'train' ? <Train className="w-4 h-4 text-amber-400" /> :
                     item.item_type === 'hotel' ? <Building2 className="w-4 h-4 text-emerald-400" /> :
                     item.item_type === 'dining' || item.item_type === 'restaurant' ? <Utensils className="w-4 h-4 text-orange-400" /> :
                     <Ticket className="w-4 h-4 text-violet-400" />}
                  </div>
                  <div className="min-w-0">
                    <h4 className="text-xs sm:text-sm font-bold text-white truncate leading-tight group-hover:text-emerald-300 transition-colors">
                      {item.title}
                    </h4>
                    <div className="flex flex-wrap items-center gap-2 mt-1.5 text-[11px] text-slate-400">
                      {item.provider && (
                        <span className="text-slate-300 font-medium">{item.provider}</span>
                      )}
                      <span>•</span>
                      <span className="text-slate-400 font-mono">{item.local_date || 'Dec 2026'}</span>
                      {item.local_time && (
                        <>
                          <span>•</span>
                          <span className="text-sky-300 font-mono font-medium">{item.local_time}</span>
                        </>
                      )}
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 text-[10px] font-semibold border border-emerald-500/30">
                        Day {getDayNumber(item.local_date)} ({getCityForDate(item.local_date)})
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center space-x-1.5 shrink-0 self-center">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const day = getDayNumber(item.local_date);
                      window.history.pushState({}, '', `/wayfinder/poland-christmas-2026/private?day=${day}`);
                      window.dispatchEvent(new PopStateEvent('popstate'));
                    }}
                    className="px-2.5 py-1.5 rounded-xl bg-emerald-500/10 hover:bg-emerald-500 text-emerald-300 hover:text-slate-950 border border-emerald-500/30 text-[11px] font-bold flex items-center space-x-1 transition-all shadow-sm"
                    title={`Open on Day ${getDayNumber(item.local_date)} Timeline`}
                  >
                    <span>Day {getDayNumber(item.local_date)}</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Upload Header */}
      <div className="glass-panel p-8 rounded-3xl flex flex-col md:flex-row items-center justify-between gap-6">
        <div>
          <h2 className="text-xl font-bold text-white mb-2 flex items-center space-x-2">
            <span>Document Intelligence & Booking Ingestion</span>
          </h2>
          <p className="text-sm text-wf-muted max-w-lg">
            Upload PDF confirmations, tickets, or booking images. The system extracts itinerary dates, locations, and confirmation numbers and links them directly to your private trip timeline.
          </p>
          {uploadError && (
            <div className="mt-3 p-3 bg-red-950/60 border border-red-800/80 rounded-xl text-red-300 text-xs flex items-center space-x-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
              <span>{uploadError}</span>
            </div>
          )}
          {actionSuccessMessage && (
            <div className="mt-3 p-3 bg-emerald-950/60 border border-emerald-800/80 rounded-xl text-emerald-300 text-xs flex items-center space-x-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
              <span>{actionSuccessMessage}</span>
            </div>
          )}
        </div>
        
        {!isViewer && (
          <div className="shrink-0 relative">
            <input 
              type="file" 
              ref={fileInputRef} 
              onChange={handleFileChange} 
              className="hidden" 
              accept="application/pdf,image/*" 
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="px-6 py-3 rounded-xl bg-gradient-to-r from-emerald-500 to-emerald-600 hover:from-emerald-400 hover:to-emerald-500 text-white font-medium flex items-center space-x-2 shadow-lg transition-all disabled:opacity-50 hover-lift cursor-pointer"
            >
              {isUploading ? <Loader2 className="w-5 h-5 animate-spin" /> : <UploadCloud className="w-5 h-5" />}
              <span>{isUploading ? 'Extracting Booking...' : 'Upload Booking Document'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Review & Approve Modal */}
      {reviewingJob && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-6 bg-wf-navy/95 backdrop-blur-md animate-fade-in overflow-y-auto">
          <div className="w-full max-w-2xl bg-wf-navy-mid border border-white/15 rounded-3xl shadow-2xl overflow-hidden glass-card flex flex-col max-h-[90dvh] my-auto">
            <div className="p-5 sm:p-6 border-b border-white/10 flex items-center justify-between bg-wf-navy shrink-0">
              <div className="flex items-center space-x-3">
                <div className="p-2 bg-wf-blue/20 rounded-xl text-wf-blue-lt">
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base sm:text-lg font-bold text-white">Review Extracted Booking Fields</h3>
                  <p className="text-xs text-wf-muted">Verify or edit extracted booking metadata before attaching to your itinerary.</p>
                </div>
              </div>
              <button 
                onClick={() => { setReviewingJob(null); setModalError(null); }}
                className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-wf-muted hover:text-white rounded-lg transition-colors cursor-pointer"
                title="Close"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1">
              {modalError && (
                <div className="p-3 bg-red-950/70 border border-red-800 rounded-xl text-red-300 text-xs flex items-center space-x-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
                  <span>{modalError}</span>
                </div>
              )}
              {reviewFields.length === 0 ? (
                <div className="text-center py-8 text-wf-muted">No fields extracted.</div>
              ) : (
                reviewFields.map(field => (
                  <div key={field.id} className="p-3.5 bg-wf-navy/70 border border-white/5 rounded-xl space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-semibold text-wf-cream capitalize">
                        {field.field_name.replace(/_/g, ' ')}
                      </label>
                      <span className={`text-[10px] font-mono px-2 py-0.5 rounded ${field.confidence === 'high' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-wf-amber/20 text-wf-amber'}`}>
                        {field.confidence} confidence
                      </span>
                    </div>
                    <input
                      type="text"
                      value={fieldOverrides[field.field_name] ?? field.extracted_value ?? ''}
                      onChange={(e) => setFieldOverrides({ ...fieldOverrides, [field.field_name]: e.target.value })}
                      placeholder={field.field_name === 'total_cost' ? 'e.g. 120 PLN or 45.00 USD (syncs to Expense Ledger)' : undefined}
                      className="w-full px-3 py-2 bg-wf-navy-mid border border-white/10 rounded-lg text-base sm:text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-wf-blue"
                    />
                  </div>
                ))
              )}
            </div>

            <div className="p-4 border-t border-white/10 bg-wf-navy shrink-0 flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-3 pb-safe">
              <button
                onClick={handleReject}
                disabled={isProcessingJob}
                className="w-full sm:w-auto px-4 py-2.5 bg-white/5 hover:bg-wf-cranberry/20 text-wf-muted hover:text-wf-cranberry text-xs font-medium rounded-xl border border-white/10 transition-colors cursor-pointer text-center"
              >
                Reject Extraction
              </button>
              <div className="flex items-center space-x-3 w-full sm:w-auto justify-end">
                <button
                  onClick={() => { setReviewingJob(null); setModalError(null); }}
                  className="flex-1 sm:flex-none px-4 py-2.5 text-xs font-medium text-wf-muted hover:text-white transition-colors cursor-pointer text-center"
                >
                  Cancel
                </button>
                <button
                  onClick={handleApprove}
                  disabled={isProcessingJob}
                  className="flex-1 sm:flex-none px-5 py-2.5 bg-gradient-to-r from-wf-blue to-wf-blue-lt hover:opacity-90 text-white text-xs font-semibold rounded-xl shadow-lg flex items-center justify-center space-x-2 transition-all cursor-pointer disabled:opacity-50"
                >
                  {isProcessingJob ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  <span>Approve & Add to Itinerary</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Document Viewer Modal */}
      {selectedDoc && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-8 bg-wf-navy/95 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-5xl h-full max-h-[90dvh] bg-wf-navy-mid border border-white/10 rounded-3xl shadow-2xl flex flex-col overflow-hidden glass-card">
            <div className="p-4 border-b border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-wf-navy">
              <div className="flex items-center space-x-3 min-w-0">
                <FileText className="w-5 h-5 text-wf-blue-lt shrink-0" />
                <h3 className="text-white font-medium truncate">{selectedDoc.safe_display_name || selectedDoc.filename}</h3>
                {getDocStatusBadge(selectedDoc.processing_status)}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button 
                  onClick={() => openReviewModal(selectedDoc.id)}
                  className="px-3 py-1.5 bg-wf-blue/20 hover:bg-wf-blue/30 text-wf-blue-lt border border-wf-blue/40 text-xs font-medium rounded-lg transition-colors flex items-center space-x-1.5 cursor-pointer min-h-[36px]"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Review Extracted Fields</span>
                </button>
                {!isViewer && (
                  <>
                    <button 
                      onClick={() => handleOpenRename(selectedDoc)}
                      className="px-3 py-1.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 text-xs font-medium rounded-lg transition-colors flex items-center space-x-1.5 cursor-pointer min-h-[36px]"
                      title="Rename document title"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                      <span>Rename</span>
                    </button>
                    <button 
                      onClick={() => setDocToDelete(selectedDoc)}
                      className="px-3 py-1.5 bg-red-500/15 hover:bg-red-500/25 text-red-400 border border-red-500/30 text-xs font-medium rounded-lg transition-colors flex items-center space-x-1.5 cursor-pointer min-h-[36px]"
                      title="Delete this document and purge linked bookings"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  </>
                )}
                <div className="w-px h-5 bg-white/10 hidden sm:block" />
                <button onClick={closeViewer} className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-wf-muted hover:text-white font-medium text-sm transition-colors cursor-pointer">
                  Close
                </button>
              </div>
            </div>
            
            <div className="flex-1 bg-white/5 p-6 flex flex-col items-center justify-center overflow-auto text-center">
              <FileText className="w-16 h-16 mb-4 text-wf-blue-lt opacity-70" />
              <h4 className="text-white font-semibold mb-1">{selectedDoc.safe_display_name || selectedDoc.filename}</h4>
              <p className="text-xs text-wf-muted max-w-md mb-4">
                Document metadata and extraction job successfully registered in wayfinder-db D1 database.
              </p>
              <button
                onClick={() => openReviewModal(selectedDoc.id)}
                className="px-4 py-2 bg-wf-blue hover:bg-wf-blue-lt text-white text-xs font-medium rounded-xl shadow transition-all"
              >
                Inspect Extracted Fields
              </button>
            </div>
            
            <div className="p-4 border-t border-white/10 bg-wf-navy text-xs text-wf-muted flex justify-between">
              <span>Uploaded: {new Date(selectedDoc.upload_date || selectedDoc.uploaded_at || Date.now()).toLocaleString()}</span>
              <span>Size: {(((selectedDoc.file_size_bytes || selectedDoc.file_size || 0)) / 1024).toFixed(1)} KB</span>
            </div>
          </div>
        </div>
      )}

      {/* PDF Preview Modal */}
      {pdfPreviewDoc && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-black/90 backdrop-blur-md animate-fade-in"
          onClick={(e) => { if (e.target === e.currentTarget) closePdfPreview(); }}
        >
          <div className="w-full max-w-5xl bg-wf-navy-mid border border-white/15 rounded-3xl shadow-2xl flex flex-col overflow-hidden glass-card" style={{ height: 'min(90dvh, 900px)' }}>
            {/* Header */}
            <div className="p-4 border-b border-white/10 flex items-center justify-between bg-wf-navy shrink-0">
              <div className="flex items-center space-x-3 min-w-0">
                <div className="p-2 bg-sky-500/20 rounded-xl text-sky-300 shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-white font-semibold truncate text-sm">
                    {pdfPreviewDoc.safe_display_name || pdfPreviewDoc.filename}
                  </h3>
                  <p className="text-[11px] text-wf-muted">PDF Document Preview</p>
                </div>
              </div>
              <div className="flex items-center space-x-2 shrink-0">
                <input
                  type="file"
                  ref={reattachInputRef}
                  onChange={(e) => handleReattachFile(e, pdfPreviewDoc.id, pdfPreviewDoc.safe_display_name || pdfPreviewDoc.filename)}
                  className="hidden"
                  accept="application/pdf,image/*"
                />
                <button
                  onClick={() => reattachInputRef.current?.click()}
                  className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 border border-white/20 text-white text-xs font-medium flex items-center space-x-1.5 transition-colors"
                  title="Re-attach or replace local PDF file"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Attach Original PDF</span>
                </button>
                <button
                  onClick={() => {
                    const docId = pdfPreviewDoc.id;
                    closePdfPreview();
                    openReviewModal(docId);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-xs font-medium flex items-center space-x-1.5 transition-colors"
                  title="Inspect OCR fields and itinerary data"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Review Extracted Fields</span>
                </button>
                <button
                  onClick={() => handleOpenRename(pdfPreviewDoc)}
                  className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-xs font-medium flex items-center space-x-1.5 transition-colors cursor-pointer"
                  title="Rename document title"
                >
                  <Edit2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Rename</span>
                </button>
                {pdfPreviewUrl && (
                  <>
                    <a
                      href={pdfPreviewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-sky-300 text-xs font-medium flex items-center space-x-1.5 transition-colors"
                      title="Open in new window or tab"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">New Tab</span>
                    </a>
                    <a
                      href={pdfPreviewUrl}
                      download={pdfPreviewDoc.safe_display_name || pdfPreviewDoc.filename}
                      className="px-3 py-1.5 rounded-lg bg-wf-blue/20 hover:bg-wf-blue/30 border border-wf-blue/40 text-wf-blue-lt text-xs font-medium flex items-center space-x-1.5 transition-colors"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download</span>
                    </a>
                  </>
                )}
                <button
                  onClick={closePdfPreview}
                  className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-wf-muted hover:text-white hover:bg-white/10 rounded-xl transition-colors"
                  title="Close (ESC)"
                  aria-label="Close"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* PDF Viewer */}
            <div className="flex-1 bg-slate-950 overflow-hidden relative">
              {!pdfPreviewUrl || iframeError ? (
                <div className="flex flex-col items-center justify-center h-full text-center p-8 space-y-4">
                  <div className="p-4 rounded-3xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                    <Building2 className="w-12 h-12" />
                  </div>
                  <div className="max-w-md space-y-2">
                    <h4 className="text-white font-bold text-base">{pdfPreviewDoc.safe_display_name || pdfPreviewDoc.filename}</h4>
                    <p className="text-xs text-slate-300">
                      {pdfPreviewDoc.detected_provider ? `Provider: ${pdfPreviewDoc.detected_provider}` : 'Confirmed Travel Booking Document'}
                    </p>
                    <p className="text-xs text-wf-muted">
                      This document is registered in your travel ledger. Inspect the extracted booking data or attach the local PDF file for in-browser viewing.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                    <button
                      onClick={() => {
                        const docId = pdfPreviewDoc.id;
                        closePdfPreview();
                        openReviewModal(docId);
                      }}
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-xl shadow transition-colors flex items-center space-x-1.5 cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>Review Extracted Fields</span>
                    </button>
                    <button
                      onClick={() => reattachInputRef.current?.click()}
                      className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold rounded-xl shadow transition-colors flex items-center space-x-1.5 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Attach Local PDF File</span>
                    </button>
                    <button
                      onClick={() => handleOpenRename(pdfPreviewDoc)}
                      className="px-4 py-2 bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-xs font-semibold rounded-xl shadow transition-colors flex items-center space-x-1.5 cursor-pointer"
                    >
                      <Edit2 className="w-3.5 h-3.5" />
                      <span>Rename Title</span>
                    </button>
                  </div>
                </div>
              ) : ((pdfPreviewDoc.mime_type || '').startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(pdfPreviewDoc.filename || '')) ? (
                <div className="w-full h-full p-4 flex items-center justify-center overflow-auto">
                  <img
                    src={pdfPreviewUrl}
                    alt={pdfPreviewDoc.safe_display_name || pdfPreviewDoc.filename}
                    className="max-h-full max-w-full object-contain rounded-xl"
                    onError={() => setIframeError(true)}
                  />
                </div>
              ) : (
                <iframe
                  src={`${pdfPreviewUrl}#toolbar=1&view=FitH`}
                  title={pdfPreviewDoc.safe_display_name || pdfPreviewDoc.filename}
                  className="w-full h-full border-0"
                />
              )}
            </div>

            {/* Footer */}
            <div className="p-3 border-t border-white/10 bg-wf-navy shrink-0 flex items-center justify-between text-[11px] text-wf-muted">
              <span>Uploaded: {new Date(pdfPreviewDoc.upload_date || pdfPreviewDoc.uploaded_at || Date.now()).toLocaleString()}</span>
              <span>Size: {(((pdfPreviewDoc.file_size_bytes || pdfPreviewDoc.file_size || 0)) / 1024).toFixed(1)} KB</span>
            </div>
          </div>
        </div>
      )}

      {/* Synced Booking Detail Modal */}
      {selectedBooking && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in">
          <div className="relative w-full max-w-xl bg-slate-900 border border-emerald-500/40 rounded-3xl p-6 sm:p-7 shadow-2xl space-y-6 max-h-[90dvh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
              <div className="flex items-center space-x-3.5">
                <div className="p-3 rounded-2xl bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 shrink-0">
                  {selectedBooking.item_type === 'flight' ? <Plane className="w-6 h-6 text-sky-400" /> :
                   selectedBooking.item_type === 'rail' || selectedBooking.item_type === 'train' ? <Train className="w-6 h-6 text-amber-400" /> :
                   selectedBooking.item_type === 'hotel' ? <Building2 className="w-6 h-6 text-emerald-400" /> :
                   selectedBooking.item_type === 'dining' || selectedBooking.item_type === 'restaurant' ? <Utensils className="w-6 h-6 text-orange-400" /> :
                   <Ticket className="w-6 h-6 text-violet-400" />}
                </div>
                <div>
                  <div className="flex items-center space-x-2">
                    <span className="text-[10px] uppercase font-black tracking-wider px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                      {selectedBooking.provider || 'Confirmed Booking'}
                    </span>
                    <span className="text-[10px] uppercase font-black tracking-wider px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/30">
                      Day {getDayNumber(selectedBooking.local_date)} • {getCityForDate(selectedBooking.local_date)}
                    </span>
                  </div>
                  <h3 className="text-lg sm:text-xl font-bold text-white mt-1 leading-snug">
                    {selectedBooking.title}
                  </h3>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedBooking(null)}
                className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 text-slate-400 hover:text-white transition-colors shrink-0"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Key Booking Details Grid */}
            {(() => {
              const meta = parseBookingMetadata(selectedBooking);
              const mobileTicketUrl = meta.mobileTicketUrl;
              const activityDetailsUrl = meta.activityDetailsUrl;
              const supplier = meta.supplier;
              const pickupWindow = meta.pickupWindow;
              const bagRestriction = meta.bagRestriction;
              const ticketsCount = meta.rawTickets;

              return (
                <>
                  {/* Primary Direct Action Buttons */}
                  <div className="flex flex-col sm:flex-row gap-2.5">
                    {mobileTicketUrl && (
                      <a
                        href={mobileTicketUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-1 py-3 px-4 rounded-2xl bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500 hover:opacity-95 text-slate-950 font-black text-xs sm:text-sm flex items-center justify-center space-x-2 shadow-lg shadow-emerald-500/25 transition-all transform hover:-translate-y-0.5 cursor-pointer"
                      >
                        <Ticket className="w-4 h-4 text-slate-950 shrink-0" />
                        <span>Open Mobile Tickets</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </a>
                    )}
                    {selectedBooking.source_document_id && (
                      <button
                        type="button"
                        onClick={() => {
                          const docId = selectedBooking.source_document_id;
                          const foundDoc = documents.find(d => d.id === docId) || {
                            id: docId,
                            filename: selectedBooking.title || 'Booking Confirmation',
                            safe_display_name: selectedBooking.title || 'Booking Confirmation',
                            mime_type: 'application/pdf',
                            has_blob: true,
                            file_url: `/api/wayfinder/documents/${encodeURIComponent(docId)}/file`
                          };
                          setSelectedBooking(null);
                          openPdfPreview(foundDoc);
                        }}
                        className="py-3 px-4 rounded-2xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-sky-300 font-bold text-xs sm:text-sm flex items-center justify-center space-x-2 transition-all cursor-pointer shadow-md"
                      >
                        <FileText className="w-4 h-4 text-sky-400 shrink-0" />
                        <span>View Attached {selectedBooking.item_type === 'flight' ? 'Flight Document' : selectedBooking.item_type === 'hotel' ? 'Booking Confirmation (PDF)' : 'Ticket (PDF)'}</span>
                      </button>
                    )}
                  </div>

                  {activityDetailsUrl && (
                    <div className="text-right">
                      <a
                        href={activityDetailsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-sky-400 hover:text-sky-300 underline font-medium inline-flex items-center space-x-1"
                      >
                        <span>View Activity Details on GetYourGuide</span>
                        <ArrowRight className="w-3 h-3" />
                      </a>
                    </div>
                  )}

                  {/* Booking Details Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-white/10">
                      <div className="text-[10px] uppercase font-bold text-slate-400">Date & Schedule</div>
                      <div className="text-sm font-bold text-white mt-0.5 flex items-center space-x-1.5">
                        <Calendar className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        <span>{selectedBooking.local_date || 'Dec 2026'}</span>
                        {selectedBooking.local_time && (
                          <span className="text-xs text-sky-300 font-mono">({selectedBooking.local_time})</span>
                        )}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-white/10">
                      <div className="text-[10px] uppercase font-bold text-slate-400">Confirmation Code</div>
                      <div className="mt-0.5 flex items-center justify-between">
                        <span className="font-mono font-black text-emerald-300 text-sm">
                          {selectedBooking.confirmation_number || meta.confNumber || 'Confirmed on File'}
                        </span>
                        {(selectedBooking.confirmation_number || meta.confNumber) && (
                          <button
                            type="button"
                            onClick={() => {
                              const code = selectedBooking.confirmation_number || meta.confNumber;
                              if (code) {
                                navigator.clipboard.writeText(code);
                                setCopiedConf(true);
                                setTimeout(() => setCopiedConf(false), 2000);
                              }
                            }}
                            className="px-2 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-[10px] font-bold flex items-center space-x-1 transition-all border border-emerald-500/20"
                          >
                            {copiedConf ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                            <span>{copiedConf ? 'Copied' : 'Copy'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {supplier && (
                      <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-white/10">
                        <div className="text-[10px] uppercase font-bold text-slate-400">Tour Operator / Supplier</div>
                        <div className="text-sm font-bold text-white mt-0.5">{supplier}</div>
                      </div>
                    )}

                    {pickupWindow && (
                      <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-amber-500/30">
                        <div className="text-[10px] uppercase font-bold text-amber-400">Hotel Pickup Window</div>
                        <div className="text-sm font-bold text-amber-300 mt-0.5 font-mono">{pickupWindow}</div>
                        <div className="text-[10px] text-slate-400 mt-0.5">Exact time confirmed via SMS 12h prior</div>
                      </div>
                    )}

                    {ticketsCount && (
                      <div className="p-3.5 rounded-2xl bg-slate-950/70 border border-white/10">
                        <div className="text-[10px] uppercase font-bold text-slate-400">Tickets & Participants</div>
                        <div className="text-xs font-semibold text-slate-200 mt-0.5">{ticketsCount}</div>
                      </div>
                    )}

                    {selectedBooking.location && (
                      <div className="sm:col-span-2 p-3.5 rounded-2xl bg-slate-950/70 border border-white/10">
                        <div className="text-[10px] uppercase font-bold text-slate-400">Location / Route</div>
                        <div className="text-xs sm:text-sm font-semibold text-slate-200 mt-0.5 flex items-center space-x-1.5">
                          <MapPin className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          <span>{selectedBooking.location}</span>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Museum Bag Restrictions Banner */}
                  {bagRestriction && (
                    <div className="p-3.5 rounded-2xl bg-amber-950/40 border border-amber-500/40 flex items-start space-x-2.5 text-xs text-amber-200">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <div>
                        <strong className="font-semibold text-amber-300">Museum Bag Size Restriction:</strong>{' '}
                        <span>Strict limit of 30×20×10 cm permitted on memorial grounds. Belongings and larger luggage can be left safely locked on the tour bus during the visit.</span>
                      </div>
                    </div>
                  )}
                </>
              );
            })()}

            {/* Email Forward & Notes details */}
            {selectedBooking.notes && (
              <div className="space-y-2">
                <div className="text-xs font-bold text-slate-300 uppercase tracking-wider">
                  Imported Email Details & Notes
                </div>
                <div className="p-4 rounded-2xl bg-slate-950/90 border border-white/10 font-mono text-xs text-slate-300 whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed max-h-48 overflow-y-auto">
                  {selectedBooking.notes.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')}
                </div>
              </div>
            )}

            {/* Action Buttons */}
            <div className="pt-2 border-t border-white/10 flex flex-col sm:flex-row items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setSelectedBooking(null)}
                className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-bold transition-colors"
              >
                Close
              </button>

              <button
                type="button"
                onClick={() => {
                  const day = getDayNumber(selectedBooking.local_date);
                  setSelectedBooking(null);
                  window.history.pushState({}, '', `/wayfinder/poland-christmas-2026/private?day=${day}`);
                  window.dispatchEvent(new PopStateEvent('popstate'));
                }}
                className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center justify-center space-x-2 transition-all shadow-lg shadow-emerald-500/20"
              >
                <span>Jump to Day {getDayNumber(selectedBooking.local_date)} Timeline</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Document Grid */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-bold text-white flex items-center space-x-2">
            <File className="w-5 h-5 text-wf-blue-lt" />
            <span>Stored Travel Documents ({displayDocuments.length})</span>
          </h3>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isRefreshing}
            className="text-xs text-wf-muted hover:text-white flex items-center space-x-1.5 transition-colors cursor-pointer disabled:opacity-60"
            title="Refresh documents, extraction jobs, and bookings"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-emerald-400' : ''}`} />
            <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        </div>
        
        {displayDocuments.length === 0 ? (
          <div className="glass-panel p-8 rounded-2xl border border-dashed border-white/15 text-center space-y-2">
            <FileText className="w-8 h-8 text-slate-500 mx-auto" />
            <div className="text-sm font-semibold text-white">No travel documents uploaded yet</div>
            <p className="text-xs text-wf-muted max-w-md mx-auto">
              Upload a flight, hotel, rail, or tour PDF confirmation above, or forward confirmations to your personal booking inbox.
            </p>
          </div>
        ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {displayDocuments.map(doc => (
              <div key={doc.id} className="glass-panel p-4 rounded-2xl flex flex-col hover-lift group">
                <div 
                  className={`w-full h-32 rounded-xl border flex items-center justify-center mb-4 relative overflow-hidden transition-colors cursor-pointer ${
                    doc.detected_doc_type === 'flight' ? 'bg-sky-950/40 border-sky-500/20 group-hover:border-sky-400/60' :
                    doc.detected_doc_type === 'hotel' ? 'bg-emerald-950/40 border-emerald-500/20 group-hover:border-emerald-400/60' :
                    doc.detected_doc_type === 'restaurant' ? 'bg-orange-950/40 border-orange-500/20 group-hover:border-orange-400/60' :
                    doc.detected_doc_type === 'excursion' ? 'bg-violet-950/40 border-violet-500/20 group-hover:border-violet-400/60' :
                    doc.detected_doc_type === 'rail' ? 'bg-amber-950/40 border-amber-500/20 group-hover:border-amber-400/60' :
                    'bg-wf-navy border-white/5 group-hover:border-wf-blue-lt/50'
                  }`}
                  onClick={() => openPdfPreview(doc)}
                >
                  {
                    doc.detected_doc_type === 'flight' ? <Plane className="w-10 h-10 text-sky-400/60 group-hover:text-sky-300 transition-colors" /> :
                    doc.detected_doc_type === 'hotel' ? <Building2 className="w-10 h-10 text-emerald-400/60 group-hover:text-emerald-300 transition-colors" /> :
                    doc.detected_doc_type === 'restaurant' ? <Utensils className="w-10 h-10 text-orange-400/60 group-hover:text-orange-300 transition-colors" /> :
                    doc.detected_doc_type === 'excursion' ? <Ticket className="w-10 h-10 text-violet-400/60 group-hover:text-violet-300 transition-colors" /> :
                    doc.detected_doc_type === 'rail' ? <Train className="w-10 h-10 text-amber-400/60 group-hover:text-amber-300 transition-colors" /> :
                    <FileText className="w-10 h-10 text-wf-muted group-hover:text-wf-blue-lt transition-colors" />
                  }
                  <div className="absolute inset-0 bg-white/5 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                    <Eye className="w-6 h-6 text-white" />
                  </div>
                </div>
                
                <div className="flex items-center justify-between gap-1 mb-1 group/title">
                  <h4 className="text-white text-sm font-medium truncate flex-1" title={doc.safe_display_name || doc.filename}>
                    {doc.safe_display_name || doc.filename}
                  </h4>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenRename(doc);
                    }}
                    className="opacity-100 sm:opacity-0 sm:group-hover/title:opacity-100 p-1.5 min-h-[36px] min-w-[36px] flex items-center justify-center rounded-md text-slate-400 hover:text-amber-300 hover:bg-amber-500/10 transition-all cursor-pointer shrink-0"
                    title="Rename document title"
                    aria-label="Rename document title"
                  >
                    <Edit2 className="w-3 h-3" />
                  </button>
                </div>
                
                <div className="flex items-center justify-between mt-auto pt-2">
                  <span className="text-xs text-wf-muted">
                    {new Date(doc.upload_date || doc.uploaded_at || Date.now()).toLocaleDateString()}
                  </span>
                  
                  {getDocStatusBadge(doc.processing_status)}
                </div>

                <div className="mt-3 pt-2 border-t border-white/5 flex items-center justify-between">
                  <button
                    onClick={() => openReviewModal(doc.id)}
                    className="text-[11px] text-wf-blue-lt hover:text-white font-medium flex items-center space-x-1 cursor-pointer"
                  >
                    <span>Review</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                  <div className="flex items-center space-x-1.5">
                    {doc.processing_status === 'pending' && (
                      <button
                        onClick={async () => {
                          try {
                            setIsProcessingJob(true);
                            await parseDocument(doc.id, null);
                            await handleRefresh();
                            openReviewModal(doc.id);
                          } catch (err) {
                            setUploadError('Failed to parse: ' + err.message);
                          } finally {
                            setIsProcessingJob(false);
                          }
                        }}
                        className="text-[10px] text-amber-300 hover:text-amber-200 font-semibold px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 transition-all cursor-pointer"
                        title="Run Gemini parser on this document"
                      >
                        Reparse
                      </button>
                    )}
                    {!isViewer && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenRename(doc);
                          }}
                          className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-amber-300 hover:bg-amber-500/10 transition-colors cursor-pointer"
                          title="Rename document title"
                          aria-label="Rename document title"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDocToDelete(doc);
                          }}
                          className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-500 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                          title="Delete document and purge linked bookings"
                          aria-label="Delete document"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        </div>

        {/* Rename Document Modal */}
        {docToRename && (
          <div 
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in"
            onClick={(e) => { if (e.target === e.currentTarget) setDocToRename(null); }}
          >
            <div className="relative w-full max-w-lg bg-slate-900 border border-amber-500/30 rounded-3xl p-6 sm:p-7 shadow-2xl space-y-5">
              <div className="flex items-center justify-between border-b border-white/10 pb-4">
                <div className="flex items-center space-x-3">
                  <div className="p-2.5 rounded-2xl bg-amber-500/20 text-amber-300 border border-amber-500/30">
                    <Edit2 className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-white">Rename Travel Document</h3>
                    <p className="text-xs text-slate-400">Give this document a clean, recognizable name.</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setDocToRename(null)}
                  className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
                  aria-label="Close"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSaveRename} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Document Title / Display Name
                  </label>
                  <input
                    type="text"
                    value={renameInputTitle}
                    onChange={(e) => setRenameInputTitle(e.target.value)}
                    placeholder="e.g. Hotel Experior Boutique (Kraków)"
                    autoFocus
                    className="w-full px-3.5 py-2.5 bg-slate-950 border border-white/15 focus:border-amber-400 rounded-xl text-white text-base sm:text-sm font-medium focus:outline-none transition-colors"
                  />
                  <p className="text-[11px] text-slate-400 mt-1.5">
                    Original filename: <span className="font-mono text-slate-300">{docToRename.original_filename || docToRename.safe_display_name}</span>
                  </p>
                </div>

                {/* Quick Suggestions */}
                <div className="space-y-1.5">
                  <span className="text-[11px] font-semibold text-slate-400">Quick Suggestions:</span>
                  <div className="flex flex-wrap gap-1.5">
                    {docToRename.detected_provider && (
                      <button
                        type="button"
                        onClick={() => setRenameInputTitle(docToRename.detected_provider)}
                        className="text-[11px] px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white border border-white/10 transition-colors"
                      >
                        {docToRename.detected_provider}
                      </button>
                    )}
                    {(docToRename.detected_provider?.toLowerCase().includes('experior') || docToRename.safe_display_name?.toLowerCase().includes('experior')) && (
                      <>
                        <button
                          type="button"
                          onClick={() => setRenameInputTitle('Hotel Experior Boutique (Kraków)')}
                          className="text-[11px] px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 transition-colors"
                        >
                          Hotel Experior Boutique (Kraków)
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenameInputTitle('Hotel Experior Boutique - Check-in Voucher')}
                          className="text-[11px] px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 transition-colors"
                        >
                          Hotel Experior Boutique - Check-in Voucher
                        </button>
                      </>
                    )}
                    {(docToRename.detected_provider?.toLowerCase().includes('brovaria') || docToRename.safe_display_name?.toLowerCase().includes('brovaria')) && (
                      <button
                        type="button"
                        onClick={() => setRenameInputTitle('Hotel Brovaria & Microbrewery (Poznań)')}
                        className="text-[11px] px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 transition-colors"
                      >
                        Hotel Brovaria & Microbrewery (Poznań)
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-end space-x-3 pt-3 border-t border-white/10">
                  <button
                    type="button"
                    onClick={() => setDocToRename(null)}
                    className="px-4 py-2 text-xs font-semibold text-slate-400 hover:text-white transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isRenamingDoc || !renameInputTitle.trim()}
                    className="px-5 py-2.5 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 font-bold text-xs rounded-xl shadow-lg flex items-center space-x-1.5 transition-all cursor-pointer disabled:opacity-50"
                  >
                    {isRenamingDoc ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                    <span>{isRenamingDoc ? 'Saving...' : 'Save New Title'}</span>
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Delete Confirmation Modal */}
        {docToDelete && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in">
            <div className="glass-panel w-full max-w-md p-6 rounded-3xl border border-red-500/40 bg-slate-900 shadow-2xl space-y-4">
              <div className="flex items-center space-x-3 text-red-400 border-b border-white/10 pb-3">
                <div className="p-2.5 rounded-2xl bg-red-500/10 border border-red-500/30">
                  <Trash2 className="w-5 h-5 text-red-400" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Delete Document & Booking</h3>
                  <p className="text-xs text-slate-400">Purge this voucher to re-import a clean copy.</p>
                </div>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">
                Are you sure you want to delete <strong className="text-white font-mono">{docToDelete.safe_display_name || docToDelete.filename}</strong>? 
                This will remove the document, its extracted metadata, and any associated itinerary events or financial ledger expenses so you can upload and import it fresh.
              </p>

              <div className="pt-2 flex items-center justify-end space-x-3">
                <button
                  type="button"
                  disabled={isDeletingDoc}
                  onClick={() => setDocToDelete(null)}
                  className="px-4 py-2 rounded-xl text-slate-400 hover:text-white text-xs font-semibold transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isDeletingDoc}
                  onClick={handleConfirmDeleteDoc}
                  className="px-4 py-2.5 rounded-xl bg-red-500 hover:bg-red-400 text-white font-bold text-xs flex items-center space-x-2 transition-all shadow-lg shadow-red-500/20 cursor-pointer disabled:opacity-50"
                >
                  {isDeletingDoc ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  <span>{isDeletingDoc ? 'Deleting...' : 'Delete & Purge'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
