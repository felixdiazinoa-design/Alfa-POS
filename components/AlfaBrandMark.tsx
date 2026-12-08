import React from 'react';

interface AlfaBrandMarkProps {
  className?: string;
  /**
   * `on-dark` = panel oscuro de marca (login horizontal): la pata izquierda se
   * dibuja en papel (#F4F7F6). `on-light` = superficie clara (login móvil):
   * la pata pasa a tinta (#132124) para que el logotipo siga leyéndose.
   */
  tone?: 'on-dark' | 'on-light';
}

/**
 * Marca ALFA (símbolo de la "A") tal como está definida en docs/design:
 * pata izquierda, bloque teal, acento lima y contraforma central.
 */
const AlfaBrandMark: React.FC<AlfaBrandMarkProps> = ({ className, tone = 'on-dark' }) => (
  <svg
    className={className}
    viewBox="0 0 64 64"
    role="img"
    aria-label="ALFA"
    focusable="false"
  >
    <path fill={tone === 'on-dark' ? '#F4F7F6' : '#132124'} d="M7 52 26.5 12 35 29.2 23.8 52Z" />
    <path fill="#00A7A0" d="M29.8 8H43l14 29.3-16.4-5.8Z" />
    <path fill="#B8E336" d="m38.8 35 16.8 6L61 52H46.7Z" />
    <path fill={tone === 'on-dark' ? '#132124' : '#F4F7F6'} d="m28.4 33.4 6.2 12.7L31.7 52h-8Z" />
  </svg>
);

export default AlfaBrandMark;
