// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { StrictMode, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ApprovalsPage } from './pages/ApprovalsPage.js';
import { AuditPage } from './pages/AuditPage.js';
import { ChangeSetPage } from './pages/ChangeSetPage.js';
import { FilesPage } from './pages/FilesPage.js';
import { CredentialsPage } from './pages/CredentialsPage.js';
import { IndexPage } from './pages/IndexPage.js';
import { ProcessesPage } from './pages/ProcessesPage.js';
import { ProcessRunPage } from './pages/ProcessRunPage.js';
import { ReportPage } from './pages/ReportPage.js';
import { ReportsPage } from './pages/ReportsPage.js';
import { Masthead } from './Masthead.js';
import { route, type Route } from './routes.js';
import '@fontsource-variable/public-sans/wght.css';
import '@mandate/widgets/styles.css';
import './styles.css';

// The api serves index.html for every path under /app/; the path picks the page (UI-2, no router library).
function Page({ r }: { r: Route }): ReactElement {
  switch (r.kind) {
    case 'index':
      return <IndexPage />;
    case 'credentials':
      return (
        <>
          <h1>Credentials</h1>
          <CredentialsPage />
        </>
      );
    case 'approvals':
      return <ApprovalsPage />;
    case 'audit':
      return <AuditPage />;
    case 'files':
      return <FilesPage />;
    case 'changeset':
      return <ChangeSetPage id={r.id} />;
    case 'processes':
      return <ProcessesPage />;
    case 'process':
      return <ProcessRunPage id={r.id} />;
    case 'reports':
      return <ReportsPage />;
    case 'report':
      return <ReportPage id={r.id} />;
    case 'not_found':
      return (
        <>
          <h1>Page not found</h1>
          <p>
            This address is not a page. <a href="/app/">Go to the start page</a>.
          </p>
        </>
      );
  }
}

/** The frame of every page (UI-10), then the page itself (UI-2). */
function Shell(): ReactElement {
  const r = route(window.location.pathname);
  return (
    <>
      <Masthead current={r.kind} />
      <div className={`page page-${r.kind}`}>
        <Page r={r} />
      </div>
    </>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('missing #root');
createRoot(root).render(
  <StrictMode>
    <Shell />
  </StrictMode>,
);
