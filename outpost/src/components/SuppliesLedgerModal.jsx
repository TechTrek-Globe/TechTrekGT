import React, { useState, useEffect, useCallback } from 'react';
import { X, Plus, Trash2, Package, Loader2, AlertCircle } from 'lucide-react';
import { getSupplies, createSupply, deleteSupply } from '../utils/auctionApi';

const SUPPLY_CATEGORIES = [
  'Packaging',
  'Shipping Labels',
  'Poly Mailers',
  'Boxes',
  'Cases & Displays',
  'Authentication / Grading',
  'Tape & Void Fill',
  'Other Supplies'
];

export function SuppliesLedgerModal({ isOpen, onClose, initialYear = 'all', onChanged }) {
  const [year, setYear] = useState(initialYear || 'all');
  const [supplies, setSupplies] = useState([]);
  const [totalCost, setTotalCost] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [error, setError] = useState('');

  const [name, setName] = useState('');
  const [category, setCategory] = useState('Packaging');
  const [purchaseDate, setPurchaseDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [cost, setCost] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [notes, setNotes] = useState('');

  const loadSupplies = useCallback(async (yr = year) => {
    setLoading(true);
    setError('');
    try {
      const res = await getSupplies(yr);
      setSupplies(res?.supplies || []);
      setTotalCost(res?.summary?.total_cost || 0);
    } catch (e) {
      setError(e?.message || 'Failed to load supplies ledger');
    } finally {
      setLoading(false);
    }
  }, [year]);

  useEffect(() => {
    if (isOpen) {
      setYear(initialYear || 'all');
      loadSupplies(initialYear || 'all');
    }
  }, [isOpen, initialYear]);

  if (!isOpen) return null;

  const handleAdd = async (e) => {
    e.preventDefault();
    if (!name.trim() || cost === '') return;
    setSaving(true);
    setError('');
    try {
      await createSupply({
        name: name.trim(),
        category,
        purchase_date: purchaseDate,
        cost: parseFloat(cost) || 0,
        quantity: parseInt(quantity, 10) || 1,
        notes: notes.trim() || undefined
      });
      setName('');
      setCost('');
      setQuantity('1');
      setNotes('');
      await loadSupplies(year);
      if (onChanged) onChanged();
    } catch (err) {
      setError(err?.message || 'Failed to add supply expense');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id) => {
    setDeletingId(id);
    setError('');
    try {
      await deleteSupply(id);
      await loadSupplies(year);
      if (onChanged) onChanged();
    } catch (err) {
      setError(err?.message || 'Failed to delete supply entry');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-5 bg-black/80 backdrop-blur-sm">
      <div className="w-full max-w-3xl bg-slate-950 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between bg-slate-900/70">
          <div className="flex items-center gap-2.5">
            <Package className="w-5 h-5 text-amber-400" />
            <div>
              <h3 className="text-sm font-bold text-white">Supplies & Packaging Ledger (Schedule C Line 22)</h3>
              <p className="text-[11px] text-slate-400">Deductible mailers, boxes, labels, cases, and shipping supplies</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={year}
              onChange={(e) => { setYear(e.target.value); loadSupplies(e.target.value); }}
              className="bg-slate-900 border border-slate-700 text-xs text-slate-200 rounded-lg px-2.5 py-1.5"
            >
              <option value="all">All Years</option>
              <option value="2026">2026</option>
              <option value="2025">2025</option>
            </select>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          {error && (
            <div className="p-2.5 rounded-xl bg-red-950/60 border border-red-500/40 text-xs text-red-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-red-400 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleAdd} className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 grid grid-cols-1 sm:grid-cols-6 gap-2.5">
            <input
              type="text"
              required
              placeholder="Supply description (e.g. 10x13 Poly Mailers)"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="sm:col-span-2 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
            />
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200"
            >
              {SUPPLY_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <input
              type="date"
              required
              value={purchaseDate}
              onChange={(e) => setPurchaseDate(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200"
            />
            <input
              type="number"
              required
              min="0"
              step="0.01"
              placeholder="Cost ($)"
              value={cost}
              onChange={(e) => setCost(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
            />
            <div className="flex gap-1.5">
              <input
                type="number"
                min="1"
                step="1"
                placeholder="Qty"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="w-16 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white font-mono"
              />
              <button
                type="submit"
                disabled={saving}
                className="flex-1 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs rounded-lg px-3 py-1.5 flex items-center justify-center gap-1 disabled:opacity-50"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                Add
              </button>
            </div>
          </form>

          <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs">
            <span className="text-slate-300 font-medium">Total Deductible Supplies ({supplies.length} entries)</span>
            <span className="font-mono font-bold text-amber-300">${Number(totalCost || 0).toFixed(2)}</span>
          </div>

          {loading ? (
            <div className="py-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-amber-400" /> Loading supplies...
            </div>
          ) : supplies.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500 border border-dashed border-slate-800 rounded-xl">
              No supply expenses logged for this period yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80 border border-slate-800 rounded-xl overflow-hidden">
              {supplies.map(s => (
                <div key={s.id} className="px-3.5 py-2.5 flex items-center justify-between gap-3 bg-slate-900/40 hover:bg-slate-900/70 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-100 truncate">{s.name}</div>
                    <div className="text-[11px] text-slate-400">
                      {s.purchase_date} | {s.category} | Qty {s.quantity} (${Number(s.unit_cost || 0).toFixed(2)}/ea)
                    </div>
                  </div>
                  <div className="flex items-center gap-3 flex-shrink-0">
                    <span className="font-mono font-bold text-slate-100">${Number(s.cost || 0).toFixed(2)}</span>
                    <button
                      type="button"
                      disabled={deletingId === s.id}
                      onClick={() => handleDelete(s.id)}
                      className="p-1.5 rounded-lg text-slate-500 hover:text-red-400 hover:bg-red-950/40 disabled:opacity-50"
                      title="Delete supply entry"
                    >
                      {deletingId === s.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
