import type { AccessProfile, AutonomyMode } from "./tauri";

export function autonomyModeForProfile(profile: AccessProfile): AutonomyMode {
  if (profile === "full_access") return "full_autonomous";
  if (profile === "standard") return "semi_autonomous";
  return "supervised";
}
