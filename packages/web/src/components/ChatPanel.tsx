import { useEffect, useRef, useState } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { apiUrl, authHeaders } from "../api";
import type { AppConfig } from "../api";

const WRITE_TOOLS = new Set(["write_concept", "patch_concept", "delete_concept"]);

/**
 * Chat with the same agent the MCP server runs. Tool calls render inline —
 * watching which tools fire on which files is how we test the agent.
 *
 * `variant="fullscreen"` is the mobile shell: the panel fills the viewport
 * between the header and the tab bar, with finger-sized composer controls.
 */
export function ChatPanel({
  config,
  onMutation,
  onOpenConcept,
  variant = "sidebar",
}: {
  config: AppConfig | null;
  onMutation: () => void;
  onOpenConcept: (path: string) => void;
  variant?: "sidebar" | "fullscreen";
}) {
  const [input, setInput] = useState("");
  const [model, setModel] = useState("");
  const { messages, sendMessage, status, stop } = useChat({
    transport: new DefaultChatTransport({
      api: apiUrl("/api/chat"),
      headers: () => authHeaders(),
      body: () => ({ model: model || undefined }),
    }),
    onFinish: () => onMutation(), // refresh browse pane; agent may have written files
  });

  const busy = status === "submitted" || status === "streaming";

  // Keep the view pinned to the newest message while the stream grows —
  // unless the user scrolled up to read, in which case offer a jump button.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 64);
  };
  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setPinned(true);
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinned) el.scrollTop = el.scrollHeight;
  }, [messages, status, pinned]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2">
        <span className="text-sm font-semibold text-zinc-300">Agent chat</span>
        {config && (
          <div className="ml-auto flex items-center gap-1.5">
            {config.fallbackConfigured && (
              <span title="Fallback model configured" className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            )}
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={config.model}
              className="w-32 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-xs text-zinc-300 outline-none focus:border-cyan-600"
            />
          </div>
        )}
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} onScroll={onScroll} className="h-full space-y-3 overflow-y-auto p-3">
        {messages.length === 0 && (
          <p className="p-4 text-sm text-zinc-500">
            Test the knowledge agent here — ask a question, or tell it something worth
            remembering. Tool calls show inline so you can watch it work.
          </p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={m.role === "user" ? "text-right" : ""}>
            {m.parts.map((part, i) => {
              if (part.type === "text") {
                return (
                  <div
                    key={i}
                    className={`markdown inline-block max-w-[95%] rounded-xl px-3 py-2 text-left text-sm ${
                      m.role === "user" ? "bg-cyan-900/50" : "bg-zinc-900 border border-zinc-800"
                    }`}
                  >
                    <MarkdownRenderer>{part.text}</MarkdownRenderer>
                  </div>
                );
              }
              if (part.type.startsWith("tool-")) {
                const toolName = part.type.slice(5);
                const p = part as unknown as {
                  state: string;
                  input?: Record<string, unknown>;
                  output?: unknown;
                };
                // Guard rejections come back as a structured tool result —
                // show them as failures, not successes.
                const rejection = (p.output as { rejected?: { code: string; message?: string } } | undefined)?.rejected;
                const filePath =
                  typeof p.input?.path === "string" ? (p.input.path as string) : undefined;
                return (
                  <div
                    key={i}
                    title={rejection?.message}
                    className={`my-1 flex items-center gap-2 rounded-lg border px-2 py-1 font-mono text-xs ${
                      rejection
                        ? "border-red-900/70 bg-red-950/40 text-red-300"
                        : WRITE_TOOLS.has(toolName)
                          ? "border-amber-800/60 bg-amber-950/30 text-amber-300"
                          : "border-zinc-800 bg-zinc-900/60 text-zinc-400"
                    }`}
                  >
                    <span>{rejection ? "✗" : p.state === "output-available" ? "✓" : "…"}</span>
                    <span className="font-semibold">{toolName}</span>
                    {rejection && (
                      <span className="rounded bg-red-900/60 px-1.5 py-0.5 text-[10px]">
                        {rejection.code}
                      </span>
                    )}
                    {filePath && (
                      <button
                        onClick={() => onOpenConcept(filePath)}
                        className="truncate text-cyan-400 hover:underline"
                      >
                        {filePath}
                      </button>
                    )}
                    {!filePath && typeof p.input?.query === "string" && (
                      <span className="truncate text-zinc-500">"{String(p.input.query)}"</span>
                    )}
                  </div>
                );
              }
              return null;
            })}
          </div>
        ))}
        {busy && <div className="animate-pulse text-xs text-zinc-500">agent working…</div>}
        </div>
        {!pinned && messages.length > 0 && (
          <button
            onClick={jumpToLatest}
            className="absolute bottom-2 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-cyan-300 shadow-lg hover:bg-zinc-800"
          >
            ↓ jump to latest
          </button>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!input.trim() || busy) return;
          sendMessage({ text: input });
          setInput("");
        }}
        className="flex gap-2 border-t border-zinc-800 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask or teach the knowledge base…"
          aria-label="Message the knowledge agent"
          className={`min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 outline-none focus:border-cyan-600 ${
            variant === "fullscreen" ? "text-base" : "text-sm"
          }`}
        />
        {variant === "fullscreen" && (
          <button
            type="submit"
            disabled={busy || !input.trim()}
            title="Send"
            className="min-h-11 shrink-0 rounded-lg bg-cyan-700 px-4 text-sm font-medium text-white hover:bg-cyan-600 disabled:opacity-40"
          >
            Send
          </button>
        )}
        {busy && (
          <button
            type="button"
            onClick={() => void stop()}
            title="Stop the agent"
            className={`shrink-0 rounded-lg border border-red-900/70 bg-red-950/40 px-3 py-2 text-sm font-medium text-red-300 hover:bg-red-900/40 ${
              variant === "fullscreen" ? "min-h-11" : ""
            }`}
          >
            Stop
          </button>
        )}
      </form>
    </div>
  );
}
