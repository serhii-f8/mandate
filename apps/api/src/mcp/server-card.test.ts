// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { readFileSync } from 'node:fs';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsPlugin from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { PRODUCT_VERSION } from '@mandate/config';
import { SERVER_INFO } from './mcp-server-factory.js';
import { CARD_PROTOCOL_VERSIONS, serverCard } from './server-card.js';

/**
 * `schema.json` of https://github.com/modelcontextprotocol/ext-server-card (SEP-2127; named
 * `experimental-ext-server-card` before), unchanged, at commit 28db12c9b4a379489d46e49bf1bd4a991f05c9b7,
 * downloaded on 2026-12-28.
 */
const SCHEMA = JSON.parse(readFileSync(new URL('../../test/fixtures/server-card.schema.json', import.meta.url), 'utf8')) as {
  $defs: { ServerCard: { properties: Record<string, unknown> } };
};
// ajv-formats is CommonJS: its default import is the module object here and can be the plugin at run time (as in @mandate/config).
const addFormats: (ajv: Ajv2020) => unknown =
  typeof addFormatsPlugin === 'function' ? addFormatsPlugin : (addFormatsPlugin as { default: (ajv: Ajv2020) => unknown }).default;
// The SEP's schema has a union type, which strict mode refuses by default.
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats(ajv);
const validate = ajv.compile({ ...SCHEMA, $ref: '#/$defs/ServerCard' });

const mcpResource = new URL('https://mandate.example.test/mcp');
const documentationUrl = new URL('https://docs.example.test/mandate');

describe('MCP-14 the server about itself', () => {
  it('MCP-14 the server reports the product version', () => {
    const root = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version?: string };
    expect(SERVER_INFO).toEqual({ name: 'mandate', title: 'Mandate', version: PRODUCT_VERSION });
    expect(SERVER_INFO.version).toBe(root.version);
  });

  it("MCP-14 the server card validates against the SEP's schema and holds only its keys", () => {
    for (const card of [serverCard({ mcpResource }), serverCard({ mcpResource, documentationUrl })]) {
      expect(validate(card), ajv.errorsText(validate.errors)).toBe(true);
      // The schema allows unknown keys, so the keys are compared apart.
      expect(Object.keys(SCHEMA.$defs.ServerCard.properties)).toEqual(expect.arrayContaining(Object.keys(card)));
      expect(card.description.length).toBeLessThanOrEqual(100);
    }
    // The validator is the SEP's: a name without a namespace is refused.
    expect(validate({ ...serverCard({ mcpResource }), name: 'mandate' })).toBe(false);
  });

  it('MCP-14 the card names the product, its endpoint and, when set, the documentation address', () => {
    const card = {
      $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
      name: 'io.github.serhii-f8/mandate',
      title: 'Mandate',
      version: PRODUCT_VERSION,
      description: 'Self-hosted MCP server with policy, change-sets, approvals and audit',
      remotes: [{ type: 'streamable-http', url: 'https://mandate.example.test/mcp', supportedProtocolVersions: ['2026-07-28', '2025-11-25'] }],
    };
    expect(serverCard({ mcpResource })).toEqual(card);
    expect(serverCard({ mcpResource, documentationUrl })).toEqual({ ...card, websiteUrl: 'https://docs.example.test/mandate' });
  });

  it('MCP-14 every protocol version of the card before 2026-07-28 is one the SDK negotiates', () => {
    // The SDK exports only its `initialize` list; the conformance suite proves both revisions.
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(expect.arrayContaining(CARD_PROTOCOL_VERSIONS.filter((v) => v < '2026-07-28')));
  });
});
