import OffersPage from './OffersPage';
import { fetchApi } from '@/lib/serverData';

// Every 5 minutes, as the backend re-reads the offer book.
export const revalidate = 300;

// The offers as the page asks for them, fetched on the server so the HTML holds
// the table, as /sales does; the page then reloads them through the edge proxy.
// A backend still loading its offer book (503) leaves the page to load in the
// browser, as before.
export default async function Page() {
  const first = await fetchApi('/offers', { revalidate: 300 });
  return <OffersPage initialData={first?.parcels ? first : null} />;
}
