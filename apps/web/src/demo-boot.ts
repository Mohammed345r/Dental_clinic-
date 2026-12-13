/** Normal builds: no demo. `vite build --mode demo` swaps this file for demo.ts (see vite.config.ts). */
export const DEMO = false;
export type Screen = 'clinic' | 'admin' | 'patient' | 'lab';
export const demoScreens: { id: Screen; ar: string; en: string; icon: string; route: string }[] = [];
export function demoSession(_s: Screen) { return { token: null as string | null, branch: null as string | null, admin: null as string | null, ptoken: null as string | null }; }
export const demoRecordedOn = '';
export function demoBanner() {}
