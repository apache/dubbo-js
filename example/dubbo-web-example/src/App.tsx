import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { createPromiseClient } from "@apachedubbo/dubbo";
import { createDubboTransport, createGrpcWebTransport } from "@apachedubbo/dubbo-web";
import { ExampleService } from "./util/gen/example_dubbo";
import "./App.css";

const createTransport = import.meta.env.VITE_DUBBO_PROTOCOL === "grpc-web"
  ? createGrpcWebTransport
  : createDubboTransport;
const transport = createTransport({
  baseUrl: new URL("/rpc", window.location.origin).href,
  readMaxBytes: 64 * 1024,
  writeMaxBytes: 64 * 1024,
});
const serviceGroup = "dubbo";
const serviceVersion = "1.0.0";
const client = createPromiseClient(ExampleService, transport, {
  serviceGroup,
  serviceVersion,
});

export default function App() {
  const [inputValue, setInputValue] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [messages, setMessages] = useState<{ fromMe: boolean; message: string }[]>([]);
  const activeCall = useRef<AbortController>();

  async function say(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sentence = inputValue.trim();
    if (!sentence || activeCall.current) return;

    const controller = new AbortController();
    activeCall.current = controller;
    setInputValue("");
    setPending(true);
    setError("");
    setMessages((previous) => [...previous, { fromMe: true, message: sentence }]);
    try {
      const response = await client.say({ sentence }, {
        signal: controller.signal,
        timeoutMs: 1500,
        headers: { "tri-service-group": serviceGroup, "tri-service-version": serviceVersion },
      });
      setMessages((previous) => [...previous, { fromMe: false, message: response.sentence }]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      activeCall.current = undefined;
      setPending(false);
    }
  }

  return (
    <>
      <ol>
        {messages.map((entry, index) => (
          <li key={index}>{entry.fromMe ? "ME: " : "Dubbo Server: "}{entry.message}</li>
        ))}
      </ol>
      <form onSubmit={say}>
        <input aria-label="Message" value={inputValue} onChange={(event) => setInputValue(event.target.value)} />
        <button type="submit" disabled={pending || !inputValue.trim()}>Send</button>
        {pending && (
          <button type="button" onClick={() => activeCall.current?.abort()}>Cancel</button>
        )}
      </form>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
