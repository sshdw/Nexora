//! Shared agent-access store (NEX-FE-003, Stage 15 #54).
//!
//! Instantiated once in `App` and passed to Settings and conversation panes so
//! changes to the access profile reflect across all surfaces immediately.

import { useMemo } from "react";

import { useAccessProfile, type AccessProfileStore } from "./useAccessProfile";

export interface AutonomyStore {
  access: AccessProfileStore;
}

export function useAutonomy(): AutonomyStore {
  const access = useAccessProfile();

  // Memoized store identity (NEX-FE-002 audit): App passes the store object
  // as props to Settings and both conversation panes.
  return useMemo(() => ({ access }), [access]);
}
