import { createContext, useContext } from 'react';

/**
 * App-level state that the repo header needs.
 *
 * On repo pages the top bar is hidden to save vertical space, so the repo header
 * renders the app controls (theme, account menu) itself and gets what it needs from here.
 */
export type ShellValue = { onLogout: () => void; authDisabled: boolean };

export const ShellContext = createContext<ShellValue>({ onLogout: () => {}, authDisabled: true });

export const useShell = () => useContext(ShellContext);
