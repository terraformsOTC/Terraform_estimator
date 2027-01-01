'use client';

import { useState, useEffect, useRef } from 'react';
import {
  ZONE_THEMES,
  ZONE_THEME_LIST,
  DEFAULT_ZONE_THEME,
  ZONE_THEME_STORAGE_KEY,
  ZONE_THEME_QUERY_PARAM,
  CROSS_SITE_HOSTS,
  isValidZoneTheme,
} from '@/lib/zoneThemes';

const CROSS_HOST_SET = new Set(CROSS_SITE_HOSTS);
const MENU_MIN_WIDTH = 208;

function isSiblingSiteUrl(url) {
  if (CROSS_HOST_SET.has(url.hostname)) return true;
  // Also hand off between local dev servers (localhost / 127.0.0.1 across different ports)
  if (
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
    url.origin !== window.location.origin
  ) {
    return true;
  }
  return false;
}

function renderZoneMark(theme, menu = false) {
  if (theme.chessIcon) {
    return (
      <span
        className={`zone-chess-icon${menu ? ' zone-chess-icon--menu' : ''}`}
        aria-hidden="true"
      >
        {theme.chessIcon}
      </span>
    );
  }
  return (
    <span
      className={`zone-swatch${menu ? ' zone-swatch--menu' : ''}`}
      aria-hidden="true"
    >
      {theme.swatch.map((hex, i) => (
        <span key={i} style={{ backgroundColor: hex }} />
      ))}
    </span>
  );
}

export default function ZoneThemeSwitcher({ onOpenChange }) {
  const [zoneId, setZoneId] = useState(DEFAULT_ZONE_THEME);
  const [open, setOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const wrapRef = useRef(null);
  const onOpenChangeRef = useRef(onOpenChange);
  const hasExplicitPickRef = useRef(false);

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  useEffect(() => {
    const attr = document.documentElement.dataset.zone;
    if (isValidZoneTheme(attr)) {
      setZoneId(attr);
      if (attr !== DEFAULT_ZONE_THEME) hasExplicitPickRef.current = true;
    } else {
      document.documentElement.dataset.zone = DEFAULT_ZONE_THEME;
      setZoneId(DEFAULT_ZONE_THEME);
      try {
        const saved = localStorage.getItem(ZONE_THEME_STORAGE_KEY);
        if (isValidZoneTheme(saved)) {
          document.documentElement.dataset.zone = saved;
          setZoneId(saved);
          hasExplicitPickRef.current = true;
        } else if (saved) {
          localStorage.removeItem(ZONE_THEME_STORAGE_KEY);
        }
      } catch {
        // Storage unavailable; stay on default.
      }
    }

    const onStorage = (e) => {
      if (e.key === ZONE_THEME_STORAGE_KEY && isValidZoneTheme(e.newValue)) {
        document.documentElement.dataset.zone = e.newValue;
        setZoneId(e.newValue);
        hasExplicitPickRef.current = true;
      }
    };

    // Carry the user's chosen palette across Lore <-> Estimator <-> Mandalas
    // links via ?theme=<id> (the destination site's pre-paint script saves it to
    // its own localStorage and strips ?theme= from the URL bar).
    const onCrossSiteLink = (e) => {
      if (e.defaultPrevented) return;
      const anchor = e.target?.closest?.('a[href]');
      if (!anchor) return;
      let chosen = null;
      try {
        chosen = localStorage.getItem(ZONE_THEME_STORAGE_KEY);
      } catch {
        // Private / blocked-storage fallback: carry an explicit in-session pick.
        const currentAttr = document.documentElement.dataset.zone;
        if (
          isValidZoneTheme(currentAttr) &&
          (hasExplicitPickRef.current || currentAttr !== DEFAULT_ZONE_THEME)
        ) {
          chosen = currentAttr;
        }
      }
      if (!isValidZoneTheme(chosen)) return;
      let url;
      try {
        url = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !isSiblingSiteUrl(url)) {
        return;
      }
      if (url.searchParams.get(ZONE_THEME_QUERY_PARAM) === chosen) return;
      if (anchor.dataset.tfOrigHref === undefined) {
        anchor.dataset.tfOrigHref = anchor.getAttribute('href') || '';
      }
      url.searchParams.set(ZONE_THEME_QUERY_PARAM, chosen);
      anchor.setAttribute('href', url.toString());
      setTimeout(() => {
        if (anchor.dataset.tfOrigHref !== undefined) {
          anchor.setAttribute('href', anchor.dataset.tfOrigHref);
          delete anchor.dataset.tfOrigHref;
        }
      }, 0);
    };

    window.addEventListener('storage', onStorage);
    document.addEventListener('click', onCrossSiteLink, true);
    document.addEventListener('auxclick', onCrossSiteLink, true);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('click', onCrossSiteLink, true);
      document.removeEventListener('auxclick', onCrossSiteLink, true);
    };
  }, []);

  useEffect(() => {
    onOpenChangeRef.current?.(open);
    if (!open) return undefined;

    const updateAlign = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (rect) {
        // Flip to left-aligned when the trigger wraps near the left edge on narrow screens.
        setAlignLeft(rect.right < MENU_MIN_WIDTH && window.innerWidth - rect.left >= MENU_MIN_WIDTH);
      }
    };
    updateAlign();

    const onOutside = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onEscape = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('resize', updateAlign);
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('touchstart', onOutside);
    document.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('resize', updateAlign);
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('touchstart', onOutside);
      document.removeEventListener('keydown', onEscape);
    };
  }, [open]);

  const selectZone = (nextId) => {
    if (!isValidZoneTheme(nextId)) return;
    document.documentElement.dataset.zone = nextId;
    setZoneId(nextId);
    hasExplicitPickRef.current = true;
    try {
      localStorage.setItem(ZONE_THEME_STORAGE_KEY, nextId);
    } catch {
      // Storage unavailable; session state still updates.
    }
    setOpen(false);
  };

  const toggleOpen = () => {
    const next = !open;
    if (next) {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (rect) {
        setAlignLeft(rect.right < MENU_MIN_WIDTH && window.innerWidth - rect.left >= MENU_MIN_WIDTH);
      }
    }
    setOpen(next);
  };

  const current = ZONE_THEMES[zoneId] || ZONE_THEMES[DEFAULT_ZONE_THEME];

  return (
    <div ref={wrapRef} className="relative flex items-center">
      <button
        type="button"
        onClick={toggleOpen}
        aria-label={`Colour palette: ${current.name}. Switch palette`}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={`Palette: ${current.name}`}
        className="zone-trigger"
      >
        {renderZoneMark(current, false)}
        <span className="zone-trigger-caret" aria-hidden="true">
          {open ? '▴' : '▾'}
        </span>
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Colour palette"
          className="zone-menu absolute top-full mt-2 z-30"
          style={alignLeft ? { left: 0, right: 'auto' } : { right: 0, left: 'auto' }}
        >
          {ZONE_THEME_LIST.map((theme) => {
            const active = theme.id === current.id;
            return (
              <button
                key={theme.id}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => selectZone(theme.id)}
                className={`zone-menu-item${active ? ' zone-menu-item--active' : ''}`}
              >
                {renderZoneMark(theme, true)}
                <span className="zone-menu-name">{theme.name}</span>
                <span className="zone-menu-mark" aria-hidden="true">
                  {active ? '●' : ''}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
