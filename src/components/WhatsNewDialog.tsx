// WhatsNewDialog.tsx - Shown once after the app updates: the release's changes as a short list.
import React, { useId } from 'react';
import { Sparkles } from 'lucide-react';
import { useBackHandler } from 'streamkit/core/backStack.ts';
import { useDialogFocus } from 'streamkit/ui/useDialogFocus.ts';
import { userFacingNotes } from '../services/releaseNotes.ts';

interface WhatsNewDialogProps {
  open: boolean;
  version: string;
  /** The release body from GitHub; null while loading or when it could not be fetched. */
  notes: string | null;
  onClose: () => void;
}

export const WhatsNewDialog: React.FC<WhatsNewDialogProps> = ({ open, version, notes, onClose }) => {
  useBackHandler(open, onClose);
  const panelRef = useDialogFocus<HTMLDivElement>(open);
  const titleId = useId();
  if (!open) return null;
  const { items, more } = userFacingNotes(notes);

  return (
    <div
      className="whats-new-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-modal-root="true"
      onClick={onClose}
      onKeyDown={e => { if (e.key === 'Escape') onClose(); }}
    >
      <div ref={panelRef} className="whats-new-panel glass-panel animate-pop-in" onClick={e => e.stopPropagation()}>
        <div className="whats-new-head">
          <Sparkles size={22} color="var(--accent-primary)" aria-hidden="true" />
          <h2 id={titleId}>What's New in v{version}</h2>
        </div>
        {items.length > 0 ? (
          <ul className="whats-new-list">
            {items.map(item => <li key={item}>{item}</li>)}
            {more > 0 && <li className="whats-new-more">…and {more} more {more === 1 ? 'change' : 'changes'}</li>}
          </ul>
        ) : (
          <p className="whats-new-empty">This version includes fixes and improvements.</p>
        )}
        <button data-autofocus onClick={onClose} className="interactive btn-primary whats-new-ok">
          Got It
        </button>
      </div>
    </div>
  );
};
