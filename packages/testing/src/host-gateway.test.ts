// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { describe, expect, it } from 'vitest';
import { hostGatewayAddress } from './host-gateway.js';

describe('AUTH-8 the address a test container reaches the test process at', () => {
  it('AUTH-8 without the variable it is Docker\'s host-gateway: the machine the test process runs on', () => {
    expect(hostGatewayAddress({})).toBe('host-gateway');
    expect(hostGatewayAddress({ MANDATE_TEST_HOST_GATEWAY: '' })).toBe('host-gateway');
  });

  it('AUTH-8 a runner whose test process is itself in a container names the address to use', () => {
    expect(hostGatewayAddress({ MANDATE_TEST_HOST_GATEWAY: '172.17.0.1' })).toBe('172.17.0.1');
  });

  it.each(['172.17.0', '172.17.0.256', 'host.docker.internal', '172.17.0.1 --privileged', '::1'])('AUTH-8 a value that is not an IPv4 address is refused: %s', (value) => {
    expect(() => hostGatewayAddress({ MANDATE_TEST_HOST_GATEWAY: value })).toThrow('MANDATE_TEST_HOST_GATEWAY must be an IPv4 address');
  });
});
