# Voice Mode Integration Plan for LMS Chat

## Objective
Extend the existing `lms-chat` framework to support a "Voice Mode" using the capabilities demonstrated in `live-agent-gemini`. This will allow users (and programmatic triggers) to switch between text-based chat and real-time voice interaction, with voice transcripts synced to the chat history.

## Core Architecture

The integration will bridge the `lms-chat` state management with the `live-agent-gemini` WebSocket/Audio logic.

### 1. New Hook: `useLiveAgent`
We will extract the logic from `src/app/live-agent-gemini/page.tsx` into a reusable hook `src/app/lms-chat/hooks/use-live-agent.ts`.

**Responsibilities:**
- Manage `GoogleGenAI` client and WebSocket connection.
- Handle AudioContexts (Input/Output), MediaStreams, and Worklets/ScriptProcessors.
- Manage "Push-to-Talk" (PTT) or VAD (Voice Activity Detection) state.
- Expose `connect`, `disconnect`, `sendRealtimeInput` (audio/control signals).
- Expose state: `status` (idle, connecting, active, speaking), `error`, `currentVolume` (for UI viz).
- **Crucial:** Accept `systemInstruction` and `tools` configuration to match the current page context.

### 2. Context Enhancements: `ChatContext`
We will modify `src/app/lms-chat/context/chat-context.tsx` (or wrap it) to include "Mode" awareness.

**Updates:**
- **`ChatPageContext`**: Add `initialMode` or `allowedModes` to `PageContext` to support programmatic triggers.
- **`ChatMessagesContext`**:
  - Add `mode`: `'text' | 'voice'`.
  - Add `setMode(mode: 'text' | 'voice')`.
  - Add `voiceStatus`: (from `useLiveAgent`).
  - **New Method**: `addMessage(message: ChatMessage)` - We need to expose a way to manually inject messages into the history, as the voice agent will generate them asynchronously, not via the standard `sendMessage` flow.

### 3. Bridge: Voice-to-Text Sync
We need a mechanism to capture voice transcripts and insert them into the `lms-chat` message list.

- **User Input**: When `inputTranscription` is finalized (turn complete), create a `user` message.
- **Agent Output**: When `outputTranscription` is finalized, create an `agent` message.
- **Interruption**: Handle `interrupted` signals to mark messages as such or truncate them.

## Detailed Implementation Steps

### Phase 1: The `useLiveAgent` Hook
Create `src/app/lms-chat/hooks/use-live-agent.ts`.

```typescript
// Conceptual Signature
export function useLiveAgent(options: {
  apiKey: string | null;
  systemInstruction?: string;
  onTranscript?: (text: string, speaker: 'user' | 'agent', isFinal: boolean) => void;
  onError?: (error: Error) => void;
}) {
  // ... implementation from live-agent-gemini/page.tsx ...
  return {
    connect,
    disconnect,
    startPtt,
    stopPtt,
    status,
    isSpeaking,
    // ...
  };
}
```

### Phase 2: Updating `ChatContext` and Providers

1.  **Modify `ChatMessagesProvider`**:
    - Integrate `useLiveAgent` internally.
    - Retrieve API Key (likely needs a new endpoint or env var access, similar to the prototype).
    - Listen to `onTranscript`:
        - Buffer streaming text.
        - On "Final", call `setMessages` to append the new interaction.
    - Sync `PageContext` updates to the Voice Agent (e.g., if the user navigates or context changes, we might need to update the session instructions or context).

2.  **Add `setMode` logic**:
    - When switching to `'voice'`, invoke `liveAgent.connect()`.
    - When switching to `'text'`, invoke `liveAgent.disconnect()` (or keep it warm but muted, depending on UX).

### Phase 3: Programmatic Triggers
Update `PageContext` in `src/app/lms-chat/types.ts` to include mode preferences.

```typescript
export type PageContext = {
  section: string;
  detail?: string | null;
  preferredMode?: 'text' | 'voice'; // New field
};
```

In `src/app/lms-chat/page.tsx` (or specific sub-pages), we can use `useEffect` to enforce the mode:

```typescript
const { setPageContext } = useChatPageContext();
const { setMode } = useChatMessagesContext();

useEffect(() => {
  setPageContext({ 
    section: 'Oral Exam', 
    preferredMode: 'voice' 
  });
  setMode('voice');
}, []);
```

### Phase 4: UI Components

1.  **`VoiceControlBar`**:
    - A new component that appears when `mode === 'voice'`.
    - Contains: PTT Button (Hold Space/Click), Status Indicator (Connecting, Listening, Speaking), and Visualization (optional).
    - Replaces or overlays the standard `ChatInput` area.

2.  **`ModeSwitcher`**:
    - A toggle (Headphones icon vs Keyboard icon) in the `ChatInterface` header to allow manual switching.

## Challenges & Mitigations

### 1. Backend vs. Client-Side Discrepancy
- **Challenge**: The current `lms-chat` uses `agent-client` (likely server-side logic/tools). The `live-agent-gemini` is direct client-to-Gemini.
- **Implication**: The Voice Agent won't have access to the same "Tools" (RAG, Database) unless we reimplement those tools as client-side function definitions for the Live API.
- **Mitigation (Phase 1)**: Launch with "Conversational Voice" only (no deep tool integration). The voice agent receives the `pageContext` as a system instruction but doesn't execute tools.
- **Mitigation (Phase 2)**: Implement "Client-Side Tool Proxying" where the Live API calls a tool, and the client relays that to the Next.js API, then sends the result back to the Live API.

### 2. Audio Context Conflicts
- **Challenge**: Browser Autoplay policies and AudioContext limits.
- **Solution**: Ensure `AudioContext` is resumed only after a user interaction (which the "Switch to Voice Mode" button guarantees).

### 3. Token/Key Security
- **Challenge**: `live-agent-gemini` prototype fetches a key.
- **Solution**: Continue this pattern but ensure the endpoint is rate-limited and secured behind auth (if applicable).

## Code References to Modify

- **`src/app/lms-chat/types.ts`**: Add `ChatMode`, update `PageContext`, add `ChatMessage` source metadata (voice/text).
- **`src/app/lms-chat/context/chat-context.tsx`**:
    - Import `useLiveAgent` (once created).
    - Add `mode` state.
    - Handle `addMessage` logic for voice transcripts.
- **`src/app/lms-chat/components/chat-input.tsx`**: Modify to conditionally render `VoiceControlBar`.
- **`src/app/lms-chat/hooks/use-live-agent.ts`**: New file (refactored from `live-agent-gemini/page.tsx`).

## Next Steps
1.  Create `src/app/lms-chat/hooks/use-live-agent.ts`.
2.  Update `types.ts`.
3.  Wire into `ChatContext`.
4.  Build the UI controls.
