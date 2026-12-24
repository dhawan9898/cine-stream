// AddonSettings.tsx - Settings > Sources > Stremio Add-ons: add one by its address, switch it off, remove it.
import React, { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Switch } from 'streamkit/ui/Settings.tsx';
import { addAddon, removeUserAddon, setAddonEnabled, subscribeUserAddons, type UserAddon } from '../providers/index.ts';
import { hapticLight, hapticToggle } from '../services/hapticsService.ts';
import './addonSettings.css';

const hostOf = (address: string) => { try { return new URL(address).hostname; } catch { return ''; } };

export const AddonSettings: React.FC<{ inputStyle: React.CSSProperties }> = ({ inputStyle }) => {
  const [addons, setAddons] = useState<UserAddon[]>([]);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  useEffect(() => subscribeUserAddons(setAddons), []);

  const add = async () => {
    if (busy) return;
    hapticLight();
    setBusy(true);
    setStatus(null);
    const result = await addAddon(address).catch(() => ({ ok: false, message: 'That did not work. Try again.' }));
    setStatus(result);
    if (result.ok) setAddress('');
    setBusy(false);
  };

  return (
    <div className="addon-settings">
      <p>
        An add-on is run by someone else, not by CineStream: it sees which titles you open, and what it offers is up to its maker.
        Add only ones you trust that have the right to show their videos. Torrents are not supported.
      </p>
      {addons.map(a => (
        <div key={a.id} className="addon-row">
          <div>
            <strong>{a.name}</strong>
            {/* The host only: the rest of the address can hold a private token. */}
            <small>{hostOf(a.address)}</small>
          </div>
          <button type="button" className="interactive" aria-label={`Use ${a.name}`} aria-pressed={a.enabled} onClick={() => { hapticToggle(!a.enabled); setAddonEnabled(a.id, !a.enabled); }}>
            <span aria-hidden="true"><Switch on={a.enabled} label={a.name} /></span>
          </button>
          <button type="button" className="interactive" aria-label={`Remove ${a.name}`} onClick={() => { hapticLight(); setStatus(null); removeUserAddon(a.id); }}>
            <Trash2 size={18} aria-hidden="true" />
          </button>
        </div>
      ))}
      <input
        type="url" inputMode="url" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
        aria-label="Add-on address" placeholder="https://…/manifest.json" value={address}
        onChange={e => { setAddress(e.target.value); setStatus(null); }} onKeyDown={e => { if (e.key === 'Enter') void add(); }} style={inputStyle}
      />
      <div className="addon-add">
        <button type="button" onClick={() => void add()} disabled={busy || !address.trim()} className="interactive seg-pill">{busy ? 'Checking…' : 'Add'}</button>
        {status && <span role="status" className={status.ok ? undefined : 'bad'}>{status.message}</span>}
      </div>
      <p className="faint">Add-ons stay on this device. They are not in backups or account sync.</p>
    </div>
  );
};
