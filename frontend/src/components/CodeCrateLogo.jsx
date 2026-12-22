import React from 'react';

/**
 * Official CodeCrate logo: an isometric container crate with code brackets.
 */
export function CodeCrateLogo({ size = 22 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className="codecrate-logo"
    >
      {/* Top crate lid */}
      <path
        d="M16 3L28 9.5L16 16L4 9.5L16 3Z"
        fill="var(--accent)"
        fillOpacity="0.22"
        stroke="var(--accent)"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      {/* Left crate face */}
      <path
        d="M4 9.5L16 16V29L4 22.5V9.5Z"
        fill="var(--accent)"
        fillOpacity="0.12"
        stroke="var(--accent)"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      {/* Right crate face */}
      <path
        d="M28 9.5L16 16V29L28 22.5V9.5Z"
        fill="var(--accent)"
        fillOpacity="0.06"
        stroke="var(--accent)"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      {/* Crate diagonal brace + code chevron accent */}
      <path
        d="M10.5 7.5L21.5 13.5"
        stroke="var(--accent)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8.5 16.8L11.5 19.2L8.5 21.2"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M23.5 16.8L20.5 19.2L23.5 21.2"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
