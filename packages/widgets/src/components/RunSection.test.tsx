// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RunSection } from './RunSection.js';

afterEach(cleanup);

const run = { title: 'Close a release', step: 'rename', position: 2, of: 3 };

describe('APR-5 UI-8 the run section of a change-set', () => {
  it('APR-5 names the step, its place and the process', () => {
    render(<RunSection run={run} />);
    expect(screen.getByRole('region', { name: 'Process run' }).textContent).toBe('Step 2 of 3 (rename) of process "Close a release"');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('UI-8 links to the run page only when the model carries the link', () => {
    render(<RunSection run={{ ...run, href: '/app/processes/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b' }} />);
    expect(screen.getByRole('link', { name: 'Open the run' }).getAttribute('href')).toBe('/app/processes/3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b');
  });

  it('SEC-5 a title is text, never markup', () => {
    const { container } = render(<RunSection run={{ ...run, title: '<img src=x onerror=alert(1)>' }} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('PRC-7 says that the change-set will not be executed when its run has ended', () => {
    render(<RunSection run={{ ...run, ended: true }} />);
    expect(screen.getByText('The process run this change-set belongs to has ended, so it will not be executed. Cancel it, or start the process again.')).toBeDefined();
  });

  it('APR-5 nothing is rendered for a change-set outside a run', () => {
    const { container } = render(<RunSection run={undefined} />);
    expect(container.childElementCount).toBe(0);
  });
});
