import { createPageMetadata } from '@/lib/metadata';

const description = 'The 100 best standing WETH offers on Terraforms parcels, sorted by offer, by how far they sit above the Terraform Estimator valuation model, or newest.';

export const metadata = createPageMetadata('Offers', description, '/offers');

export default function OffersLayout({ children }) {
  return children;
}
