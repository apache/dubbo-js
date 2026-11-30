// Copyright 2021-2023 Buf Technologies, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { findTrailerError } from "./trailer-status.js";
import { headerGrpcStatus } from "./headers.js";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";

/**
 * Validates a trailer for the gRPC and the gRPC-web protocol.
 * Throws a DubboError for an error status or when the response has no status.
 * The optional header must already have been validated for trailers-only.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function validateTrailer(trailer: Headers, header?: Headers): void {
  const err = findTrailerError(trailer);
  if (err) {
    throw err;
  }
  if (!trailer.has(headerGrpcStatus) && !header?.has(headerGrpcStatus)) {
    throw new DubboError("missing grpc-status in response", Code.Unknown, trailer);
  }
}
