import { readFileSync } from "node:fs";

export type Config = {
  host: string; port: number;
  dataDir: string;
  password: string;                 // Zugang zur Oberfläche (zusätzlich zu Tailscale)
  repos: string[];                  // z. B. ["psk-apps/schreinerei"]
  stagingBranch: Record<string, string>; // Repo → Sammel-Branch (Standard: "test", falls vorhanden, sonst Standard-Branch)
  model: string;
  image: string;                    // Job-Image der Factory (enthält claude, gh, git, Playwright)
  docker: string;                   // Docker-Befehl (zum Testen austauschbar)
  maxParallel: number;
  maxReworks: number;
  containerMemory: string;
  ntfy?: string;                    // z. B. https://ntfy.sh/mein-geheimes-thema für Push aufs Handy
  publicUrl?: string;               // Link in Benachrichtigungen
};

export const CONFIG_PATH = process.env.SFW_CONFIG ?? "/etc/software-factory-webui/config.json";

export function loadConfig(path = CONFIG_PATH): Config {
  const c = JSON.parse(readFileSync(path, "utf8"));
  const cfg: Config = {
    host: "127.0.0.1", port: 8800, dataDir: "/var/lib/software-factory-webui", password: "", repos: [], stagingBranch: {},
    model: "opus", image: "software-factory-job:latest", docker: "docker", maxParallel: 2, maxReworks: 2, containerMemory: "3g", ...c,
  };
  if (!cfg.password || cfg.password.length < 8) throw new Error("config.password fehlt oder ist kürzer als 8 Zeichen");
  return cfg;
}
