// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { extract } from '../doc-test/extract.mjs';
import { PAGES, SECTIONS } from '../doc-test/run.mjs';
import { collectVersions, lower, type Versions } from '../versioning/release-version-lib.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

function guidePages(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, dir))) {
    const rel = `${dir}/${e}`;
    if (statSync(join(root, rel)).isDirectory()) out.push(...guidePages(rel));
    else if (e.endsWith('.md')) out.push(rel);
  }
  return out;
}

/** Public documents that exist now; later tasks add README.md and CHANGELOG.md. */
function publicDocs(): string[] {
  const fixed = ['README.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'examples/README.md'];
  return [...fixed.filter((f) => existsSync(join(root, f))), ...guidePages('docs/guide')];
}

function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function headings(md: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence ? /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line) : null;
    if (m?.[1]) out.push(slug(m[1].replace(/[`*]/g, '')));
  }
  return out;
}

interface Link {
  target: string;
  heading: string;
}

/** Relative links outside code fences, with the nearest preceding heading. */
function links(md: string): Link[] {
  const out: Link[] = [];
  let fence = false;
  let heading = '';
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const h = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (h?.[1]) heading = h[1];
    for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const t = m[1] ?? '';
      if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('//')) continue;
      out.push({ target: t, heading });
    }
  }
  return out;
}

describe('NFR-9 public docs', () => {
  const docs = publicDocs();

  it('NFR-9 public docs exist for the lint to cover', () => {
    expect(docs).toContain('docs/guide/README.md');
    expect(docs).toContain('CONTRIBUTING.md');
  });

  it('NFR-9 every relative link resolves to a file or directory, and #anchor to a heading', () => {
    const bad: string[] = [];
    for (const doc of docs) {
      for (const { target } of links(read(doc))) {
        const [path, anchor] = target.split('#') as [string, string | undefined];
        const file = path === '' ? join(root, doc) : resolve(root, dirname(doc), decodeURIComponent(path));
        if (!existsSync(file)) {
          bad.push(`${doc}: ${target} (missing)`);
          continue;
        }
        if (anchor && statSync(file).isFile() && file.endsWith('.md')) {
          if (!headings(readFileSync(file, 'utf8')).includes(anchor.toLowerCase())) bad.push(`${doc}: ${target} (no heading)`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('NFR-9 no public doc links into .superpowers/', () => {
    const bad = docs.filter((d) => read(d).includes('.superpowers/'));
    expect(bad).toEqual([]);
  });

  it('NFR-9 guide links into docs/ outside docs/guide/ sit under a Background heading', () => {
    const bad: string[] = [];
    for (const doc of docs.filter((d) => d === 'README.md' || d.startsWith('docs/guide/'))) {
      for (const { target, heading } of links(read(doc))) {
        const path = target.split('#')[0] ?? '';
        if (path === '') continue;
        const rel = relative(root, resolve(root, dirname(doc), path));
        const intoDocs = rel.startsWith('docs/') && !rel.startsWith('docs/guide/');
        if (intoDocs && !/^Background\b/i.test(heading)) bad.push(`${doc}: ${target} under "${heading}"`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('NFR-9 every page listed in docs/guide/README.md exists', () => {
    const listed = links(read('docs/guide/README.md')).map((l) => l.target.split('#')[0] ?? '');
    expect(listed.length).toBeGreaterThanOrEqual(13);
    for (const p of listed) expect(existsSync(join(root, 'docs/guide', p)), p).toBe(true);
  });

  it('NFR-9 every guide page is listed in docs/guide/README.md', () => {
    const listed = new Set(links(read('docs/guide/README.md')).map((l) => l.target.split('#')[0]));
    const pages = readdirSync(join(root, 'docs/guide')).filter((f) => f.endsWith('.md') && f !== 'README.md');
    expect(pages.filter((p) => !listed.has(p))).toEqual([]);
  });

  // R8: env names are unquoted object keys in runtime-env.ts.
  it('NFR-9 configuration.md mentions every top-level schema key and every runtime-env name', () => {
    const page = read('docs/guide/configuration.md');
    const schema = JSON.parse(read('packages/config/schema/mandate-config.v1.json')) as { properties: Record<string, unknown> };
    const keys = Object.keys(schema.properties);
    expect(keys.length).toBeGreaterThanOrEqual(12);
    const envSource = read('packages/config/src/runtime-env.ts');
    const names = [...new Set([...envSource.matchAll(/^\s+((?:MANDATE|API|OIDC|TEMPORAL|DATABASE|LOG|OTEL)_[A-Z0-9_]+):/gm)].map((m) => m[1] ?? ''))];
    expect(names.length).toBeGreaterThanOrEqual(30);
    const missing = [...keys.map((k) => `\`${k}\``), ...names.map((n) => `\`${n}\``)].filter((t) => !page.includes(t));
    expect(missing).toEqual([]);
  });

  // R9: the acceptance script maps runner sections to checks in SECTION_CHECKS=( section:check ... ).
  it('NFR-9 every doc-test section named by phase-10.sh exists', () => {
    const script = read('scripts/acceptance/phase-10.sh');
    const body = /^SECTION_CHECKS=\(\n([\s\S]*?)^\)$/m.exec(script)?.[1] ?? '';
    const map = [...body.matchAll(/^\s+([a-z]+):(docs-[a-z-]+)\s*$/gm)].map((m) => ({ section: m[1] ?? '', check: m[2] ?? '' }));
    expect(map.map((e) => e.section)).toEqual([...SECTIONS]);
    const blocks = extract(
      PAGES.map((p) => ({ path: `docs/guide/${p}`, text: read(`docs/guide/${p}`) })),
      SECTIONS,
    );
    const empty = map.filter((e) => (blocks.get(e.section) ?? []).length === 0).map((e) => e.section);
    expect(empty).toEqual([]);
  });

  // A reader of the rendered page never sees an HTML comment: a command the walkthrough needs must be a
  // visible code block (newcomer walkthrough, 2026-11-21).
  it('NFR-9 every doc-test command of the guide is visible: no hidden doc-test-alt block', () => {
    const blocks = extract(
      PAGES.map((p) => ({ path: `docs/guide/${p}`, text: read(`docs/guide/${p}`) })),
      SECTIONS,
    );
    const hidden = [...blocks.values()].flat().filter((b) => b.alt).map((b) => `${b.path}#${String(b.index)}`);
    expect(hidden).toEqual([]);
  });
});

const fences = (md: string): string[] => [...md.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => (m[1] ?? '').trimEnd());

/** The first release that has the demo; its guides were written before its tag. */
const FIRST_WITH_DEMO = '1.7.0';
/**
 * The version the guides clone: the last released one, so that its tag exists. The version of the
 * packages is raised at the start of a release's work, long before its tag.
 */
const versionToClone = ({ changelog: { released } }: Versions): string => (lower(released, FIRST_WITH_DEMO) ? FIRST_WITH_DEMO : released);

describe('NFR-9 the quick start', () => {
  const clone = `git clone --branch v${versionToClone(collectVersions(root))} https://github.com/serhii-f8/mandate.git`;
  const up = 'docker compose -p mandate-demo -f compose.yaml -f compose.demo.yaml up -d --wait';
  const quickstart = (): string => read('docs/guide/quickstart.md');

  it('NFR-9 the clone line names the last released version, and none before the first with the demo', () => {
    const cases = [
      { expected: '1.7.0', released: '1.6.0', clones: '1.7.0' },
      { expected: '1.8.0', released: '1.7.0', clones: '1.7.0' },
      { expected: '1.8.0', released: '1.8.0', clones: '1.8.0' },
      // Compared as numbers.
      { expected: '1.10.0', released: '1.10.0', clones: '1.10.0' },
    ];
    for (const { expected, released, clones } of cases) {
      const versions: Versions = { expected, places: [], changelog: { released, unreleased: released !== expected } };
      expect(versionToClone(versions), `package ${expected}, released ${released}`).toBe(clones);
    }
  });

  it("NFR-9 the README's quick start is the demo's one command from a release tag and links the quick start first", () => {
    const section = /^## Quickstart\n([\s\S]*?)^## /m.exec(read('README.md'))?.[1] ?? '';
    expect(fences(section)).toEqual([`${clone}\ncd mandate\n${up}`]);
    expect(links(section)[0]?.target).toBe('docs/guide/quickstart.md');
    // The page starts with the same three lines.
    expect(fences(quickstart())[0]).toBe(`${clone}\ncd mandate\n${up}`);
    expect(links(read('docs/guide/README.md'))[0]?.target).toBe('quickstart.md');
    // The reference clones the same release.
    expect(fences(read('docs/guide/installation.md'))[0]).toBe(`${clone}\ncd mandate`);
  });

  it('NFR-9 the quick start names the variable of every published port of both Compose files', () => {
    const services = ['deploy/docker-compose.yml', 'compose.demo.yaml'].flatMap((path) =>
      Object.values((parse(read(path), { merge: true }) as { services: Record<string, { ports?: string[]; profiles?: string[] }> }).services),
    );
    // A service with a profile is not started by the quick start.
    const ports = services.filter((s) => s.profiles === undefined).flatMap((s) => s.ports ?? []);
    const published = ports.map((port) => /^127\.0\.0\.1:\$\{(MANDATE_[A-Z]+_PORT):-(\d+)\}:\d+$/.exec(port)?.slice(1) ?? [port]);
    expect(published).toHaveLength(6);
    for (const [variable = '', port = ''] of published) expect(quickstart(), variable).toMatch(new RegExp(`^\\| ${port} \\|.*\`${variable}\``, 'm'));
  });

  it("NFR-9 the quick start's Claude Code command names the pre-registered client and the callback port the realm allows", () => {
    const realm = JSON.parse(read('deploy/keycloak/realm-mandate.json')) as { clients: { clientId: string; publicClient: boolean; redirectUris: string[] }[] };
    const command = /^claude mcp add .*$/m.exec(quickstart())?.[0] ?? '';
    const client = realm.clients.find((c) => c.clientId === /--client-id (\S+)/.exec(command)?.[1]);
    expect(client?.clientId).toBe('mandate-mcp');
    // A public client: the command asks for no secret.
    expect(client?.publicClient).toBe(true);
    expect(command).not.toContain('--client-secret');
    expect(client?.redirectUris).toContain(`http://localhost:${/--callback-port (\d+)/.exec(command)?.[1] ?? 'none'}/callback`);
    expect(command).toMatch(/ http:\/\/localhost:8400\/mcp$/);
  });

  it('NFR-9 installation.md keeps the doc-test block install', () => {
    const blocks = extract([{ path: 'docs/guide/installation.md', text: read('docs/guide/installation.md') }], ['install']);
    expect((blocks.get('install') ?? []).length).toBe(2);
    expect(read('docs/guide/installation.md')).toContain('(quickstart.md)');
  });
});

describe('NFR-18 release notes', () => {
  it('NFR-18 CHANGELOG 1.0.0 carries the upgrade notes', () => {
    const changelog = read('CHANGELOG.md');
    const missing = ['write_opaque', 'configuration_mismatch', 'input_schema', 'disabled ~', 'Mcp-Param', 'bare token', 'config apply', '^1.0.0'].filter(
      (s) => !changelog.includes(s),
    );
    expect(missing).toEqual([]);
  });
});

describe('NFR-13 backup and restore of PostgreSQL, including the Temporal databases', () => {
  const created = [...read('deploy/postgres/init.sh').matchAll(/^CREATE DATABASE (\w+) OWNER/gm)].map((m) => m[1] ?? '');
  const listed = (script: string): string[] => {
    const body = /^DATABASES=\(([^)]*)\)$/m.exec(read(script))?.[1] ?? '';
    return body.trim().split(/\s+/).map((e) => e.split(':')[0] ?? '');
  };

  it('NFR-13 init.sh creates the Temporal databases the scripts must cover', () => {
    expect(created).toEqual(expect.arrayContaining(['mandate', 'temporal', 'temporal_visibility', 'keycloak']));
  });

  it('NFR-13 backup.sh dumps every database init.sh creates', () => {
    expect(listed('deploy/backup/backup.sh').sort()).toEqual([...created].sort());
  });

  it('NFR-13 restore.sh restores every database init.sh creates', () => {
    expect(listed('deploy/backup/restore.sh').sort()).toEqual([...created].sort());
  });

  it('NFR-13 the backup guide documents both scripts, every database and the keys kept outside the backup', () => {
    const page = read('docs/guide/backup-and-restore.md');
    const missing = ['deploy/backup/backup.sh', 'deploy/backup/restore.sh', ...created.map((d) => `\`${d}\``), 'MANDATE_TEMPORAL_KEYS', 'MANDATE_MASTER_KEYS'].filter(
      (t) => !page.includes(t),
    );
    expect(missing).toEqual([]);
  });

  it('NFR-13 the backup guide carries the doc-test backup section the acceptance run executes', () => {
    const blocks = extract([{ path: 'docs/guide/backup-and-restore.md', text: read('docs/guide/backup-and-restore.md') }], ['backup']);
    expect((blocks.get('backup') ?? []).length).toBeGreaterThan(0);
  });
});
