import { useEffect, useState } from 'react';
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import { api, authEvents } from './lib/api';
import { ShellContext } from './lib/shell';
import { AppControls } from './components/AppControls';
import { Home } from './pages/Home';
import { Login } from './pages/Login';
import { Repo } from './pages/Repo';

function Shell({ onLogout, authDisabled }: { onLogout: () => void; authDisabled: boolean }) {
  const loc = useLocation();
  // The repo header carries the app controls itself, so the top bar would only waste height there.
  const isRepo = loc.pathname.startsWith('/repo/');
  return (
    <ShellContext.Provider value={{ onLogout, authDisabled }}>
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        {!isRepo && (
          <header className="topbar">
            <Link to="/" className="brand">
              <span className="brand-mark">{'</>'}</span> Codebase Questions
            </Link>
            <span className="grow" />
            <AppControls onLogout={onLogout} authDisabled={authDisabled} />
          </header>
        )}
        <main style={{ flex: 1, minHeight: 0, overflow: isRepo ? 'hidden' : 'auto' }}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/repo/:id" element={<Repo />} />
            <Route
              path="*"
              element={
                <div className="empty">
                  Not found. <Link to="/">Go home</Link>
                </div>
              }
            />
          </Routes>
        </main>
      </div>
    </ShellContext.Provider>
  );
}

export function App() {
  const [auth, setAuth] = useState<{ authenticated: boolean; authDisabled: boolean } | null>(null);
  const check = () =>
    api<{ authenticated: boolean; authDisabled: boolean }>('/auth/status').then(setAuth, () => setAuth({ authenticated: false, authDisabled: false }));
  useEffect(() => {
    check();
    const h = () => setAuth((a) => (a ? { ...a, authenticated: false } : a));
    authEvents.addEventListener('unauthorized', h);
    return () => authEvents.removeEventListener('unauthorized', h);
  }, []);
  if (!auth)
    return (
      <div className="empty">
        <span className="spinner" />
      </div>
    );
  if (!auth.authenticated) return <Login onDone={check} />;
  return (
    <BrowserRouter>
      <Shell onLogout={check} authDisabled={auth.authDisabled} />
    </BrowserRouter>
  );
}
