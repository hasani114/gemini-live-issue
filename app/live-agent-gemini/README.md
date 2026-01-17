# Gemini Live Audio Agent

This artifact implements a real-time, voice-enabled AI agent using the **Google Gemini Multimodal Live API** (`@google/genai`). It features a "Push-to-Talk" (PTT) interface designed to provide robust control over the conversation flow, preventing common issues like accidental interruptions or "stuck" audio states.

## Features

*   **Real-time Voice Interaction:** Low-latency full-duplex communication with Gemini.
*   **Push-to-Talk (PTT):** Manual control over the microphone to ensure precise turn-taking.
*   **Live Transcriptions:** Real-time text streaming of both user input and AI responses.
*   **System Logs:** A built-in debug console to monitor connection status, VAD events, and errors.
*   **Visual Feedback:** Reactive UI elements showing connection state and microphone activity.

## Architecture & Key Files

### 1. `page.tsx` (The Client)
The main React component that handles:
*   **Session Management:** Establishes the WebSocket connection via `ai.live.connect()`.
*   **Audio Processing:** Captures microphone input using `AudioContext` and `ScriptProcessorNode`.
*   **State Management:** Tracks PTT state, connection status, and conversation history.
*   **Rendering:** Displays the transcripts, controls, and logs using `shadcn/ui` components.

### 2. `audio-utils.ts`
Helper functions for raw audio manipulation:
*   `createBlob()`: Converts raw Float32 PCM data into the base64 format expected by the Gemini API.
*   `decodeAudioData()`: Decodes the raw PCM chunks received from Gemini into playable `AudioBuffer` objects.
*   `encode/decode`: Base64 utilities.

### 3. `api/key/route.ts` (The Server)
A secure endpoint to retrieve the `GEMINI_API_KEY` from server-side environment variables (`.env.local`). This prevents embedding the API key directly in the client bundle while allowing the client to initiate the direct WebSocket connection to Google.

## Gemini SDK & Implementation Details

### 1. Connection Setup
We use the `gemini-2.5-flash-native-audio-preview-09-2025` model, which supports native audio input and output.

```typescript
const session = await ai.live.connect({
  model: 'gemini-2.5-flash-native-audio-preview-09-2025',
  config: {
    responseModalities: [Modality.AUDIO], // We want audio back
    inputAudioTranscription: {},          // Transcribe what I say
    outputAudioTranscription: {},         // Transcribe what AI says
    // ...
  }
});
```

### 2. The VAD (Voice Activity Detection) Solution
By default, Gemini uses **Server-Side VAD** to automatically detect when the user stops speaking. While convenient, this can be problematic for a "Push-to-Talk" experience because:
*   It might interrupt the user if they pause to think while holding the button.
*   It might fail to detect the end of a short command.

**Our Solution: Manual VAD Control**
We explicitly **disable** the automatic VAD and take full responsibility for signaling the start and end of a turn.

**Step A: Disable Auto VAD**
In the connection config:
```typescript
realtimeInputConfig: {
    automaticActivityDetection: { disabled: true }
}
```

**Step B: Signal Activity Manually**
*   **On Button Press:** We send an `activityStart` signal.
    ```typescript
    session.sendRealtimeInput({ activityStart: {} });
    ```
*   **On Button Release:** We send an `activityEnd` signal. This effectively tells the model "I am done, please respond now."
    ```typescript
    session.sendRealtimeInput({ activityEnd: {} });
    ```

This ensures the AI *never* interrupts the user while the button is held, and *always* responds immediately when the button is released.

### 3. Initializing the Conversation
Since VAD is disabled, sending a simple text greeting doesn't automatically trigger a response (the model waits for an "end" signal). To kickstart the conversation, we use `sendClientContent` with `turnComplete: true`:

```typescript
// Send initial prompt as a completed turn
const initialTurns = [{ 
  role: "user", 
  parts: [{ text: "Hello! I'm ready to start..." }] 
}];
session.sendClientContent({ turns: initialTurns, turnComplete: true });
```

## Usage

1.  Ensure `GEMINI_API_KEY` is set in your `.env.local`.
2.  Navigate to `/live-agent-gemini`.
3.  Click **"Start Live Session"**.
4.  **Hold Spacebar** or click the **"Hold to Talk"** button to speak.
5.  Release to hear the response.
