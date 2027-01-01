// @mandate/extension-kit 1.8.0 public API report — generated, do not edit

// file: extension-kit/src/index.d.ts
export { contractRead, contractWrite, presetConnectionYaml, recordingsFreeOf, replayRecordings, type ContractBinding, type RecordedExchange, } from '../../testing/src/preset-contract.js';
export { profileOperationsOf, trackerProfileContract, trackerProfileFindings, type ProfileOperation, type ProfilePaging, type ProfileSource, type TrackerProfileFinding, type TrackerProfileInput, } from '../../testing/src/tracker-profile.js';
export { startFakeUpstream, type FakeHandler, type FakeResponse, type FakeUpstream, type RecordedRequest } from '../../testing/src/fake-upstream.js';
export { loadPreset, type KitAdapter, type KitIssue, type KitOperation, type KitPreset, type LoadPresetInput, type LoadPresetResult } from './load-preset.js';
export { loadBoundContent, type BoundContentResult } from './load-preset.js';
export { type ProfileConfiguration, type ProfileCursorPaging } from '../../testing/src/tracker-profile.js';
export { EXTENSION_KIT_VERSION } from './version.js';

// file: extension-kit/src/load-preset.d.ts
import type { CodeAdapter, CodeOperation, ConnectionSettings, ReadAdapter, RecordWriteAdapter } from '@mandate/connector-sdk';
import { type ContractBinding } from '../../testing/src/preset-contract.js';
import { type ProfilePaging } from '../../testing/src/tracker-profile.js';
import { type ProfileCursorPaging } from '../../testing/src/tracker-profile.js';
export interface LoadPresetInput {
    readonly presetDir: string;
    readonly baseUrl: string;
    readonly connectionId?: string;
    readonly operationPrefix?: string;
    readonly extraYaml?: string;
}
export interface KitIssue {
    readonly file: string;
    readonly path: string;
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
}
export interface KitOperation {
    readonly id: string;
    readonly risk: string;
    readonly title?: string;
    readonly description: string;
    readonly manifest?: Readonly<Record<string, unknown>>;
    readonly files?: readonly Readonly<Record<string, unknown>>[];
    readonly inputSchema?: Readonly<Record<string, unknown>>;
    readonly paging?: ProfilePaging;
    readonly cursorPaging?: ProfileCursorPaging;
    readonly maxItems?: number;
}
export type KitAdapter = ReadAdapter & RecordWriteAdapter & CodeAdapter;
export interface KitPreset {
    readonly package: string;
    readonly version: string;
    readonly integrity?: string;
    readonly hasCode: boolean;
    readonly operations: readonly KitOperation[];
    readonly processes: readonly string[];
    readonly reports: readonly string[];
    readonly slots: readonly string[];
    readonly settings: ConnectionSettings;
    readonly adapter: KitAdapter;
    readonly connectionTest?: {
        readonly operation: string;
        readonly args: Readonly<Record<string, unknown>>;
    };
    binding(operationId: string): ContractBinding;
    codeOperation(operationId: string): CodeOperation | undefined;
    validate(operationId: string, args: unknown): boolean;
}
export type LoadPresetResult = {
    readonly ok: true;
    readonly preset: KitPreset;
} | {
    readonly ok: false;
    readonly issues: readonly KitIssue[];
};
export declare function presetDirectoryOf(packageDir: string): Promise<string>;
export declare function loadPreset(input: LoadPresetInput): Promise<LoadPresetResult>;
export type BoundContentResult = {
    readonly ok: true;
    readonly bound: readonly {
        readonly slot: string;
        readonly package: string;
    }[];
}
 | {
    readonly ok: false;
    readonly usage: string;
} | {
    readonly ok: false;
    readonly issues: readonly KitIssue[];
};
export declare function loadBoundContent(input: {
    readonly packageDir: string;
    readonly with: ReadonlyMap<string, string>;
}): Promise<BoundContentResult>;

// file: extension-kit/src/version.d.ts
export declare const EXTENSION_KIT_VERSION = "1.8.0";

// file: testing/src/fake-upstream.d.ts
export interface RecordedRequest {
    method: string;
    path: string;
    query: URLSearchParams;
    headers: Record<string, string>;
    body: string;
    rawBody: Uint8Array;
}
export interface FakeResponse {
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
    delayMs?: number;
}
export type FakeHandler = (req: RecordedRequest) => FakeResponse;
export interface FakeUpstream {
    url: string;
    port: number;
    requests: RecordedRequest[];
    readonly maxInFlight: number;
    route(method: string, path: string, handler: FakeHandler): void;
    routeMatch(method: string, pattern: RegExp, handler: FakeHandler): void;
    close(): Promise<void>;
}
export declare function startFakeUpstream(opts?: {
    readonly host?: string;
    readonly port?: number;
}): Promise<FakeUpstream>;

// file: testing/src/preset-contract.d.ts
import { type CodeAdapter, type CodeArgs, type CodeOperation, type ConnectionSettings, type CredentialSource, type ReadAdapter, type ReadOutcome, type RecordOutcome, type RecordWriteAdapter, type ResponseMapping, type UpstreamMapping, type WriteFailure, type WriteRecord } from '@mandate/connector-sdk';
import type { FakeUpstream, RecordedRequest } from './fake-upstream.js';
export interface RecordedExchange {
    readonly request: {
        readonly method: string;
        readonly path: string;
        readonly query?: Readonly<Record<string, string>>;
        readonly body?: unknown;
    };
    readonly response: {
        readonly status: number;
        readonly body?: unknown;
    };
}
export type ContractBinding = {
    readonly kind: 'http';
    readonly mapping: UpstreamMapping;
} | {
    readonly kind: 'code';
    readonly name: string;
    readonly response: ResponseMapping;
};
export declare function presetConnectionYaml(input: {
    presetId: string;
    package: string;
    version?: string;
    connectionId: string;
    adapter?: 'openapi' | 'mcp';
    baseUrl: string;
    credentialRef?: string;
    operationPrefix?: string;
    bind?: Readonly<Record<string, string>>;
    extra?: string;
}): string;
export declare function replayRecordings(fake: FakeUpstream, dir: string, options?: {
    basePath?: string;
}): Promise<{
    readonly unexpected: readonly RecordedRequest[];
    assertAllUsed(): void;
}>;
export declare function contractRead(input: {
    adapter: ReadAdapter & CodeAdapter;
    connection: ConnectionSettings;
    binding: ContractBinding;
    codeOperation?: CodeOperation | undefined;
    args: CodeArgs;
    credential?: CredentialSource | undefined;
}): Promise<ReadOutcome>;
export declare function contractWrite(input: {
    adapter: RecordWriteAdapter & CodeAdapter;
    connection: ConnectionSettings;
    binding: ContractBinding;
    codeOperation?: CodeOperation | undefined;
    records: readonly WriteRecord[];
    args: CodeArgs;
    credential?: CredentialSource | undefined;
}): Promise<readonly RecordOutcome[] | WriteFailure>;
export declare function recordingsFreeOf(dir: string, secrets: readonly string[]): Promise<void>;

// file: testing/src/tracker-profile.d.ts
export type ProfilePaging = 'none' | {
    readonly pageArg: string;
    readonly pageSizeArg: string;
    readonly pageSize: number;
};
export interface ProfileCursorPaging {
    readonly cursorArg: string;
    readonly pageSizeArg: string;
    readonly pageSize: number;
}
export interface ProfileOperation {
    readonly id: string;
    readonly risk: string;
    readonly inputSchema?: Readonly<Record<string, unknown>>;
    readonly manifest?: Readonly<Record<string, unknown>>;
    readonly paging?: ProfilePaging;
    readonly cursorPaging?: ProfileCursorPaging;
    readonly maxItems?: number;
}
export interface TrackerProfileInput {
    readonly operations: readonly ProfileOperation[];
    readonly records: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly prefix?: string;
}
export interface ProfileSource {
    readonly policy: {
        readonly operations: readonly {
            readonly id: string;
            readonly risk: string;
            readonly connection?: string;
            readonly inputSchema?: unknown;
            readonly manifest?: unknown;
        }[];
    };
    readonly paging: ReadonlyMap<string, ProfilePaging>;
    readonly bindings: ReadonlyMap<string, {
        readonly kind: string;
        readonly mapping?: {
            readonly response: {
                readonly maxItems: number;
            };
        };
        readonly response?: {
            readonly maxItems: number;
        };
    }>;
}
export interface ProfileConfiguration extends Omit<ProfileSource, 'paging'> {
    readonly paging: ReadonlyMap<string, ProfilePaging | ProfileCursorPaging>;
}
export declare function profileOperationsOf(loaded: ProfileSource, connection?: string): readonly ProfileOperation[];
export declare function profileOperationsOf(loaded: ProfileConfiguration, connection?: string): readonly ProfileOperation[];
export interface TrackerProfileFinding {
    readonly operation: string;
    readonly message: string;
}
export declare function trackerProfileFindings(input: TrackerProfileInput): readonly TrackerProfileFinding[];
export declare function trackerProfileContract(input: TrackerProfileInput): void;
