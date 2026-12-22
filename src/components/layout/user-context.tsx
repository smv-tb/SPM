"use client";

import { createContext, useContext } from "react";

export interface FrameUser {
  name: string;
  roleLabel: string;
  /** The account role, for hiding what it cannot open (the server check is the one that counts). */
  role: string | null;
  /** Organisation name for the breadcrumb root. */
  orgName: string;
}

const UserContext = createContext<FrameUser | null>(null);

export function FrameUserProvider({ value, children }: { value: FrameUser; children: React.ReactNode }) {
  return <UserContext.Provider value={value}>{children}</UserContext.Provider>;
}

export function useFrameUser(): FrameUser | null {
  return useContext(UserContext);
}
