// userAddons.ts - The Stremio add-ons the viewer added in Settings > Sources. The app comes with none, and
// nothing but the viewer adds one.
//
// They are kept in their own storage entry on this device: an add-on's address can hold a private token, so it
// is left out of backups and account sync. addonManifest.ts checks an address before it gets here.

export interface UserAddon {
  /** Made up here, so it neither gives the address away nor clashes with a built-in source. */
  id: string;
  name: string;
  /** Without "/manifest.json". */
  address: string;
  enabled: boolean;
}

export const MAX_ADDONS = 10;
const KEY = 'cinestream_addons_v1';
const listeners = new Set<(addons: UserAddon[]) => void>();

const isAddon = (a: unknown): a is UserAddon => {
  const v = a as Partial<UserAddon> | null;
  return typeof v?.id === 'string' && v.id.startsWith('addon-') && typeof v.name === 'string'
    && typeof v.address === 'string' && v.address.startsWith('https://') && typeof v.enabled === 'boolean';
};

export function userAddons(): UserAddon[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(saved) ? saved.filter(isAddon).slice(0, MAX_ADDONS) : [];
  } catch { return []; }
}

/** False when the device could not store it. */
function save(addons: UserAddon[]): boolean {
  try { localStorage.setItem(KEY, JSON.stringify(addons)); } catch { return false; }
  listeners.forEach(l => l(addons));
  return true;
}

export function addUserAddon(name: string, address: string): boolean {
  return save([...userAddons(), { id: `addon-${crypto.randomUUID().slice(0, 13)}`, name, address, enabled: true }]);
}

export function setAddonEnabled(id: string, enabled: boolean): void {
  save(userAddons().map(a => (a.id === id ? { ...a, enabled } : a)));
}

export function removeUserAddon(id: string): void {
  save(userAddons().filter(a => a.id !== id));
}

/** Called with the add-ons now, and again after every change. */
export function subscribeUserAddons(fn: (addons: UserAddon[]) => void): () => void {
  listeners.add(fn);
  fn(userAddons());
  return () => { listeners.delete(fn); };
}
