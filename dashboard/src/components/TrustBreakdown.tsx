import React from 'react';
import { CheckCircle, AlertTriangle, XCircle, FileText, Image, Mic } from 'lucide-react';

interface ScoreDetails {
  score: number | null;
  evidence: string;
}

interface AggregateResult {
  overall_label: string;
  composite_score: number;
  breakdown: {
    visual: ScoreDetails;
    audio: ScoreDetails;
    context: ScoreDetails;
  };
  flags: string[];
}

interface TrustBreakdownProps {
  result: AggregateResult | null;
}

const getScoreColor = (score: number | null) => {
  if (score === null) return 'text-gray-400';
  if (score < 0.35) return 'text-green-500';
  if (score < 0.65) return 'text-amber-500';
  return 'text-red-500';
};

const getScoreBg = (score: number | null) => {
  if (score === null) return 'bg-gray-800';
  if (score < 0.35) return 'bg-green-900/30';
  if (score < 0.65) return 'bg-amber-900/30';
  return 'bg-red-900/30';
};

const getScoreText = (score: number | null) => {
  if (score === null) return 'N/A';
  return score.toFixed(2);
};

export const TrustBreakdown: React.FC<TrustBreakdownProps> = ({ result }) => {
  if (!result) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-slate-500 p-8 border border-slate-800 rounded-xl bg-slate-900/50">
        <AlertTriangle className="w-12 h-12 mb-4 opacity-50" />
        <p>Awaiting analysis results...</p>
      </div>
    );
  }

  const { overall_label, composite_score, breakdown, flags } = result;

  const isManipulated = overall_label === 'likely manipulated';
  const isReview = overall_label === 'needs review';
  const isAuthentic = overall_label === 'likely authentic';

  return (
    <div className="flex flex-col gap-6 h-full text-slate-200">
      
      {/* Overall Verdict Banner */}
      <div className={`p-6 rounded-xl border flex items-center justify-between shadow-lg
        ${isManipulated ? 'bg-red-950/40 border-red-900 shadow-red-900/20' : 
          isReview ? 'bg-amber-950/40 border-amber-900 shadow-amber-900/20' : 
          'bg-green-950/40 border-green-900 shadow-green-900/20'}`}
      >
        <div>
          <h2 className="text-sm uppercase tracking-wider font-semibold opacity-80 mb-1">Overall Verdict</h2>
          <div className="text-3xl font-bold flex items-center gap-3 capitalize">
            {isManipulated && <XCircle className="text-red-500 w-8 h-8" />}
            {isReview && <AlertTriangle className="text-amber-500 w-8 h-8" />}
            {isAuthentic && <CheckCircle className="text-green-500 w-8 h-8" />}
            
            <span className={isManipulated ? 'text-red-400' : isReview ? 'text-amber-400' : 'text-green-400'}>
              {overall_label}
            </span>
          </div>
        </div>
        <div className="text-right">
          <div className="text-4xl font-mono font-bold">{composite_score.toFixed(2)}</div>
          <div className="text-xs opacity-60 mt-1 uppercase tracking-wider">Composite Score</div>
        </div>
      </div>

      {/* Breakdown Cards */}
      <div className="grid grid-cols-3 gap-4">
        {/* Visual Card */}
        <div className={`p-4 rounded-lg border border-slate-800 ${getScoreBg(breakdown.visual.score)}`}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2 text-sm font-semibold opacity-80">
              <Image className="w-4 h-4" /> Visual
            </div>
            <div className={`font-mono font-bold text-lg ${getScoreColor(breakdown.visual.score)}`}>
              {getScoreText(breakdown.visual.score)}
            </div>
          </div>
          <div className="text-xs opacity-70 leading-relaxed h-10 overflow-hidden line-clamp-2" title={breakdown.visual.evidence}>
            {breakdown.visual.evidence}
          </div>
        </div>

        {/* Audio Card */}
        <div className={`p-4 rounded-lg border border-slate-800 ${getScoreBg(breakdown.audio.score)}`}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2 text-sm font-semibold opacity-80">
              <Mic className="w-4 h-4" /> Audio
            </div>
            <div className={`font-mono font-bold text-lg ${getScoreColor(breakdown.audio.score)}`}>
              {getScoreText(breakdown.audio.score)}
            </div>
          </div>
          <div className="text-xs opacity-70 leading-relaxed h-10 overflow-hidden line-clamp-2" title={breakdown.audio.evidence}>
            {breakdown.audio.evidence}
          </div>
        </div>

        {/* Context Card */}
        <div className={`p-4 rounded-lg border border-slate-800 ${getScoreBg(breakdown.context.score)}`}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2 text-sm font-semibold opacity-80">
              <FileText className="w-4 h-4" /> Context
            </div>
            <div className={`font-mono font-bold text-lg ${getScoreColor(breakdown.context.score)}`}>
              {getScoreText(breakdown.context.score)}
            </div>
          </div>
          <div className="text-xs opacity-70 leading-relaxed h-10 overflow-hidden line-clamp-2" title={breakdown.context.evidence}>
            {breakdown.context.evidence}
          </div>
        </div>
      </div>

      {/* Flags List */}
      <div className="bg-slate-900 rounded-xl border border-slate-800 p-5 flex-grow">
        <h3 className="text-sm font-semibold uppercase tracking-wider mb-4 opacity-80 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4" /> Detection Flags
        </h3>
        <ul className="space-y-3">
          {flags.map((flag, idx) => (
            <li key={idx} className="flex gap-3 text-sm bg-slate-800/50 p-3 rounded-lg border border-slate-800/80">
              <span className="opacity-50 mt-0.5">•</span>
              <span className={flag.includes("Override") || flag.includes("High manipulation") || flag.includes("High spoofing") ? "text-red-300" : flag.includes("authentic") ? "text-green-300" : "text-slate-300"}>
                {flag}
              </span>
            </li>
          ))}
          {flags.length === 0 && (
             <li className="text-sm opacity-50 italic">No flags reported.</li>
          )}
        </ul>
      </div>

    </div>
  );
};
