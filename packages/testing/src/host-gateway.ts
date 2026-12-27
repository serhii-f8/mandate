// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
import { isIPv4 } from 'node:net';

/**
 * The address a container started by a test reaches the test process at, under the name
 * `host.docker.internal`.
 *
 * Docker's `host-gateway` is the machine Docker runs for. That is right when the tests run on that
 * machine, as on a developer's machine and in CI. When the test process is itself in a container on
 * the host network of Docker Desktop, it listens in Docker's virtual machine, which `host-gateway`
 * does not lead to; the gateway of the bridge network does. Such a runner sets
 * `MANDATE_TEST_HOST_GATEWAY` to that address.
 */
export function hostGatewayAddress(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const value = env.MANDATE_TEST_HOST_GATEWAY;
  if (value === undefined || value === '') return 'host-gateway';
  if (!isIPv4(value)) throw new Error('MANDATE_TEST_HOST_GATEWAY must be an IPv4 address');
  return value;
}
