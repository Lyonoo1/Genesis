"use client";

import React, { useState, useEffect, useRef } from "react";

interface ThinkingPulseProps {
  createdAt?: string;
}

export function ThinkingPulse({ createdAt }: ThinkingPulseProps) {
  const startRef = useRef<number>(Date.now());
  const [seconds, setSeconds] = useState(0.1);

  useEffect(() => {
    const parsed = createdAt ? new Date(createdAt).getTime() : NaN;
    const start =
      !isNaN(parsed) && Math.abs(Date.now() - parsed) < 600000
        ? parsed
        : Date.now();
    startRef.current = start;

    const interval = setInterval(() => {
      const elapsed = (Date.now() - startRef.current) / 1000;
      setSeconds(Math.max(0.1, elapsed));
    }, 100);

    return () => clearInterval(interval);
  }, [createdAt]);

  return (
    <div className="flex items-center gap-2 py-1.5 select-none">
      <div className="relative flex items-center justify-center w-2.5 h-2.5">
        <span className="absolute inset-0 rounded-full bg-accent/45 animate-ping" />
        <span className="relative w-1.5 h-1.5 rounded-full bg-accent" />
      </div>
      <span className="text-xs font-mono text-fg-secondary flex items-center gap-1">
        <span>思考中</span>
        <span className="tabular-nums text-fg-muted">
          ({seconds.toFixed(1)}s)
        </span>
      </span>
    </div>
  );
}
