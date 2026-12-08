import React, { useEffect, useState } from 'react';

export const KurisuHologramSvg: React.FC<{ className?: string }> = ({
  className = 'w-20 h-20 text-orange-400',
}) => (
  <svg viewBox="0 0 100 100" className={className} fill="currentColor" aria-hidden="true">
    <path
      d="M50 20 A18 18 0 0 0 32 38 C32 46 36 51 40 54 C30 58 20 68 18 82 C28 85 40 86 50 86 C60 86 72 85 82 82 C80 68 70 58 60 54 C64 51 68 46 68 38 A18 18 0 0 0 50 20 Z"
      opacity="0.85"
    />
    <path d="M30 38 Q25 50 28 65 Q33 55 35 48 Z" opacity="0.6" />
    <path d="M70 38 Q75 50 72 65 Q67 55 65 48 Z" opacity="0.6" />
  </svg>
);

interface PersonaAvatarProps {
  src: string;
  alt: string;
  imgClassName?: string;
  fallbackClassName?: string;
}

/** Displays persona sprite avatar when present, falling back to the orange hologram silhouette without broken-image icons. */
export const PersonaAvatar: React.FC<PersonaAvatarProps> = ({
  src,
  alt,
  imgClassName = 'w-full h-full object-cover object-top scale-125',
  fallbackClassName = 'w-full h-full text-orange-400 p-0.5',
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed || !src) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-gradient-to-b from-[#1c140e] to-[#090706]">
        <KurisuHologramSvg className={fallbackClassName} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={imgClassName}
      onError={() => setFailed(true)}
    />
  );
};
