import React, { useState, useEffect, useRef, useMemo, useDeferredValue } from 'react';
import { useAuth } from '../context/AuthContext';
import { useWayfinder } from '../context/WayfinderContext';
import { polandJourney } from '../data/poland-2026';
import { 
  ArrowLeft, ArrowRight, Calendar, Clock, MapPin, Train, Plane, Building, 
  Sparkles, Utensils, Landmark, Compass, Coffee, FileText, ChevronRight, Filter, Lock,
  BedDouble, Ticket, Users, Map, ChevronUp, ChevronDown, GripVertical, RotateCcw, ExternalLink,
  Search, X
} from 'lucide-react';

import { PrivateBookingCard } from './itinerary/PrivateBookingCard';
import { DocumentViewerModal } from './DocumentViewerModal';
import { WeatherWidget } from './weather/WeatherWidget';
import { CalendarSubscribeModal } from './calendar/CalendarSubscribeModal';
import { 
  buildUnifiedDayTimeline, 
  getItemDestination,
  isConfirmedIntercityRail,
  isFlightScheduleItem,
  getTravelDomIdForScheduleItem,
  getTravelDocForScheduleItem,
  hasConfirmedHotelForDay,
  resolveActiveTripDay
} from '../utils/itineraryTimeline';
import { FormatTime } from './Formatters';

const ITINERARY_LAST_DAY_KEY = 'wf_itinerary_last_day';

function readSavedItineraryDay(publicDays) {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(ITINERARY_LAST_DAY_KEY);
    if (!raw) return null;
    const num = parseInt(raw, 10);
    if (!Number.isFinite(num)) return null;
    return (publicDays || []).some((d) => d.day === num) ? num : null;
  } catch (_) {
    return null;
  }
}

function writeSavedItineraryDay(dayNumber) {
  if (typeof window === 'undefined' || dayNumber == null) return;
  try {
    window.sessionStorage.setItem(ITINERARY_LAST_DAY_KEY, String(dayNumber));
  } catch (_) {}
}

function clearSavedItineraryDay() {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(ITINERARY_LAST_DAY_KEY);
  } catch (_) {}
}

export function ItineraryView() {
  const { isAuthenticated, setIsAuthModalOpen } = useAuth();
  const {
    itinerary: privateItems = [],
    accommodations = [],
    documents = [],
    timelineOrder: customOrder = {},
    saveTimelineDayOrder,
    resetTimelineDayOrder
  } = useWayfinder();
  const [selectedDay, setSelectedDay] = useState(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('day');
      return p || 'all';
    }
    return 'all';
  });
  const [isDocViewerOpen, setIsDocViewerOpen] = useState(false);
  const [viewerDoc, setViewerDoc] = useState(null);
  const [isCalendarModalOpen, setIsCalendarModalOpen] = useState(false);
  const [draggedItem, setDraggedItem] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);

  const moveTimelineItem = (dayNumber, fromIndex, direction, currentItems) => {
    const toIndex = fromIndex + direction;
    if (toIndex < 0 || toIndex >= currentItems.length) return;
    const newItems = [...currentItems];
    const [moved] = newItems.splice(fromIndex, 1);
    newItems.splice(toIndex, 0, moved);
    const newKeys = newItems.map(item => item.key);
    void saveTimelineDayOrder(dayNumber, newKeys);
  };

  const handleDragStart = (e, dayNumber, index, key) => {
    e.stopPropagation();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', key);
    const cardEl = e.currentTarget.closest('[data-timeline-card]');
    if (cardEl && e.dataTransfer.setDragImage) {
      const rect = cardEl.getBoundingClientRect();
      const handleRect = e.currentTarget.getBoundingClientRect();
      const offsetX = handleRect.left - rect.left + handleRect.width / 2;
      const offsetY = handleRect.top - rect.top + handleRect.height / 2;
      e.dataTransfer.setDragImage(cardEl, offsetX, offsetY);
    }
    setDraggedItem({ day: dayNumber, index, key });
  };

  const handleDragOver = (e, dayNumber, index) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!dropTarget || dropTarget.day !== dayNumber || dropTarget.index !== index) {
      setDropTarget({ day: dayNumber, index });
    }
  };

  const handleDrop = (e, dayNumber, targetIndex, currentItems) => {
    e.preventDefault();
    if (!draggedItem || draggedItem.day !== dayNumber) {
      setDraggedItem(null);
      setDropTarget(null);
      return;
    }
    const sourceIndex = draggedItem.index;
    if (sourceIndex === targetIndex) {
      setDraggedItem(null);
      setDropTarget(null);
      return;
    }
    const newItems = [...currentItems];
    const [moved] = newItems.splice(sourceIndex, 1);
    newItems.splice(targetIndex, 0, moved);
    const newKeys = newItems.map(item => item.key);
    void saveTimelineDayOrder(dayNumber, newKeys);
    setDraggedItem(null);
    setDropTarget(null);
  };

  const handleDragEnd = () => {
    setDraggedItem(null);
    setDropTarget(null);
  };

  const resetDayOrder = (dayNumber) => {
    void resetTimelineDayOrder(dayNumber);
  };

  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [selectedType, setSelectedType] = useState('all');
  const searchInputRef = useRef(null);
  const lastScrolledUrlDayRef = useRef(null);
  const userInteractedRef = useRef(false);
  const initialAutoTargetRef = useRef(null);
  const [scrollTrigger, setScrollTrigger] = useState(0);

  useEffect(() => {
    const handleSlashShortcut = (e) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', handleSlashShortcut);
    return () => window.removeEventListener('keydown', handleSlashShortcut);
  }, []);

  const [scrollSpyDay, setScrollSpyDay] = useState(null);
  const cityBarRef = useRef(null);
  const dayBarRef = useRef(null);
  const programmaticScrollRef = useRef(null);
  const pendingScrollDayRef = useRef(null);
  const publicDays = polandJourney.itinerary || [];
  const tripDateState = useMemo(() => resolveActiveTripDay(publicDays), [publicDays]);
  const pastDaySet = useMemo(() => new Set(tripDateState.pastDayNumbers || []), [tripDateState.pastDayNumbers]);

  const findFirstDayForCity = (cityId) => {
    if (!cityId || cityId === 'all') return null;
    if (cityId === 'gdansk') {
      return publicDays.find((d) => d.cityId === 'gdansk') || null;
    }
    return publicDays.find(
      (d) => d.cityId === cityId || d.cityIds?.includes(cityId) || (cityId === 'torun' && d.cityName.includes('Toruń'))
    ) || null;
  };

  const scrollToDayElement = (dayNumber, behavior = 'smooth') => {
    const el = document.getElementById(`day-${dayNumber}`);
    if (!el) return false;
    const headerOffset = window.innerWidth >= 768 ? 228 : 132;
    const targetTop = Math.max(0, el.getBoundingClientRect().top + window.scrollY - headerOffset);
    window.scrollTo({ top: targetTop, behavior });
    return true;
  };

  const jumpToDayInTimeline = (dayNumber, { behavior = 'smooth', autoRealign = false } = {}) => {
    if (dayNumber == null) return;
    setSelectedDay('all');
    setScrollSpyDay(dayNumber);
    writeSavedItineraryDay(dayNumber);
    programmaticScrollRef.current = { targetDay: dayNumber, expiresAt: Date.now() + 1200 };
    if (autoRealign) {
      initialAutoTargetRef.current = { dayNumber, expiresAt: Date.now() + 1800 };
    } else {
      initialAutoTargetRef.current = null;
    }
    if (selectedDay !== 'all' || !scrollToDayElement(dayNumber, behavior)) {
      pendingScrollDayRef.current = { dayNumber, behavior };
      setScrollTrigger((n) => n + 1);
    }
  };

  const handleCityPillClick = (cityId) => {
    userInteractedRef.current = true;
    const targetDay = findFirstDayForCity(cityId);
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }
    if (!targetDay) {
      setSelectedDay('all');
      return;
    }
    jumpToDayInTimeline(targetDay.day, { behavior: 'smooth', autoRealign: false });
  };

  useEffect(() => {
    let scrollTimer = null;
    let isFirstSync = true;
    const handleUrlChange = () => {
      const params = new URLSearchParams(window.location.search);
      const dayParam = params.get('day');
      const cityParam = params.get('city');
      if (dayParam) {
        setSelectedDay(dayParam);
        const dayNum = parseInt(dayParam, 10);
        if (Number.isFinite(dayNum)) writeSavedItineraryDay(dayNum);
        if (lastScrolledUrlDayRef.current !== dayParam) {
          lastScrolledUrlDayRef.current = dayParam;
          initialAutoTargetRef.current = null;
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => {
            scrollToDayElement(dayParam, 'smooth');
          }, 120);
        }
      } else if (cityParam && cityParam !== 'all') {
        lastScrolledUrlDayRef.current = null;
        setSelectedDay('all');
        const targetDay = findFirstDayForCity(cityParam);
        if (targetDay) {
          setScrollSpyDay(targetDay.day);
          writeSavedItineraryDay(targetDay.day);
          programmaticScrollRef.current = { targetDay: targetDay.day, expiresAt: Date.now() + 1200 };
          initialAutoTargetRef.current = { dayNumber: targetDay.day, expiresAt: Date.now() + 1800 };
          pendingScrollDayRef.current = { dayNumber: targetDay.day, behavior: 'smooth' };
          setScrollTrigger((n) => n + 1);
        }
      } else {
        lastScrolledUrlDayRef.current = null;
        setSelectedDay('all');
        if (isFirstSync) {
          const savedDay = readSavedItineraryDay(publicDays);
          const autoTargetDay = savedDay != null
            ? savedDay
            : ((tripDateState.status === 'active' || tripDateState.status === 'completed') ? tripDateState.targetDay : null);

          if (autoTargetDay != null && autoTargetDay > 1) {
            setScrollSpyDay(autoTargetDay);
            programmaticScrollRef.current = { targetDay: autoTargetDay, expiresAt: Date.now() + 1200 };
            initialAutoTargetRef.current = { dayNumber: autoTargetDay, expiresAt: Date.now() + 1800 };
            pendingScrollDayRef.current = { dayNumber: autoTargetDay, behavior: 'instant' };
            setScrollTrigger((n) => n + 1);
          } else {
            window.scrollTo({ top: 0, behavior: 'instant' });
          }
        }
      }
      isFirstSync = false;
    };

    handleUrlChange();
    window.addEventListener('popstate', handleUrlChange);
    return () => {
      clearTimeout(scrollTimer);
      window.removeEventListener('popstate', handleUrlChange);
    };
  }, []);

  useEffect(() => {
    if (pendingScrollDayRef.current == null || selectedDay !== 'all') return;
    const { dayNumber, behavior } = pendingScrollDayRef.current;
    pendingScrollDayRef.current = null;
    const rafId = window.requestAnimationFrame(() => {
      scrollToDayElement(dayNumber, behavior || 'smooth');
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [selectedDay, scrollTrigger]);

  // Re-align initial auto-scroll target once async D1 bookings/accommodations hydrate before user scrolls
  useEffect(() => {
    const target = initialAutoTargetRef.current;
    if (!target || userInteractedRef.current || selectedDay !== 'all') return;
    if (Date.now() >= target.expiresAt) {
      initialAutoTargetRef.current = null;
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      if (!userInteractedRef.current) {
        scrollToDayElement(target.dayNumber, 'instant');
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [privateItems.length, accommodations.length, selectedDay]);

  useEffect(() => {
    if (selectedDay !== 'all') {
      programmaticScrollRef.current = null;
      setScrollSpyDay(null);
      return;
    }

    let rafId = null;
    const updateScrollSpy = () => {
      rafId = null;
      const anchor = window.innerWidth >= 768 ? 245 : 145;
      const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 24;

      if (programmaticScrollRef.current) {
        const { targetDay, expiresAt } = programmaticScrollRef.current;
        const targetEl = document.getElementById(`day-${targetDay}`);
        const headerOffset = window.innerWidth >= 768 ? 228 : 132;
        const arrived = targetEl && Math.abs(targetEl.getBoundingClientRect().top - headerOffset) < 24;
        if (Date.now() >= expiresAt || arrived || nearBottom) {
          programmaticScrollRef.current = null;
        } else {
          return;
        }
      }

      const visibleSections = [];
      for (const dayItem of publicDays) {
        const el = document.getElementById(`day-${dayItem.day}`);
        if (el) {
          visibleSections.push({ day: dayItem.day, rect: el.getBoundingClientRect() });
        }
      }

      if (visibleSections.length === 0) {
        setScrollSpyDay((prev) => (prev === null ? prev : null));
        return;
      }

      if (visibleSections[0].rect.top > anchor + 80) {
        setScrollSpyDay((prev) => (prev === null ? prev : null));
        return;
      }

      let nextActive = visibleSections[0].day;
      for (const sec of visibleSections) {
        if (sec.rect.top <= anchor) {
          nextActive = sec.day;
        } else {
          break;
        }
      }

      if (nearBottom) {
        const lastSec = visibleSections[visibleSections.length - 1];
        if (lastSec.rect.top < window.innerHeight * 0.75) {
          nextActive = lastSec.day;
        }
      }

      setScrollSpyDay((prev) => (prev === nextActive ? prev : nextActive));
    };

    const handleScrollOrResize = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateScrollSpy);
    };

    const cancelProgrammaticScroll = () => {
      userInteractedRef.current = true;
      programmaticScrollRef.current = null;
      initialAutoTargetRef.current = null;
    };

    updateScrollSpy();
    rafId = window.requestAnimationFrame(updateScrollSpy);
    window.addEventListener('scroll', handleScrollOrResize, { passive: true });
    window.addEventListener('resize', handleScrollOrResize, { passive: true });
    window.addEventListener('wheel', cancelProgrammaticScroll, { passive: true });
    window.addEventListener('touchstart', cancelProgrammaticScroll, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', handleScrollOrResize);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('wheel', cancelProgrammaticScroll);
      window.removeEventListener('touchstart', cancelProgrammaticScroll);
    };
  }, [selectedDay, selectedType, deferredSearchQuery]);

  const highlightedDay = selectedDay !== 'all' ? Number(selectedDay) : scrollSpyDay;
  const activeScrollDayObj = highlightedDay != null ? publicDays.find((d) => d.day === highlightedDay) : null;
  const highlightedCityId = activeScrollDayObj?.cityId || null;

  useEffect(() => {
    const scrollPillIntoBar = (barEl, selector) => {
      if (!barEl) return;
      const pill = barEl.querySelector(selector);
      if (!pill) return;
      const pillLeft = pill.offsetLeft;
      const pillRight = pillLeft + pill.offsetWidth;
      const viewLeft = barEl.scrollLeft;
      const viewRight = viewLeft + barEl.clientWidth;
      if (pillLeft < viewLeft + 8 || pillRight > viewRight - 8) {
        barEl.scrollTo({ left: Math.max(0, pillLeft - 16), behavior: 'smooth' });
      }
    };
    if (highlightedCityId) {
      scrollPillIntoBar(cityBarRef.current, `[data-city-pill="${highlightedCityId}"]`);
    }
    if (highlightedDay != null) {
      writeSavedItineraryDay(highlightedDay);
      scrollPillIntoBar(dayBarRef.current, `[data-day-pill="${highlightedDay}"]`);
    }
  }, [highlightedCityId, highlightedDay]);

  const pushRoute = (e, path) => {
    if (e) e.preventDefault();
    window.history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const filteredDays = publicDays.filter((dayItem) => {
    return selectedDay === 'all' || dayItem.day.toString() === selectedDay.toString();
  });

  const hasActiveFilters = selectedDay !== 'all' || selectedType !== 'all' || Boolean(searchQuery.trim());
  const resetFilters = () => {
    setSelectedDay('all');
    setSelectedType('all');
    setSearchQuery('');
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  };

  const getIconForType = (type) => {
    switch (type) {
      case 'flight': return <Plane className="w-4 h-4" />;
      case 'rail': return <Train className="w-4 h-4" />;
      case 'transit': return <Clock className="w-4 h-4" />;
      case 'hotel': return <Building className="w-4 h-4" />;
      case 'market': return <Sparkles className="w-4 h-4" />;
      case 'sight': return <Landmark className="w-4 h-4" />;
      case 'food': return <Utensils className="w-4 h-4" />;
      case 'cafe': return <Coffee className="w-4 h-4" />;
      default: return <Clock className="w-4 h-4" />;
    }
  };

  const getStyleForType = (type) => {
    switch (type) {
      case 'flight': return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
      case 'rail': return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
      case 'transit': return 'bg-sky-500/10 text-sky-300 border-sky-500/25';
      case 'hotel': return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
      case 'market': return 'bg-purple-500/15 text-purple-300 border-purple-500/30';
      case 'sight': return 'bg-blue-500/15 text-blue-300 border-blue-500/30';
      case 'food': return 'bg-amber-400/15 text-amber-200 border-amber-400/30';
      default: return 'bg-white/10 text-white border-white/15';
    }
  };

  const getBadgeForType = (type) => {
    switch (type) {
      case 'flight': return 'bg-sky-500/20 text-sky-300 border-sky-400/40';
      case 'rail': return 'bg-amber-500/20 text-amber-300 border-amber-400/40';
      case 'transit': return 'bg-sky-500/15 text-sky-200 border-sky-400/30';
      case 'hotel': return 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40';
      case 'market': return 'bg-purple-500/20 text-purple-300 border-purple-400/40';
      case 'sight': return 'bg-blue-500/20 text-blue-300 border-blue-400/40';
      case 'food': return 'bg-amber-400/20 text-amber-200 border-amber-400/40';
      default: return 'bg-white/10 text-white border-white/20';
    }
  };

  // Match private D1 itinerary items to a given date string (YYYY-MM-DD), excluding removed Gmail imports
  const getPrivateItemsForDay = (dayDate, dayNumber) => {
    if (!privateItems || privateItems.length === 0) return [];
    return privateItems.filter(item => {
      if (item.notes && item.notes.includes('gmail:')) return false;
      const d = item.local_date || item.item_date || item.start_date || item.date || item.booking_date || '';
      if (!d) return dayNumber === 1;
      if (dayNumber === 1 && d <= '2026-12-04') return true;
      return d && d.toString().startsWith(dayDate);
    });
  };

  const validPrivateItems = (privateItems || []).filter(item => !item.notes?.includes('gmail:'));

  const getAccommodationsForDay = (dayDate) => accommodations.filter(item => item.check_in_date === dayDate);

  const handleOpenTravelDoc = (data, dayItem) => {
    if (!isAuthenticated) {
      setIsAuthModalOpen(true);
      return;
    }
    const matchedDoc = getTravelDocForScheduleItem(data, dayItem, documents);
    if (!matchedDoc) return;
    setViewerDoc(matchedDoc);
    setIsDocViewerOpen(true);
  };

  return (
    <div className="w-full space-y-8 animate-fade-in">
      {/* Top Header & Breadcrumb */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-white/10 pb-6">
        <div>
          <a
            href="/wayfinder/poland-christmas-2026"
            onClick={(e) => pushRoute(e, '/wayfinder/poland-christmas-2026')}
            className="inline-flex items-center text-xs sm:text-sm font-semibold text-wf-muted hover:text-white transition-colors mb-3 group"
          >
            <ArrowLeft className="w-4 h-4 mr-1.5 transform group-hover:-translate-x-1 transition-transform" />
            <span>Back to Poland Journey</span>
          </a>

          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="px-3 py-1 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-300 text-xs font-black uppercase tracking-wider flex items-center space-x-1.5">
              <Calendar className="w-3.5 h-3.5" />
              <span>{polandJourney.dates}</span>
            </span>
            <span className="px-3 py-1 rounded-full bg-sky-500/20 border border-sky-400/40 text-sky-300 text-xs font-black uppercase tracking-wider">
              {polandJourney.totalDays || 10} Days • {polandJourney.totalNights || 9} Nights
            </span>
          </div>

          <h1 className="text-3xl sm:text-4xl font-black text-white tracking-tight leading-tight">
            Trip Itinerary & Timeline
          </h1>
          <p className="text-xs sm:text-sm text-slate-300 mt-1 max-w-2xl font-medium">
            Sequential day-by-day expedition route with exact stay dates, rail transit schedules, market rhythms, and sightseeing highlights.
          </p>
        </div>

        {/* Quick Route Links */}
        <div className="flex flex-wrap gap-2 shrink-0">
          {isAuthenticated && (
            <button
              onClick={() => setIsCalendarModalOpen(true)}
              className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-amber-500/20 to-amber-600/20 border border-amber-400/40 hover:border-amber-400 text-amber-300 hover:text-white text-xs font-bold flex items-center space-x-1.5 transition-all shadow-sm group"
            >
              <Calendar className="w-3.5 h-3.5 text-amber-400 group-hover:scale-110 transition-transform" />
              <span>Sync / Export (.ics)</span>
            </button>
          )}
          <a
            href="/wayfinder/poland-christmas-2026"
            onClick={(e) => pushRoute(e, '/wayfinder/poland-christmas-2026')}
            className="px-3.5 py-2 rounded-xl bg-wf-navy-mid border border-white/10 hover:border-amber-400/50 text-white text-xs font-bold flex items-center space-x-1.5 transition-colors shadow-sm"
          >
            <Train className="w-3.5 h-3.5 text-amber-400" />
            <span>Rail Map</span>
          </a>
          <a
            href={`/wayfinder/poland-christmas-2026/cities/${highlightedCityId || 'krakow'}/markets`}
            onClick={(e) => pushRoute(e, `/wayfinder/poland-christmas-2026/cities/${highlightedCityId || 'krakow'}/markets`)}
            className="px-3.5 py-2 rounded-xl bg-wf-navy-mid border border-white/10 hover:border-amber-400/50 text-white text-xs font-bold flex items-center space-x-1.5 transition-colors shadow-sm"
          >
            <Sparkles className="w-3.5 h-3.5 text-purple-400" />
            <span>Market Guide</span>
          </a>
        </div>
      </div>

      {/* Planning Status & Flexible Rhythm Banner */}
      <div className="glass-panel p-4 sm:p-5 rounded-2xl border border-amber-500/30 bg-gradient-to-r from-amber-500/10 via-slate-900 to-wf-navy-mid flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="flex items-start space-x-3">
          <div className="p-2 rounded-xl bg-amber-500/20 text-amber-300 border border-amber-500/30 shrink-0 mt-0.5">
            <Compass className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm sm:text-base font-bold text-white flex items-center space-x-2">
              <span>Flexible Planning Framework & Suggested Rhythm</span>
            </h2>
            <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">
              This 10-day timeline provides a balanced, realistic schedule framework. Base lodging zones and daily activities are curated suggestions: use the city guides below to explore attractions, food targets, and hotel areas to customize your days.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2 shrink-0">
          <a
            href={`/wayfinder/poland-christmas-2026/cities/${highlightedCityId || 'krakow'}/hotels`}
            onClick={(e) => pushRoute(e, `/wayfinder/poland-christmas-2026/cities/${highlightedCityId || 'krakow'}/hotels`)}
            className="px-3 py-1.5 rounded-xl bg-slate-900 border border-white/10 hover:border-amber-400/40 text-slate-200 text-xs font-bold transition-colors flex items-center space-x-1"
          >
            <Building className="w-3.5 h-3.5 text-emerald-400" />
            <span>Lodging Base Zones</span>
          </a>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="glass-panel p-4 sm:p-5 rounded-2xl border border-amber-500/20 bg-wf-navy-mid/90 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2 text-xs font-bold uppercase tracking-wider text-amber-400">
            <Filter className="w-3.5 h-3.5" />
            <span>Filter Itinerary</span>
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="text-xs text-wf-muted hover:text-white underline font-medium"
            >
              Reset Filters
            </button>
          )}
        </div>

        {/* Search & Activity Type Filter Row */}
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search itinerary stops, trains, hotels, foods... (Press /)"
              aria-label="Search itinerary"
              className="w-full pl-9 pr-8 py-2 rounded-xl bg-slate-900/90 border border-white/10 focus:border-amber-400/60 focus:outline-none text-base sm:text-xs text-white placeholder:text-slate-500 transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'all', label: 'All Types' },
              { id: 'flight', label: 'Flights' },
              { id: 'rail', label: 'Rail' },
              { id: 'hotel', label: 'Hotels' },
              { id: 'market', label: 'Markets' },
              { id: 'sight', label: 'Sights' },
              { id: 'food', label: 'Food' }
            ].map((typeOpt) => (
              <button
                key={typeOpt.id}
                type="button"
                onClick={() => setSelectedType(typeOpt.id)}
                className={`px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                  selectedType === typeOpt.id
                    ? 'bg-sky-500 text-slate-950 shadow-sm shadow-sky-500/30'
                    : 'bg-slate-900/80 text-slate-300 border border-white/10 hover:border-white/20'
                }`}
              >
                {typeOpt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Sticky City & Day Navigation Bar (locks under Private Hub bar on desktop) */}
      <div className="md:sticky md:top-[116px] z-20 bg-slate-950/95 p-3 rounded-2xl border border-amber-500/20 shadow-xl space-y-2.5">
        {/* City Filter Pills */}
        <div ref={cityBarRef} className="flex items-center gap-1.5 overflow-x-auto pb-1 md:pb-0 scrollbar-none">
          <button
            onClick={() => {
              userInteractedRef.current = true;
              programmaticScrollRef.current = null;
              initialAutoTargetRef.current = null;
              clearSavedItineraryDay();
              setSelectedDay('all');
              if (typeof window !== 'undefined' && window.location.search) {
                window.history.replaceState({}, '', window.location.pathname);
              }
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap shrink-0 ${
              highlightedCityId === null
                ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/30'
                : 'bg-slate-900/90 text-amber-300 border border-amber-500/40 hover:border-amber-400/60'
            }`}
          >
            All Cities (Dec 3-13)
          </button>
          {polandJourney.route.map((c) => {
            const isCityHighlighted = highlightedCityId === c.id;
            return (
              <button
                key={c.id}
                data-city-pill={c.id}
                onClick={() => handleCityPillClick(c.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center space-x-1 whitespace-nowrap shrink-0 ${
                  isCityHighlighted
                    ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/30'
                    : 'bg-slate-900/80 text-slate-300 border border-white/10 hover:border-white/20'
                }`}
              >
                <span>{c.name}</span>
                <span className="text-[10px] opacity-75 font-mono">({c.itineraryDates ? c.itineraryDates.split(',')[0] : c.travelDays})</span>
              </button>
            );
          })}
        </div>

        {/* Day Number Quick-Scroller */}
        <div ref={dayBarRef} className="pt-2 border-t border-white/10 flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-thin">
          <span className="text-[10px] uppercase font-black tracking-wider text-slate-400 mr-1 shrink-0">Day:</span>
          <button
            onClick={() => {
              userInteractedRef.current = true;
              programmaticScrollRef.current = null;
              initialAutoTargetRef.current = null;
              clearSavedItineraryDay();
              if (typeof window !== 'undefined' && window.location.search) {
                window.history.replaceState({}, '', window.location.pathname);
              }
              if (selectedDay === 'all' && scrollSpyDay !== null) {
                window.scrollTo({ top: 0, behavior: 'smooth' });
              } else {
                setSelectedDay('all');
              }
            }}
            className={`px-2.5 py-1 rounded-lg text-xs font-bold shrink-0 transition-colors ${
              highlightedDay === null
                ? 'bg-wf-blue text-white'
                : selectedDay === 'all'
                  ? 'bg-white/5 text-sky-300 border border-sky-400/40 hover:bg-white/10'
                  : 'bg-white/5 text-slate-300 hover:bg-white/10'
            }`}
          >
            All
          </button>
          {(tripDateState.status === 'active' || tripDateState.status === 'completed') && tripDateState.targetDay != null && (
            <button
              type="button"
              onClick={() => {
                userInteractedRef.current = true;
                if (typeof window !== 'undefined' && window.location.search) {
                  window.history.replaceState({}, '', window.location.pathname);
                }
                jumpToDayInTimeline(tripDateState.targetDay, { behavior: 'smooth', autoRealign: false });
              }}
              className="px-2.5 py-1 rounded-lg text-xs font-bold shrink-0 transition-colors bg-emerald-500/20 text-emerald-300 border border-emerald-400/40 hover:bg-emerald-500/30 hover:text-white"
              title={tripDateState.status === 'active' ? `Jump to today's itinerary (Day ${tripDateState.targetDay})` : `Jump to final trip day (Day ${tripDateState.targetDay})`}
            >
              {tripDateState.status === 'active' ? `Today (D${tripDateState.targetDay})` : `Latest (D${tripDateState.targetDay})`}
            </button>
          )}
          {publicDays.map((d) => {
            const isDayHighlighted = highlightedDay === d.day;
            const isTodayPill = tripDateState.todayDay === d.day;
            const isPastPill = pastDaySet.has(d.day);
            return (
              <button
                key={d.day}
                data-day-pill={d.day}
                onClick={() => {
                  userInteractedRef.current = true;
                  initialAutoTargetRef.current = null;
                  writeSavedItineraryDay(d.day);
                  setSelectedDay(d.day.toString());
                }}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold shrink-0 transition-colors flex items-center gap-1 ${
                  isDayHighlighted
                    ? 'bg-wf-blue text-white shadow-sm shadow-sky-500/30'
                    : isTodayPill
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-400/50 hover:bg-emerald-500/25'
                      : isPastPill
                        ? 'bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200'
                        : 'bg-white/5 text-slate-300 hover:bg-white/10'
                }`}
                title={`${d.displayDate} - ${d.cityName}${isTodayPill ? ' (Today)' : isPastPill ? ' (Past)' : ''}`}
              >
                {isTodayPill && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />}
                <span>D{d.day}</span>
                <span className="text-[10px] opacity-70 font-normal">({d.cityName.slice(0, 4)})</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Private Synced Items Overlay (If Authenticated User has Uploaded Bookings) */}
      {isAuthenticated && validPrivateItems.length > 0 && (
        <div className="p-4 rounded-2xl bg-emerald-950/40 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-3 text-emerald-300 text-xs font-bold">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
            <span>{validPrivateItems.length} Private booking items synced from your Document Center</span>
          </div>
          <a
            href="/wayfinder/poland-christmas-2026/private/documents"
            onClick={(e) => pushRoute(e, '/wayfinder/poland-christmas-2026/private/documents')}
            className="text-xs text-emerald-300 hover:text-white underline font-semibold"
          >
            Manage Documents
          </a>
        </div>
      )}

      {/* Timeline Day List */}
      <div className="space-y-12">
        {(() => {
          const isItemFilterActive = Boolean(deferredSearchQuery.trim()) || selectedType !== 'all';
          const normalizedQuery = deferredSearchQuery.trim().toLowerCase();

          const matchesTimelineFilter = (timelineItem, dayItem) => {
            const d = timelineItem.data || {};
            if (selectedType !== 'all') {
              if (timelineItem.type === 'accommodation') {
                if (selectedType !== 'hotel') return false;
              } else {
                const rawType = String(d.itemType || d.item_type || timelineItem.type || '').toLowerCase();
                if (selectedType === 'rail') {
                  if (rawType !== 'rail' && rawType !== 'train' && rawType !== 'transit') return false;
                } else if (selectedType === 'hotel') {
                  if (rawType !== 'hotel' && rawType !== 'accommodation' && rawType !== 'lodging') return false;
                } else if (selectedType === 'sight') {
                  if (rawType !== 'sight' && rawType !== 'attraction' && rawType !== 'landmark') return false;
                } else if (rawType !== selectedType) {
                  return false;
                }
              }
            }

            if (normalizedQuery) {
              const haystack = [
                d.title,
                d.description,
                d.location,
                d.provider,
                d.notes,
                d.badge,
                d.name,
                d.address,
                dayItem.cityName,
                dayItem.title,
                dayItem.date
              ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              if (!haystack.includes(normalizedQuery)) return false;
            }

            return true;
          };

          const visibleDayEntries = filteredDays
            .map((dayItem) => {
              const dayTimelineItems = buildUnifiedDayTimeline(
                dayItem,
                isAuthenticated ? getPrivateItemsForDay(dayItem.date, dayItem.day) : [],
                isAuthenticated ? getAccommodationsForDay(dayItem.date) : [],
                isAuthenticated,
                customOrder[dayItem.day]
              );
              const indexedItems = dayTimelineItems
                .map((timelineItem, idx) => ({ timelineItem, idx }))
                .filter(({ timelineItem }) => !isItemFilterActive || matchesTimelineFilter(timelineItem, dayItem));
              return { dayItem, dayTimelineItems, indexedItems };
            })
            .filter(({ indexedItems }) => !isItemFilterActive || indexedItems.length > 0);

          return visibleDayEntries.length === 0 ? (
          <div className="text-center py-12 text-wf-muted bg-white/5 rounded-2xl border border-white/5">
            <p>No itinerary items match the selected filter criteria.</p>
            <button
              type="button"
              onClick={resetFilters}
              className="mt-3 px-4 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-bold"
            >
              View Full 10-Day Timeline
            </button>
          </div>
        ) : (
          visibleDayEntries.map(({ dayItem, dayTimelineItems, indexedItems }) => {
            const hasHotelBooked = isAuthenticated && hasConfirmedHotelForDay(dayItem, accommodations, privateItems, polandJourney?.cities || []);
            const isTodayDay = tripDateState.todayDay === dayItem.day;
            const isPastDay = pastDaySet.has(dayItem.day);

            return (
            <div key={dayItem.day} id={`day-${dayItem.day}`} className="relative scroll-mt-32 md:scroll-mt-[228px]">
              {/* Day Header */}
              <div className={`relative z-10 bg-slate-950/95 py-3 border-b ${isTodayDay ? 'border-emerald-400/60' : 'border-amber-500/30'} flex flex-col sm:flex-row sm:items-center justify-between gap-2 shadow-lg mb-6 rounded-t-2xl px-2`}>
                <div className="flex items-center space-x-3">
                  <span className={`px-2.5 py-1 rounded-xl font-black text-xs sm:text-sm tracking-tight shadow-md ${isTodayDay ? 'bg-emerald-400 text-slate-950' : isPastDay ? 'bg-slate-700 text-slate-200' : 'bg-amber-500 text-slate-950'}`}>
                    Day {dayItem.day < 10 ? `0${dayItem.day}` : dayItem.day}
                  </span>
                  <div>
                    <h2 className="text-lg sm:text-xl font-black text-white leading-snug flex flex-wrap items-center gap-2">
                      <span>{dayItem.displayDate}</span>
                      {isTodayDay && (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-[10px] font-black uppercase tracking-wider">
                          Today
                        </span>
                      )}
                      {!isTodayDay && isPastDay && (
                        <span className="px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-slate-400 text-[10px] font-bold uppercase tracking-wider">
                          Past
                        </span>
                      )}
                    </h2>
                    <p className="text-xs text-amber-300 font-bold flex items-center space-x-1.5">
                      <span>{dayItem.cityName}</span>
                      <span>•</span>
                      <span className="text-slate-300 font-normal">{dayItem.theme}</span>
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <WeatherWidget city={dayItem.cityId} date={dayItem.date} locationName={dayItem.cityName} />
                  {!hasHotelBooked && dayItem.base && (
                    <div className="relative group/base inline-flex">
                      <span 
                        title={dayItem.base}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-white/10 text-slate-300 flex items-center space-x-1.5 min-h-[36px] sm:min-h-[38px] cursor-help hover:border-emerald-500/40 hover:bg-slate-800/80 transition-colors"
                      >
                        <Building className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        <span className="truncate max-w-[200px] sm:max-w-xs">{dayItem.base}</span>
                      </span>

                      {/* Tooltip on hover showing full text */}
                      <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover/base:flex flex-col items-center pointer-events-none z-50 min-w-[220px] max-w-xs animate-fade-in">
                        <div className="px-3 py-2 rounded-xl bg-slate-900/95 border border-emerald-500/40 text-xs text-white shadow-2xl backdrop-blur-md text-center space-y-0.5">
                          <p className="font-bold text-emerald-300 flex items-center justify-center space-x-1">
                            <Building className="w-3 h-3 text-emerald-400 inline" />
                            <span>Recommended Lodging Base</span>
                          </p>
                          <p className="text-slate-200 text-xs leading-snug">
                            {dayItem.base.replace(/^Recommended Base:\s*/i, '')}
                          </p>
                          <p className="text-[10px] text-slate-400 pt-0.5 border-t border-white/10 mt-1">
                            Optimal neighborhood for walking access to markets and sights
                          </p>
                        </div>
                        <div className="w-2 h-2 -mt-1 bg-slate-900 border-r border-b border-emerald-500/40 rotate-45" />
                      </div>
                    </div>
                  )}
                  <a
                    href={`/wayfinder/poland-christmas-2026/cities/${dayItem.cityId}/attractions`}
                    onClick={(e) => pushRoute(e, `/wayfinder/poland-christmas-2026/cities/${dayItem.cityId}/attractions`)}
                    className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 font-medium transition-colors min-h-[36px] sm:min-h-[38px] flex items-center"
                  >
                    Sights
                  </a>
                  <a
                    href={`/wayfinder/poland-christmas-2026/cities/${dayItem.cityId}/restaurants`}
                    onClick={(e) => pushRoute(e, `/wayfinder/poland-christmas-2026/cities/${dayItem.cityId}/restaurants`)}
                    className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 font-medium transition-colors min-h-[36px] sm:min-h-[38px] flex items-center"
                  >
                    Dining
                  </a>
                  <a
                    href={`/wayfinder/poland-christmas-2026/cities/${dayItem.cityId}`}
                    onClick={(e) => pushRoute(e, `/wayfinder/poland-christmas-2026/cities/${dayItem.cityId}`)}
                    className="px-3 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 font-bold transition-colors shrink-0 min-h-[36px] sm:min-h-[38px] flex items-center"
                  >
                    City Guide
                  </a>
                  {customOrder[dayItem.day] && customOrder[dayItem.day].length > 0 && (
                    <button
                      type="button"
                      onClick={() => resetDayOrder(dayItem.day)}
                      className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-xs font-bold flex items-center space-x-1.5 transition-colors min-h-[36px] sm:min-h-[38px] shrink-0"
                      title="Reset this day's items to original chronological order"
                    >
                      <RotateCcw className="w-3.5 h-3.5 text-amber-400" />
                      <span>Reset Order</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Day Schedule Event Cards */}
              <div className="space-y-4 pl-4 sm:pl-6 border-l-2 border-amber-500/30 ml-3 sm:ml-4">
                {indexedItems.map(({ timelineItem, idx }) => {
                    const isDragging = draggedItem?.day === dayItem.day && draggedItem?.index === idx;
                    const isDropTarget = dropTarget?.day === dayItem.day && dropTarget?.index === idx;

                    const isTrainItem = isConfirmedIntercityRail(timelineItem.data);
                    const isFlightItem = isFlightScheduleItem(timelineItem.data);
                    const travelDomId = getTravelDomIdForScheduleItem(timelineItem.data, dayItem.day);
                    const travelDoc = isAuthenticated ? getTravelDocForScheduleItem(timelineItem.data, dayItem, documents) : null;
                    const isTravelCard = Boolean(travelDoc);
                    const destination = getItemDestination(timelineItem.data, dayItem.cityId);

                    const reorderControls = isItemFilterActive ? null : (
                      <div 
                        className="flex items-center space-x-0.5 bg-slate-950/80 px-1 py-0.5 rounded-xl border border-white/10 shrink-0 shadow-sm"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => moveTimelineItem(dayItem.day, idx, -1, dayTimelineItems)}
                          disabled={idx === 0}
                          className="p-2 min-h-[36px] min-w-[36px] sm:p-1 sm:min-h-0 sm:min-w-0 flex items-center justify-center rounded-lg hover:bg-amber-500/20 text-slate-400 hover:text-amber-300 disabled:opacity-20 disabled:hover:bg-transparent disabled:hover:text-slate-400 transition-colors cursor-pointer"
                          title="Move up"
                          aria-label="Move item up"
                        >
                          <ChevronUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveTimelineItem(dayItem.day, idx, 1, dayTimelineItems)}
                          disabled={idx === dayTimelineItems.length - 1}
                          className="p-2 min-h-[36px] min-w-[36px] sm:p-1 sm:min-h-0 sm:min-w-0 flex items-center justify-center rounded-lg hover:bg-amber-500/20 text-slate-400 hover:text-amber-300 disabled:opacity-20 disabled:hover:bg-transparent disabled:hover:text-slate-400 transition-colors cursor-pointer"
                          title="Move down"
                          aria-label="Move item down"
                        >
                          <ChevronDown className="w-3.5 h-3.5" />
                        </button>
                        <div 
                          draggable={true}
                          onDragStart={(e) => handleDragStart(e, dayItem.day, idx, timelineItem.key)}
                          onDragEnd={handleDragEnd}
                          className="p-2 min-h-[36px] min-w-[36px] sm:p-1 sm:min-h-0 sm:min-w-0 flex items-center justify-center rounded-lg hover:bg-white/10 text-slate-400 hover:text-amber-300 cursor-grab active:cursor-grabbing transition-colors select-none"
                          title="Drag handle to reorder (text in tile remains selectable)"
                          aria-label="Drag handle to reorder"
                        >
                          <GripVertical className="w-3.5 h-3.5" />
                        </div>
                      </div>
                    );

                    return (
                      <div
                        key={timelineItem.key}
                        id={travelDomId || timelineItem.key}
                        data-timeline-card="true"
                        data-travel-id={travelDomId}
                        onDragOver={(e) => handleDragOver(e, dayItem.day, idx)}
                        onDrop={(e) => handleDrop(e, dayItem.day, idx, dayTimelineItems)}
                        className={`select-text transition-all duration-150 ${isDragging ? 'opacity-40 scale-[0.98]' : ''}`}
                      >
                        {isDropTarget && (
                          <div className="h-1.5 bg-gradient-to-r from-amber-400 via-amber-300 to-amber-500 rounded-full my-2 shadow-[0_0_12px_rgba(245,158,11,0.9)] animate-pulse" />
                        )}
                        {timelineItem.type === 'accommodation' || timelineItem.type === 'private' ? (
                          isAuthenticated ? (
                            <PrivateBookingCard item={timelineItem.data} reorderControls={reorderControls} />
                          ) : null
                        ) : (
                          <div className="relative group">
                            {/* Node on Vertical Track */}
                            <div className="absolute -left-[23px] sm:-left-[31px] top-4 w-4 h-4 sm:w-4 sm:h-4 rounded-full border-2 border-slate-950 bg-amber-400 group-hover:scale-125 transition-transform shadow-[0_0_8px_rgba(245,158,11,0.8)]" />

                            <div 
                              onClick={(e) => {
                                if (isAuthenticated && isTravelCard && !e.target.closest('a, button, input')) {
                                  handleOpenTravelDoc(timelineItem.data, dayItem);
                                }
                              }}
                              className={`glass-panel p-4 sm:p-5 rounded-2xl border ${
                                isAuthenticated && isTravelCard ? 'border-white/15 hover:border-amber-400/60 cursor-pointer' : 'border-white/10 group-hover:border-amber-500/40'
                              } transition-all shadow-md bg-slate-900/90 space-y-3`}
                              title={isAuthenticated && isTravelCard ? "Click to view ticket and travel details" : undefined}
                            >
                              {/* Top Bar: Time, Category Icon, Title, Badge, and Reorder Controls */}
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                <div className="flex items-center space-x-2.5 min-w-0">
                                  {destination ? (
                                    <a
                                      href={destination.url}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        pushRoute(e, destination.url);
                                      }}
                                      className={`p-2 rounded-xl border ${getStyleForType(timelineItem.data.itemType)} shrink-0 hover:scale-110 hover:border-amber-400 hover:shadow-[0_0_14px_rgba(245,158,11,0.5)] transition-all cursor-pointer group/icon`}
                                      title={`${destination.buttonText} - Click to view in guide`}
                                      aria-label={destination.buttonText}
                                    >
                                      {getIconForType(timelineItem.data.itemType)}
                                    </a>
                                  ) : (
                                    <div className={`p-2 rounded-xl border ${getStyleForType(timelineItem.data.itemType)} shrink-0`}>
                                      {getIconForType(timelineItem.data.itemType)}
                                    </div>
                                  )}
                                  <div className="min-w-0 flex-1">
                                    {destination ? (
                                      <a
                                        href={destination.url}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          pushRoute(e, destination.url);
                                        }}
                                        className="font-bold text-white text-base sm:text-lg leading-tight hover:text-amber-300 transition-colors inline-block cursor-pointer truncate max-w-full"
                                        title={`${destination.buttonText} - Click to view in guide`}
                                      >
                                        {timelineItem.data.title}
                                      </a>
                                    ) : (
                                      <h3 className="font-bold text-white text-base sm:text-lg leading-tight group-hover:text-amber-200 transition-colors truncate">
                                        {timelineItem.data.title}
                                      </h3>
                                    )}
                                    {timelineItem.data.location && (
                                      <a
                                        href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${timelineItem.data.location}, ${dayItem.cityName || 'Poland'}`)}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        onClick={(e) => e.stopPropagation()}
                                        className="text-xs text-slate-400 hover:text-amber-300 flex items-center space-x-1 mt-0.5 transition-colors group/loc cursor-pointer inline-flex max-w-full min-w-0"
                                        title="Open navigation directions in Google Maps"
                                      >
                                        <MapPin className="w-3.5 h-3.5 text-amber-400 shrink-0 group-hover/loc:scale-110 transition-transform" />
                                        <span className="underline decoration-slate-600 hover:decoration-amber-400 underline-offset-2 break-words">
                                          {timelineItem.data.location}
                                        </span>
                                        <ExternalLink className="w-3 h-3 text-slate-500 group-hover/loc:text-amber-300 opacity-70 ml-0.5 shrink-0" />
                                      </a>
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center space-x-2 shrink-0 self-start sm:self-center">
                                  {timelineItem.data.badge && (
                                    <span className={`px-2.5 py-0.5 rounded-full border text-[10px] font-black uppercase tracking-wider ${getBadgeForType(timelineItem.data.itemType)}`}>
                                      {timelineItem.data.badge}
                                    </span>
                                  )}
                                  <span className="px-2.5 py-1 rounded-xl bg-slate-950 border border-white/10 font-mono font-bold text-xs text-sky-300">
                                    <FormatTime time={timelineItem.data.time} />
                                  </span>
                                  {reorderControls}
                                </div>
                              </div>

                              {/* Event Description */}
                              <p className="text-xs sm:text-sm text-slate-200 leading-relaxed font-medium">
                                {timelineItem.data.description}
                              </p>

                              {/* Suggested Food / Market / Attraction Guide Tile Button */}
                              {destination && (
                                <div className="pt-2 border-t border-white/5 flex flex-wrap items-center justify-between gap-2">
                                  <a
                                    href={destination.url}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      pushRoute(e, destination.url);
                                    }}
                                    className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center space-x-1.5 transition-all cursor-pointer shadow-sm group/btn ${
                                      destination.type === 'food'
                                        ? 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-400/40 text-amber-300'
                                        : destination.type === 'market'
                                          ? 'bg-purple-500/15 hover:bg-purple-500/25 border-purple-400/40 text-purple-300'
                                          : 'bg-sky-500/15 hover:bg-sky-500/25 border-sky-400/40 text-sky-300'
                                    }`}
                                    title={`Open ${destination.buttonText}`}
                                  >
                                    {destination.type === 'food' && (
                                      <Utensils className="w-3.5 h-3.5 text-amber-400 group-hover/btn:scale-110 transition-transform" />
                                    )}
                                    {destination.type === 'market' && (
                                      <Sparkles className="w-3.5 h-3.5 text-purple-400 group-hover/btn:scale-110 transition-transform" />
                                    )}
                                    {destination.type === 'sight' && (
                                      <Landmark className="w-3.5 h-3.5 text-sky-400 group-hover/btn:scale-110 transition-transform" />
                                    )}
                                    <span>{destination.buttonText}</span>
                                    <ArrowRight className="w-3.5 h-3.5 opacity-80 group-hover/btn:translate-x-0.5 transition-transform" />
                                  </a>
                                  <span className="text-[11px] text-slate-400 font-medium">
                                    {destination.cityName || dayItem.cityName} {destination.type === 'food' ? 'Dining Guide' : destination.type === 'market' ? 'Market Guide' : 'Attractions Guide'}
                                  </span>
                                </div>
                              )}

                              {/* Rail Ticket & Pass Action Trigger */}
                              {isAuthenticated && isTrainItem && travelDoc && (
                                <div className="pt-2 border-t border-white/5 flex flex-wrap items-center justify-between gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenTravelDoc(timelineItem.data, dayItem)}
                                    className="px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-300 text-xs font-bold flex items-center space-x-1.5 transition-all cursor-pointer shadow-sm group/btn"
                                    title="Click to view train ticket and transit pass"
                                  >
                                    <Train className="w-3.5 h-3.5 text-amber-400 group-hover/btn:scale-110 transition-transform" />
                                    <span>View PKP Rail Ticket & Transit Details</span>
                                  </button>
                                  <span className="text-[11px] text-amber-300/80 font-mono">
                                    {travelDoc.details?.trainNumber || '1st-Class PKP Intercity'}
                                  </span>
                                </div>
                              )}

                              {/* Flight Arrival/Departure Document Trigger */}
                              {isAuthenticated && isFlightItem && travelDoc && (
                                <div className="pt-2 border-t border-white/5 flex flex-wrap items-center justify-between gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenTravelDoc(timelineItem.data, dayItem)}
                                    className="px-3 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/30 text-sky-300 text-xs font-bold flex items-center space-x-1.5 transition-all cursor-pointer shadow-sm group/btn"
                                    title="Click to view flight ticket and confirmation"
                                  >
                                    <Plane className="w-3.5 h-3.5 text-sky-400 group-hover/btn:scale-110 transition-transform" />
                                    <span>View Flight Confirmation</span>
                                  </button>
                                  {(travelDoc.details?.flightLeg || travelDoc.details?.confirmation) && (
                                    <span className="text-[11px] text-slate-400 font-mono">
                                      {travelDoc.details?.flightLeg ? `${travelDoc.details.flightLeg} • ` : ''}
                                      {travelDoc.details?.confirmation ? (
                                        <>Conf: <strong className="text-emerald-300">{travelDoc.details.confirmation}</strong></>
                                      ) : null}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            </div>
            );
          })
        );
        })()}
      </div>

      {/* Footer Navigation CTA */}
      <div className="glass-panel p-6 sm:p-8 rounded-3xl border border-amber-500/30 bg-gradient-to-r from-wf-navy-mid via-slate-900 to-slate-950 flex flex-col sm:flex-row items-center justify-between gap-4 mt-12">
        <div className="space-y-1 text-center sm:text-left">
          <h3 className="text-lg sm:text-xl font-bold text-white">
            Ready to explore specific city guides?
          </h3>
          <p className="text-xs sm:text-sm text-slate-300">
            Dive into attractions, market operating hours, food targets, and interactive maps for all 5 stops.
          </p>
        </div>

        <div className="flex flex-wrap gap-2 justify-center">
          <a
            href="/wayfinder/poland-christmas-2026/cities/krakow"
            onClick={(e) => pushRoute(e, '/wayfinder/poland-christmas-2026/cities/krakow')}
            className="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs transition-all shadow-md"
          >
            Start with Kraków Guide
          </a>
          <a
            href="/wayfinder/poland-christmas-2026"
            onClick={(e) => pushRoute(e, '/wayfinder/poland-christmas-2026')}
            className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/20 text-white font-bold text-xs transition-colors"
          >
            View Rail Route Map
          </a>
        </div>
      </div>

      {/* Universal Document Preview Modal */}
      {isAuthenticated && (
        <DocumentViewerModal
          isOpen={isDocViewerOpen}
          onClose={() => {
            setIsDocViewerOpen(false);
            setViewerDoc(null);
          }}
          doc={viewerDoc}
        />
      )}

      {/* Calendar Subscription & Export Modal */}
      {isAuthenticated && (
        <CalendarSubscribeModal
          isOpen={isCalendarModalOpen}
          onClose={() => setIsCalendarModalOpen(false)}
        />
      )}
    </div>
  );
}

export default ItineraryView;

