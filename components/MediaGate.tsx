import React, { useState } from 'react';
import { useDataSaver } from '../services/dataSaver';

interface MediaGateProps {
  kind: 'image' | 'video';
  children: React.ReactNode;
  className?: string;
}

/**
 * Tap-to-load wrapper for media. With data saver OFF it renders its children
 * as-is. With data saver ON it renders a placeholder and only mounts the
 * children (so the <img>/<video> starts downloading) after a tap.
 *
 * Usable from any view (chat, rooms, gallery, buzz):
 *   <MediaGate kind="image"><img src={url} /></MediaGate>
 */
const MediaGate: React.FC<MediaGateProps> = ({ kind, children, className = '' }) => {
  const saver = useDataSaver();
  const [revealed, setRevealed] = useState(false);
  if (!saver || revealed) return <>{children}</>;
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); setRevealed(true); }}
      className={`border border-dashed border-current border-opacity-40 px-3 py-4 text-[10px] uppercase tracking-widest font-bold opacity-70 hover:opacity-100 flex items-center gap-2 ${className}`}
      title="Data saver is on"
    >
      <i className={`fa-solid ${kind === 'video' ? 'fa-video' : 'fa-image'}`}></i>
      tap to load {kind}
    </button>
  );
};

export default MediaGate;
