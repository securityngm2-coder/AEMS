import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Calendar, CheckCircle2, Eye, FileText, FileUp, Loader2, Trash2, Upload, X } from 'lucide-react';
import type { MaintenanceMachine } from '../types/maintenance';
import { isCustomTrend, trendMonthsLabel } from '../types/maintenance';
import {
  daysUntilDate,
  formatDateOnly,
  machineTrendMonths,
  pendingPlanDates,
  suggestNextMaintenanceDate,
} from '../lib/maintenanceCodes';
import { plantShortName } from '../lib/plantDisplay';
import type { MaintenanceTechnicianPayload } from '../lib/maintenanceTechnicians';
import { buildTechnicianNameSlots, validateTechnicians } from '../lib/maintenanceTechnicians';
import MaintenanceTechnicianFields from './MaintenanceTechnicianFields';

export const MIN_PM_DONE_LETTERS = 20;

export function countLetters(text: string): number {
  return text.replace(/\s+/g, '').length;
}
const MAX_CHECK_SHEET_PDF_BYTES = 3 * 1024 * 1024; // 3 MB raw -> ~4 MB base64 (safe for Vercel 4.5 MB limit)

export type MaintenanceDonePayload = {
  doneOn: string;
  nextMaintenanceDate: string;
  remarks: string;
  checkSheetData: string;
  checkSheetName: string;
} & MaintenanceTechnicianPayload;

interface MaintenanceDoneModalProps {
  machine: MaintenanceMachine | null;
  plants?: { code: string; name: string; location?: string }[];
  saving?: boolean;
  onClose: () => void;
  onConfirm: (payload: MaintenanceDonePayload) => void | Promise<void>;
}

function localTodayIso(): string {
  return formatDateOnly(new Date());
}

function minNextDateIso(): string {
  const d = new Date();
  d.setDate(d.getDate() + 8);
  return formatDateOnly(d);
}

function parseStrictYmd(raw: string): Date | null {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(y, m - 1, day);
  if (d.getFullYear() !== y || d.getMonth() !== m - 1 || d.getDate() !== day) return null;
  return d;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [header, base64] = dataUrl.split(',');
  const mimeMatch = header.match(/data:([^;]+);base64/i);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const binary = atob(base64 || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function compressCheckSheetImage(file: File): Promise<{ dataUrl: string; name: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1600;
      let { width, height } = img;
      if (width > max || height > max) {
        const scale = max / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(url);
        reject(new Error('Could not process check sheet image'));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);

      let quality = 0.85;
      let dataUrl = canvas.toDataURL('image/jpeg', quality);
      // Ensure compressed image fits comfortably in payload limits
      while (dataUrl.length > 3.6 * 1024 * 1024 && quality > 0.45) {
        quality -= 0.15;
        dataUrl = canvas.toDataURL('image/jpeg', quality);
      }
      const base64Len = dataUrl.split(',')[1]?.length || 0;
      const approxBytes = Math.round((base64Len * 3) / 4);
      resolve({
        dataUrl,
        name: `${file.name.replace(/\.[^.]+$/, '') || 'pm-check-sheet'}.jpg`,
        sizeBytes: approxBytes,
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read check sheet image'));
    };
    img.src = url;
  });
}

function readPdfAsDataUrl(file: File): Promise<{ dataUrl: string; name: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_CHECK_SHEET_PDF_BYTES) {
      reject(
        new Error(
          `Check sheet PDF is too large (${formatFileSize(file.size)}). Max allowed is 3 MB — please compress the PDF or upload a photo/scan.`
        )
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result.startsWith('data:application/pdf;base64,')) {
        const base64 = result.split(',')[1];
        if (!base64) {
          reject(new Error('Could not read PDF file'));
          return;
        }
        resolve({
          dataUrl: `data:application/pdf;base64,${base64}`,
          name: file.name || 'pm-check-sheet.pdf',
          sizeBytes: file.size,
        });
        return;
      }
      resolve({
        dataUrl: result,
        name: file.name || 'pm-check-sheet.pdf',
        sizeBytes: file.size,
      });
    };
    reader.onerror = () => reject(new Error('Failed to read PDF file'));
    reader.readAsDataURL(file);
  });
}

export default function MaintenanceDoneModal({
  machine,
  plants,
  saving = false,
  onClose,
  onConfirm,
}: MaintenanceDoneModalProps) {
  const [doneOn, setDoneOn] = useState('');
  const [nextDate, setNextDate] = useState('');
  const [nextDateTouched, setNextDateTouched] = useState(false);
  const [remarks, setRemarks] = useState('');
  const [error, setError] = useState('');
  const [technicianCount, setTechnicianCount] = useState(1);
  const [technicianNames, setTechnicianNames] = useState<string[]>(['']);
  const [checkSheetData, setCheckSheetData] = useState('');
  const [checkSheetName, setCheckSheetName] = useState('');
  const [checkSheetSize, setCheckSheetSize] = useState(0);
  const [checkSheetError, setCheckSheetError] = useState('');
  const [readingFile, setReadingFile] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const custom = machine ? isCustomTrend(machineTrendMonths(machine)) : false;

  useEffect(() => {
    if (machine) {
      const trend = machineTrendMonths(machine);
      // Maintenance Done Date is strictly manual & mandatory — system never pre-fills it
      setDoneOn('');
      setNextDateTouched(false);
      if (isCustomTrend(trend)) {
        const pending = pendingPlanDates(machine);
        const next = pending[1];
        setNextDate(
          next
            ? `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`
            : ''
        );
      } else {
        setNextDate(suggestNextMaintenanceDate(new Date(), trend));
      }
      setError('');
      setTechnicianCount(1);
      setTechnicianNames(['']);
      setRemarks('');
      setCheckSheetData('');
      setCheckSheetName('');
      setCheckSheetSize(0);
      setCheckSheetError('');
      setReadingFile(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }, [machine]);

  const letterCount = useMemo(() => countLetters(remarks), [remarks]);
  const remarksOk = letterCount >= MIN_PM_DONE_LETTERS;

  const todayStr = localTodayIso();
  const doneOnParsed = useMemo(() => parseStrictYmd(doneOn), [doneOn]);
  const doneOnFuture = Boolean(doneOnParsed && doneOn > todayStr);
  const doneOnOk = Boolean(doneOnParsed && !doneOnFuture);
  const checkSheetOk = Boolean(checkSheetData && checkSheetName);
  const isPdfCheckSheet = checkSheetData.startsWith('data:application/pdf');

  const onCountChange = (count: number) => {
    setTechnicianCount(count);
    setTechnicianNames(buildTechnicianNameSlots(count, technicianNames));
  };

  const handleDoneOnChange = (value: string) => {
    setDoneOn(value);
    setError('');
    if (!machine || custom || nextDateTouched) return;
    if (parseStrictYmd(value) && value <= todayStr) {
      const trend = machineTrendMonths(machine);
      const suggested = suggestNextMaintenanceDate(value, trend);
      const days = daysUntilDate(suggested);
      if (days != null && days > 7) {
        setNextDate(suggested);
      }
    }
  };

  const onPickCheckSheet = async (file?: File) => {
    setCheckSheetError('');
    setError('');
    if (!file) return;
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    const isImage =
      file.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp)$/i.test(file.name);

    if (!isPdf && !isImage) {
      setCheckSheetError('Please upload a PDF or image (JPEG, PNG, WebP) check sheet.');
      return;
    }

    try {
      setReadingFile(true);
      const processed = isPdf
        ? await readPdfAsDataUrl(file)
        : await compressCheckSheetImage(file);
      setCheckSheetData(processed.dataUrl);
      setCheckSheetName(processed.name);
      setCheckSheetSize(processed.sizeBytes);
    } catch (e) {
      setCheckSheetData('');
      setCheckSheetName('');
      setCheckSheetSize(0);
      setCheckSheetError(e instanceof Error ? e.message : 'Could not read check sheet file');
    } finally {
      setReadingFile(false);
    }
  };

  const previewCheckSheet = () => {
    if (!checkSheetData) return;
    const blob = dataUrlToBlob(checkSheetData);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  const techniciansOk = !validateTechnicians(technicianCount, technicianNames);
  const canSubmit = techniciansOk && doneOnOk && checkSheetOk && remarksOk && !saving && !readingFile;

  const submit = () => {
    if (!doneOnParsed) {
      setError('Maintenance done date is required (enter date manually)');
      return;
    }
    if (doneOn > todayStr) {
      setError('Maintenance done date cannot be in the future');
      return;
    }
    if (!checkSheetOk) {
      setError('PM check sheet upload is mandatory');
      return;
    }
    const trimmedRemarks = remarks.trim();
    if (!remarksOk) {
      setError(`Close-out remark must be at least ${MIN_PM_DONE_LETTERS} letters`);
      return;
    }
    if (!techniciansOk) {
      setError(validateTechnicians(technicianCount, technicianNames) || 'Enter all technician names');
      return;
    }

    const trimmed = nextDate.trim();
    const pending = machine ? pendingPlanDates(machine) : [];
    const canAutoAdvance = custom && pending.length > 1;
    if (!trimmed) {
      if (canAutoAdvance) {
        void onConfirm({
          doneOn: doneOn.trim(),
          nextMaintenanceDate: '',
          remarks: trimmedRemarks,
          checkSheetData,
          checkSheetName,
          technicianCount,
          technicianNames: technicianNames.map((n) => n.trim()),
        });
        return;
      }
      setError('Next maintenance date is required');
      return;
    }

    const d = parseStrictYmd(trimmed);
    if (!d) {
      setError('Enter a valid next maintenance date (YYYY-MM-DD)');
      return;
    }
    const wasAlreadyPlanned = pending.some((pd) => formatDateOnly(pd) === trimmed);
    if (!custom || !wasAlreadyPlanned) {
      const nextDays = daysUntilDate(trimmed);
      if (nextDays == null || nextDays <= 7) {
        setError('Next maintenance date must be more than 7 days from today');
        return;
      }
    }

    void onConfirm({
      doneOn: doneOn.trim(),
      nextMaintenanceDate: trimmed,
      remarks: trimmedRemarks,
      checkSheetData,
      checkSheetName,
      technicianCount,
      technicianNames: technicianNames.map((n) => n.trim()),
    });
  };

  return (
    <AnimatePresence>
      {machine && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[100] flex items-center justify-center p-4 font-sans"
          onClick={() => !saving && onClose()}
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.95, opacity: 0 }}
            className="bg-white rounded-2xl shadow-2xl p-6 sm:p-7 max-w-lg w-full max-h-[min(92vh,840px)] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 flex items-center justify-center">
                  <CheckCircle2 className="text-emerald-600" size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-black text-slate-900">Mark maintenance Done</h3>
                  <p className="text-xs font-mono font-bold text-blue-700 mt-0.5">{machine.assetCode}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
              >
                <X size={18} />
              </button>
            </div>

            <p className="text-sm text-slate-600 mb-4 leading-relaxed">
              {machine.machineType} · {machine.machineNumber} · {plantShortName(machine.plantCode, plants)}
              <br />
              {custom ? (
                <>
                  Trend: <strong>Custom (manual dates)</strong>. Next planned date advances automatically if more dates
                  are already set.
                </>
              ) : (
                <>
                  Trend: <strong>{trendMonthsLabel(machineTrendMonths(machine))}</strong>. Next date is calculated from
                  the schedule (editable below).
                </>
              )}
            </p>

            <MaintenanceTechnicianFields
              count={technicianCount}
              names={technicianNames}
              disabled={saving}
              onCountChange={onCountChange}
              onNamesChange={setTechnicianNames}
            />

            {/* Manual Mandatory Maintenance Done Date */}
            <div className="mb-4">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 inline-flex items-center gap-1">
                  <Calendar size={12} className="text-slate-400" />
                  Maintenance Done Date <span className="text-rose-600">* Required</span>
                </label>
                {!doneOnOk ? (
                  <span className="text-[10px] font-bold text-rose-600">
                    {doneOnFuture ? 'Cannot be future date' : 'Manual entry required'}
                  </span>
                ) : (
                  <span className="text-[10px] font-bold text-emerald-700">Selected</span>
                )}
              </div>
              <input
                type="date"
                required
                value={doneOn}
                max={todayStr}
                onChange={(e) => handleDoneOnChange(e.target.value)}
                disabled={saving}
                className={`w-full input-geometric text-sm font-semibold ${
                  !doneOn ? 'border-amber-300 bg-amber-50/30' : ''
                }`}
              />
              <p className="text-[11px] text-slate-400 mt-1">
                Enter the actual date on which PM was completed (not auto-filled).
              </p>
            </div>

            {/* Mandatory Check Sheet Uploader */}
            <div className="mb-4">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500">
                  PM Check Sheet Upload <span className="text-rose-600">* Required</span>
                </label>
                {checkSheetOk ? (
                  <span className="text-[10px] font-bold text-emerald-700">Attached</span>
                ) : (
                  <span className="text-[10px] font-bold text-rose-600">Upload mandatory</span>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="application/pdf,image/jpeg,image/png,image/webp,image/*"
                className="hidden"
                disabled={saving || readingFile}
                onChange={(e) => void onPickCheckSheet(e.target.files?.[0])}
              />
              {checkSheetOk ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3">
                  {isPdfCheckSheet ? (
                    <div className="flex items-center gap-3">
                      <div className="w-11 h-11 rounded-lg bg-rose-100 text-rose-700 flex items-center justify-center shrink-0">
                        <FileText size={22} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-bold text-slate-900 truncate">{checkSheetName}</p>
                        <p className="text-[11px] text-slate-500">PDF Check Sheet · {formatFileSize(checkSheetSize)}</p>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <img
                        src={checkSheetData}
                        alt="PM Check Sheet preview"
                        className="h-32 w-full object-cover rounded-lg border border-slate-200 bg-white"
                      />
                      <p className="text-xs font-semibold text-slate-700 truncate">
                        {checkSheetName} · {formatFileSize(checkSheetSize)}
                      </p>
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2 mt-2.5 pt-2 border-t border-emerald-200/70">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={previewCheckSheet}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
                    >
                      <Eye size={12} /> Preview
                    </button>
                    <button
                      type="button"
                      disabled={saving || readingFile}
                      onClick={() => fileRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-[11px] font-bold text-blue-700 hover:bg-blue-50"
                    >
                      <Upload size={12} /> Replace
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setCheckSheetData('');
                        setCheckSheetName('');
                        setCheckSheetSize(0);
                        setCheckSheetError('');
                        if (fileRef.current) fileRef.current.value = '';
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-[11px] font-bold text-rose-600 hover:bg-rose-50"
                    >
                      <Trash2 size={12} /> Remove
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={saving || readingFile}
                  onClick={() => fileRef.current?.click()}
                  className="w-full rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/50 hover:border-emerald-500 hover:bg-emerald-50/40 px-4 py-5 text-center transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {readingFile ? (
                    <div className="flex flex-col items-center gap-1.5">
                      <Loader2 className="animate-spin text-emerald-600" size={22} />
                      <p className="text-xs font-bold text-slate-700">Processing check sheet…</p>
                    </div>
                  ) : (
                    <>
                      <FileUp className="mx-auto text-slate-400 mb-1.5" size={22} />
                      <p className="text-sm font-bold text-slate-800">Upload Check Sheet</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        PDF (max 3 MB) or Photo / Scan (JPEG, PNG, WebP) · Mandatory
                      </p>
                    </>
                  )}
                </button>
              )}
              {checkSheetError ? (
                <p className="text-xs font-semibold text-rose-600 mt-1.5">{checkSheetError}</p>
              ) : null}
            </div>

            {/* Close-out remark (minimum 20 letters) */}
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label className="text-[10px] font-black uppercase tracking-wider text-slate-500">
                Close-out remark <span className="text-rose-600">* min {MIN_PM_DONE_LETTERS} letters</span>
              </label>
              <span
                className={`text-[10px] font-black tabular-nums ${
                  remarksOk ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                {letterCount} / {MIN_PM_DONE_LETTERS} letters
              </span>
            </div>
            <textarea
              value={remarks}
              onChange={(e) => {
                setRemarks(e.target.value);
                setError('');
              }}
              rows={4}
              disabled={saving}
              placeholder="Describe the PM work done, parts checked/replaced, observations, and confirmation that the machine is running (minimum 20 letters)…"
              className="w-full input-geometric text-sm mb-1.5 resize-y min-h-[104px]"
            />
            {!remarksOk ? (
              <p className="text-[11px] text-slate-500 mb-4">
                Enter at least {MIN_PM_DONE_LETTERS} letters ({MIN_PM_DONE_LETTERS - letterCount} more letter
                {MIN_PM_DONE_LETTERS - letterCount === 1 ? '' : 's'} needed).
              </p>
            ) : (
              <p className="text-[11px] text-emerald-700 mb-4">
                Remark length met ({letterCount} letters).
              </p>
            )}

            <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
              Next maintenance date
            </label>
            <input
              type="date"
              value={nextDate}
              min={custom ? undefined : minNextDateIso()}
              onChange={(e) => {
                setNextDate(e.target.value);
                setNextDateTouched(true);
                setError('');
              }}
              disabled={saving}
              className="w-full input-geometric text-sm font-semibold mb-2"
            />
            {error ? <p className="text-xs font-bold text-red-600 mb-3">{error}</p> : <div className="mb-3" />}

            <div className="flex gap-3 justify-end">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="px-4 py-2.5 text-sm font-bold text-slate-600 bg-slate-100 rounded-xl hover:bg-slate-200 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={submit}
                disabled={!canSubmit}
                className="px-4 py-2.5 text-sm font-bold text-white rounded-xl bg-emerald-600 hover:bg-emerald-700 shadow-lg shadow-emerald-600/20 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-2"
              >
                {saving ? (
                  <>
                    <Loader2 size={15} className="animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : (
                  'Confirm Done'
                )}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
