import React, { useRef, useState, useEffect } from 'react';
import { Upload, Play, Square, Video, Mic, CheckCircle } from 'lucide-react';
import { CanvasOverlay } from './CanvasOverlay';

interface VideoPanelProps {
  onResult: (result: any) => void;
  latestBbox: [number, number, number, number] | null;
}

export const VideoPanel: React.FC<VideoPanelProps> = ({ onResult, latestBbox }) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<'disconnected' | 'connecting' | 'connected'>('disconnected');
  const [videoDimensions, setVideoDimensions] = useState({ width: 0, height: 0 });
  
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const captureIntervalRef = useRef<number | null>(null);
  
  // Audio context refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const audioProcessorRef = useRef<ScriptProcessorNode | null>(null);
  // Use a ref so onaudioprocess (a stale closure) can always read the current value
  const isPlayingRef = useRef<boolean>(false);

  // Setup WebSocket
  useEffect(() => {
    connectWebSocket();
    return () => {
      cleanup();
    };
  }, []);

  const connectWebSocket = () => {
    setWsStatus('connecting');
    const wsUrl = import.meta.env.VITE_WS_URL || 'ws://localhost:8000/ws/stream';
    const ws = new WebSocket(wsUrl);
    
    ws.onopen = () => {
      console.log('WebSocket Connected');
      setWsStatus('connected');
    };
    
    ws.onmessage = (event) => {
      try {
        const result = JSON.parse(event.data);
        onResult(result);
      } catch (e) {
        console.error("Failed to parse WS message", e);
      }
    };
    
    ws.onclose = () => {
      console.log('WebSocket Disconnected');
      setWsStatus('disconnected');
      // Reconnect logic could go here
    };

    wsRef.current = ws;
  };

  const cleanup = () => {
    if (captureIntervalRef.current) clearInterval(captureIntervalRef.current);
    if (wsRef.current) wsRef.current.close();
    
    if (audioProcessorRef.current) {
      audioProcessorRef.current.disconnect();
    }
    if (audioSourceRef.current) {
      audioSourceRef.current.disconnect();
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
  };

  const startAnalysis = async () => {
    if (!videoRef.current || !canvasRef.current || wsRef.current?.readyState !== WebSocket.OPEN) return;
    
    // Setup audio capture before playing — it needs the video element
    setupAudioCapture();

    // Resume audio context if suspended (browser policy)
    if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
        await audioCtxRef.current.resume();
    }

    videoRef.current.play();
    isPlayingRef.current = true;
    setIsPlaying(true);

    const video = videoRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    
    // Match the extension's target resolution
    const targetWidth = 320;
    const targetHeight = 180;
    
    // Video Frame Loop
    captureIntervalRef.current = window.setInterval(() => {
      if (!ctx || video.paused || video.ended) return;
      
      // Draw video frame to canvas, downscaled
      ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
      
      // Convert to JPEG
      canvas.toBlob((blob) => {
        if (!blob || wsRef.current?.readyState !== WebSocket.OPEN) return;
        
        // Protocol: JSON header, then Binary blob
        const frameId = Date.now();
        const header = JSON.stringify({
          type: "video",
          frame_id: frameId,
          timestamp: video.currentTime
        });
        
        wsRef.current.send(header);
        wsRef.current.send(blob);
      }, 'image/jpeg', 0.5); // Quality 0.5
      
    }, 400); // Every 400ms exactly like the extension
  };

  const stopAnalysis = () => {
    if (videoRef.current) videoRef.current.pause();
    isPlayingRef.current = false;
    setIsPlaying(false);
    if (captureIntervalRef.current) clearInterval(captureIntervalRef.current);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Reset previous state
    stopAnalysis();
    if (videoSrc) URL.revokeObjectURL(videoSrc);
    
    const url = URL.createObjectURL(file);
    setVideoSrc(url);
    // Audio capture is set up in startAnalysis, not here, to avoid stale closures
  };
  
  const setupAudioCapture = () => {
      if (!videoRef.current) return;
      
      try {
          if (!audioCtxRef.current) {
              // IMPORTANT: Use the NATIVE sample rate (e.g. 44100/48000 Hz) so audio
              // plays back clearly through speakers. Forcing 16000 Hz here causes
              // muffled/silent audio because the OS must resample twice (down then up).
              // We manually downsample the captured data to 16kHz before sending.
              audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)();
              const nativeSampleRate = audioCtxRef.current.sampleRate;
              
              audioSourceRef.current = audioCtxRef.current.createMediaElementSource(videoRef.current);
              
              // We use ScriptProcessor for cross-browser simplicity in a test harness
              audioProcessorRef.current = audioCtxRef.current.createScriptProcessor(4096, 1, 1);
              
              // audio source → processor (capture) → destination (speakers)
              audioSourceRef.current.connect(audioProcessorRef.current);
              audioSourceRef.current.connect(audioCtxRef.current.destination); // parallel path: always audible
              audioProcessorRef.current.connect(audioCtxRef.current.destination);

              let audioBuffer: Float32Array[] = [];
              let samplesCaptured = 0;
              const targetSamples = nativeSampleRate * 2; // ~2 seconds at native rate
              
              audioProcessorRef.current.onaudioprocess = (e) => {
                  // Use the ref, not the React state, to avoid stale closure bug
                  if (!isPlayingRef.current || wsRef.current?.readyState !== WebSocket.OPEN) return;
                  
                  const inputData = e.inputBuffer.getChannelData(0);
                  audioBuffer.push(new Float32Array(inputData));
                  samplesCaptured += inputData.length;
                  
                  if (samplesCaptured >= targetSamples) {
                      // Combine all buffered chunks
                      const combined = new Float32Array(samplesCaptured);
                      let offset = 0;
                      for (const buf of audioBuffer) {
                          combined.set(buf, offset);
                          offset += buf.length;
                      }

                      // Downsample from native rate to 16000 Hz for the backend
                      const targetRate = 16000;
                      const ratio = nativeSampleRate / targetRate;
                      const downsampled = new Float32Array(Math.floor(combined.length / ratio));
                      for (let i = 0; i < downsampled.length; i++) {
                          downsampled[i] = combined[Math.round(i * ratio)];
                      }
                      
                      // Protocol: JSON header, then Binary PCM bytes
                      const header = JSON.stringify({
                          type: "audio",
                          timestamp: videoRef.current?.currentTime || 0,
                          sampleRate: targetRate,
                          samples: downsampled.length,
                      });
                      
                      wsRef.current?.send(header);
                      wsRef.current?.send(new Uint8Array(downsampled.buffer));
                      
                      // Reset buffer
                      audioBuffer = [];
                      samplesCaptured = 0;
                  }
              };
          }
      } catch (err) {
          console.error("Audio setup failed:", err);
      }
  };

  // Keep track of the rendered dimensions for the bounding box scaling
  useEffect(() => {
    const handleResize = () => {
      if (videoRef.current) {
        setVideoDimensions({
          width: videoRef.current.clientWidth,
          height: videoRef.current.clientHeight
        });
      }
    };

    window.addEventListener('resize', handleResize);
    // Trigger once on mount or src change
    handleResize(); 
    return () => window.removeEventListener('resize', handleResize);
  }, [videoSrc]);

  const handleVideoLoadedData = () => {
      if (videoRef.current) {
        setVideoDimensions({
          width: videoRef.current.clientWidth,
          height: videoRef.current.clientHeight
        });
      }
  };

  return (
    <div className="flex flex-col gap-4 h-full">
      {/* Hidden canvas for video sampling */}
      <canvas ref={canvasRef} width="320" height="180" className="hidden" />

      {/* Header bar */}
      <div className="flex items-center justify-between bg-slate-900 border border-slate-800 p-4 rounded-xl">
        <div className="flex items-center gap-3">
          <input
            type="file"
            accept="video/*"
            className="hidden"
            ref={fileInputRef}
            onChange={handleFileChange}
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 text-white px-4 py-2 rounded-lg font-medium transition-colors"
          >
            <Upload className="w-4 h-4" /> Load Video
          </button>
          
          <div className="flex gap-2">
              <button
                onClick={startAnalysis}
                disabled={!videoSrc || isPlaying || wsStatus !== 'connected'}
                className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-2 rounded-lg font-medium transition-colors"
              >
                <Play className="w-4 h-4 text-green-400" /> Start Analysis
              </button>
              
              <button
                onClick={stopAnalysis}
                disabled={!isPlaying}
                className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-2 rounded-lg font-medium transition-colors"
              >
                <Square className="w-4 h-4 text-red-400" /> Stop
              </button>
          </div>
        </div>

        <div className="flex items-center gap-2 text-sm font-medium">
          <div className={`w-2.5 h-2.5 rounded-full ${wsStatus === 'connected' ? 'bg-green-500 animate-pulse' : 'bg-red-500'}`} />
          <span className={wsStatus === 'connected' ? 'text-green-400' : 'text-red-400'}>
             {wsStatus === 'connected' ? 'Live Connection to ML Backend' : 'Disconnected'}
          </span>
        </div>
      </div>

      {/* Video Container */}
      <div className="relative flex-grow bg-black rounded-xl overflow-hidden border border-slate-800 shadow-2xl flex items-center justify-center min-h-[400px]">
        {!videoSrc ? (
          <div className="flex flex-col items-center justify-center text-slate-500">
            <Video className="w-16 h-16 mb-4 opacity-50" />
            <p className="text-lg">No video loaded. Select a file to begin.</p>
          </div>
        ) : (
          <div className="relative h-full w-full flex items-center justify-center">
            <video
              ref={videoRef}
              src={videoSrc}
              className="max-h-full max-w-full object-contain"
              onLoadedData={handleVideoLoadedData}
              controls={false} // We control playback via custom buttons to sync analysis
              crossOrigin="anonymous"
            />
            {isPlaying && (
              <CanvasOverlay 
                bbox={latestBbox} 
                videoWidth={videoDimensions.width} 
                videoHeight={videoDimensions.height} 
              />
            )}
          </div>
        )}
        
        {/* Status Indicators overlaid on video */}
        {isPlaying && (
            <div className="absolute top-4 right-4 flex gap-2">
                <div className="bg-black/60 backdrop-blur-sm text-xs px-3 py-1.5 rounded-md border border-slate-700/50 flex items-center gap-2 text-slate-300">
                    <Video className="w-3 h-3 text-indigo-400" /> 2.5 FPS
                </div>
                <div className="bg-black/60 backdrop-blur-sm text-xs px-3 py-1.5 rounded-md border border-slate-700/50 flex items-center gap-2 text-slate-300">
                    <Mic className="w-3 h-3 text-emerald-400" /> 16kHz PCM
                </div>
            </div>
        )}
      </div>
    </div>
  );
};
