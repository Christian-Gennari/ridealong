// Host platform adapter dispatch. Linux keeps using the existing systemd
// containment layer; macOS and Windows use the platform-native adapters.
import * as systemd from "../systemd.mjs";
import * as darwin from "./darwin.mjs";
import * as win32 from "./win32.mjs";

export const LINUX_CONTAINMENT = "systemd_user_slice_cgroup_kill";

const linuxAdapter = Object.freeze({
  platform: "linux",
  os: "linux",
  adapter: "systemd",
  containment: LINUX_CONTAINMENT,
  limitations: Object.freeze([
    "Linux containment requires a systemd user session and cgroup v2 for cgroup.kill; --unsafe-no-systemd degrades to process groups without cgroup.kill.",
  ]),
  permissions: Object.freeze([]),
  createContainment: systemd.createSystemdContainment,
  createSystemdContainment: systemd.createSystemdContainment,
  systemd,
  module: systemd,
});

const darwinAdapter = Object.freeze({
  platform: "darwin",
  os: "darwin",
  adapter: "launchd",
  containment: darwin.DARWIN_CONTAINMENT,
  limitations: darwin.DARWIN_CONTAINMENT_LIMITATIONS,
  permissions: darwin.DARWIN_PERMISSION_REQUIREMENTS,
  createContainment: darwin.createDarwinContainment,
  createDarwinContainment: darwin.createDarwinContainment,
  generateLaunchAgentPlist: darwin.generateLaunchAgentPlist,
  installLaunchAgent: darwin.installLaunchAgent,
  uninstallLaunchAgent: darwin.uninstallLaunchAgent,
  startLaunchAgent: darwin.startLaunchAgent,
  stopLaunchAgent: darwin.stopLaunchAgent,
  permissionGuide: darwin.darwinPermissionGuide,
  darwin,
  module: darwin,
});

const win32Adapter = Object.freeze({
  platform: "win32",
  os: "win32",
  adapter: "scheduled_task_job_object",
  containment: win32.WINDOWS_CONTAINMENT,
  limitations: win32.WINDOWS_CONTAINMENT_LIMITATIONS,
  permissions: Object.freeze([
    Object.freeze({
      id: "uac_elevation",
      required: false,
      elevated: false,
      canInjectElevatedWindows: false,
      warning: win32.WINDOWS_UAC_WARNING,
    }),
  ]),
  elevated: false,
  canInjectElevatedWindows: false,
  createContainment: win32.createWindowsContainment,
  createWindowsContainment: win32.createWindowsContainment,
  generateWindowsHostConfig: win32.generateWindowsHostConfig,
  windowsNamedPipePath: win32.windowsNamedPipePath,
  buildScheduledTaskArgs: win32.buildScheduledTaskArgs,
  installScheduledTask: win32.installScheduledTask,
  uninstallScheduledTask: win32.uninstallScheduledTask,
  startScheduledTask: win32.startScheduledTask,
  stopScheduledTask: win32.stopScheduledTask,
  win32,
  module: win32,
});

export const PLATFORM_ADAPTERS = Object.freeze({
  linux: linuxAdapter,
  darwin: darwinAdapter,
  win32: win32Adapter,
});

export function getHostPlatformAdapter(platform = process.platform) {
  const normalized = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  switch (normalized) {
    case "linux":
      return linuxAdapter;
    case "darwin":
    case "macos":
    case "osx":
      return darwinAdapter;
    case "win32":
    case "windows":
      return win32Adapter;
    default: {
      const err = new Error(
        `Unsupported host platform '${platform ?? ""}'; supported platforms are linux, darwin and win32`,
      );
      err.code = "unsupported_platform";
      throw err;
    }
  }
}

export function isSupportedHostPlatform(platform = process.platform) {
  try {
    getHostPlatformAdapter(platform);
    return true;
  } catch {
    return false;
  }
}

export default getHostPlatformAdapter;
