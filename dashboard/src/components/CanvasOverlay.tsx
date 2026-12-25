import React, { useEffect, useRef } from 'react';

interface CanvasOverlayProps {
  bbox: [number, number, number, number] | null; // [x, y, w, h] from backend (relative to 320x180)
  videoWidth: number;   // Rendered width of the <video> element
  videoHeight: number;  // Rendered height of the <video> element
}

export const CanvasOverlay: React.FC<CanvasOverlayProps> = ({ bbox, videoWidth, videoHeight }) => {
  if (!bbox || videoWidth === 0 || videoHeight === 0) {
    return null;
  }

  // The backend analysis happens on a 320x180 downscaled frame.
  const FRAME_WIDTH = 320;
  const FRAME_HEIGHT = 180;

  const [x, y, w, h] = bbox;

  // Scale the bounding box to the actual rendered video size
  const scaleX = videoWidth / FRAME_WIDTH;
  const scaleY = videoHeight / FRAME_HEIGHT;

  const scaledX = x * scaleX;
  const scaledY = y * scaleY;
  const scaledW = w * scaleX;
  const scaledH = h * scaleY;

  return (
    <div
      className="absolute border-2 border-red-500 animate-pulse pointer-events-none z-10 shadow-[0_0_15px_rgba(239,68,68,0.5)]"
      style={{
        left: `${scaledX}px`,
        top: `${scaledY}px`,
        width: `${scaledW}px`,
        height: `${scaledH}px`,
      }}
    />
  );
};
