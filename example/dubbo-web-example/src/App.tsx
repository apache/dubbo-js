import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Code, createPromiseClient, DubboError } from "@apachedubbo/dubbo";
import { createDubboTransport, createGrpcWebTransport } from "@apachedubbo/dubbo-web";
import { ExampleService } from "./util/gen/example_dubbo";

const transportOptions = {
  baseUrl: new URL("/rpc", window.location.origin).href,
  readMaxBytes: 64 * 1024,
  writeMaxBytes: 64 * 1024,
};
const scope = { serviceGroup: "dubbo", serviceVersion: "1.0.0" };
const clients = {
  triple: createPromiseClient(ExampleService, createDubboTransport(transportOptions), scope),
  "grpc-web": createPromiseClient(ExampleService, createGrpcWebTransport(transportOptions), scope),
};

type Protocol = keyof typeof clients;
const initialProtocol: Protocol = import.meta.env.VITE_DUBBO_PROTOCOL === "grpc-web"
  ? "grpc-web"
  : "triple";

export default function App() {
  const [protocol, setProtocol] = useState<Protocol>(initialProtocol);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [response, setResponse] = useState("");
  const [error, setError] = useState("");
  const activeCall = useRef<AbortController>();

  useEffect(() => () => {
    const controller = activeCall.current;
    activeCall.current = undefined;
    controller?.abort();
  }, []);

  async function say(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sentence = input.trim();
    if (!sentence || activeCall.current) return;

    const controller = new AbortController();
    activeCall.current = controller;
    setPending(true);
    setError("");
    setResponse("");
    try {
      const reply = await clients[protocol].say({ sentence }, {
        signal: controller.signal,
        timeoutMs: 1500,
      });
      if (activeCall.current === controller) setResponse(reply.sentence);
    } catch (reason) {
      if (activeCall.current === controller) {
        const failure = DubboError.from(reason);
        setError(failure.code === Code.Canceled ? "Request canceled." : failure.message);
      }
    } finally {
      if (activeCall.current === controller) {
        activeCall.current = undefined;
        setPending(false);
      }
    }
  }

  return (
    <main>
      <h1>Call a Dubbo service</h1>
      <form onSubmit={say} aria-busy={pending}>
        <label htmlFor="protocol">Protocol</label>
        <select
          id="protocol"
          value={protocol}
          disabled={pending}
          onChange={(event) => setProtocol(event.target.value === "grpc-web" ? "grpc-web" : "triple")}
        >
          <option value="triple">Triple HTTP JSON</option>
          <option value="grpc-web">gRPC-Web</option>
        </select>
        <label htmlFor="message">Message</label>
        <input id="message" value={input} onChange={(event) => setInput(event.target.value)} />
        <div className="actions">
          <button type="submit" disabled={pending || !input.trim()}>Send</button>
          <button type="button" disabled={!pending} onClick={() => activeCall.current?.abort()}>Cancel</button>
        </div>
      </form>
      <p role="status">{pending ? "Waiting for Dubbo…" : response}</p>
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
