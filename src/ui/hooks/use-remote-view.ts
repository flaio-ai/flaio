import { useEffect, useState } from "react";
import type { ObservedTranscriptEvent } from "../../contracts/live-sessions.js";
import type { ScreenContent } from "../../terminal/screen-buffer.js";
import type { RemoteScreen, TranscriptLog } from "../../relay/team/remote-view.js";

/** A watched session's screen, live; empty without a screen. */
export function useRemoteScreenContent(screen: RemoteScreen | null): ScreenContent {
  const [content, setContent] = useState<ScreenContent>(() => screen?.getContent() ?? []);
  useEffect(() => {
    if (!screen) return;
    return screen.onChange((next) => setContent(next));
  }, [screen]);
  return content;
}

/** An observed session's conversation excerpts, live; empty without a log. */
export function useTranscriptEvents(transcript: TranscriptLog | null): readonly ObservedTranscriptEvent[] {
  const [events, setEvents] = useState<readonly ObservedTranscriptEvent[]>(() => transcript?.list() ?? []);
  useEffect(() => {
    if (!transcript) return;
    return transcript.onChange((next) => setEvents([...next]));
  }, [transcript]);
  return events;
}
