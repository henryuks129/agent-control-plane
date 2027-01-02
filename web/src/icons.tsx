// Line icons from the app design (design-library/candidates/app-v3/app.js), unchanged paths.
const PATHS = {
    plus: 'M12 5v14M5 12h14', chev: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6', check: 'm5 12.5 4.5 4.5L19 7',
    review: 'M9 11.5l2.2 2.2L15.5 9.5M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
    agents: 'M7 4.5h3.5V8H7zM13.5 16h3.5v3.5h-3.5zM13.5 4.5H17V8h-3.5zM8.75 8v4.25a3 3 0 0 0 3 3h1.75M10.5 6.25h3',
    memory: 'M12 3.5 3.5 8l8.5 4.5L20.5 8zM3.5 12l8.5 4.5 8.5-4.5M3.5 16l8.5 4.5 8.5-4.5',
    library: 'M5 4h4v16H5zM10.5 4h4v16h-4zM16 5.2l3.4-.9 3 14.6-3.4.9z',
    bookmark: 'M7 4h10v16l-5-3.5L7 20z', settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
    folder: 'M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5V17a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 17z',
    branch: 'M7 4v11M7 15a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM17 4a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM17 9c0 4-10 2-10 6',
    mic: 'M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3',
    send: 'M12 19V5M6 11l6-6 6 6', clip: 'M15.5 7.5 9 14a2 2 0 0 0 2.8 2.8l7-7a4 4 0 0 0-5.6-5.6l-7 7a6 6 0 0 0 8.5 8.5L19 15',
    plan: 'M5 7h14M5 12h10M5 17h6', sun: 'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
    moon: 'M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z', menu: 'M4 7h16M4 12h16M4 17h16', close: 'M6 6l12 12M18 6 6 18',
    image: 'M4 5h16v14H4zM4 16l5-5 4 4 2.5-2.5L20 17M15.5 9.5h.01', globe: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM4 12h16M12 4c2.5 2.5 2.5 13.5 0 16M12 4c-2.5 2.5-2.5 13.5 0 16',
    swap: 'M7 7h11l-3-3M17 17H6l3 3', copy: 'M9 9h10v10H9zM5 15V5h10', alert: 'M12 8v5M12 16.5h.01M10.3 4.5 3.2 17a2 2 0 0 0 1.7 3h14.2a2 2 0 0 0 1.7-3L13.7 4.5a2 2 0 0 0-3.4 0z',
    search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM20 20l-4.5-4.5', panel: 'M4 5h16v14H4zM14.5 5v14', dots: 'M6 12h.01M12 12h.01M18 12h.01',
    edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
    stop: 'M7 7h10v10H7z', wifi: 'M4.5 9.5a11 11 0 0 1 15 0M7.5 12.8a6.5 6.5 0 0 1 9 0M12 17h.01M3 3l18 18', expand: 'M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6',
    back: 'm15 6-6 6 6 6', star: 'm12 4 2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4-3.9-3.8 5.4-.8z', file: 'M7 3.5h7l4 4V20.5H7zM14 3.5v4h4',
    refresh: 'M19 12a7 7 0 1 1-2-4.9M19 4.5V8h-3.5', lock: 'M7 11h10v9H7zM9 11V8a3 3 0 0 1 6 0v3', link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  } as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className = '' }: { name: IconName; className?: string }) {
  return <svg className={`icon ${className}`} viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}
