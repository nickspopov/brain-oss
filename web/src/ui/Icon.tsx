// Stroke icons on a 16-px grid (mock-final/build.py ICONS). Decorative by default (aria-hidden); a button or link
// around the icon carries the name.
export const ICONS = {
  today: '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/>',
  library: '<path d="M3 2.5h7.5a2 2 0 0 1 2 2v9H5a2 2 0 0 1-2-2z"/><path d="M3 11.5a2 2 0 0 1 2-2h7.5"/>',
  people: '<circle cx="6" cy="5.5" r="2.5"/><path d="M1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4"/><path d="M10.5 3.3a2.3 2.3 0 0 1 0 4.4M12 9.8c1.6.4 2.5 1.7 2.5 3.4"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>',
  manage: '<path d="M2 4h5.5M11 4h3M2 8h1.5M7 8h7M2 12h6.5M12 12h2"/><circle cx="9.2" cy="4" r="1.6"/><circle cx="5.2" cy="8" r="1.6"/><circle cx="10.2" cy="12" r="1.6"/>',
  doc: '<path d="M4 1.5h5l3 3v10H4z"/><path d="M9 1.5v3h3"/>',
  mail: '<rect x="2" y="3.5" width="12" height="9" rx="1.5"/><path d="m2.5 4.5 5.5 4.5 5.5-4.5"/>',
  pencil: '<path d="m3 13 .6-2.8 7.3-7.3a1.2 1.2 0 0 1 1.7 0l.5.5a1.2 1.2 0 0 1 0 1.7L5.8 12.4z"/><path d="m9.8 4 2.2 2.2"/>',
  tray: '<path d="m2 9.5 2-6h8l2 6v3.5H2z"/><path d="M2 9.5h3.5l1 1.5h3l1-1.5H14"/>',
  clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.3 1.5"/>',
  right: '<path d="M6 3.5 10.5 8 6 12.5"/>',
  left: '<path d="M10 3.5 5.5 8 10 12.5"/>',
  down: '<path d="M3.5 6 8 10.5 12.5 6"/>',
  check: '<path d="m3 8.5 3.2 3.2L13 5"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  more: '<circle cx="3.5" cy="8" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="12.5" cy="8" r=".6"/>',
  folder: '<path d="M1.5 4a1 1 0 0 1 1-1h3.2l1.5 1.5h6.3a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/>',
  arrow: '<path d="M3 8h10M9 4l4 4-4 4"/>',
  reply: '<path d="M6.5 4 2.5 8l4 4"/><path d="M2.5 8H9a4.5 4.5 0 0 1 4.5 4.5"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
  flag: '<path d="M3.5 14V2.5M3.5 3h8l-1.8 2.8 1.8 2.7h-8"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  key: '<circle cx="5.5" cy="10.5" r="3"/><path d="m7.7 8.3 5.8-5.8M11 5l2 2"/>',
  pulse: '<path d="M1.5 8h3l2-5 3 10 2-5h3"/>',
  notebook: '<rect x="3.5" y="1.5" width="9.5" height="13" rx="1.2"/><path d="M6.2 1.5v13M1.8 5h2.5M1.8 8h2.5M1.8 11h2.5"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M3 10.5V3.5a1 1 0 0 1 1-1h6.5"/>',
  eye: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  archive: '<rect x="2" y="2.5" width="12" height="3.5" rx="1"/><path d="M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9h3"/>',
  chat: '<path d="M2.5 3.5h11v7.5H7l-3 2.5v-2.5H2.5z"/>',
  home: '<path d="M2.5 7.5 8 2.5l5.5 5v6h-3.5v-4H6v4H2.5z"/>',
  calendar: '<rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"/>',
  alert: '<circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.7M8 11v.2"/>',
  sun: '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5"/>',
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size, className = '' }: { name: IconName; size?: 'sm' | 'lg'; className?: string }) {
  return (
    <svg
      className={`i${size ? ` ${size}` : ''}${className ? ` ${className}` : ''}`}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}
