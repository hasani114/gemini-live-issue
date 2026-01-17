"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, MessageCircle, Mic, MicOff, ShieldCheck, Sparkles, Volume2, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { GoogleGenAI, LiveServerMessage, Modality } from "@google/genai";
import { createBlob, decode, decodeAudioData } from "@/lib/audio-utils";

// Define types locally since we don't have the full library types exported sometimes
type LiveSession = Awaited<ReturnType<InstanceType<typeof GoogleGenAI>['live']['connect']>>;

enum Speaker {
    User = 'user',
    Model = 'model',
    System = 'system',
}

interface TranscriptEntry {
    speaker: Speaker;
    text: string;
    timestamp: number;
}

interface LogEntry {
    timestamp: string;
    message: string;
    category: 'system' | 'user' | 'ai' | 'error';
}

export default function LiveAgentGemini() {
    // Setup state
    const [apiKey, setApiKey] = useState<string | null>(null);
    const [title] = useState<string>('Helpful AI Assistant');
    const [description, setDescription] = useState<string>(
        'You are a helpful and concise AI assistant. You are pleasant to talk to.'
    );
    const [isSessionActive, setIsSessionActive] = useState<boolean>(false);
    const [status, setStatus] = useState<'idle' | 'connecting' | 'active' | 'processing' | 'ended' | 'error'>('idle');
    const [errorMessage, setErrorMessage] = useState<string>('');
    const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
    const [logs, setLogs] = useState<LogEntry[]>([]);
    const [realtimeInput, setRealtimeInput] = useState<string>('');
    const [realtimeOutput, setRealtimeOutput] = useState<string>('');

    const bottomRef = useRef<HTMLDivElement>(null);
    const logsBottomRef = useRef<HTMLDivElement>(null);

    // PTT State
    const [isPttActive, setIsPttActive] = useState<boolean>(false);
    const isPttActiveRef = useRef<boolean>(false);

    // Audio/Session refs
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

    // Helper for adding logs
    const addLog = useCallback((message: string, category: LogEntry['category'] = 'system') => {
        const entry: LogEntry = {
            timestamp: new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 }),
            message,
            category
        };
        setLogs(prev => [...prev.slice(-99), entry]); // Keep last 100 logs
        console.log(`[${category.toUpperCase()}] ${message}`);
    }, []);

    // Fetch API Key on mount
    useEffect(() => {
        // Wrap in timeout to avoid setState warning in strict mode
        const timer = setTimeout(() => {
            addLog("Initializing... Fetching API Key", 'system');
        }, 0);

        fetch('/live-agent-gemini/api/key')
            .then(res => res.json())
            .then(data => {
                if (data.key) {
                    setApiKey(data.key);
                    setTimeout(() => addLog("API Key loaded successfully", 'system'), 0);
                } else {
                    setErrorMessage('Failed to load API Key');
                    setTimeout(() => addLog("Failed to load API Key: No key in response", 'error'), 0);
                }
            })
            .catch(err => {
                setErrorMessage('Failed to load API Key: ' + err.message);
                setTimeout(() => addLog(`Failed to load API Key: ${err.message}`, 'error'), 0);
            });

        return () => clearTimeout(timer);
    }, [addLog]);

    // Capture Console Errors
    useEffect(() => {
        const originalConsoleError = console.error;

        console.error = (...args) => {
            const message = args.map(arg =>
                typeof arg === 'object' ? JSON.stringify(arg) : String(arg)
            ).join(' ');

            addLog(`[Console Error] ${message}`, 'error');
            originalConsoleError.apply(console, args);
        };

        const handleWindowError = (event: ErrorEvent) => {
            addLog(`[Global Error] ${event.message}`, 'error');
        };

        const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
            addLog(`[Unhandled Rejection] ${event.reason}`, 'error');
        };

        window.addEventListener('error', handleWindowError);
        window.addEventListener('unhandledrejection', handleUnhandledRejection);

        return () => {
            console.error = originalConsoleError;
            window.removeEventListener('error', handleWindowError);
            window.removeEventListener('unhandledrejection', handleUnhandledRejection);
        };
    }, [addLog]);

    // Scroll to bottom of transcripts
    useEffect(() => {
        bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }, [transcripts.length, realtimeInput, realtimeOutput]);

    // Scroll to bottom of logs
    useEffect(() => {
        logsBottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }, [logs.length]);

    const cleanup = useCallback(() => {
        setTimeout(() => addLog('Cleaning up resources...', 'system'), 0);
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
        setIsPttActive(false);
        isPttActiveRef.current = false;
    }, [addLog]);

    const handleStopSession = useCallback(() => {
        setTimeout(() => addLog("User requested stop session", 'user'), 0);
        setStatus('ended');
        setTranscripts(prev => [...prev, { speaker: Speaker.System, text: "Session ended.", timestamp: Date.now() }]);
        cleanup();
        setIsSessionActive(false);
    }, [cleanup, addLog]);

    const handlePttStart = useCallback(() => {
        if (!isSessionActive || isPttActiveRef.current) return;

        setTimeout(() => addLog("PTT Pressed - Microphone Active", 'user'), 0);
        isPttActiveRef.current = true;
        setIsPttActive(true);

        // Send activityStart signal
        if (sessionRef.current) {
            try {
                sessionRef.current.sendRealtimeInput({ activityStart: {} });
            } catch (e) {
                console.debug('Failed to send activityStart:', e);
            }
        }

        // Interrupt existing audio
        if (audioSources.current.size > 0) {
            setTimeout(() => addLog(`Interrupting ${audioSources.current.size} active audio sources`, 'system'), 0);
            audioSources.current.forEach(source => source.stop());
            audioSources.current.clear();
        }

        if (outputAudioContextRef.current) {
            nextStartTime.current = outputAudioContextRef.current.currentTime;
        }
    }, [isSessionActive, addLog]);

    const handlePttEnd = useCallback(() => {
        if (!isSessionActive || !isPttActiveRef.current) return;

        setTimeout(() => addLog("PTT Released - Microphone Muted", 'user'), 0);
        isPttActiveRef.current = false;
        setIsPttActive(false);

        // Send activityEnd signal to trigger response
        if (sessionRef.current) {
            try {
                setTimeout(() => addLog("Sending activityEnd signal...", 'system'), 0);
                sessionRef.current.sendRealtimeInput({ activityEnd: {} });
            } catch (e) {
                console.debug('Failed to send activityEnd:', e);
                setTimeout(() => addLog(`Error sending activityEnd: ${e}`, 'error'), 0);
            }
        }
    }, [isSessionActive, addLog]);

    // Spacebar PTT
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.code === 'Space' && !e.repeat && document.activeElement?.tagName !== 'TEXTAREA' && document.activeElement?.tagName !== 'INPUT') {
                e.preventDefault();
                handlePttStart();
            }
        };
        const handleKeyUp = (e: KeyboardEvent) => {
            if (e.code === 'Space' && document.activeElement?.tagName !== 'TEXTAREA' && document.activeElement?.tagName !== 'INPUT') {
                e.preventDefault();
                handlePttEnd();
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
        };
    }, [handlePttStart, handlePttEnd]);


    const handleStartSession = useCallback(async () => {
        if (!apiKey) {
            setErrorMessage('API Key not loaded yet.');
            return;
        }

        cleanup();
        setErrorMessage('');
        setStatus('connecting');
        setTranscripts([
            { speaker: Speaker.System, text: `Session started: ${title}`, timestamp: Date.now() }
        ]);
        setTimeout(() => addLog("Starting session...", 'system'), 0);

        try {
            const ai = new GoogleGenAI({ apiKey });

            const sessionPromise = ai.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                config: {
                    responseModalities: [Modality.AUDIO],
                    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } } },
                    systemInstruction: { parts: [{ text: description }] },
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                    realtimeInputConfig: {
                        automaticActivityDetection: { disabled: true }
                    }
                },
                callbacks: {
                    onopen: async () => {
                        setTimeout(() => addLog("WebSocket Connected", 'system'), 0);
                        setStatus('active');
                        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                        setTimeout(() => addLog("Microphone access granted", 'system'), 0);
                        mediaStreamRef.current = stream;

                        const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
                        inputAudioContextRef.current = new AudioContextClass({ sampleRate: 16000 });
                        outputAudioContextRef.current = new AudioContextClass({ sampleRate: 24000 });

                        sourceNodeRef.current = inputAudioContextRef.current.createMediaStreamSource(stream);
                        scriptProcessorRef.current = inputAudioContextRef.current.createScriptProcessor(2048, 1, 1);

                        scriptProcessorRef.current.onaudioprocess = (audioProcessingEvent: AudioProcessingEvent) => {
                            const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);

                            if (isPttActiveRef.current) {
                                const pcmBlob = createBlob(inputData);
                                sessionPromise.then((session) => {
                                    try {
                                        session.sendRealtimeInput({ media: pcmBlob });
                                    } catch (e) {
                                        addLog(`Send failed (session likely closed): ${e}`, 'error');
                                    }
                                });
                            }
                        };

                        sourceNodeRef.current.connect(scriptProcessorRef.current);
                        scriptProcessorRef.current.connect(inputAudioContextRef.current.destination);
                    },
                    onmessage: async (message: LiveServerMessage) => {
                        // Handle transcription updates
                        if (message.serverContent?.outputTranscription) {
                            const text = message.serverContent.outputTranscription.text;
                            currentOutputTranscription.current += text;
                            setRealtimeOutput(currentOutputTranscription.current);
                        }
                        if (message.serverContent?.inputTranscription) {
                            const text = message.serverContent.inputTranscription.text;
                            currentInputTranscription.current += text;
                            setRealtimeInput(currentInputTranscription.current);
                        }

                        if (message.serverContent?.turnComplete) {
                            setTimeout(() => addLog("Turn Complete (Activity End)", 'ai'), 0);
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
                            setRealtimeInput('');
                            setRealtimeOutput('');
                        }

                        // Handle Audio Output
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
                            // addLog(`Queued audio chunk (${(audioBuffer.duration * 1000).toFixed(0)}ms)`, 'ai'); // Optional verbose log
                        }

                        if (message.serverContent?.interrupted) {
                            setTimeout(() => addLog("Interrupted by Server", 'system'), 0);
                            audioSources.current.forEach(source => source.stop());
                            audioSources.current.clear();
                            if (outputAudioContextRef.current) {
                                nextStartTime.current = outputAudioContextRef.current.currentTime;
                            }

                            // Commit partial model transcript if interrupted
                            const partialOutput = currentOutputTranscription.current.trim();
                            if (partialOutput) {
                                setTranscripts(prev => [...prev, { speaker: Speaker.Model, text: partialOutput + " [Interrupted]", timestamp: Date.now() }]);
                            }
                            currentOutputTranscription.current = '';
                            setRealtimeOutput('');
                        }
                    },
                    onerror: (e: ErrorEvent) => {
                        console.error('Session error:', e);
                        setErrorMessage(`Session error: ${e.message}`);
                        setStatus('error');
                        setTimeout(() => addLog(`WebSocket Error: ${e.message}`, 'error'), 0);
                        cleanup();
                    },
                    onclose: () => {
                        setTimeout(() => addLog("WebSocket Closed", 'system'), 0);
                        if (status !== 'ended') {
                            setStatus('ended');
                        }
                        cleanup();
                    },
                },
            });

            sessionRef.current = await sessionPromise;
            setIsSessionActive(true);



        } catch (error) {
            console.error('Failed to start session:', error);
            setErrorMessage(error instanceof Error ? error.message : "An unknown error occurred.");
            setStatus('error');
            setTimeout(() => addLog(`Start Session Error: ${error}`, 'error'), 0);
            cleanup();
        }
    }, [apiKey, title, description, cleanup, status, addLog]);

    useEffect(() => {
        return () => {
            cleanup();
        };
    }, [cleanup]);

    return (
        <div className="flex min-h-screen h-screen overflow-hidden flex-col bg-slate-50">
            <header className="border-b border-slate-200 bg-white shrink-0">
                <div className="mx-auto flex w-full max-w-6xl items-center justify-between px-6 py-4">
                    <div>
                        <p className="text-xs uppercase tracking-wide text-slate-400">
                            Live Agent Prototype
                        </p>
                        <h1 className="text-lg font-semibold text-slate-900">
                            Gemini Live Audio Agent
                        </h1>
                    </div>
                    <div className="flex items-center gap-3 text-sm text-slate-500">
                        <ShieldCheck className="h-5 w-5 text-emerald-500" />
                        <span>Secure Session</span>
                    </div>
                </div>
            </header>

            <div className="flex flex-1 min-h-0 flex-col lg:flex-row">
                {/* Main Workspace / Dashboard Area */}
                <section className="flex min-h-[320px] flex-1 flex-col justify-center gap-6 bg-gradient-to-br from-slate-900 via-indigo-900 to-slate-800 px-8 py-12 text-white lg:w-[70%] lg:min-h-0">
                    <div className="mx-auto w-full max-w-3xl space-y-6">
                        <div className="flex items-center gap-3 text-indigo-200">
                            <MessageCircle className="h-5 w-5" />
                            <span className="text-sm font-semibold uppercase tracking-wide">
                                Live Context
                            </span>
                        </div>
                        <h2 className="text-4xl font-semibold leading-tight">
                            Voice-enabled Workflow
                        </h2>
                        <p className="text-base text-indigo-100">
                            Use your voice to interact with the AI agent. The agent hears you and responds in real-time.
                        </p>

                        <div className="grid gap-5 sm:grid-cols-2">
                            <Card className="border-white/20 bg-white/10 text-white backdrop-blur">
                                <CardHeader className="space-y-1">
                                    <p className="text-xs uppercase tracking-wide text-indigo-200">
                                        Status
                                    </p>
                                    <CardTitle className="text-xl">
                                        {status === 'active' ? (isPttActive ? 'Transmitting...' : 'Waiting for Input') : status === 'connecting' ? 'Connecting...' : 'Ready'}
                                    </CardTitle>
                                    <CardDescription className="text-indigo-100">
                                        {status === 'active' ? 'Hold Spacebar or Button to talk.' : 'Start the session to begin.'}
                                    </CardDescription>
                                </CardHeader>
                            </Card>

                            <Card className="border-white/20 bg-white/10 text-white backdrop-blur">
                                <CardHeader className="space-y-1">
                                    <p className="text-xs uppercase tracking-wide text-indigo-200">
                                        Controls
                                    </p>
                                    <div className="flex gap-4 pt-2 flex-wrap">
                                        {!isSessionActive ? (
                                            <Button onClick={handleStartSession} disabled={!apiKey || status === 'connecting'} className="bg-emerald-500 hover:bg-emerald-600 text-white border-none w-full sm:w-auto">
                                                {status === 'connecting' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Mic className="mr-2 h-4 w-4" />}
                                                Start Live Session
                                            </Button>
                                        ) : (
                                            <>
                                                <Button
                                                    onMouseDown={handlePttStart}
                                                    onMouseUp={handlePttEnd}
                                                    onTouchStart={(e) => { e.preventDefault(); handlePttStart(); }}
                                                    onTouchEnd={(e) => { e.preventDefault(); handlePttEnd(); }}
                                                    className={cn(
                                                        "flex-1 border-none transition-all active:scale-95 select-none min-w-[140px]",
                                                        isPttActive ? "bg-red-500 hover:bg-red-600 animate-pulse" : "bg-cyan-600 hover:bg-cyan-500"
                                                    )}
                                                >
                                                    <Mic className="mr-2 h-4 w-4" />
                                                    {isPttActive ? 'Release to Send' : 'Hold to Talk'}
                                                </Button>
                                                <Button onClick={handleStopSession} variant="destructive" className="w-auto">
                                                    <MicOff className="h-4 w-4" />
                                                </Button>
                                            </>
                                        )}
                                    </div>
                                </CardHeader>
                            </Card>
                        </div>
                        {errorMessage && (
                            <div className="bg-red-500/20 border border-red-500/50 p-4 rounded-md text-red-200">
                                {errorMessage}
                            </div>
                        )}
                    </div>

                    {/* Logs Section */}
                    <div className="mx-auto w-full max-w-3xl">
                        <div className="rounded-lg border border-white/10 bg-black/20 backdrop-blur overflow-hidden flex flex-col h-48">
                            <div className="bg-black/40 px-4 py-2 flex items-center gap-2 border-b border-white/10">
                                <Terminal className="h-4 w-4 text-indigo-300" />
                                <span className="text-xs font-mono text-indigo-200">System Logs</span>
                            </div>
                            <ScrollArea className="flex-1 p-2 font-mono text-xs">
                                {logs.length === 0 && <div className="text-gray-500 italic p-2">System idle...</div>}
                                {logs.map((log, i) => (
                                    <div key={i} className="mb-1 flex gap-2">
                                        <span className="text-gray-500 shrink-0">[{log.timestamp}]</span>
                                        <span className={cn(
                                            "break-all",
                                            log.category === 'error' ? "text-red-400" :
                                                log.category === 'user' ? "text-emerald-400" :
                                                    log.category === 'ai' ? "text-cyan-400" : "text-gray-300"
                                        )}>
                                            {log.message}
                                        </span>
                                    </div>
                                ))}
                                <div ref={logsBottomRef} />
                            </ScrollArea>
                        </div>
                    </div>

                </section>

                {/* Sidebar / Interaction Area */}
                <aside className="flex w-full flex-col border-t border-slate-200 bg-white lg:w-[30%] lg:border-l h-full min-h-0 overflow-hidden">
                    <Card className="h-full rounded-none border-0 shadow-none flex flex-col">
                        <CardHeader className="space-y-3 border-b border-slate-100 shrink-0">
                            <div className="flex items-center gap-3">
                                <div className={`flex h-10 w-10 items-center justify-center rounded-full transition-colors ${status === 'active' ? 'bg-emerald-100 text-emerald-600 animate-pulse' : 'bg-indigo-50 text-indigo-600'}`}>
                                    {status === 'active' ? <Volume2 className="h-5 w-5" /> : <Sparkles className="h-5 w-5" />}
                                </div>
                                <div>
                                    <CardTitle className="text-lg">Live Transcript</CardTitle>
                                    <CardDescription>
                                        {isSessionActive ? "Conversation in progress..." : "Configure and start."}
                                    </CardDescription>
                                </div>
                            </div>

                            {!isSessionActive && (
                                <div className="space-y-2 pt-2">
                                    <label className="text-xs font-medium text-slate-500">System Prompt</label>
                                    <Textarea
                                        value={description}
                                        onChange={(e) => setDescription(e.target.value)}
                                        className="text-xs h-20 bg-slate-50"
                                        placeholder="Define agent persona..."
                                    />
                                </div>
                            )}
                        </CardHeader>

                        <CardContent className="relative flex-1 w-full min-h-0 overflow-hidden p-0">
                            <ScrollArea className="h-full px-6 py-4">
                                <div className="flex flex-col gap-4 pb-4">
                                    {transcripts.length === 0 && !realtimeInput && !realtimeOutput && (
                                        <div className="text-center text-slate-400 text-sm py-10">
                                            No transcript yet. Start a session to speak with the agent.
                                        </div>
                                    )}
                                    {transcripts.map((entry, i) => (
                                        <MessageBubble key={i} entry={entry} />
                                    ))}
                                    {realtimeInput && (
                                        <MessageBubble
                                            entry={{ speaker: Speaker.User, text: realtimeInput, timestamp: 0 }}
                                        />
                                    )}
                                    {realtimeOutput && (
                                        <MessageBubble
                                            entry={{ speaker: Speaker.Model, text: realtimeOutput, timestamp: 0 }}
                                        />
                                    )}
                                    <div ref={bottomRef} />
                                </div>
                            </ScrollArea>
                        </CardContent>
                    </Card>
                </aside>
            </div>
        </div>
    );
}

const bubbleStyles: Record<Speaker, string> = {
    [Speaker.System]:
        "bg-slate-100 text-slate-600 border border-slate-200 shadow-sm self-center text-xs font-mono",
    [Speaker.User]:
        "bg-indigo-600 text-white shadow-lg ml-auto rounded-tr-none border border-indigo-500/30",
    [Speaker.Model]:
        "bg-white text-slate-900 border border-slate-200 shadow-sm rounded-tl-none",
};

function MessageBubble({ entry }: { entry: TranscriptEntry }) {
    return (
        <div
            className={cn(
                "max-w-[90%] rounded-2xl px-4 py-3 text-sm leading-relaxed",
                bubbleStyles[entry.speaker],
            )}
        >
            <p className="whitespace-pre-wrap">{entry.text}</p>
            <span className="mt-2 block text-[11px] uppercase tracking-wide opacity-70">
                {entry.speaker}
            </span>
        </div>
    );
}
