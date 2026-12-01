// The mark: an "M" drawn as a measured line (teal) meeting a gold pin, standing on a gold baseline: engineering + management. Inline so it can never fail to load.
export function Logo({ size = 40 }: { size?: number }) {
  return <svg viewBox="0 0 96 96" width={size} height={size} role="img" aria-label="Muhandes Manager" className="logo-mark">
  <defs>
    <linearGradient id="mm-b" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#235f96"/><stop offset="1" stopColor="#0c2847"/></linearGradient>
    <linearGradient id="mm-g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#f4c552"/><stop offset="1" stopColor="#d9981c"/></linearGradient>
    <linearGradient id="mm-t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#5fd6dc"/><stop offset="1" stopColor="#2fb3c2"/></linearGradient>
    <linearGradient id="mm-s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#fff" stopOpacity=".2"/><stop offset=".55" stopColor="#fff" stopOpacity="0"/></linearGradient>
  </defs>
  <rect width="96" height="96" rx="22" fill="url(#mm-b)"/>
  <rect x=".75" y=".75" width="94.5" height="94.5" rx="21.3" fill="none" stroke="#fff" strokeOpacity=".12" strokeWidth="1.5"/>
  <rect width="96" height="48" rx="22" fill="url(#mm-s)"/>
  <g fill="none" strokeWidth="7.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M27 67V22L48 53.5 69 22V67" stroke="#fff"/>
    <path d="M27 22L48 53.5" stroke="url(#mm-t)"/>
  </g>
  <circle cx="48" cy="57.2" r="5" fill="#0f3257" stroke="url(#mm-g)" strokeWidth="2.8"/>
  <rect x="23" y="74" width="50" height="4.4" rx="2.2" fill="url(#mm-g)"/>
  </svg>;
}
