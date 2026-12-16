import React, { useState } from 'react';
import { FileText, Eye, FileCode, Copy, Check, Monitor, Smartphone } from 'lucide-react';
import { sanitizeListingHtml } from '../../utils/ebayTemplate';

export function ListingPreviewPane({
  format,
  setFormat,
  textBody,
  htmlBody,
  insertHtml,
  copiedField,
  onCopy
}) {
  const [previewWidth, setPreviewWidth] = useState('desktop'); // 'desktop' | 'mobile'

  return (
    <div className="space-y-3">
      {/* Format Toggle & Copy Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 bg-slate-900 p-1 rounded-xl border border-slate-800">
            <button
              type="button"
              onClick={() => setFormat('text')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                format === 'text' ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FileText className="w-3 h-3" /> Plain Text
            </button>
            <button
              type="button"
              onClick={() => setFormat('html_preview')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                format === 'html_preview' ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Eye className="w-3 h-3" /> HTML Preview
            </button>
            <button
              type="button"
              onClick={() => setFormat('html_code')}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-all flex items-center gap-1 cursor-pointer ${
                format === 'html_code' ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FileCode className="w-3 h-3" /> Raw HTML
            </button>
          </div>

          {format === 'html_preview' && (
            <div className="flex items-center gap-1 bg-slate-900 p-1 rounded-xl border border-slate-800">
              <button
                type="button"
                onClick={() => setPreviewWidth('desktop')}
                className={`px-2 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer ${
                  previewWidth === 'desktop' ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-slate-200'
                }`}
                title="Preview at desktop width"
              >
                <Monitor className="w-3 h-3" />
                <span className="hidden sm:inline">Desktop</span>
              </button>
              <button
                type="button"
                onClick={() => setPreviewWidth('mobile')}
                className={`px-2 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer ${
                  previewWidth === 'mobile' ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-slate-200'
                }`}
                title="Preview at 375px mobile webview width"
              >
                <Smartphone className="w-3 h-3" />
                <span className="hidden sm:inline">375px Mobile</span>
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onCopy(format === 'text' ? textBody : htmlBody, 'ebay_desc')}
            className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 transition-all flex items-center gap-1 shadow-md shadow-amber-500/10 cursor-pointer"
          >
            {copiedField === 'ebay_desc' ? (
              <>
                <Check className="w-3.5 h-3.5 text-slate-950" />
                <span>Copied!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy {format === 'text' ? 'Text' : 'Full HTML'}</span>
              </>
            )}
          </button>
          {format !== 'text' && (
            <button
              type="button"
              onClick={() => onCopy(insertHtml || htmlBody, 'ebay_insert')}
              className="px-2.5 py-1.5 rounded-xl text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-all flex items-center gap-1 cursor-pointer"
              title="Copy only the inner listing content cards without the outer banner and footer strip"
            >
              {copiedField === 'ebay_insert' ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-400">Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy Insert Only</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Preview / Text / Code Body */}
      {format === 'text' && (
        <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap select-all max-h-80 overflow-y-auto leading-relaxed">
          {textBody}
        </div>
      )}

      {format === 'html_preview' && (
        <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2 sm:p-3 max-h-[28rem] overflow-y-auto">
          <div
            className={`mx-auto p-3 sm:p-4 rounded-xl bg-white text-slate-900 shadow-inner transition-all ${
              previewWidth === 'mobile' ? 'max-w-[375px] border-2 border-amber-500/40' : 'w-full'
            }`}
            dangerouslySetInnerHTML={{ __html: sanitizeListingHtml(htmlBody) }}
          />
        </div>
      )}

      {format === 'html_code' && (
        <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono text-amber-300/80 whitespace-pre-wrap select-all max-h-80 overflow-y-auto">
          {htmlBody}
        </div>
      )}
    </div>
  );
}
