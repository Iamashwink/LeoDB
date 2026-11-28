import { useEffect, useState } from 'react';
import {
  fetchCurrentDeveloper,
  loginDeveloper,
  logoutDeveloper,
  registerDeveloper,
} from './api.js';

function AuthView({ initialError = '', onAuthenticated }) {
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(initialError);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setSubmitting(true);

    try {
      const data =
        mode === 'register'
          ? await registerDeveloper({ name, email, password })
          : await loginDeveloper({ email, password });
      onAuthenticated(data.developer);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4">
      <div className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 p-8 shadow-2xl">
        <div className="mb-6">
          <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-400">
            LeoDB Control Plane
          </div>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-white">
            {mode === 'login' ? 'Developer Sign In' : 'Create Developer Account'}
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Manage dedicated PostgreSQL Projects, schemas, and access rules.
          </p>
        </div>

        <div className="mb-6 grid grid-cols-2 rounded-lg bg-slate-950 p-1 text-sm">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError('');
            }}
            className={`rounded-md py-2 font-medium transition ${
              mode === 'login'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError('');
            }}
            className={`rounded-md py-2 font-medium transition ${
              mode === 'register'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Register
          </button>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'register' && (
            <div>
              <label className="block text-sm font-medium text-slate-300">
                Name
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ada Lovelace"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-slate-300">
              Email
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="developer@example.com"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-300">
              Password
            </label>
            <input
              type="password"
              required
              minLength={mode === 'register' ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-60"
          >
            {submitting
              ? 'Working...'
              : mode === 'login'
                ? 'Sign In'
                : 'Create Account'}
          </button>
        </form>
      </div>
    </div>
  );
}

function PortalShell({ developer, error, onSignOut }) {
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/70">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="text-lg font-bold tracking-tight text-white">
              LeoDB
            </span>
            <span className="rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
              Management Portal
            </span>
          </div>
          <div className="flex items-center gap-4">
            <span className="text-sm text-slate-300">{developer.email}</span>
            <button
              type="button"
              onClick={onSignOut}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
            >
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-6 px-6 py-8">
        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
            {error}
          </div>
        )}
        <section className="rounded-xl border border-slate-800 bg-slate-900 p-6">
          <h2 className="text-base font-semibold text-white">
            Developer Profile
          </h2>
          <dl className="mt-4 grid gap-4 sm:grid-cols-3">
            <div>
              <dt className="text-xs uppercase tracking-wider text-slate-400">
                Name
              </dt>
              <dd className="mt-1 text-sm font-medium text-slate-100">
                {developer.name}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-slate-400">
                Email
              </dt>
              <dd className="mt-1 text-sm font-medium text-slate-100">
                {developer.email}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-slate-400">
                Developer ID
              </dt>
              <dd className="mt-1 font-mono text-xs text-slate-300">
                {developer.id}
              </dd>
            </div>
          </dl>
        </section>

        <section className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-8 text-center">
          <h3 className="text-sm font-semibold text-slate-200">Projects</h3>
          <p className="mt-1 text-sm text-slate-400">
            Dedicated Project Database provisioning arrives in the next milestone.
          </p>
        </section>
      </main>
    </div>
  );
}

export default function App() {
  const [developer, setDeveloper] = useState(null);
  const [loading, setLoading] = useState(true);
  const [portalError, setPortalError] = useState('');

  useEffect(() => {
    fetchCurrentDeveloper()
      .then((data) => setDeveloper(data.developer))
      .catch((err) => {
        setDeveloper(null);
        if (err.status && err.status !== 401) {
          setPortalError(err.message);
        }
      })
      .finally(() => setLoading(false));
  }, []);

  async function handleSignOut() {
    setPortalError('');
    try {
      await logoutDeveloper();
      setDeveloper(null);
    } catch (err) {
      setPortalError(err.message);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-400">
        Loading LeoDB portal...
      </div>
    );
  }

  if (!developer) {
    return (
      <AuthView
        initialError={portalError}
        onAuthenticated={setDeveloper}
      />
    );
  }

  return (
    <PortalShell
      developer={developer}
      error={portalError}
      onSignOut={handleSignOut}
    />
  );
}
