import './globals.css';
import { Analytics } from '@vercel/analytics/react';
import { SITE_URL } from '@/lib/metadata';
import ClientProviders from '@/components/ClientProviders';
import {
  DEFAULT_ZONE_THEME,
  ZONE_THEME_INIT_SCRIPT,
  buildZoneThemeCss,
} from '@/lib/zoneThemes';

const ZONE_THEME_CSS = buildZoneThemeCss();

export const metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: 'Terraform Estimator',
    template: '%s | Terraform Estimator',
  },
  description: 'Estimate the value of any Terraforms by Mathcastles parcel. Covers all 11,104 parcels — minted and unminted.',
  alternates: {
    canonical: SITE_URL,
  },
  openGraph: {
    siteName: 'Terraform Estimator',
    type: 'website',
    locale: 'en_US',
    url: SITE_URL,
    title: 'Terraform Estimator',
    description: 'Estimate the value of any Terraforms by Mathcastles parcel. Covers all 11,104 parcels — minted and unminted.',
    images: [{ url: '/og-image.png', width: 1200, height: 630, alt: 'Terraform Estimator' }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Terraform Estimator',
    description: 'Estimate the value of any Terraforms by Mathcastles parcel. Covers all 11,104 parcels — minted and unminted.',
    images: ['/og-image.png'],
  },
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" data-zone={DEFAULT_ZONE_THEME} suppressHydrationWarning>
      <head>
        <style id="zone-theme-vars" dangerouslySetInnerHTML={{ __html: ZONE_THEME_CSS }} />
        <script dangerouslySetInnerHTML={{ __html: ZONE_THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <ClientProviders>
          {children}
        </ClientProviders>
        <Analytics />
      </body>
    </html>
  );
}
