// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import type { ReactElement } from 'react';
import { Notice } from '../components/Notice.js';

export type ReportBlockModel =
  /** `counted`: on an average, the records it is over (RPT-3). */
  | { kind: 'stat'; title: string; value: number; complete: boolean; skipped?: number | undefined; counted?: number | undefined; read?: number | undefined }
  | { kind: 'bars'; title: string; bars: readonly { label: string; value: number }[]; other?: number | undefined; complete: boolean; read?: number | undefined }
  | { kind: 'table'; title: string; columns: readonly string[]; rows: readonly (readonly string[])[]; total: number; shown: number; complete: boolean; read?: number | undefined };

export interface ReportViewModel {
  id: string;
  title: string;
  complete: boolean;
  blocks: readonly ReportBlockModel[];
}

const number = (value: number): string => value.toLocaleString('en');
const records = (count: number): string => `${number(count)} ${count === 1 ? 'record' : 'records'}`;

/** RPT-8: the download of one table, as its host has it: under way, or ended with something to say. */
export type ReportDownload = { block: number; state: 'busy' } | { block: number; state: 'failed' | 'partial'; message: string };

/** RPT-3: what an average is over. One over no record is no number, and is not shown as a zero. */
function averageNote(counted: number, skipped: number | undefined): string {
  const total = counted + (skipped ?? 0);
  if (counted === 0) return total === 0 ? 'No records to average.' : `None of ${records(total)} has a number to average.`;
  if (skipped === undefined) return `Average over ${records(counted)}.`;
  return `Average over ${number(counted)} of ${records(total)}; ${number(skipped)} without a number ${skipped === 1 ? 'was' : 'were'} left out.`;
}

interface BlockProps {
  block: ReportBlockModel;
  index: number;
  onDownload?: ((block: number) => void) | undefined;
  download?: ReportDownload | undefined;
}

function Block({ block, index, onDownload, download }: BlockProps): ReactElement {
  const heading = `report-block-${String(index)}`;
  // RPT-4: with the number of records read, where the answer carries it.
  const partial = block.complete ? null : <p className="report-note">{block.read === undefined ? 'First records only.' : `First ${number(block.read)} records only.`}</p>;
  let body: ReactElement;
  if (block.kind === 'stat' && block.counted !== undefined) {
    body = (
      <>
        <p className="report-stat">{block.counted === 0 ? 'No number' : number(block.value)}</p>
        <p className="report-note">{averageNote(block.counted, block.skipped)}</p>
      </>
    );
  } else if (block.kind === 'stat') {
    body = (
      <>
        <p className="report-stat">{number(block.value)}</p>
        {block.skipped === undefined ? null : <p className="report-note">{`${number(block.skipped)} records without a number were left out.`}</p>}
      </>
    );
  } else if (block.kind === 'bars') {
    const max = Math.max(1, ...block.bars.map((bar) => bar.value));
    body =
      block.bars.length === 0 ? (
        <p>No records.</p>
      ) : (
        <>
          <ul className="report-bars">
            {block.bars.map((bar, i) => (
              // Labels are upstream text: the index keeps two equal labels apart.
              <li key={i}>
                <span className="report-bar-label">{bar.label}</span>
                <meter min={0} max={max} value={bar.value} aria-label={bar.label} />
                <span className="report-bar-value">{number(bar.value)}</span>
              </li>
            ))}
          </ul>
          {block.other === undefined ? null : <p className="report-note">{`Other values: ${number(block.other)}`}</p>}
        </>
      );
  } else {
    body =
      block.rows.length === 0 ? (
        <p>No records.</p>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                {block.columns.map((column, i) => (
                  <th key={i} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {block.shown === block.total ? null : <p className="report-note">{`Showing ${number(block.shown)} of ${number(block.total)} rows.`}</p>}
          {onDownload === undefined ? null : (
            <p className="report-download">
              <button
                type="button"
                disabled={download?.block === index && download.state === 'busy'}
                onClick={() => {
                  onDownload(index);
                }}
              >
                Download CSV
              </button>
            </p>
          )}
          {download?.block === index && download.state !== 'busy' ? <p role="alert">{download.message}</p> : null}
        </>
      );
  }
  return (
    <section className={`report-block report-${block.kind}`} aria-labelledby={heading}>
      <h3 id={heading}>{block.title}</h3>
      {body}
      {partial}
    </section>
  );
}

interface Group {
  stats: boolean;
  /** The position of the group's first block in the report. */
  first: number;
  blocks: ReportBlockModel[];
}

/** Numbers that follow each other form one row; every other block stands alone. The order is kept. */
function groups(blocks: readonly ReportBlockModel[]): Group[] {
  const out: Group[] = [];
  blocks.forEach((block, index) => {
    const last = out[out.length - 1];
    if (block.kind === 'stat' && last?.stats === true) last.blocks.push(block);
    else out.push({ stats: block.kind === 'stat', first: index, blocks: [block] });
  });
  return out;
}

/**
 * A computed report (UI-9, RPT-6): numbers, bars and tables, in the widget and on the page. It
 * shows what the server computed and decides nothing. Every value is text (SEC-5). A host that can
 * fetch a file gives `onDownload` (RPT-8): the page does, a widget has no network and does not.
 */
export function ReportView({ report, onDownload, download }: { report: ReportViewModel; onDownload?: (block: number) => void; download?: ReportDownload }): ReactElement {
  const blockOf = (block: ReportBlockModel, index: number): ReactElement => <Block key={index} block={block} index={index} onDownload={onDownload} download={download} />;
  return (
    <section className="view report">
      <h2>{report.title}</h2>
      {report.complete ? null : <Notice kind="info">Incomplete: at least one part is computed over the first records only.</Notice>}
      {groups(report.blocks).map((group) =>
        group.stats ? (
          <div key={group.first} className="report-stats">
            {group.blocks.map((block, i) => blockOf(block, group.first + i))}
          </div>
        ) : (
          group.blocks.map((block, i) => blockOf(block, group.first + i))
        ),
      )}
    </section>
  );
}
