// Wallets whose owner is a known collective, shown as a caption after the address
// on /collectors: the owner's mark and name, muted, the address kept as it is.
// After terraforms.art/collectors (2026-12-24), whose marks these are copies of;
// each is the collective's own logo (Flamingo's is the flamingo emoji).
const COLLECTOR_LABELS = {
  '0x9ddbdcd3c5123e673e4b96992101f8ceafcd95a0': { name: 'NEON DAO', logo: '/collector-img/neon-dao.svg' },
  '0xb88f61e6fbda83fbfffabe364112137480398018': { name: 'Flamingo DAO', logo: '/collector-img/flamingo-dao.svg' },
  // The dark-page copy of the mark (its one colour drawn light).
  '0xbc49de68bcbd164574847a7ced47e7475179c76b': { name: 'Fingerprints DAO', logo: '/collector-img/fingerprints-dao-dark.svg' },
};

export function collectorLabel(address) {
  return COLLECTOR_LABELS[String(address || '').toLowerCase()] || null;
}

// Names the site gives a wallet itself, ahead of ENS and OpenSea: for a wallet whose
// owner is known but whose own names don't say so (2026-12-24: this vault's OpenSea
// username is a longer spelling of the same handle).
const COLLECTOR_NAMES = {
  '0x1ab786ea6828ff401477d6d351408cde2ff0b938': 'heee',
};

/** What to call a collector: our name for them, else ENS, else OpenSea, else null. */
export function collectorName({ address, ens, openSea }) {
  const ours = COLLECTOR_NAMES[String(address || '').toLowerCase()];
  if (ours) return { name: ours, title: `${ours} · ${address}` };
  if (ens) return { name: ens, title: `${ens} · ${address}` };
  if (openSea) return { name: openSea, title: `${openSea} on OpenSea · ${address}` };
  return null;
}
