// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements. See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { registerTripleCodecs } from '@apachedubbo/dubbo/protocol'
import type { DubboOptions, ListenerOptions } from './api-types.js'
import type { DubboOptions as RuntimeOptions, ProtocolConfig } from './runtime-options.js'
import { callback, checked, dictionary, fields, flag, integer, invalid, map, oneOf } from './validation.js'
import { registryConfig } from './registry-options.js'
import { hooks, referenceOptions, registration, serviceOptions } from './policy-options.js'

export function listener(options: ListenerOptions, path: string): ProtocolConfig {
  fields(
    options,
    path,
    'host port contextPath tls router advertise accept registration parameters maxConnections limits http1'
  )
  const {
    host,
    port,
    contextPath,
    tls,
    router,
    advertise,
    accept,
    parameters,
    maxConnections,
    limits,
    http1
  } = options
  fields(advertise, path + '.advertise', 'host port tls')
  fields(
    limits,
    path + '.limits',
    'maxMessageSize maxBodySize maxResponseBodySize maxDecompressedMessageSize maxHeaderSize maxHeaderListSize maxConcurrentStreams headerTableSize initialWindowSize connectionInitialWindowSize maxFrameSize'
  )
  if (http1 !== false) {
    fields(http1, path + '.http1', 'port advertisedPort')
    integer(http1?.port, path + '.http1.port', 0, 65535)
  }
  integer(maxConnections, path + '.maxConnections')
  integer(http1 === false ? undefined : http1?.advertisedPort, path + '.http1.advertisedPort', 1, 65535)
  integer(port, path + '.port', 0, 65535)
  integer(advertise?.port, path + '.advertise.port', 1, 65535)
  return {
    host,
    port,
    contextPath,
    tls,
    router,
    parameters,
    accepts: maxConnections,
    triple: limits,
    httpJson: http1,
    contentTypes: accept,
    advertisedHost: advertise?.host,
    advertisedPort: advertise?.port,
    advertisedTls: advertise?.tls,
    ...registration(options.registration, path)
  }
}

export function names(record: object | undefined, keys: readonly string[] | undefined, path: string) {
  if (keys === undefined) return
  if (
    !Array.isArray(keys) ||
    !keys.length ||
    new Set(keys).size !== keys.length ||
    keys.some(
      (key) => typeof key !== 'string' || !key || !Object.prototype.hasOwnProperty.call(record ?? {}, key)
    )
  )
    invalid(path, 'expected unique names declared in the application')
}

export function applicationOptions(input: DubboOptions): RuntimeOptions {
  if (!input) invalid('name', 'application name is required')
  fields(
    input,
    '',
    'name metadata parameters startup shutdown javaDefaults listeners registry registries metadataReport configCenter discovery defaults templates connection codecs authenticators middleware observers diagnostics'
  )
  const {
    name,
    metadata,
    parameters,
    startup,
    shutdown,
    javaDefaults,
    listeners,
    registry,
    registries,
    metadataReport,
    configCenter,
    discovery,
    defaults,
    templates,
    connection,
    codecs,
    authenticators,
    diagnostics
  } = input
  if (typeof name !== 'string' || !name.trim()) invalid('name', 'application name is required')
  if (registry !== undefined && registries !== undefined)
    invalid('registries', 'cannot combine registry and registries')
  dictionary(authenticators, 'authenticators')
  for (const [key, auth] of Object.entries(authenticators ?? {})) {
    const path = 'authenticators.' + key
    callback(auth.sign, path + '.sign')
    callback(auth.authenticate, path + '.authenticate')
    if (!auth.sign && !auth.authenticate) invalid(path, 'expected sign or authenticate')
  }
  dictionary(registries, 'registries')
  dictionary(listeners, 'listeners')
  dictionary(templates?.client, 'templates.client')
  dictionary(templates?.server, 'templates.server')
  if (listeners && !Object.keys(listeners).length) invalid('listeners', 'expected a named listener')
  const centers =
    registry !== undefined
      ? { default: registryConfig(registry, 'registry') }
      : map(registries, (v, key) => registryConfig(v, 'registries.' + key))
  fields(metadata, 'metadata', 'type')
  oneOf(metadata?.type, 'metadata.type', 'local remote')
  flag(startup?.exportBeforeCheck, 'startup.exportBeforeCheck')
  for (const key of ['onPolicy', 'onSelection', 'onEvent', 'onError'] as const)
    callback(diagnostics?.[key], 'diagnostics.' + key)
  fields(startup, 'startup', 'checkTimeoutMs exportBeforeCheck')
  fields(shutdown, 'shutdown', 'timeoutMs')
  integer(shutdown?.timeoutMs, 'shutdown.timeoutMs', 1)
  integer(startup?.checkTimeoutMs, 'startup.checkTimeoutMs', 1)
  fields(defaults, 'defaults', 'client server')
  fields(templates, 'templates', 'client server')
  fields(diagnostics, 'diagnostics', 'onPolicy onSelection onError onEvent')
  fields(metadataReport, 'metadataReport', 'registry check retries backoffMs intervalMs')
  fields(
    configCenter,
    'configCenter',
    'registry externalConfig appExternalConfig group configFile appConfigFile check rules'
  )
  fields(configCenter?.rules, 'configCenter.rules', 'routes affinity configurators providerConfigurators')
  fields(
    connection,
    'connection',
    'health tcpKeepAliveMs tcpNoDelay nodeOptions tls maxConnections maxConnectionsPerAddress maxConcurrentCallsPerConnection readMaxBytes writeMaxBytes connectTimeoutMs maxPendingRequests onGoAway pingIntervalMs pingIdleConnection pingTimeoutMs idleConnectionTimeoutMs'
  )
  fields(
    connection?.health,
    'connection.health',
    'failureThreshold recoveryInitialDelayMs recoveryMaxDelayMs'
  )
  fields(
    discovery,
    'discovery',
    'metadataTimeoutMs maxConcurrentMetadataRequests requireTls maxStaleMs retryDelayMs cache'
  )
  fields(discovery?.cache, 'discovery.cache', 'directory key maxAgeMs')
  if (typeof javaDefaults !== 'boolean')
    fields(javaDefaults, 'javaDefaults', 'referenceStartup unaryTimeout failoverRetries concurrencyScopes')
  const preset = typeof javaDefaults === 'object' ? javaDefaults : undefined
  for (const [key, value] of Object.entries(preset ?? {})) flag(value, 'javaDefaults.' + key)
  flag(metadataReport?.check, 'metadataReport.check')
  integer(metadataReport?.retries, 'metadataReport.retries')
  integer(metadataReport?.backoffMs, 'metadataReport.backoffMs')
  integer(metadataReport?.intervalMs, 'metadataReport.intervalMs')
  flag(discovery?.requireTls, 'discovery.requireTls')
  integer(discovery?.metadataTimeoutMs, 'discovery.metadataTimeoutMs', 1)
  integer(discovery?.maxConcurrentMetadataRequests, 'discovery.maxConcurrentMetadataRequests', 1)
  flag(connection?.tcpNoDelay, 'connection.tcpNoDelay')
  flag(connection?.pingIdleConnection, 'connection.pingIdleConnection')
  integer(connection?.tcpKeepAliveMs, 'connection.tcpKeepAliveMs')
  integer(connection?.health?.failureThreshold, 'connection.health.failureThreshold', 1)
  const { rules, ...center } = configCenter ?? {}
  const { health, ...pool } = connection ?? {}
  const { filters, rpcObservers } = hooks(input, 'application')
  const checkCenter = (
    key: string | undefined,
    path: string,
    role: 'useAsMetadataCenter' | 'useAsConfigCenter'
  ) => {
    if (!key) return
    names(centers, [key], path)
    if (centers?.[key][role] === false) invalid(path, 'registry role is disabled')
  }
  checkCenter(metadataReport?.registry, 'metadataReport.registry', 'useAsMetadataCenter')
  checkCenter(configCenter?.registry, 'configCenter.registry', 'useAsConfigCenter')
  checked('codecs', () => registerTripleCodecs(codecs))
  const protocols = map(listeners, (v, k) => listener(v, 'listeners.' + k)) ?? { tri: {} }
  const client = (input: object, path: string) => {
    const policy = referenceOptions(input, path, codecs)
    names(centers, policy.registryIds, path + '.target.registries')
    return policy
  }
  const server = (input: object, path: string) => {
    const policy = serviceOptions(input, path)
    names(centers, policy.registryIds, path + '.registries')
    if (policy.protocol) names(protocols, [policy.protocol], path + '.listener')
    return policy
  }
  return {
    application: { name, metadataType: metadata?.type, parameters },
    protocol: protocols,
    registry: centers,
    codecs,
    authenticators,
    discovery,
    rpcObservers,
    filters,
    ...diagnostics,
    module: {
      checkReferenceTimeoutMs: startup?.checkTimeoutMs,
      exportBeforeCheck: startup?.exportBeforeCheck
    },
    shutdownTimeoutMs: shutdown?.timeoutMs,
    compatibility: preset
      ? {
          javaDefaults: preset.concurrencyScopes,
          javaReferenceStartup: preset.referenceStartup ?? false,
          javaUnaryTimeout: preset.unaryTimeout ?? false,
          javaFailoverRetries: preset.failoverRetries ?? false
        }
      : { javaDefaults: javaDefaults === true },
    configCenter: configCenter && { ...center, ...rules },
    metadataReport: metadataReport && {
      registry: metadataReport.registry,
      check: metadataReport.check,
      retryTimes: metadataReport.retries,
      retryPeriodMs: metadataReport.backoffMs,
      cycleReportMs: metadataReport.intervalMs
    },
    connection: { ...pool, ...health },
    reference: defaults?.client && client(defaults.client, 'defaults.client'),
    service: defaults?.server && server(defaults.server, 'defaults.server'),
    consumer: map(templates?.client, (v, k) => client(v, 'templates.client.' + k)),
    provider: map(templates?.server, (v, k) => server(v, 'templates.server.' + k))
  }
}
