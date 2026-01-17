
import React, { useState, useRef, useCallback, useEffect } from 'react';
// Fix: Removed import of 'LiveSession' as it is no longer exported from '@google/genai'.
import { GoogleGenAI, LiveServerMessage, Modality, Blob } from '@google/genai';


export enum Speaker {
  User = 'user',
  Model = 'model',
  System = 'system',
}

export interface TranscriptEntry {
  speaker: Speaker;
  text: string;
  timestamp: number;
}

// Fix: The LiveSession type is not exported from the library, so we derive it from the connect method's return type.
type LiveSession = Awaited<ReturnType<InstanceType<typeof GoogleGenAI>['live']['connect']>>;

// --- Audio Utility Functions ---
// These are defined here to keep the file count minimal as requested.

// Decodes a base64 string into a Uint8Array.
const decode = (base64: string): Uint8Array => {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
};

// Encodes a Uint8Array into a base64 string.
const encode = (bytes: Uint8Array): string => {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
};

// Decodes raw PCM audio data into an AudioBuffer.
const decodeAudioData = async (
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number,
  numChannels: number,
): Promise<AudioBuffer> => {
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels;
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
};

// Creates a Gemini API Blob from raw audio data.
const createBlob = (data: Float32Array): Blob => {
  const l = data.length;
  const int16 = new Int16Array(l);
  for (let i = 0; i < l; i++) {
    int16[i] = data[i] * 32768;
  }
  return {
    data: encode(new Uint8Array(int16.buffer)),
    mimeType: 'audio/pcm;rate=16000',
  };
};

const MicIcon = ({ isListening }: { isListening: boolean }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 24 24"
    fill="currentColor"
    className={`w-8 h-8 transition-colors ${isListening ? 'text-red-500' : 'text-gray-400'}`}
  >
    <path d="M8.25 4.5a3.75 3.75 0 1 1 7.5 0v8.25a3.75 3.75 0 1 1-7.5 0V4.5Z" />
    <path d="M6 10.5a.75.75 0 0 1 .75.75v1.5a5.25 5.25 0 1 0 10.5 0v-1.5a.75.75 0 0 1 1.5 0v1.5a6.75 6.75 0 1 1-13.5 0v-1.5A.75.75 0 0 1 6 10.5Z" />
  </svg>
);


export default function App() {
  const [title, setTitle] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [numTurns, setNumTurns] = useState<number>(5);
  const [isSessionActive, setIsSessionActive] = useState<boolean>(false);
  const [status, setStatus] = useState<'idle' | 'connecting' | 'active' | 'processing' | 'ended' | 'error'>('idle');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [currentTurn, setCurrentTurn] = useState(0);

  const sessionRef = useRef<LiveSession | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const inputAudioContextRef = useRef<AudioContext | null>(null);
  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);

  const currentInputTranscription = useRef<string>('');
  const currentOutputTranscription = useRef<string>('');
  const nextStartTime = useRef<number>(0);
  const audioSources = useRef<Set<AudioBufferSourceNode>>(new Set());

  const cleanup = useCallback(() => {
    console.log('Cleaning up resources...');
    if (sessionRef.current) {
      sessionRef.current.close();
      sessionRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach(track => track.stop());
      mediaStreamRef.current = null;
    }
    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.disconnect();
      scriptProcessorRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (inputAudioContextRef.current && inputAudioContextRef.current.state !== 'closed') {
      inputAudioContextRef.current.close();
      inputAudioContextRef.current = null;
    }
    if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
      outputAudioContextRef.current.close();
      outputAudioContextRef.current = null;
    }
    audioSources.current.forEach(source => source.stop());
    audioSources.current.clear();
    nextStartTime.current = 0;
  }, []);

  const handleStopSession = useCallback(() => {
    setStatus('ended');
    setTranscripts(prev => [...prev, { speaker: Speaker.System, text: "Session ended by user.", timestamp: Date.now() }]);
    cleanup();
  }, [cleanup]);

  const handleStartSession = useCallback(async () => {
    if (!title || !description || numTurns <= 0) {
      setErrorMessage('Please fill out all fields and set a valid number of turns.');
      return;
    }

    cleanup(); // Clean up any previous sessions
    setErrorMessage('');
    setStatus('connecting');
    setTranscripts([{ speaker: Speaker.System, text: `Lesson started: ${title}`, timestamp: Date.now() }]);
    setCurrentTurn(1);

    try {
      if (!process.env.API_KEY) {
        throw new Error("API_KEY environment variable not set.");
      }
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });

      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } } },
          systemInstruction: description,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
        callbacks: {
          onopen: async () => {
            console.log('Session opened.');
            setStatus('active');
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            mediaStreamRef.current = stream;

            inputAudioContextRef.current = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)({ sampleRate: 16000 });
            outputAudioContextRef.current = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)({ sampleRate: 24000 });

            sourceNodeRef.current = inputAudioContextRef.current.createMediaStreamSource(stream);
            scriptProcessorRef.current = inputAudioContextRef.current.createScriptProcessor(4096, 1, 1);

            scriptProcessorRef.current.onaudioprocess = (audioProcessingEvent) => {
              const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
              const pcmBlob = createBlob(inputData);
              sessionPromise.then((session) => {
                session.sendRealtimeInput({ media: pcmBlob });
              });
            };

            sourceNodeRef.current.connect(scriptProcessorRef.current);
            scriptProcessorRef.current.connect(inputAudioContextRef.current.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            if (message.serverContent?.outputTranscription) {
              currentOutputTranscription.current += message.serverContent.outputTranscription.text;
            }
            if (message.serverContent?.inputTranscription) {
              currentInputTranscription.current += message.serverContent.inputTranscription.text;
            }

            if (message.serverContent?.turnComplete) {
              const userInput = currentInputTranscription.current.trim();
              const modelOutput = currentOutputTranscription.current.trim();

              setTranscripts(prev => {
                const newEntries: TranscriptEntry[] = [];
                if (userInput) newEntries.push({ speaker: Speaker.User, text: userInput, timestamp: Date.now() });
                if (modelOutput) newEntries.push({ speaker: Speaker.Model, text: modelOutput, timestamp: Date.now() });
                return [...prev, ...newEntries];
              });

              currentInputTranscription.current = '';
              currentOutputTranscription.current = '';

              setCurrentTurn(prevTurn => {
                const nextTurn = prevTurn + 1;
                if (nextTurn > numTurns) {
                  console.log('Max turns reached. Ending session.');
                  setStatus('ended');
                  setTranscripts(prev => [...prev, { speaker: Speaker.System, text: "Maximum conversation turns reached. Session complete.", timestamp: Date.now() }]);
                  cleanup();
                }
                return nextTurn;
              });
            }

            const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64Audio && outputAudioContextRef.current) {
              const outCtx = outputAudioContextRef.current;
              nextStartTime.current = Math.max(nextStartTime.current, outCtx.currentTime);
              const audioBuffer = await decodeAudioData(decode(base64Audio), outCtx, 24000, 1);
              const source = outCtx.createBufferSource();
              source.buffer = audioBuffer;
              source.connect(outCtx.destination);
              source.addEventListener('ended', () => audioSources.current.delete(source));
              source.start(nextStartTime.current);
              nextStartTime.current += audioBuffer.duration;
              audioSources.current.add(source);
            }

            if (message.serverContent?.interrupted) {
              audioSources.current.forEach(source => source.stop());
              audioSources.current.clear();
              nextStartTime.current = 0;
            }
          },
          onerror: (e: ErrorEvent) => {
            console.error('Session error:', e);
            setErrorMessage(`Session error: ${e.message}`);
            setStatus('error');
            cleanup();
          },
          onclose: () => {
            console.log('Session closed.');
            if (status !== 'ended') {
              setStatus('ended');
            }
            cleanup();
          },
        },
      });

      sessionRef.current = await sessionPromise;
      setIsSessionActive(true);

      // Kickstart the conversation by sending an initial prompt to the AI.
      // This will make the AI greet the user and start the lesson.
      sessionRef.current.sendRealtimeInput({
        text: "Start the lesson. Greet the student and introduce yourself based on your persona."
      });

    } catch (error) {
      console.error('Failed to start session:', error);
      setErrorMessage(error instanceof Error ? error.message : "An unknown error occurred.");
      setStatus('error');
      cleanup();
    }
  }, [title, description, numTurns, cleanup, status]);

  useEffect(() => {
    return () => {
      cleanup();
    };
  }, [cleanup]);

  const renderSetupForm = () => (
    <div className="w-full max-w-2xl mx-auto bg-gray-800 rounded-2xl shadow-lg p-8 space-y-6 animate-fade-in">
      <div className="text-center">
        <h1 className="text-4xl font-bold text-cyan-400">AI Teaching Assistant Creator</h1>
        <p className="text-gray-400 mt-2">Design your custom AI tutor for an interactive voice lesson.</p>
      </div>

      {errorMessage && <div className="bg-red-900/50 border border-red-500 text-red-300 px-4 py-3 rounded-lg text-center">{errorMessage}</div>}

      <div className="space-y-4">
        <div>
          <label htmlFor="title" className="block text-sm font-medium text-gray-300 mb-1">Lesson Title</label>
          <input
            type="text"
            id="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g., Introduction to Photosynthesis"
            className="w-full bg-gray-700 border border-gray-600 rounded-md px-3 py-2 text-white placeholder-gray-500 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition"
          />
        </div>
        <div>
          <label htmlFor="description" className="block text-sm font-medium text-gray-300 mb-1">Assistant's Persona & Goal (System Prompt)</label>
          <textarea
            id="description"
            rows={5}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="e.g., You are a friendly botanist named Professor Sprout. Your goal is to explain photosynthesis to a 5th grader in simple terms. Be encouraging and ask questions to check for understanding."
            className="w-full bg-gray-700 border border-gray-600 rounded-md px-3 py-2 text-white placeholder-gray-500 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition"
          />
        </div>
        <div>
          <label htmlFor="numTurns" className="block text-sm font-medium text-gray-300 mb-1">Conversation Turns</label>
          <input
            type="number"
            id="numTurns"
            min="1"
            max="20"
            value={numTurns}
            onChange={(e) => setNumTurns(parseInt(e.target.value, 10))}
            className="w-full bg-gray-700 border border-gray-600 rounded-md px-3 py-2 text-white placeholder-gray-500 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition"
          />
          <p className="text-xs text-gray-500 mt-1">A "turn" consists of one user utterance and one AI response.</p>
        </div>
      </div>

      <button
        onClick={handleStartSession}
        disabled={status === 'connecting'}
        className="w-full bg-cyan-600 hover:bg-cyan-500 disabled:bg-gray-600 disabled:cursor-not-allowed text-white font-bold py-3 px-4 rounded-lg text-lg transition-transform transform hover:scale-105"
      >
        {status === 'connecting' ? 'Connecting...' : 'Start Teaching Assistant'}
      </button>
    </div>
  );

  const renderSessionView = () => (
    <div className="w-full max-w-4xl mx-auto h-[90vh] bg-gray-800 rounded-2xl shadow-lg p-6 flex flex-col animate-fade-in">
      <div className="flex justify-between items-center border-b border-gray-700 pb-4 mb-4">
        <div>
          <h1 className="text-2xl font-bold text-cyan-400">{title}</h1>
          <p className="text-gray-400 text-sm">Turn {Math.min(currentTurn, numTurns)} / {numTurns}</p>
        </div>
        <div className="flex items-center space-x-4">
          <div className="flex items-center space-x-2">
            <MicIcon isListening={status === 'active'} />
            <span className="capitalize text-gray-300">{status}</span>
          </div>
          <button
            onClick={() => {
              handleStopSession();
              setIsSessionActive(false);
            }}
            className="bg-red-600 hover:bg-red-500 text-white font-bold py-2 px-4 rounded-lg transition"
          >
            End Lesson
          </button>
        </div>
      </div>

      <div className="flex-grow overflow-y-auto pr-2 space-y-4">
        {transcripts.map((entry, index) => (
          <div key={`${entry.speaker}-${entry.timestamp}-${index}`} className={`flex flex-col ${entry.speaker === Speaker.User ? 'items-end' :
              entry.speaker === Speaker.Model ? 'items-start' : 'items-center'
            }`}>
            <div className={`max-w-xl p-3 rounded-lg ${entry.speaker === Speaker.User ? 'bg-cyan-800' :
                entry.speaker === Speaker.Model ? 'bg-gray-700' : 'bg-transparent text-gray-500 italic text-sm'
              }`}>
              <p className="text-white whitespace-pre-wrap">{entry.text}</p>
            </div>
            <span className="text-xs text-gray-500 mt-1">
              {entry.speaker !== Speaker.System && `${entry.speaker.charAt(0).toUpperCase() + entry.speaker.slice(1)}`}
            </span>
          </div>
        ))}
      </div>

      {status === 'ended' && (
        <div className="text-center p-4 border-t border-gray-700 mt-4">
          <p className="text-lg text-cyan-400 font-semibold mb-4">Lesson Complete!</p>
          <button
            onClick={() => {
              setIsSessionActive(false);
              setStatus('idle');
            }}
            className="bg-cyan-600 hover:bg-cyan-500 text-white font-bold py-2 px-6 rounded-lg transition"
          >
            Create a New Assistant
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      {isSessionActive ? renderSessionView() : renderSetupForm()}
    </div>
  );
}
