'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import ZoneThemeSwitcher from './ZoneThemeSwitcher';

export default function Header({ walletAddress, onConnect, onDisconnect }) {
  const short = walletAddress
    ? `${walletAddress.slice(0, 6)}...${walletAddress.slice(-4)}`
    : null;

  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen]);

  const closeMenu = () => setMenuOpen(false);
  const handleZoneOpenChange = useCallback((isOpen) => {
    if (isOpen) setMenuOpen(false);
  }, []);

  // Primary links stay visible in the banner; everything else is grouped under
  // the [more ▾] dropdown (desktop) / hamburger menu (mobile).
  const primaryNav = [
    { label: '[listings]', href: '/listings' },
    { label: '[sales]', href: '/sales' },
    { label: '[offers]', href: '/offers' },
  ];
  const menuNav = [
    { label: '[stats]', href: '/stats' },
    { label: '[collectors]', href: '/collectors' },
    { label: '[helper]', href: '/helper' },
    { label: '[glossary]', href: '/glossary' },
    { label: '[traits & sets]', href: '/traits' },
    { label: '[site health]', href: '/health' },
    { label: '[explorer ↗]', href: 'https://terraformexplorer.xyz', external: true },
    { label: '[lore ↗]', href: 'https://www.terraformlore.xyz', external: true },
    { label: '[mandala tool ↗]', href: 'https://terraformmandala.xyz', external: true },
    // Last item deliberately: it explains the site rather than linking away from it.
    { label: '[methodology]', href: '/methodology' },
  ];

  const renderNavItem = (item, classes, closeOnNav) => {
    if (item.onClick) {
      return (
        <button
          key={item.label}
          onClick={item.onClick}
          className={`${classes} bg-transparent border-none cursor-pointer p-0 font-inherit text-left`}
        >
          {item.label}
        </button>
      );
    }
    const externalProps = item.external
      ? { target: '_blank', rel: 'noopener noreferrer' }
      : {};
    return (
      <a
        key={item.label}
        href={item.href}
        onClick={closeOnNav ? closeMenu : undefined}
        {...externalProps}
        className={classes}
      >
        {item.label}
      </a>
    );
  };

  const desktopClasses = (item) =>
    `text-sm opacity-60 hover:opacity-100 transition-opacity no-underline hidden lg:inline${item.external ? ' whitespace-nowrap' : ''}`;

  const mobileClasses = 'text-sm opacity-80 hover:opacity-100 transition-opacity no-underline py-2';

  const dropdownClasses = 'block text-sm opacity-70 hover:opacity-100 transition-opacity no-underline py-2 whitespace-nowrap text-left';

  return (
    <header ref={containerRef} className="z-10 px-6 py-4 md:py-6 md:mb-6 mb-3 sticky top-0 md:relative bg-primary">
      <nav className="flex flex-row justify-between items-center gap-2 sm:gap-3" style={{ minHeight: '36px' }}>
        <div className="flex items-center whitespace-nowrap">
          <a className="md:my-0 no-underline max-[390px]:text-sm" href="/">[terraform estimator]</a>
        </div>
        <div className="flex items-center gap-2.5 sm:gap-4">
          {primaryNav.map((item) => renderNavItem(item, desktopClasses(item), false))}
          {/* desktop: secondary links grouped under a [more ▾] dropdown */}
          <div className="relative hidden lg:flex lg:items-center">
            <button
              onClick={() => setMenuOpen((o) => !o)}
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              className="text-sm opacity-60 hover:opacity-100 transition-opacity bg-transparent border-none cursor-pointer p-0 font-inherit whitespace-nowrap"
            >
              {`[more ${menuOpen ? '▴' : '▾'}]`}
            </button>
            {/* top-full is load-bearing: the wrapper is lg:items-center, and an
                absolute child with no vertical anchor falls back to its static
                position, which a centering flex parent puts at the *middle* of the
                trigger — that hung the panel's top half above the header and off
                the top of the viewport, eating the first two items. */}
            {menuOpen && (
              <div
                className="absolute right-0 top-full mt-3 z-20 flex flex-col px-4 py-1 bg-primary border"
                style={{ borderColor: 'var(--border-color)' }}
              >
                {menuNav.map((item) => renderNavItem(item, dropdownClasses, true))}
              </div>
            )}
          </div>
          {/* mobile / tablet: single menu toggle */}
          <button
            onClick={() => setMenuOpen((o) => !o)}
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={menuOpen}
            className="text-sm opacity-60 hover:opacity-100 transition-opacity bg-transparent border-none cursor-pointer p-0 font-inherit lg:hidden whitespace-nowrap"
          >
            {`[${menuOpen ? 'close' : 'menu'}]`}
          </button>
          {/* Desktop only. On smaller screens the title, [menu], switcher and a
              wallet button don't fit on one line, so the wallet lives at the
              bottom of the mobile menu instead. */}
          {walletAddress ? (
            <button
              className="btn-primary btn-sm whitespace-nowrap hidden lg:inline-block"
              onClick={onDisconnect}
              title="Click to disconnect"
            >
              {short}
            </button>
          ) : (
            <button className="btn-primary btn-sm whitespace-nowrap hidden lg:inline-block" onClick={onConnect}>
              connect wallet
            </button>
          )}
          <ZoneThemeSwitcher onOpenChange={handleZoneOpenChange} />
        </div>
      </nav>
      {menuOpen && (
        <div
          className="lg:hidden flex flex-col mt-4 pt-4 border-t"
          style={{ borderColor: 'var(--border-color)' }}
        >
          {[...primaryNav, ...menuNav].map((item) => renderNavItem(item, mobileClasses, true))}
          <div
            className="flex flex-wrap items-center gap-3 mt-2 pt-4 border-t text-sm"
            style={{ borderColor: 'var(--border-color)' }}
          >
            {walletAddress ? (
              <>
                <span className="opacity-80">connected: {short}</span>
                <button className="btn-primary btn-sm whitespace-nowrap" onClick={() => { closeMenu(); onDisconnect?.(); }}>
                  disconnect
                </button>
              </>
            ) : (
              <button className="btn-primary btn-sm whitespace-nowrap" onClick={() => { closeMenu(); onConnect?.(); }}>
                connect wallet
              </button>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
