// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { createApi, type Session } from './api.js';
import type { Route } from './routes.js';

const PAGES: readonly { href: string; label: string; kinds: readonly Route['kind'][] }[] = [
  { href: '/app/approvals', label: 'Approvals', kinds: ['approvals'] },
  { href: '/app/reports', label: 'Reports', kinds: ['reports', 'report'] },
  { href: '/app/credentials', label: 'Credentials', kinds: ['credentials'] },
];

/**
 * The frame of every trusted page (UI-10): the product name back to `/app`, the pages, and who is
 * signed in. The audit link is offered only to a session that may view the log; the api enforces
 * it regardless (SEC-1). Without a session it names nobody: the page below starts the login.
 */
export function Masthead({ current }: { current: Route['kind'] }): ReactElement {
  const api = useMemo(() => createApi(), []);
  const [session, setSession] = useState<Session | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api.session().then(
      (s) => {
        if (live) setSession(s);
      },
      // No session, or the api did not answer: the frame stays as it is.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api]);

  const pages = session?.viewAudit === true ? [...PAGES, { href: '/app/audit', label: 'Audit', kinds: ['audit'] as const }] : PAGES;
  return (
    <header className="masthead">
      <a className="brand" href="/app/">
        Mandate
      </a>
      <nav aria-label="Pages">
        {pages.map((page) => (
          <a key={page.href} href={page.href} {...(page.kinds.includes(current) ? { 'aria-current': 'page' as const } : {})}>
            {page.label}
          </a>
        ))}
      </nav>
      {session === undefined ? null : (
        <p className="who" aria-label="Signed in as">
          {session.username ?? session.subject}
        </p>
      )}
    </header>
  );
}
