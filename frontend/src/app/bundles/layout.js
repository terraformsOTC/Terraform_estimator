// A password-locked page, kept quiet: noindex + nofollow, absent from the
// sitemap and the menu. Deliberately NOT disallowed in robots.txt, which anyone
// can read and would name the page to them; the noindex tag already keeps it out
// of search results.
export const metadata = {
  title: 'Bundles',
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: { index: false, follow: false, noimageindex: true },
  },
};

export default function BundlesLayout({ children }) {
  return children;
}
