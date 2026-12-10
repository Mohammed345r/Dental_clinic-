/** HOLOOL icon set (packages/design-system/assets/Icons), inlined so it takes currentColor. */
const files = import.meta.glob('../../../packages/design-system/assets/Icons/*.svg', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const byName: Record<string, string> = {};
for (const [path, svg] of Object.entries(files)) byName[path.split('/').pop()!.replace('.svg', '')] = svg.replace(/<\?xml[^>]*>/, '');

// The set has no home, insurance, finance, plus, chevron, check, download, link, play, microphone, viewer-tool or user icon: drawn in the same stroke style (see the design-system README).
const extra: Record<string, string> = {
  home: '<svg viewBox="0 0 24 24"><path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1Z"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  chevron: '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  move: '<svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg>',
  ruler: '<svg viewBox="0 0 24 24"><path d="m3 16 13-13 5 5L8 21Z"/><path d="m7 12 2 2M10 9l2 2M13 6l2 2"/></svg>',
  arrow: '<svg viewBox="0 0 24 24"><path d="M5 19 19 5M10 5h9v9"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 6V4h14v2M12 4v16M9 20h6"/></svg>',
  target: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  insurance: '<svg viewBox="0 0 24 24"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6Z"/><path d="M12 9v6M9 12h6"/></svg>',
  finance: '<svg viewBox="0 0 24 24"><ellipse cx="9" cy="7" rx="5" ry="2.5"/><path d="M4 7v4c0 1.4 2.2 2.5 5 2.5s5-1.1 5-2.5V7"/><path d="M10 16.4c.9.4 2 .6 3.2.6 2.8 0 5-1.1 5-2.5v-4c0-1.4-2.2-2.5-5-2.5"/><path d="M4 11v4c0 1.4 2.2 2.5 5 2.5"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5Z"/></svg>',
  mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
  globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
};

export function Icon({ name, size = 'md', className = '' }: { name: string; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const raw = byName[name] ?? extra[name];
  if (!raw) return null;
  const svg = raw.replace('<svg', `<svg class="i ${size === 'md' ? '' : size}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"`)
    .replace(/ (width|height)="24"/g, '').replace(/ role="img"/, '').replace(/ aria-label="[^"]*"/, '');
  return <span className={`ico ${className}`} dangerouslySetInnerHTML={{ __html: svg }} />;
}

export const LogoMark = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" strokeLinecap="round" strokeLinejoin="round">
    <path d="M7 3c-2.5 0-4 2-4 5 0 4 2 5 3 8 .7 2 1 5 2.5 5 1.2 0 1.2-4 3.5-4s2.3 4 3.5 4c1.5 0 1.8-3 2.5-5 1-3 3-4 3-8 0-3-1.5-5-4-5-2 0-3 1-5 1S9 3 7 3Z" stroke="var(--primary)" strokeWidth="1.8" />
    <path d="M8.5 9.5q3.5 3 7 0" stroke="#93b4f7" strokeWidth="1.8" />
  </svg>
);
