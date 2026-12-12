import { headerServiceGroup, headerServiceVersion } from "./headers.js";
import type { CallCompletion } from "../protocol/run-call.js";
import type { ClientRequestDispatch } from "../protocol/universal.js";

export type TripleClientServiceOptions = {
  /**
      * The Dubbo framework supports a service isolation mechanism based on groups and versions,
      * so the Triple protocol introduces tri-service-group and tri-service-version support.
      * The serviceVersion needs to be passed during registration to
      * match the TRI-Service-Version request header field.
      */
  serviceVersion?: string;

  /** @private Only for a pre-bound Java interface request with a Hessian2 Wrapper. */
  javaWrapper?: "application/triple+wrapper" | "application/triple+hessian2";

  /**
    * The Dubbo framework supports a service isolation mechanism based on groups and versions,
    * so the Triple protocol introduces tri-service-group and tri-service-version support.
    * The serviceGroup needs to be passed during registration to
    * match the TRI-Service-Group request header field.
    */
  serviceGroup?: string;

  /** @private Observe completion of the underlying gRPC stream. */
  onStreamComplete?: CallCompletion;

  /** @private Observe native transport dispatch. */
  dispatch?: ClientRequestDispatch;
};

export function applyTripleServiceHeaders(
  headers: Headers,
  options: TripleClientServiceOptions | undefined
): void {
  if (options?.serviceGroup !== undefined) {
    headers.set(headerServiceGroup, options.serviceGroup);
  }
  if (options?.serviceVersion !== undefined) {
    headers.set(headerServiceVersion, options.serviceVersion);
  }
}
