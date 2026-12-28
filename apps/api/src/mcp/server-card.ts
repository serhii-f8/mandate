// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { PRODUCT_VERSION, type ApiEnv } from '@mandate/config';

/** The repository's public address reversed: the SEP wants `namespace/name`. */
export const SERVER_CARD_NAME = 'io.github.serhii-f8/mandate';

export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';

/**
 * The revisions the conformance suites prove (NFR-16). SDK 2.4.0 exports only its `initialize` list
 * (`SUPPORTED_PROTOCOL_VERSIONS`, which has no 2026-07-28), so they are stated here.
 */
export const CARD_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25'] as const;

/** The keys of a SEP-2127 server card that Mandate fills. */
export interface ServerCard {
  readonly $schema: string;
  readonly name: string;
  readonly title: string;
  readonly version: string;
  readonly description: string;
  readonly websiteUrl?: string;
  readonly remotes: readonly { readonly type: 'streamable-http'; readonly url: string; readonly supportedProtocolVersions: readonly string[] }[];
}

/**
 * The server card (MCP-14, SEP-2127). Anyone may read it, so it is computed from the environment and
 * constants only: it takes no configuration, and can name no operation, role, connection or host (SEC-3).
 */
export function serverCard(env: Pick<ApiEnv, 'mcpResource' | 'documentationUrl'>): ServerCard {
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: SERVER_CARD_NAME,
    title: 'Mandate',
    version: PRODUCT_VERSION,
    description: 'Self-hosted MCP server with policy, change-sets, approvals and audit',
    ...(env.documentationUrl === undefined ? {} : { websiteUrl: env.documentationUrl.href }),
    remotes: [{ type: 'streamable-http', url: env.mcpResource.href, supportedProtocolVersions: CARD_PROTOCOL_VERSIONS }],
  };
}
