/** Ingot mark: a single cast bar. */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <path d="M12 34 18 15h12l6 19Z" fill="#e2c48d" stroke="#e2c48d" strokeWidth="4" strokeLinejoin="round" />
      <path d="M19.5 22h9" stroke="#0c0c0e" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

/** The one place the product name lives in the UI. */
export const BRAND = 'Ingot';
