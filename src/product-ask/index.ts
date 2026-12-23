import { createStore } from "zustand/vanilla";
import type { ToolContext } from "../mcp/tool-handlers.js";
import { registerToolHandler } from "../mcp/tool-registry.js";
import { relayStore } from "../relay/relay-store.js";
import { appStore } from "../store/app-store.js";
import { ticketTracker } from "../relay/ticket-tracker.js";
import { ProductAsk } from "./product-ask.js";
import { rememberedAnswer } from "./remembered.js";

export const productAsk = new ProductAsk({ remembered: rememberedAnswer() });

const sessionOf = ({ sessionId, ticketId }: ToolContext): string | null =>
  sessionId ?? (ticketId ? (ticketTracker.getSessionForTicket(ticketId) ?? null) : null);

export const registerAskProductTool = (asker: ProductAsk, sessionFor = sessionOf): (() => void) =>
  registerToolHandler("ask_product", (ctx, input) => asker.ask(sessionFor(ctx), input.question), {
    isAvailable: () => asker.isAvailable(),
  });

const attached = createStore<{ stop: (() => void) | null }>(() => ({ stop: null }));

export function initProductAsk(): () => void {
  const running = attached.getState().stop;
  if (running) return running;
  const detachTool = registerAskProductTool(productAsk);
  const unsubRelay = relayStore.subscribe((state, prev) => {
    const isConnected = state.connectionStatus === "connected";
    const wasConnected = prev.connectionStatus === "connected";
    if (wasConnected && !isConnected) productAsk.relayDisconnected();
    if (!wasConnected && isConnected) productAsk.relayConnected();
    if (prev.isLoggedIn && !state.isLoggedIn) productAsk.relayDisconnected();
  });
  const unsubSessions = appStore.subscribe((state, prev) => {
    if (state.sessions === prev.sessions) return;
    const live = new Set(state.sessions.map((s) => s.id));
    prev.sessions.filter((s) => !live.has(s.id)).forEach((s) => productAsk.sessionClosed(s.id));
  });
  const stop = (): void => {
    attached.setState({ stop: null });
    detachTool();
    unsubRelay();
    unsubSessions();
  };
  attached.setState({ stop });
  return stop;
}
