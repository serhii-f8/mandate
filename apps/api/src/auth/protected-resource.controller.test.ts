// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { protectedResourceMetadata } from './protected-resource.controller.js';

const env = { mcpResource: new URL('https://mandate.example.test/mcp'), oidcIssuer: 'https://id.example.test/realms/mandate' };

describe('AUTH-2 MCP-14 protected resource metadata', () => {
  it('AUTH-2 MCP-14 the metadata carries resource_documentation only when MANDATE_DOCUMENTATION_URL is set, and never offline_access', () => {
    const without = protectedResourceMetadata(env);
    expect(without).toEqual({
      resource: 'https://mandate.example.test/mcp',
      authorization_servers: ['https://id.example.test/realms/mandate'],
      scopes_supported: ['mcp:tools'],
      bearer_methods_supported: ['header'],
      resource_name: 'Mandate',
    });
    const withUrl = protectedResourceMetadata({ ...env, documentationUrl: new URL('https://docs.example.test/mandate') });
    expect(withUrl).toEqual({ ...without, resource_documentation: 'https://docs.example.test/mandate' });
    expect(JSON.stringify([without, withUrl])).not.toContain('offline_access');
  });
});
