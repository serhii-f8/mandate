// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { useCallback, useEffect, useMemo, useState, type ReactElement, type SyntheticEvent } from 'react';
import { ReportView, type ReportDownload, type ReportViewModel } from '@mandate/widgets';
import { createApi, NotFound, toLogin, Unauthenticated, type ReportDescription, type ReportOutcome } from '../api.js';
import { reportPath } from '../routes.js';

type Field = { name: string; label: string; required: boolean } & ({ kind: 'text' | 'number' | 'boolean' | 'json' } | { kind: 'choice'; options: string[] });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The form fields of an input schema: text, a choice, a number, a checkbox; anything else is typed as JSON. */
export function fieldsOf(schema: Record<string, unknown>): Field[] {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []);
  return Object.entries(properties).map(([name, raw]): Field => {
    const property = isRecord(raw) ? raw : {};
    const title = typeof property.title === 'string' && property.title !== '' ? property.title : name;
    const base = { name, required: required.has(name) };
    const choices = Array.isArray(property.enum) ? property.enum : undefined;
    if (property.type === 'string' && choices?.every((c): c is string => typeof c === 'string') === true) return { ...base, kind: 'choice', options: choices, label: title };
    if (property.type === 'string') return { ...base, kind: 'text', label: title };
    if (property.type === 'integer' || property.type === 'number') return { ...base, kind: 'number', label: title };
    if (property.type === 'boolean') return { ...base, kind: 'boolean', label: title };
    return { ...base, kind: 'json', label: `${title} (JSON)` };
  });
}

/** The input a form holds: an empty optional field is left out. A field that cannot be read names itself. */
function inputOf(fields: readonly Field[], values: Readonly<Record<string, string | boolean>>): { ok: true; input: Record<string, unknown> } | { ok: false; message: string } {
  const input: Record<string, unknown> = {};
  for (const field of fields) {
    const value = values[field.name];
    if (field.kind === 'boolean') {
      if (value === true || field.required) input[field.name] = value === true;
      continue;
    }
    const text = typeof value === 'string' ? value.trim() : '';
    if (text === '') continue;
    if (field.kind === 'number') {
      const number = Number(text);
      if (!Number.isFinite(number)) return { ok: false, message: `${field.name} is not a number.` };
      input[field.name] = number;
    } else if (field.kind === 'json') {
      try {
        input[field.name] = JSON.parse(text) as unknown;
      } catch {
        return { ok: false, message: `${field.name} is not valid JSON.` };
      }
    } else input[field.name] = text;
  }
  return { ok: true, input };
}

/** Hands a file to the browser to save under `name`. */
function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

const NO_FILE = 'The file could not be made now. Try again later.';

/** RPT-5: why a report was not computed, in words. Codes only: the api sends no upstream text. */
function refusalText(outcome: Extract<ReportOutcome, { ok: false }>, unavailable = 'The report could not be computed now. Try again later.'): string {
  const where = outcome.source === undefined ? '' : ` (${outcome.source}${outcome.detail === undefined ? '' : `: ${outcome.detail}`})`;
  switch (outcome.error) {
    case 'policy_denied':
      return `Policy does not allow you to read what this report needs${where}. Nothing is shown.`;
    case 'read_failed':
      return `The report could not read from the upstream system${where}. Nothing is shown.`;
    case 'invalid_input':
    case 'invalid_body':
      return 'The input is not valid for this report.';
    case 'rate_limited':
      return outcome.retryAfterSeconds === undefined ? 'Too many requests. Try again later.' : `Too many requests. Try again in ${String(outcome.retryAfterSeconds)} seconds.`;
    default:
      return unavailable;
  }
}

type Loaded = { kind: 'loading' } | { kind: 'error' } | { kind: 'not_found' } | { kind: 'ready'; report: ReportDescription; csrfToken: string };
/** `input`: what the report on the page was computed with; a download is of that, not of what the form holds now. */
type Shown = { kind: 'none' } | { kind: 'computing' } | { kind: 'report'; model: ReportViewModel; input: Record<string, unknown> } | { kind: 'refused'; message: string };

/**
 * Container of `/app/reports/:id` (UI-9): a form for the report's input and the computed report.
 * The input is posted, never put in the address (SEC-3). The page shows what the api computed and
 * decides nothing; a refusal shows a sentence and no part of a report. A table can be downloaded
 * as CSV (RPT-8): the api computes it again and sends every row; `save` hands the file over.
 */
export function ReportPage({ id, save = saveFile }: { id: string; save?: (blob: Blob, name: string) => void }): ReactElement {
  const api = useMemo(() => createApi(), []);
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [shown, setShown] = useState<Shown>({ kind: 'none' });
  const [download, setDownload] = useState<ReportDownload | undefined>(undefined);

  const compute = useCallback(
    (csrfToken: string, input: Record<string, unknown>): void => {
      setShown({ kind: 'computing' });
      setDownload(undefined);
      api.reportResult(csrfToken, id, input).then(
        (outcome) => {
          setShown(outcome.ok ? { kind: 'report', model: outcome.report, input } : { kind: 'refused', message: refusalText(outcome) });
        },
        (error: unknown) => {
          if (error instanceof Unauthenticated) void toLogin(reportPath(id), false);
          else setShown({ kind: 'refused', message: 'The report could not be computed now. Try again later.' });
        },
      );
    },
    [api, id],
  );

  useEffect(() => {
    let live = true;
    Promise.all([api.report(id), api.session()]).then(
      ([report, session]) => {
        if (!live) return;
        setLoaded({ kind: 'ready', report, csrfToken: session.csrfToken });
        // A report that takes no input has nothing to ask for.
        if (fieldsOf(report.inputSchema).length === 0) compute(session.csrfToken, {});
      },
      (error: unknown) => {
        if (error instanceof Unauthenticated) void toLogin(reportPath(id), false);
        else if (live) setLoaded(error instanceof NotFound ? { kind: 'not_found' } : { kind: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, id, compute]);

  if (loaded.kind === 'loading') return <p>Loading…</p>;
  if (loaded.kind === 'not_found') return <p>Report not found.</p>;
  if (loaded.kind === 'error') return <p role="alert">The page could not be loaded.</p>;
  const { report, csrfToken } = loaded;
  const fields = fieldsOf(report.inputSchema);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    const read = inputOf(fields, values);
    if (read.ok) compute(csrfToken, read.input);
    else setShown({ kind: 'refused', message: read.message });
  };
  const fetchFile = (input: Record<string, unknown>, block: number): void => {
    setDownload({ block, state: 'busy' });
    api.reportExport(csrfToken, id, input, block).then(
      (outcome) => {
        if (!outcome.ok) {
          setDownload({ block, state: 'failed', message: refusalText(outcome, NO_FILE) });
          return;
        }
        save(outcome.blob, outcome.name);
        setDownload(outcome.complete ? undefined : { block, state: 'partial', message: 'The file holds the first records only: its last line says how many were read.' });
      },
      (error: unknown) => {
        if (error instanceof Unauthenticated) void toLogin(reportPath(id), false);
        else setDownload({ block, state: 'failed', message: NO_FILE });
      },
    );
  };
  const set = (name: string, value: string | boolean): void => {
    setValues((old) => ({ ...old, [name]: value }));
  };

  return (
    <>
      <h1>{report.title}</h1>
      {report.description === undefined ? null : <p>{report.description}</p>}
      {fields.length === 0 ? null : (
        <form className="report-form" onSubmit={submit}>
          {fields.map((field) => {
            const label = field.required ? `${field.label} (required)` : field.label;
            const value = values[field.name];
            const text = typeof value === 'string' ? value : '';
            const change = (event: { target: { value: string } }): void => {
              set(field.name, event.target.value);
            };
            return (
              <label key={field.name}>
                <span>{label}</span>
                {field.kind === 'choice' ? (
                  <select aria-label={label} value={text} onChange={change}>
                    <option value="" />
                    {field.options.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                ) : field.kind === 'boolean' ? (
                  <input
                    type="checkbox"
                    aria-label={label}
                    checked={value === true}
                    onChange={(event) => {
                      set(field.name, event.target.checked);
                    }}
                  />
                ) : field.kind === 'json' ? (
                  <textarea aria-label={label} value={text} onChange={change} />
                ) : (
                  <input type={field.kind === 'number' ? 'number' : 'text'} aria-label={label} value={text} required={field.required} onChange={change} />
                )}
              </label>
            );
          })}
          <button type="submit" disabled={shown.kind === 'computing'}>
            Show
          </button>
        </form>
      )}
      {shown.kind === 'computing' ? <p>Computing…</p> : null}
      {shown.kind === 'refused' ? <p role="alert">{shown.message}</p> : null}
      {shown.kind === 'report' ? (
        <ReportView
          report={shown.model}
          onDownload={(block) => {
            fetchFile(shown.input, block);
          }}
          {...(download === undefined ? {} : { download })}
        />
      ) : null}
    </>
  );
}
