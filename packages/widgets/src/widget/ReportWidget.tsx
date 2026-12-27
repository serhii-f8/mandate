// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useMemo, type ReactElement } from 'react';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { ReportView } from '../views/ReportView.js';
import { parseReportTrigger } from './adapters.js';
import type { WidgetApp } from './bridge.js';
import { PageLink, TextResult } from './TextResult.js';

/** The report widget (RPT-6): the answer of a report tool as the shared report view. It reads nothing itself. */
export function ReportWidget(props: { app: WidgetApp | null; trigger: CallToolResult | undefined; error?: Error }): ReactElement {
  const { app, trigger } = props;
  const shown = useMemo(() => (trigger === undefined ? undefined : parseReportTrigger(trigger)), [trigger]);
  if (props.error !== undefined) return <p role="alert">The widget could not connect to the host.</p>;
  if (shown === undefined) return <p>Waiting for data…</p>;
  if (shown.kind === 'text') return <TextResult app={app} text={shown.text} pageUrl={shown.pageUrl} />;
  return (
    <>
      <ReportView report={shown.model} />
      {shown.pageUrl === undefined ? null : <PageLink app={app} url={shown.pageUrl} />}
    </>
  );
}
