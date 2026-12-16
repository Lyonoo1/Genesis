"use client";

import React, { useEffect, useState } from "react";
import { isElectronMac } from "@/lib/env";

export function WorkspaceHeader() {
  const [isDesktopMac, setIsDesktopMac] = useState(false);

  useEffect(() => {
    setIsDesktopMac(isElectronMac());
  }, []);

  return (
    <div className="h-11 px-3 flex items-center select-none flex-shrink-0 border-b border-hairline app-drag">
      {/* 工作区标题：Web 留空 60px 给常驻按钮；macOS 桌面端留空 132px 给红绿灯与常驻按钮 */}
      <div
        className={`flex items-center ${
          isDesktopMac ? "pl-[132px]" : "pl-[60px]"
        } pr-1 py-0.5 text-sm font-semibold tracking-tight text-fg-primary pointer-events-none select-none`}
      >
        <span>Genesis</span>
      </div>
    </div>
  );
}
