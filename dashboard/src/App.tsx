import React, { useState, useRef } from 'react';
import { VideoPanel } from './components/VideoPanel';
import { TrustBreakdown } from './components/TrustBreakdown';
import { Shield, Download, LayoutDashboard } from 'lucide-react';

// ── EMA smoothing ──────────────────────────────────────────────────────────────
// Each new frame's score is blended with the running smoothed value.
// alpha=0.2 → new frame contributes 20%, history contributes 80%.
// Lower alpha = more stable display, slower to react to genuine changes.
const EMA_ALPHA = 0.2;

function smoothScore(prev: number | null, next: number): number {
  if (prev === null) return next;
  return EMA_ALPHA * next + (1 - EMA_ALPHA) * prev;
}

function labelFromScore(score: number): string {
  if (score < 0.35) return 'likely authentic';
  if (score < 0.65) return 'needs review';
  return 'likely manipulated';
}

function App() {
  const [result, setResult] = useState<any>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  // Hold smoothed scores as refs (no re-render on every frame, only on state update)
  const smoothedVisual  = useRef<number | null>(null);
  const smoothedAudio   = useRef<number | null>(null);
  const smoothedContext = useRef<number | null>(null);
  const smoothedComposite = useRef<number | null>(null);

  const handleResult = (newResult: any) => {
    const agg = newResult?.aggregate;
    if (!agg) {
      // No aggregate yet (e.g. an error frame) — still pass through for bbox
      setResult(newResult);
      return;
    }

    // Smooth each sub-score and the composite
    const vs = agg.breakdown?.visual?.score   ?? null;
    const as_ = agg.breakdown?.audio?.score   ?? null;
    const cs = agg.breakdown?.context?.score  ?? null;
    const comp = agg.composite_score ?? null;

    if (vs   !== null) smoothedVisual.current   = smoothScore(smoothedVisual.current,   vs);
    if (as_  !== null) smoothedAudio.current    = smoothScore(smoothedAudio.current,    as_);
    if (cs   !== null) smoothedContext.current  = smoothScore(smoothedContext.current,  cs);
    if (comp !== null) smoothedComposite.current = smoothScore(smoothedComposite.current, comp);

    // Build a smoothed aggregate that mirrors the original shape
    const smoothedAgg = {
      ...agg,
      composite_score: smoothedComposite.current ?? comp,
      overall_label:   labelFromScore(smoothedComposite.current ?? comp ?? 0),
      breakdown: agg.breakdown ? {
        visual:  { ...agg.breakdown.visual,  score: smoothedVisual.current   ?? vs  },
        audio:   { ...agg.breakdown.audio,   score: smoothedAudio.current    ?? as_ },
        context: { ...agg.breakdown.context, score: smoothedContext.current  ?? cs  },
      } : agg.breakdown
    };

    setResult({ ...newResult, aggregate: smoothedAgg });
  };

  const handleGenerateCertificate = async () => {
    if (!result) return;
    
    setIsGenerating(true);
    try {
      const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:8000';
      
      const payload = {
        aggregate_result: result.aggregate || result,
        timestamp: new Date().toISOString()
      };

      const response = await fetch(`${apiUrl}/certificate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) throw new Error('Network response was not ok');

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `verimedia-certificate-${Date.now()}.pdf`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error) {
      console.error('Error generating certificate:', error);
      alert('Failed to generate certificate. Ensure the backend /certificate endpoint is implemented.');
    } finally {
      setIsGenerating(false);
    }
  };

  // The vision module returns bbox as an array [x, y, w, h] or null
  const latestBbox = result?.vision?.bbox || null;

  return (
    <div className="min-h-screen p-8 text-slate-200">
      
      {/* Header */}
      <header className="flex items-center justify-between mb-8 pb-6 border-b border-slate-800">
        <div className="flex items-center gap-4">
          <div className="bg-indigo-600/20 p-3 rounded-xl border border-indigo-500/30">
            <Shield className="w-8 h-8 text-indigo-400" />
          </div>
          <div>
            <h1 className="text-3xl font-bold tracking-tight bg-gradient-to-r from-indigo-400 to-purple-400 bg-clip-text text-transparent">VeriMedia</h1>
            <p className="text-sm font-medium text-slate-400 mt-1 uppercase tracking-widest">Deepfake Analysis Dashboard</p>
          </div>
        </div>

        <div className="flex items-center gap-4">
          <button
            onClick={handleGenerateCertificate}
            disabled={!result || isGenerating}
            className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed border border-slate-700 px-5 py-2.5 rounded-lg font-medium transition-all duration-200"
          >
            {isGenerating ? (
               <span className="w-4 h-4 border-2 border-slate-400 border-t-transparent rounded-full animate-spin" />
            ) : (
               <Download className="w-4 h-4" />
            )}
            {isGenerating ? 'Generating...' : 'Generate Certificate'}
          </button>
        </div>
      </header>

      {/* Main Layout */}
      <main className="grid grid-cols-1 lg:grid-cols-[1.2fr_1fr] xl:grid-cols-[1.5fr_1fr] gap-8 h-[calc(100vh-180px)] min-h-[600px]">
        
        {/* Left Column: Video Capture Panel */}
        <section className="flex flex-col h-full overflow-hidden">
          <div className="mb-4 flex items-center gap-2 text-slate-400">
             <LayoutDashboard className="w-5 h-5" />
             <h2 className="font-semibold text-lg text-slate-300">Live Analysis Feed</h2>
          </div>
          <VideoPanel onResult={handleResult} latestBbox={latestBbox} />
        </section>

        {/* Right Column: Aggregated Results */}
        <section className="flex flex-col h-full overflow-hidden">
          <div className="mb-4 flex items-center gap-2 text-slate-400">
             <Shield className="w-5 h-5" />
             <h2 className="font-semibold text-lg text-slate-300">Trust Breakdown</h2>
          </div>
          <TrustBreakdown result={result ? result.aggregate : null} />
        </section>

      </main>
    </div>
  );
}

export default App;
