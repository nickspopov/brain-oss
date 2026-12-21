import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, ApiError } from '../api/client';
import { SESSION_KEY } from '../session';
import { tx } from '../i18n';

/** Where to return after login: only our own path (not an open redirect). */
export function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') && !next.startsWith('/login') ? next : '/';
}

export function LoginPage() {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.login(name.trim(), password);
      qc.clear();
      qc.setQueryData(SESSION_KEY, r.principal);
      const next = safeNext(params.get('next'));
      // The secret sender page is a separate bundle served by the server, not a route of this app.
      if (next.startsWith('/secrets/')) window.location.assign(next);
      else navigate(next, { replace: true });
    } catch (err) {
      setPassword('');
      if (err instanceof ApiError && err.code === 'rate_limited') setError(tx.login.rateLimited);
      else if (err instanceof ApiError && (err.code === 'unauthenticated' || err.code === 'invalid_input')) setError(tx.login.invalid);
      else setError(tx.login.unavailable);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas p-s4">
      <form onSubmit={submit} className="card flex w-full max-w-sm flex-col gap-s4 p-s5" aria-labelledby="login-title">
        <h1 id="login-title" className="brand" style={{ height: 'auto', padding: 0 }}>
          <span className="mark" aria-hidden="true" />
          Brain
        </h1>
        <div className="flex flex-col gap-s1">
          <label htmlFor="login-name" className="text-text-2" style={{ font: 'var(--t-head)' }}>
            {tx.login.name}
          </label>
          <input
            id="login-name"
            autoComplete="username"
            autoCapitalize="none"
            required
            maxLength={63}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="inp"
          />
        </div>
        <div className="flex flex-col gap-s1">
          <label htmlFor="login-password" className="text-text-2" style={{ font: 'var(--t-head)' }}>
            {tx.login.password}
          </label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={1024}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="inp"
          />
        </div>
        {error && (
          <p role="alert" className="text-err">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          className="btn primary lg w-full"
        >
          {busy ? tx.login.signingIn : tx.login.signIn}
        </button>
      </form>
    </main>
  );
}
